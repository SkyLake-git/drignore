const fs = require("fs");
const path = require("path");
const { getAppDataDir } = require("./config");

const REMOTE_CACHE_KEY = "__remote_cache__";

class StateStore {
  constructor(customPath, { batchSize = 50 } = {}) {
    this.path = customPath || path.join(getAppDataDir(), "state.json");
    this.data = {};
    this.batchSize = batchSize;
    this._dirtyCount = 0;
    this._load();
  }

  _load() {
    if (!fs.existsSync(this.path)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.path, "utf8"));
      if (parsed && typeof parsed === "object") {
        this.data = parsed;
      }
    } catch {
      this.data = {};
    }
  }

  flush() {
    if (this._dirtyCount === 0) return;
    fs.mkdirSync(path.dirname(this.path), { recursive: true });
    const tmp = this.path + ".tmp";
    // Compact JSON keeps memory & disk footprint ~50% smaller for large file trees
    fs.writeFileSync(tmp, JSON.stringify(this.data), "utf8");
    fs.renameSync(tmp, this.path);
    this._dirtyCount = 0;
  }

  getPair(pairId) {
    return { ...(this.data[pairId] || {}) };
  }

  upsert(record) {
    if (!this.data[record.pair_id]) {
      this.data[record.pair_id] = {};
    }
    this.data[record.pair_id][record.rel_path] = record;
    this._dirtyCount += 1;
    if (this._dirtyCount >= this.batchSize) {
      this.flush();
    }
  }

  delete(pairId, relPath) {
    if (this.data[pairId] && relPath in this.data[pairId]) {
      delete this.data[pairId][relPath];
      this._dirtyCount += 1;
      if (this._dirtyCount >= this.batchSize) {
        this.flush();
      }
    }
  }

  getRemoteCache(pairId) {
    const caches = this.data[REMOTE_CACHE_KEY];
    if (!caches || !caches[pairId]) return null;
    return caches[pairId];
  }

  setRemoteCache(pairId, cacheObj) {
    if (!this.data[REMOTE_CACHE_KEY]) {
      this.data[REMOTE_CACHE_KEY] = {};
    }
    this.data[REMOTE_CACHE_KEY][pairId] = cacheObj;
    this._dirtyCount += 1;
  }

  clearRemoteCache(pairId) {
    if (this.data[REMOTE_CACHE_KEY] && pairId in this.data[REMOTE_CACHE_KEY]) {
      delete this.data[REMOTE_CACHE_KEY][pairId];
      this._dirtyCount += 1;
    }
  }
}

module.exports = { StateStore };
