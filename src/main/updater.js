const { spawn } = require("child_process");
const { once } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { getAppDataDir } = require("./config");

const REPO_OWNER = "SkyLake-git";
const REPO_NAME = "drignore";
const LATEST_RELEASE_API = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`;

function parseVersionParts(v) {
  const cleaned = String(v || "")
    .trim()
    .replace(/^v/i, "")
    .split("-")[0];
  const parts = cleaned.split(".").map((n) => parseInt(n, 10) || 0);
  while (parts.length < 3) parts.push(0);
  return parts.slice(0, 3);
}

function compareSemver(a, b) {
  const pa = parseVersionParts(a);
  const pb = parseVersionParts(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function selectWindowsAsset(assets) {
  if (!Array.isArray(assets)) return null;
  const winZip = assets.find(
    (a) => typeof a.name === "string" && /windows.*x64.*\.zip$/i.test(a.name) && a.browser_download_url
  );
  if (winZip) return winZip;
  return assets.find((a) => typeof a.name === "string" && a.name.toLowerCase().endsWith(".zip") && a.browser_download_url) || null;
}

async function checkForUpdates(currentVersion) {
  const res = await fetch(LATEST_RELEASE_API, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": `drignore/${currentVersion}`,
    },
  });
  if (!res.ok) {
    throw new Error(`最新リリースの確認に失敗しました (HTTP ${res.status})`);
  }
  const data = await res.json();
  const tagName = data.tag_name || "";
  const latestVersion = tagName.replace(/^v/i, "");
  const asset = selectWindowsAsset(data.assets);
  const hasUpdate = Boolean(latestVersion && compareSemver(latestVersion, currentVersion) > 0);

  return {
    has_update: hasUpdate,
    current_version: currentVersion,
    latest_version: latestVersion || currentVersion,
    tag_name: tagName,
    release_url: data.html_url || `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/latest`,
    release_notes: data.body || "",
    asset_name: asset ? asset.name : "",
    asset_url: asset ? asset.browser_download_url : "",
    asset_size: asset ? Number(asset.size || 0) : 0,
  };
}

async function assertWritableDir(dir) {
  const probe = path.join(dir, `.drignore_write_test_${process.pid}`);
  try {
    await fs.promises.writeFile(probe, "ok");
    await fs.promises.unlink(probe);
  } catch {
    throw new Error(
      `インストール先フォルダ (${dir}) への書き込み権限がありません。管理者権限で実行するか、ユーザー配下のフォルダへ移動してご使用ください。`
    );
  }
}

async function downloadAndInstallWindowsUpdate({ assetUrl, currentVersion, execPath, onProgress }) {
  if (process.platform !== "win32") {
    throw new Error("自動アップデートは Windows 環境専用です。");
  }
  if (!assetUrl) {
    throw new Error("ダウンロード可能な Windows 用 ZIP アセットが見つかりません。");
  }
  const exeName = path.basename(execPath).toLowerCase();
  if (exeName !== "drignore.exe") {
    throw new Error("開発モード (electron) で実行中のため自動上書きはできません。リリースページから取得してください。");
  }

  const installDir = path.dirname(execPath);
  await assertWritableDir(installDir);

  const workDir = path.join(os.tmpdir(), "drignore-update");
  await fs.promises.rm(workDir, { recursive: true, force: true });
  await fs.promises.mkdir(workDir, { recursive: true });

  const zipPath = path.join(workDir, "update.zip");
  const extractDir = path.join(workDir, "extracted");
  const scriptPath = path.join(workDir, "apply_update.ps1");
  const logPath = path.join(getAppDataDir(), "updater.log");

  if (onProgress) onProgress("アップデートをダウンロード中... (0%)");
  const res = await fetch(assetUrl, {
    headers: { "User-Agent": `drignore/${currentVersion}` },
    redirect: "follow",
  });
  if (!res.ok) {
    throw new Error(`ダウンロードに失敗しました (HTTP ${res.status})`);
  }

  const totalBytes = Number(res.headers.get("content-length") || 0);
  const writer = fs.createWriteStream(zipPath);
  const reader = res.body.getReader();
  let downloaded = 0;
  let lastPct = -1;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (!writer.write(chunk)) {
        await once(writer, "drain");
      }
      downloaded += chunk.length;
      if (totalBytes > 0) {
        const pct = Math.min(100, Math.round((downloaded / totalBytes) * 100));
        if (pct !== lastPct && (pct % 5 === 0 || pct === 100)) {
          lastPct = pct;
          if (onProgress) onProgress(`アップデートをダウンロード中... (${pct}%)`);
        }
      }
    }
    await new Promise((resolve, reject) => {
      writer.on("finish", resolve);
      writer.on("error", reject);
      writer.end();
    });
  } catch (err) {
    writer.destroy();
    await fs.promises.rm(zipPath, { force: true }).catch(() => {});
    throw err;
  }

  if (onProgress) onProgress("展開・再起動の準備をしています...");

  const esc = (s) => s.replace(/'/g, "''");
  const psLines = [
    "$ErrorActionPreference = 'Stop'",
    `$zipPath = '${esc(zipPath)}'`,
    `$extractDir = '${esc(extractDir)}'`,
    `$installDir = '${esc(installDir)}'`,
    `$exePath = '${esc(execPath)}'`,
    `$workDir = '${esc(workDir)}'`,
    `$logPath = '${esc(logPath)}'`,
    "",
    "function Write-Log($msg) {",
    "  $ts = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')",
    '  Add-Content -Path $logPath -Value "[$ts] $msg" -Encoding UTF8',
    "}",
    "",
    "try {",
    "  Set-Content -Path $logPath -Value '' -Encoding UTF8",
    '  Write-Log "Updater started. installDir=$installDir"',
    "",
    "  $deadline = (Get-Date).AddSeconds(20)",
    "  $forceAfter = (Get-Date).AddSeconds(8)",
    "  while ((Get-Date) -lt $deadline) {",
    "    $procs = Get-Process -Name 'drignore' -ErrorAction SilentlyContinue | Where-Object {",
    "      try { $_.Path -and $_.Path.StartsWith($installDir, [System.StringComparison]::OrdinalIgnoreCase) } catch { $true }",
    "    }",
    "    if (-not $procs) { break }",
    "    if ((Get-Date) -gt $forceAfter) {",
    '      Write-Log "Force stopping lingering drignore child processes..."',
    "      $procs | Stop-Process -Force -ErrorAction SilentlyContinue",
    "    }",
    "    Start-Sleep -Milliseconds 400",
    "  }",
    "  Start-Sleep -Milliseconds 600",
    "",
    "  if (Test-Path $extractDir) { Remove-Item -Recurse -Force $extractDir }",
    "  New-Item -ItemType Directory -Path $extractDir -Force | Out-Null",
    "",
    '  Write-Log "Extracting $zipPath ..."',
    "  $tarCmd = Get-Command 'tar.exe' -ErrorAction SilentlyContinue",
    "  if ($tarCmd) {",
    "    & tar.exe -xf $zipPath -C $extractDir",
    "    if ($LASTEXITCODE -ne 0) {",
    '      Write-Log "tar.exe exited with $LASTEXITCODE, falling back to Expand-Archive"',
    "      Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force",
    "    }",
    "  } else {",
    "    Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force",
    "  }",
    "",
    "  $exeFound = Get-ChildItem -Path $extractDir -Filter 'drignore.exe' -Recurse | Select-Object -First 1",
    "  if (-not $exeFound) {",
    "    throw '展開されたアーカイブ内に drignore.exe が見つかりません'",
    "  }",
    "  $sourceDir = $exeFound.Directory.FullName",
    '  Write-Log "Copying from $sourceDir to $installDir via robocopy..."',
    "",
    "  & robocopy.exe $sourceDir $installDir /E /IS /IT /R:5 /W:2 /NFL /NDL /NJH /NJS /NC /NS",
    "  if ($LASTEXITCODE -ge 8) {",
    '    throw "robocopy failed with exit code $LASTEXITCODE"',
    "  }",
    "",
    '  Write-Log "Relaunching $exePath"',
    "  Start-Process -FilePath $exePath -WorkingDirectory $installDir",
    "  Start-Sleep -Seconds 2",
    "  Remove-Item -Path $workDir -Recurse -Force -ErrorAction SilentlyContinue",
    '  Write-Log "Update completed successfully."',
    "} catch {",
    "  $errMsg = $_.Exception.Message",
    '  Write-Log "ERROR: $errMsg"',
    "  try {",
    "    Add-Type -AssemblyName System.Windows.Forms",
    '    $text = "drignore の自動アップデートに失敗しました。" + [Environment]::NewLine + $errMsg + [Environment]::NewLine + "詳細ログ: " + $logPath',
    '    [System.Windows.Forms.MessageBox]::Show($text, "drignore アップデートエラー") | Out-Null',
    "  } catch {}",
    "  exit 1",
    "}",
  ];

  // UTF-8 BOM is REQUIRED for Windows PowerShell 5.1 on Japanese (CP932) Windows!
  await fs.promises.writeFile(scriptPath, "\uFEFF" + psLines.join("\r\n"), "utf8");

  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", scriptPath],
    { detached: true, stdio: "ignore", windowsHide: true }
  );
  child.unref();

  return { launched: true, log_path: logPath };
}

module.exports = {
  compareSemver,
  selectWindowsAsset,
  checkForUpdates,
  downloadAndInstallWindowsUpdate,
};
