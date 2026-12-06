const path = require("path");
const { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, safeStorage, screen, shell } = require("electron");
const pkg = require("../../package.json");
const { loadConfig, saveConfig, newId, clampInt } = require("./config");
const { StateStore } = require("./state");
const { IgnoreEngine } = require("./ignore_engine");
const { GoogleDriveClient } = require("./drive_client");
const { SyncEngine } = require("./sync_engine");
const { checkForUpdates, downloadAndInstallWindowsUpdate } = require("./updater");

const ASSETS_DIR = path.join(__dirname, "..", "..", "assets");
const APP_VERSION = pkg.version || "0.7.1";

let mainWindow = null;
let tray = null;
let isQuitting = false;
let pollTimer = null;

let notifyTimer = null;
let lastTraySignature = "";

const state = {
  cfg: loadConfig(),
  store: new StateStore(),
  driveClient: null, // initialized in app.whenReady() with safeStorage DPAPI
  account: null,
  status: "unauthenticated",
  statusDetail: "環境設定から Google アカウントを連携してください",
  paused: false,
  syncing: false,
  transfers: new Map(),
  ignored: [],
  update: {
    checking: false,
    updating: false,
    status_text: "",
    info: null,
  },
};

const iconCache = {};
function assetIcon(filename) {
  if (!iconCache[filename]) {
    iconCache[filename] = nativeImage.createFromPath(path.join(ASSETS_DIR, filename));
  }
  return iconCache[filename];
}

function flushNotify() {
  notifyTimer = null;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("state-changed");
  }
  updateTrayAppearance();
}

function scheduleNotify(immediate = false) {
  if (immediate) {
    if (notifyTimer) {
      clearTimeout(notifyTimer);
      notifyTimer = null;
    }
    flushNotify();
    return;
  }
  if (!notifyTimer) {
    notifyTimer = setTimeout(flushNotify, 150);
  }
}

function updateTrayAppearance() {
  if (!tray) return;
  const hasUpd = Boolean(state.update.info && state.update.info.has_update);
  const sig = `${state.status}|${state.paused}|${state.statusDetail}|${hasUpd}`;
  if (sig === lastTraySignature) return;
  lastTraySignature = sig;

  const iconMap = {
    idle: "tray_idle.png",
    syncing: "tray_syncing.png",
    paused: "tray_paused.png",
    error: "tray_error.png",
    unauthenticated: "tray_paused.png",
  };
  tray.setImage(assetIcon(iconMap[state.status] || "tray_idle.png"));
  tray.setToolTip(`drignore v${APP_VERSION} — ${state.statusDetail}`);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "drignore を開く", click: () => showWindowNearTray() },
      { label: "今すぐ同期", click: () => runSyncPass() },
      { label: state.paused ? "同期を再開" : "同期を一時停止", click: () => togglePause() },
      { type: "separator" },
      {
        label: hasUpd ? `アップデートあり (${state.update.info.tag_name})` : "アップデートを確認",
        click: () => {
          showWindowNearTray();
          performUpdateCheck(false).catch(() => {});
        },
      },
      { label: "Google ドライブをブラウザで開く", click: () => shell.openExternal("https://drive.google.com") },
      { type: "separator" },
      {
        label: "終了",
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ])
  );
}

function trimIgnored() {
  const limit = clampInt(state.cfg.max_history_items, 20, 2000, 100);
  if (state.ignored.length > limit) state.ignored.length = limit;
}

function appendEvent(ev) {
  if (ev.kind === "ignored" || ev.kind === "error") {
    const limit = clampInt(state.cfg.max_history_items, 20, 2000, 100);
    state.ignored.unshift(ev);
    if (state.ignored.length > limit) state.ignored.length = limit;
    scheduleNotify(false);
  }
}

function showWindowNearTray() {
  if (!mainWindow) return;
  const { workArea } = screen.getPrimaryDisplay();
  const [w, h] = mainWindow.getSize();
  const x = Math.max(workArea.x, workArea.x + workArea.width - w - 14);
  const y = Math.max(workArea.y, workArea.y + workArea.height - h - 14);
  mainWindow.setPosition(x, y);
  mainWindow.show();
  mainWindow.focus();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 490,
    height: 660,
    minWidth: 440,
    minHeight: 540,
    show: false,
    autoHideMenuBar: true,
    icon: assetIcon("icon.png"),
    title: `drignore v${APP_VERSION} — Google ドライブ フィルタ同期`,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, "..", "renderer", "index.html"));

  mainWindow.on("close", (e) => {
    if (!isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
}

function togglePause() {
  state.paused = !state.paused;
  if (state.paused) {
    state.status = "paused";
    state.statusDetail = "同期は一時停止中です";
  } else {
    state.status = "idle";
    state.statusDetail = "同期を再開しました";
  }
  scheduleNotify(true);
  if (!state.paused) runSyncPass();
}

function schedulePolling() {
  if (pollTimer) clearInterval(pollTimer);
  const ms = clampInt(state.cfg.poll_interval_sec, 5, 3600, 20) * 1000;
  pollTimer = setInterval(() => runSyncPass(), ms);
}

async function performUpdateCheck(silent = false) {
  if (state.update.checking || state.update.updating) return state.update.info;
  state.update.checking = true;
  if (!silent) {
    state.update.status_text = "最新リリースを確認中...";
    scheduleNotify(true);
  }
  try {
    const info = await checkForUpdates(APP_VERSION);
    state.update.info = info;
    state.update.status_text = info.has_update
      ? `新バージョン ${info.tag_name} が利用可能です`
      : `最新バージョンです (v${APP_VERSION})`;
    return info;
  } catch (err) {
    if (!silent) {
      state.update.status_text = `確認失敗: ${err.message}`;
    }
    throw err;
  } finally {
    state.update.checking = false;
    scheduleNotify(true);
  }
}

async function performInstallUpdate() {
  if (state.update.updating) return { ok: false, error: "すでに更新を実行中です" };
  let info = state.update.info;
  if (!info || !info.asset_url) {
    info = await performUpdateCheck(false);
  }
  if (!info || !info.has_update) {
    return { ok: false, up_to_date: true, message: `最新バージョンです (v${APP_VERSION})` };
  }

  state.update.updating = true;
  state.paused = true;
  state.update.status_text = "アップデートをダウンロード中...";
  state.statusDetail = `アップデート ${info.tag_name} をダウンロード中...`;
  scheduleNotify(true);

  try {
    await downloadAndInstallWindowsUpdate({
      assetUrl: info.asset_url,
      currentVersion: APP_VERSION,
      execPath: process.execPath,
      onProgress: (msg) => {
        state.update.status_text = msg;
        state.statusDetail = msg;
        scheduleNotify(false);
      },
    });
    state.store.flush();
    state.update.status_text = "再起動して更新を適用します...";
    scheduleNotify(true);
    setTimeout(() => {
      isQuitting = true;
      if (pollTimer) clearInterval(pollTimer);
      if (tray) tray.destroy();
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
      app.exit(0);
    }, 250);
    return { ok: true };
  } catch (err) {
    state.update.updating = false;
    state.paused = false;
    state.update.status_text = `更新失敗: ${err.message}`;
    scheduleNotify(true);
    throw err;
  }
}

async function runSyncPass() {
  if (state.paused || state.syncing || state.update.updating) return;
  if (!state.driveClient || !state.driveClient.isAuthenticated()) {
    state.status = "unauthenticated";
    state.statusDetail = "環境設定から Google アカウントを連携してください";
    scheduleNotify(true);
    return;
  }
  const enabledPairs = (state.cfg.sync_pairs || []).filter((p) => p.enabled && p.local_path);
  if (enabledPairs.length === 0) {
    state.status = "idle";
    state.statusDetail = "同期フォルダが未設定です（環境設定から追加）";
    scheduleNotify(true);
    return;
  }

  state.syncing = true;
  state.status = "syncing";
  state.statusDetail = "変更を確認・同期しています...";
  scheduleNotify(true);

  const engine = new SyncEngine({
    backend: state.driveClient,
    store: state.store,
    globalRules: state.cfg.global_ignore_rules,
    dryRun: state.cfg.dry_run,
    trashOnDelete: state.cfg.trash_on_delete,
    maxConcurrency: state.cfg.max_concurrency,
    throttleMs: state.cfg.sync_throttle_ms,
    maxSummaryEvents: state.cfg.max_history_items,
    onEvent: appendEvent,
    onProgress: (msg) => {
      state.statusDetail = msg;
      scheduleNotify(false);
    },
    onTransferStart: (info) => {
      state.transfers.set(info.id, info);
      scheduleNotify(false);
    },
    onTransferProgress: (id, transferred, total) => {
      const cur = state.transfers.get(id);
      if (!cur) return;
      cur.transferred = transferred;
      cur.total = total || cur.total;
      cur.percent = cur.total > 0 ? Math.min(100, Math.round((transferred / cur.total) * 100)) : 0;
      scheduleNotify(false);
    },
    onTransferEnd: (id) => {
      state.transfers.delete(id);
      scheduleNotify(false);
    },
  });

  const total = {
    uploaded: 0,
    downloaded: 0,
    renamed: 0,
    deleted_remote: 0,
    deleted_local: 0,
    ignored: 0,
    errors: 0,
  };
  for (const pair of enabledPairs) {
    const res = await engine.syncPair(pair);
    total.uploaded += res.uploaded;
    total.downloaded += res.downloaded;
    total.renamed += (res.renamed_local || 0) + (res.renamed_remote || 0);
    total.deleted_remote += res.deleted_remote;
    total.deleted_local += res.deleted_local;
    total.ignored += res.ignored;
    total.errors += res.errors;
  }

  state.transfers.clear();
  const now = new Date().toTimeString().slice(0, 8);
  state.syncing = false;
  if (total.errors > 0) {
    state.status = "error";
    state.statusDetail = `${now} 完了（エラー ${total.errors}件 / 除外 ${total.ignored}件）`;
  } else {
    const changed = total.uploaded + total.downloaded + total.renamed + total.deleted_remote + total.deleted_local;
    state.status = "idle";
    if (changed > 0) {
      const renPart = total.renamed > 0 ? ` 改名${total.renamed}` : "";
      state.statusDetail = `${now} 同期完了（↑${total.uploaded} ↓${total.downloaded}${renPart} 除外${total.ignored}）`;
    } else {
      state.statusDetail = `${now} 確認済み（変更なし / 除外 ${total.ignored}件）`;
    }
  }
  scheduleNotify(true);
}

function registerIPC() {
  ipcMain.handle("get-status", () => ({
    app_version: APP_VERSION,
    status: state.status,
    status_detail: state.statusDetail,
    paused: state.paused,
    authenticated: Boolean(state.driveClient && state.driveClient.isAuthenticated()),
    account: state.account,
    config: state.cfg,
    transfers: Array.from(state.transfers.values()),
    ignored: state.ignored,
    update: state.update,
  }));

  ipcMain.handle("trigger-sync", () => {
    runSyncPass();
    return { ok: true };
  });

  ipcMain.handle("toggle-pause", () => {
    togglePause();
    return { paused: state.paused };
  });

  ipcMain.handle("save-rules", (_e, rules) => {
    state.cfg.global_ignore_rules = String(rules || "");
    saveConfig(state.cfg);
    runSyncPass();
    return { ok: true };
  });

  ipcMain.handle("test-rules", (_e, { rules, path: samplePath, is_dir }) => {
    const eng = IgnoreEngine.fromText(rules || "", "グローバル設定");
    const match = samplePath ? eng.evaluate(samplePath, Boolean(is_dir)) : null;
    return { rule_count: eng.rules.length, errors: eng.errors, match };
  });

  ipcMain.handle("save-config", (_e, incoming) => {
    const next = {
      ...state.cfg,
      ...incoming,
      global_ignore_rules: state.cfg.global_ignore_rules,
      poll_interval_sec: clampInt(incoming.poll_interval_sec, 5, 3600, 20),
      max_history_items: clampInt(incoming.max_history_items, 20, 2000, 100),
      max_concurrency: clampInt(incoming.max_concurrency, 1, 16, 6),
      sync_throttle_ms: clampInt(incoming.sync_throttle_ms, 0, 2000, 0),
      sync_pairs: (incoming.sync_pairs || []).map((p) => ({
        ...p,
        id: p.id || newId(),
        remote_folder_id: p.remote_folder_id || "root",
      })),
    };
    state.cfg = next;
    trimIgnored();
    saveConfig(next);
    if (process.platform === "win32") {
      app.setLoginItemSettings({
        openAtLogin: Boolean(next.start_with_windows),
        args: ["--minimized"],
      });
    }
    schedulePolling();
    scheduleNotify(true);
    runSyncPass();
    return { ok: true };
  });

  ipcMain.handle("auth-login", async (_e, credPath) => {
    const target = credPath || state.cfg.credentials_path;
    const info = await state.driveClient.authenticate(target, (url) => shell.openExternal(url));
    state.cfg.credentials_path = target;
    saveConfig(state.cfg);
    state.account = info;
    state.status = "idle";
    state.statusDetail = `${info.email} に接続しました`;
    scheduleNotify(true);
    runSyncPass();
    return { account: info };
  });

  ipcMain.handle("auth-logout", async () => {
    await state.driveClient.signOut();
    state.account = null;
    state.status = "unauthenticated";
    state.statusDetail = "ログアウトしました";
    scheduleNotify(true);
    return { ok: true };
  });

  ipcMain.handle("list-drive-folders", async () => {
    const child = await state.driveClient.listChildFolders("root");
    return { folders: [{ id: "root", name: "マイドライブ（ルート）" }, ...child] };
  });

  ipcMain.handle("pick-folder", async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "同期するローカルフォルダを選択",
      properties: ["openDirectory"],
    });
    return { path: res.canceled ? "" : res.filePaths[0] };
  });

  ipcMain.handle("pick-credentials", async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "credentials.json を選択",
      filters: [{ name: "JSON Files", extensions: ["json"] }],
      properties: ["openFile"],
    });
    return { path: res.canceled ? "" : res.filePaths[0] };
  });

  ipcMain.handle("open-drive-web", () => {
    shell.openExternal("https://drive.google.com");
    return { ok: true };
  });

  ipcMain.handle("clear-events", () => {
    state.ignored = [];
    scheduleNotify(true);
    return { ok: true };
  });

  ipcMain.handle("reset-remote-cache", () => {
    for (const pair of state.cfg.sync_pairs || []) {
      state.store.clearRemoteCache(pair.id);
    }
    state.store.flush();
    runSyncPass();
    return { ok: true };
  });

  ipcMain.handle("check-update", async () => {
    try {
      const info = await performUpdateCheck(false);
      return { ok: true, info };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle("install-update", async () => {
    try {
      return await performInstallUpdate();
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle("quit-app", () => {
    isQuitting = true;
    app.quit();
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => showWindowNearTray());

  app.whenReady().then(async () => {
    const cryptoOpts = safeStorage.isEncryptionAvailable()
      ? {
          encryptString: (s) => safeStorage.encryptString(s),
          decryptString: (b) => safeStorage.decryptString(b),
        }
      : {};
    state.driveClient = new GoogleDriveClient(null, cryptoOpts);

    registerIPC();
    createWindow();

    tray = new Tray(assetIcon("tray_paused.png"));
    tray.on("click", () => {
      if (mainWindow.isVisible()) mainWindow.hide();
      else showWindowNearTray();
    });
    updateTrayAppearance();

    const startMinimized = process.argv.includes("--minimized") || state.cfg.start_minimized;
    if (!startMinimized) showWindowNearTray();

    if (await state.driveClient.tryLoadExistingToken()) {
      try {
        state.account = await state.driveClient.getAccountInfo();
        state.status = "idle";
        state.statusDetail = "接続済み — 同期待機中";
        scheduleNotify(true);
        runSyncPass();
      } catch {
        // wait for manual login
      }
    }
    schedulePolling();

    setTimeout(() => {
      performUpdateCheck(true).catch(() => {});
    }, 5000);
  });
}
