const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const DEFAULT_GLOBAL_RULES = `# グローバル除外ルール (.gitignore 構文 + 正規表現)
.git/
node_modules/
__pycache__/
.venv/
Thumbs.db
desktop.ini
*.tmp
# 正規表現の例: Office/CAD のチルダ始まり一時ファイル
/^(.*/)?~.*\\.(tmp|docx?|xlsx?)$/i
`;

function getAppDataDir() {
  const base =
    process.platform === "win32"
      ? process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming")
      : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  const dir = path.join(base, "drignore");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function newId() {
  return crypto.randomBytes(6).toString("hex");
}

function defaultConfig() {
  return {
    credentials_path: "",
    sync_pairs: [],
    global_ignore_rules: DEFAULT_GLOBAL_RULES,
    poll_interval_sec: 20,
    max_history_items: 100,
    max_concurrency: 6,
    sync_throttle_ms: 0,
    dry_run: false,
    start_with_windows: false,
    start_minimized: false,
    trash_on_delete: true,
  };
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function loadConfig(customPath) {
  const cfgPath = customPath || path.join(getAppDataDir(), "config.json");
  const base = defaultConfig();
  if (!fs.existsSync(cfgPath)) return base;
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const merged = { ...base, ...raw };
    merged.poll_interval_sec = clampInt(merged.poll_interval_sec, 5, 3600, 20);
    merged.max_history_items = clampInt(merged.max_history_items, 20, 2000, 100);
    merged.max_concurrency = clampInt(merged.max_concurrency, 1, 16, 6);
    merged.sync_throttle_ms = clampInt(merged.sync_throttle_ms, 0, 2000, 0);
    merged.sync_pairs = Array.isArray(merged.sync_pairs)
      ? merged.sync_pairs.map((p) => ({
          id: p.id || newId(),
          name: p.name || "同期フォルダ",
          local_path: p.local_path || "",
          remote_folder_id: p.remote_folder_id || "root",
          remote_folder_name: p.remote_folder_name || "マイドライブ",
          mode: p.mode || "two_way",
          conflict_policy: p.conflict_policy || "newest",
          enabled: p.enabled !== false,
          respect_gitignore: p.respect_gitignore !== false,
        }))
      : [];
    return merged;
  } catch {
    return base;
  }
}

function saveConfig(cfg, customPath) {
  const cfgPath = customPath || path.join(getAppDataDir(), "config.json");
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  const tmp = cfgPath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), "utf8");
  fs.renameSync(tmp, cfgPath);
}

module.exports = {
  DEFAULT_GLOBAL_RULES,
  getAppDataDir,
  newId,
  clampInt,
  defaultConfig,
  loadConfig,
  saveConfig,
};
