const PRESETS = {
  node: "\n# Node.js\nnode_modules/\ndist/\n.next/\n*.log\n",
  python: "\n# Python\n__pycache__/\n.venv/\nvenv/\n*.py[cod]\n.pytest_cache/\n",
  win: "\n# Windows 一時ファイル\nThumbs.db\ndesktop.ini\n*.tmp\n/^(.*/)?~.*$/\n",
  regex: "\n# 正規表現サンプル\nre:^logs/debug-\\d{4}-\\d{2}-\\d{2}\\.log$\nre:\\.\\d{3,}$\n",
};

const ICONS = {
  ignored: "🚫",
  error: "❗",
};

const BADGE_LABELS = {
  idle: "最新の状態です",
  syncing: "同期中...",
  paused: "一時停止中",
  unauthenticated: "未ログイン",
  error: "エラーあり",
};

let currentConfig = null;
let draftPairs = [];
let rulesInitialized = false;
let refreshInFlight = false;
let refreshQueued = false;

function escapeHTML(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function renderTransfers(list) {
  const el = document.getElementById("transfers-list");
  if (!list || list.length === 0) {
    el.innerHTML = `<div class="empty-state">現在アップロード・ダウンロード中のファイルはありません。</div>`;
    return;
  }
  el.innerHTML = list
    .map((t) => {
      const isDl = t.kind === "download";
      const icon = isDl ? "⬇" : "⬆";
      const dirLabel = isDl ? "ダウンロード中" : "アップロード中";
      const pct = Math.max(0, Math.min(100, Number(t.percent || 0)));
      const sizeText =
        t.total > 0
          ? `${formatBytes(t.transferred)} / ${formatBytes(t.total)}`
          : formatBytes(t.transferred);
      return `
        <div class="transfer-item">
          <div class="transfer-head">
            <div class="transfer-title" title="${escapeHTML(t.rel_path)}">
              <span>${icon}</span>
              <span class="transfer-name">${escapeHTML(t.rel_path)}</span>
            </div>
            <span class="transfer-pct ${isDl ? "download" : ""}">${pct}%</span>
          </div>
          <div class="transfer-bar-track">
            <div class="transfer-bar-fill ${isDl ? "download" : ""}" style="width: ${pct}%;"></div>
          </div>
          <div class="transfer-sub">
            <span>${dirLabel} • ${escapeHTML(t.pair_name)}</span>
            <span>${sizeText}</span>
          </div>
        </div>`;
    })
    .join("");
}

function renderEvents(containerId, list, emptyMsg) {
  const el = document.getElementById(containerId);
  if (!list || list.length === 0) {
    el.innerHTML = `<div class="empty-state">${emptyMsg}</div>`;
    return;
  }
  el.innerHTML = list
    .map((ev) => {
      const icon = ICONS[ev.kind] || "•";
      const dry = ev.dry_run ? "[DRY] " : "";
      return `
        <div class="event-item">
          <div class="event-icon">${icon}</div>
          <div>
            <div class="event-path">${escapeHTML(dry + ev.rel_path)}</div>
            <div class="event-meta">${escapeHTML(ev.timestamp)} • ${escapeHTML(ev.pair_name)} • ${escapeHTML(ev.detail)}</div>
          </div>
        </div>`;
    })
    .join("");
}

async function refreshStatus() {
  if (refreshInFlight) {
    refreshQueued = true;
    return;
  }
  refreshInFlight = true;
  try {
    const data = await window.drignore.getStatus();
    currentConfig = data.config;

    if (data.app_version) {
      document.getElementById("app-version").textContent = `v${data.app_version}`;
      document.getElementById("update-version-label").textContent = `現在のバージョン: v${data.app_version}`;
    }

    const updBtn = document.getElementById("btn-update-header");
    const updStatus = document.getElementById("update-status-text");
    const installBtn = document.getElementById("btn-install-update");
    if (data.update) {
      const hasUpd = Boolean(data.update.info && data.update.info.has_update);
      if (hasUpd) {
        updBtn.style.background = "#e8f0fe";
        updBtn.style.color = "#1a73e8";
        updBtn.title = `新バージョン ${data.update.info.tag_name} が利用可能 — クリックして更新`;
      } else {
        updBtn.style.background = "";
        updBtn.style.color = "";
        updBtn.title = "アップデートを確認・適用";
      }
      if (data.update.status_text) {
        updStatus.textContent = data.update.status_text;
      }
      installBtn.disabled = Boolean(data.update.updating || data.update.checking);
    }

    const emailEl = document.getElementById("account-email");
    const quotaFill = document.getElementById("quota-fill");
    const quotaText = document.getElementById("quota-text");
    const prefsAcct = document.getElementById("prefs-account-box");

    if (data.account) {
      emailEl.textContent = `${data.account.display_name} (${data.account.email})`;
      const usedGB = data.account.storage_used / 1024 ** 3;
      if (data.account.storage_limit > 0) {
        const limitGB = data.account.storage_limit / 1024 ** 3;
        const pct = Math.min(100, Math.round((data.account.storage_used / data.account.storage_limit) * 100));
        quotaFill.style.width = `${pct}%`;
        quotaText.textContent = `${usedGB.toFixed(1)} / ${limitGB.toFixed(0)} GB`;
      } else {
        quotaFill.style.width = "0%";
        quotaText.textContent = `${usedGB.toFixed(1)} GB 使用中`;
      }
      prefsAcct.textContent = `ログイン中: ${data.account.display_name} (${data.account.email})`;
    } else {
      emailEl.textContent = "未ログイン";
      quotaFill.style.width = "0%";
      quotaText.textContent = "容量: —";
      prefsAcct.textContent = "未ログイン";
    }

    const badge = document.getElementById("status-badge");
    const st = data.status || "unauthenticated";
    badge.className = "badge " + (st === "unauthenticated" ? "warn" : st);
    badge.textContent = BADGE_LABELS[st] || st;
    document.getElementById("status-detail").textContent = data.status_detail || "";
    document.getElementById("btn-pause").textContent = data.paused ? "▶" : "⏸";

    renderTransfers(data.transfers);
    renderEvents("ignored-list", data.ignored, "除外されたファイルやエラーはありません。");

    const enabledCount = (data.config.sync_pairs || []).filter((p) => p.enabled).length;
    const dryTag = data.config.dry_run ? " [ドライラン]" : "";
    document.getElementById("pairs-summary").textContent = `同期フォルダ: ${enabledCount}件${dryTag}`;

    if (!rulesInitialized) {
      document.getElementById("rules-editor").value = data.config.global_ignore_rules || "";
      rulesInitialized = true;
      testRulesLive();
    }
  } catch (e) {
    console.error(e);
  } finally {
    refreshInFlight = false;
    if (refreshQueued) {
      refreshQueued = false;
      refreshStatus();
    }
  }
}

async function runHeaderUpdateFlow() {
  const res = await window.drignore.checkUpdate();
  await refreshStatus();
  if (!res.ok) {
    alert(`アップデート確認に失敗しました:\n${res.error}`);
    return;
  }
  const info = res.info;
  if (!info.has_update) {
    alert(`最新バージョンです (v${info.current_version})。`);
    return;
  }
  const ok = confirm(
    `新しいバージョン ${info.tag_name} が利用可能です。\n自動でダウンロードして更新・再起動しますか？`
  );
  if (!ok) return;
  const inst = await window.drignore.installUpdate();
  if (!inst.ok && inst.error) {
    alert(`アップデートに失敗しました:\n${inst.error}`);
  }
}

async function testRulesLive() {
  const rules = document.getElementById("rules-editor").value;
  const path = document.getElementById("test-path").value.trim();
  const is_dir = document.getElementById("test-isdir").checked;
  const res = await window.drignore.testRules({ rules, path, is_dir });

  const valEl = document.getElementById("rules-validation");
  if (res.errors && res.errors.length > 0) {
    const first = res.errors[0];
    valEl.className = "validation-bar err";
    valEl.textContent = `⚠ 構文エラー (${res.errors.length}件): 行 ${first.line_number} — ${first.message}`;
  } else {
    valEl.className = "validation-bar ok";
    valEl.textContent = `✓ 構文正常（有効ルール: ${res.rule_count}件）`;
  }

  const resEl = document.getElementById("test-result");
  if (!res.match) {
    resEl.style.color = "";
    resEl.textContent = "パスを入力すると、除外/同期の判定結果と一致ルールを表示します。";
  } else if (res.match.ignored) {
    resEl.style.color = "#b06000";
    resEl.textContent = `🚫 ${res.match.summary}`;
  } else {
    resEl.style.color = "#137333";
    resEl.textContent = `✅ ${res.match.summary}`;
  }
}

function renderDraftPairs() {
  const el = document.getElementById("pairs-list");
  if (!draftPairs.length) {
    el.innerHTML = `<div class="muted">同期フォルダはまだ登録されていません。</div>`;
    return;
  }
  const modeMap = { two_way: "双方向", upload_only: "アップロードのみ", download_only: "ダウンロードのみ" };
  el.innerHTML = draftPairs
    .map(
      (p, i) => `
      <div class="pair-item">
        <div>
          <strong>${escapeHTML(p.name)}</strong> <span class="muted">[${modeMap[p.mode] || p.mode}]</span>
          <div class="muted">${escapeHTML(p.local_path)} → ${escapeHTML(p.remote_folder_name || p.remote_folder_id)}</div>
        </div>
        <button class="btn danger" type="button" onclick="removeDraftPair(${i})">削除</button>
      </div>`
    )
    .join("");
}

window.removeDraftPair = function (idx) {
  draftPairs.splice(idx, 1);
  renderDraftPairs();
};

function openPrefs() {
  if (!currentConfig) return;
  draftPairs = JSON.parse(JSON.stringify(currentConfig.sync_pairs || []));
  renderDraftPairs();
  document.getElementById("cfg-credentials").value = currentConfig.credentials_path || "";
  document.getElementById("cfg-startup").checked = !!currentConfig.start_with_windows;
  document.getElementById("cfg-minimized").checked = !!currentConfig.start_minimized;
  document.getElementById("cfg-dryrun").checked = !!currentConfig.dry_run;
  document.getElementById("cfg-trash").checked = currentConfig.trash_on_delete !== false;
  document.getElementById("cfg-poll").value = currentConfig.poll_interval_sec || 20;
  document.getElementById("cfg-concurrency").value = currentConfig.max_concurrency || 6;
  document.getElementById("cfg-max-history").value = currentConfig.max_history_items || 100;
  document.getElementById("cfg-throttle-ms").value = currentConfig.sync_throttle_ms ?? 0;
  document.getElementById("prefs-modal").classList.remove("hidden");
}

function closePrefs() {
  document.getElementById("prefs-modal").classList.add("hidden");
  document.getElementById("drive-picker-box").classList.add("hidden");
}

document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById("panel-" + btn.dataset.tab).classList.add("active");
  });
});

document.querySelectorAll(".prefs-nav-item").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".prefs-nav-item").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".prefs-pane").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById("pane-" + btn.dataset.pane).classList.add("active");
  });
});

document.querySelectorAll(".chip").forEach((btn) => {
  btn.addEventListener("click", () => {
    const ed = document.getElementById("rules-editor");
    ed.value = ed.value.trimEnd() + "\n" + PRESETS[btn.dataset.preset].trimStart();
    testRulesLive();
  });
});

document.getElementById("rules-editor").addEventListener("input", testRulesLive);
document.getElementById("test-path").addEventListener("input", testRulesLive);
document.getElementById("test-isdir").addEventListener("change", testRulesLive);

document.getElementById("btn-save-rules").addEventListener("click", async () => {
  await window.drignore.saveRules(document.getElementById("rules-editor").value);
  await refreshStatus();
});

document.getElementById("btn-update-header").addEventListener("click", runHeaderUpdateFlow);
document.getElementById("btn-check-update").addEventListener("click", async () => {
  const res = await window.drignore.checkUpdate();
  await refreshStatus();
  if (!res.ok) alert(`確認エラー: ${res.error}`);
});
document.getElementById("btn-install-update").addEventListener("click", async () => {
  const inst = await window.drignore.installUpdate();
  await refreshStatus();
  if (inst.up_to_date) {
    alert(inst.message);
  } else if (!inst.ok && inst.error) {
    alert(`アップデートエラー: ${inst.error}`);
  }
});

document.getElementById("btn-sync").addEventListener("click", () => window.drignore.triggerSync().then(refreshStatus));
document.getElementById("btn-pause").addEventListener("click", () => window.drignore.togglePause().then(refreshStatus));
document.getElementById("btn-settings").addEventListener("click", openPrefs);
document.getElementById("btn-close-prefs").addEventListener("click", closePrefs);
document.getElementById("btn-cancel-prefs").addEventListener("click", closePrefs);
document.getElementById("btn-open-drive").addEventListener("click", () => window.drignore.openDriveWeb());

document.getElementById("btn-clear-ignored").addEventListener("click", async () => {
  renderEvents("ignored-list", [], "除外されたファイルやエラーはありません。");
  await window.drignore.clearEvents("ignored");
  await refreshStatus();
});

document.getElementById("btn-reset-cache").addEventListener("click", async () => {
  await window.drignore.resetRemoteCache();
  closePrefs();
  await refreshStatus();
});

document.getElementById("btn-pick-folder").addEventListener("click", async () => {
  const res = await window.drignore.pickFolder();
  if (res.path) {
    document.getElementById("pair-local").value = res.path;
    const nameEl = document.getElementById("pair-name");
    if (!nameEl.value.trim()) {
      const parts = res.path.split(/[\\/]/).filter(Boolean);
      nameEl.value = parts[parts.length - 1] || "Project";
    }
  }
});

document.getElementById("btn-pick-cred").addEventListener("click", async () => {
  const res = await window.drignore.pickCredentials();
  if (res.path) document.getElementById("cfg-credentials").value = res.path;
});

document.getElementById("btn-pick-drive").addEventListener("click", async () => {
  const box = document.getElementById("drive-picker-box");
  try {
    const res = await window.drignore.listDriveFolders();
    box.innerHTML = res.folders
      .map((f) => `<div class="drive-folder-row" data-id="${escapeHTML(f.id)}" data-name="${escapeHTML(f.name)}">📁 ${escapeHTML(f.name)}</div>`)
      .join("");
    box.classList.remove("hidden");
    box.querySelectorAll(".drive-folder-row").forEach((row) => {
      row.addEventListener("click", () => {
        document.getElementById("pair-remote-id").value = row.dataset.id;
        document.getElementById("pair-remote-name").value = row.dataset.name;
        box.classList.add("hidden");
      });
    });
  } catch (e) {
    alert("Drive フォルダ取得エラー（先にログインしてください）: " + e.message);
  }
});

document.getElementById("btn-add-pair").addEventListener("click", () => {
  const local_path = document.getElementById("pair-local").value.trim();
  if (!local_path) {
    alert("ローカルフォルダを指定してください。");
    return;
  }
  draftPairs.push({
    name: document.getElementById("pair-name").value.trim() || "同期フォルダ",
    local_path,
    remote_folder_id: document.getElementById("pair-remote-id").value.trim() || "root",
    remote_folder_name: document.getElementById("pair-remote-name").value.trim() || "マイドライブ",
    mode: document.getElementById("pair-mode").value,
    conflict_policy: document.getElementById("pair-conflict").value,
    enabled: true,
    respect_gitignore: document.getElementById("pair-gitignore").checked,
  });
  document.getElementById("pair-name").value = "";
  document.getElementById("pair-local").value = "";
  renderDraftPairs();
});

document.getElementById("btn-login").addEventListener("click", async () => {
  const credPath = document.getElementById("cfg-credentials").value.trim();
  if (!credPath) {
    alert("先に credentials.json を選択してください。");
    return;
  }
  try {
    const res = await window.drignore.login(credPath);
    alert(`${res.account.email} にログインしました。`);
    await refreshStatus();
  } catch (e) {
    alert("ログイン失敗: " + e.message);
  }
});

document.getElementById("btn-logout").addEventListener("click", async () => {
  await window.drignore.logout();
  await refreshStatus();
});

document.getElementById("btn-save-prefs").addEventListener("click", async () => {
  const payload = {
    credentials_path: document.getElementById("cfg-credentials").value.trim(),
    sync_pairs: draftPairs,
    poll_interval_sec: parseInt(document.getElementById("cfg-poll").value, 10) || 20,
    max_concurrency: parseInt(document.getElementById("cfg-concurrency").value, 10) || 6,
    max_history_items: parseInt(document.getElementById("cfg-max-history").value, 10) || 100,
    sync_throttle_ms: Math.max(0, parseInt(document.getElementById("cfg-throttle-ms").value, 10) || 0),
    dry_run: document.getElementById("cfg-dryrun").checked,
    start_with_windows: document.getElementById("cfg-startup").checked,
    start_minimized: document.getElementById("cfg-minimized").checked,
    trash_on_delete: document.getElementById("cfg-trash").checked,
  };
  await window.drignore.saveConfig(payload);
  closePrefs();
  await refreshStatus();
});

document.getElementById("btn-quit-app").addEventListener("click", () => window.drignore.quitApp());

window.drignore.onStateChanged(refreshStatus);
refreshStatus();
