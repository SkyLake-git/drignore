const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { IgnoreEngine, normalizeRelPath } = require("./ignore_engine");
const { FOLDER_MIME, GOOGLE_APPS_MIME_PREFIX } = require("./drive_client");

const LARGE_FILE_BYTES = 32 * 1024 * 1024; // 32 MB

class Semaphore {
  constructor(max) {
    this.max = Math.max(1, max);
    this.current = 0;
    this.queue = [];
  }
  async acquire() {
    if (this.current < this.max) {
      this.current += 1;
      return;
    }
    await new Promise((resolve) => this.queue.push(resolve));
    this.current += 1;
  }
  release() {
    this.current -= 1;
    const next = this.queue.shift();
    if (next) next();
  }
  async run(fn) {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

function computeMD5Async(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("md5");
    const stream = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

function sleep(ms) {
  if (!ms || ms <= 0) return yieldToEventLoop();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nowHMS() {
  const d = new Date();
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

function isDrignorePath(relPath) {
  const norm = normalizeRelPath(relPath);
  return norm === ".drignore" || norm.endsWith("/.drignore");
}

function buildTreeFromNodes(rootFolderId, nodes) {
  const byParent = new Map();
  for (const node of Object.values(nodes)) {
    if (!node || !node.parent_id) continue;
    let list = byParent.get(node.parent_id);
    if (!list) {
      list = [];
      byParent.set(node.parent_id, list);
    }
    list.push(node);
  }

  const items = {};
  const stack = [{ id: rootFolderId, prefix: "" }];
  const visited = new Set([rootFolderId]);

  while (stack.length > 0) {
    const { id, prefix } = stack.pop();
    const children = byParent.get(id);
    if (!children) continue;
    for (const child of children) {
      const rel = prefix ? `${prefix}/${child.name}` : child.name;
      const isDir = child.mime_type === FOLDER_MIME;
      items[rel] = {
        file_id: child.id,
        name: child.name,
        rel_path: rel,
        parent_id: child.parent_id,
        mime_type: child.mime_type,
        is_dir: isDir,
        md5_checksum: child.md5_checksum || "",
        modified_time: child.modified_time || "",
        size: Number(child.size || 0),
      };
      if (isDir && !visited.has(child.id)) {
        visited.add(child.id);
        stack.push({ id: child.id, prefix: rel });
      }
    }
  }
  return items;
}

class SyncEngine {
  constructor({
    backend,
    store,
    globalRules = "",
    dryRun = false,
    trashOnDelete = true,
    maxConcurrency = 6,
    maxLargeTransfers = 2,
    largeFileThreshold = LARGE_FILE_BYTES,
    throttleMs = 0,
    maxSummaryEvents = 100,
    onEvent = null,
    onProgress = null,
    onTransferStart = null,
    onTransferProgress = null,
    onTransferEnd = null,
  }) {
    this.backend = backend;
    this.store = store;
    this.globalRules = globalRules;
    this.dryRun = dryRun;
    this.trashOnDelete = trashOnDelete;
    this.maxConcurrency = Math.max(1, Math.min(16, Number(maxConcurrency) || 6));
    this.largeTransferSem = new Semaphore(Math.min(this.maxConcurrency, Math.max(1, Number(maxLargeTransfers) || 2)));
    this.largeFileThreshold = largeFileThreshold;
    this.throttleMs = Math.max(0, Number(throttleMs) || 0);
    this.maxSummaryEvents = Math.max(10, Number(maxSummaryEvents) || 100);
    this.onEvent = onEvent;
    this.onProgress = onProgress;
    this.onTransferStart = onTransferStart;
    this.onTransferProgress = onTransferProgress;
    this.onTransferEnd = onTransferEnd;
    this._transferSeq = 0;
  }

  _nextTransferId(pairId) {
    this._transferSeq += 1;
    return `${pairId}_${Date.now()}_${this._transferSeq}`;
  }

  _emit(summary, pair, kind, relPath, detail) {
    const ev = {
      timestamp: nowHMS(),
      pair_name: pair.name,
      kind,
      rel_path: relPath,
      detail,
      dry_run: this.dryRun,
    };
    if (summary.events.length < this.maxSummaryEvents) {
      summary.events.push(ev);
    }
    if (this.onEvent) this.onEvent(ev);
  }

  async _getLocalMD5(localPath, prev) {
    const st = await fs.promises.stat(localPath);
    if (
      prev &&
      prev.local_md5 &&
      prev.local_size === st.size &&
      Math.abs((prev.local_mtime || 0) - st.mtimeMs) < 1
    ) {
      return { md5: prev.local_md5, stat: st };
    }
    const md5 = await computeMD5Async(localPath);
    return { md5, stat: st };
  }

  async _scanLocal(root, ig, pair, summary) {
    const found = {};
    let visited = 0;

    const walk = async (dir) => {
      let entries;
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        visited += 1;
        if (visited % 40 === 0) {
          if (this.onProgress) this.onProgress(`${pair.name}: ローカルスキャン中 (${visited}件)`);
          await yieldToEventLoop();
        }
        const full = path.join(dir, entry.name);
        const rel = normalizeRelPath(path.relative(root, full));
        if (entry.isDirectory()) {
          const res = ig.evaluate(rel, true);
          if (res.ignored) {
            summary.ignored++;
            this._emit(summary, pair, "ignored", rel + "/", res.summary);
            continue;
          }
          await walk(full);
        } else {
          if (entry.name.endsWith(".drignore_part")) continue;
          const res = ig.evaluate(rel, false);
          if (res.ignored) {
            summary.ignored++;
            this._emit(summary, pair, "ignored", rel, res.summary);
            continue;
          }
          found[rel] = full;
        }
      }
    };
    await walk(root);
    return found;
  }

  async _ensureRemoteParent(relPath, rootFolderId, folderCache, folderPromises, remoteNodes) {
    const parts = relPath.split("/");
    if (parts.length <= 1) return rootFolderId;
    let curId = rootFolderId;
    let curRel = "";
    for (const part of parts.slice(0, -1)) {
      curRel = curRel ? `${curRel}/${part}` : part;
      if (folderCache[curRel]) {
        curId = folderCache[curRel];
        continue;
      }
      if (!folderPromises.has(curRel)) {
        const parentForThis = curId;
        const relForThis = curRel;
        const p = this.backend.ensureFolder(parentForThis, part).then((item) => {
          folderCache[relForThis] = item.file_id;
          if (remoteNodes) {
            remoteNodes[item.file_id] = {
              id: item.file_id,
              name: item.name,
              parent_id: parentForThis,
              mime_type: FOLDER_MIME,
              md5_checksum: "",
              modified_time: item.modified_time || "",
              size: 0,
            };
          }
          return item.file_id;
        });
        folderPromises.set(curRel, p);
      }
      curId = await folderPromises.get(curRel);
    }
    return curId;
  }

  async _loadRemoteTree(pair, ig, forceFull = false) {
    const rootId = pair.remote_folder_id || "root";
    const supportsChanges =
      typeof this.backend.getStartPageToken === "function" &&
      typeof this.backend.listChanges === "function";

    const cached = !forceFull && supportsChanges ? this.store.getRemoteCache(pair.id) : null;

    if (supportsChanges && cached && cached.root_folder_id === rootId && cached.page_token && cached.nodes) {
      if (this.onProgress) this.onProgress(`${pair.name}: Drive 差分を確認中...`);
      try {
        const { changes, newStartPageToken } = await this.backend.listChanges(cached.page_token);
        const nodes = { ...cached.nodes };
        for (const ch of changes) {
          if (ch.removed || !ch.file || ch.file.trashed) {
            delete nodes[ch.fileId];
            continue;
          }
          const f = ch.file;
          const mime = f.mimeType || "";
          if (mime.startsWith(GOOGLE_APPS_MIME_PREFIX) && mime !== FOLDER_MIME) continue;
          nodes[f.id] = {
            id: f.id,
            name: f.name,
            parent_id: (f.parents && f.parents[0]) || "",
            mime_type: mime,
            md5_checksum: f.md5Checksum || "",
            modified_time: f.modifiedTime || "",
            size: Number(f.size || 0),
          };
        }
        const items = buildTreeFromNodes(rootId, nodes);
        return { items, nodes, pageToken: newStartPageToken, usedDelta: true };
      } catch {
        // Fallback to full parallel scan
      }
    }

    if (this.onProgress) this.onProgress(`${pair.name}: Drive 一覧を並列取得中...`);
    let startToken = "";
    if (supportsChanges) {
      startToken = await this.backend.getStartPageToken();
    }
    const raw = await this.backend.listTree(rootId, {
      concurrency: Math.max(6, this.maxConcurrency),
      ignoreEngine: ig,
      onProgress: this.onProgress,
    });
    const items = raw && raw.items ? raw.items : raw;
    const nodes = raw && raw.nodes ? raw.nodes : null;
    return { items, nodes, pageToken: startToken, usedDelta: false };
  }

  async _syncRemoteDrignoreFirst(pair, remoteTree, prevState, summary) {
    if (pair.mode === "upload_only") return false;

    const drignoreEntries = Object.entries(remoteTree)
      .filter(([rel, item]) => !item.is_dir && isDrignorePath(rel))
      .sort(([a], [b]) => a.localeCompare(b));

    if (drignoreEntries.length === 0) return false;

    let updatedAny = false;
    for (const [rel, remoteItem] of drignoreEntries) {
      const dest = path.join(pair.local_path, ...rel.split("/"));
      const localExists = fs.existsSync(dest);
      const prev = prevState[rel];

      let shouldDownload = false;
      if (pair.mode === "download_only") {
        if (!localExists) {
          shouldDownload = true;
        } else {
          const { md5: lmd5 } = await this._getLocalMD5(dest, prev);
          if (remoteItem.md5_checksum && remoteItem.md5_checksum !== lmd5) {
            shouldDownload = true;
          }
        }
      } else {
        if (!localExists) {
          if (!prev || remoteItem.md5_checksum !== prev.remote_md5) {
            shouldDownload = true;
          }
        } else {
          const { md5: lmd5, stat: st } = await this._getLocalMD5(dest, prev);
          if (remoteItem.md5_checksum && remoteItem.md5_checksum !== lmd5) {
            const localChanged = !prev || lmd5 !== prev.local_md5;
            const remoteChanged = !prev || remoteItem.md5_checksum !== prev.remote_md5;
            if (remoteChanged && !localChanged) {
              shouldDownload = true;
            } else if (remoteChanged && localChanged) {
              const policy = pair.conflict_policy || "newest";
              if (policy === "remote") {
                shouldDownload = true;
              } else if (policy === "newest") {
                const remoteMs = Date.parse(remoteItem.modified_time || "") || 0;
                if (remoteMs > st.mtimeMs) shouldDownload = true;
              }
            }
          }
        }
      }

      if (shouldDownload) {
        if (this.onProgress) this.onProgress(`${pair.name}: ${rel} の変更を先行取得中...`);
        await this._doDownload(pair, rel, remoteItem, summary, ".drignore の変更を先行ダウンロード（ルール再適用）");
        updatedAny = true;
      }
    }

    if (updatedAny) {
      this.store.flush();
    }
    return updatedAny;
  }

  /**
   * Zero-transfer rename/move reconciliation for both Drive-side and Local-side renames.
   * Returns a Set of relPaths already handled so the transfer pool skips them.
   */
  async _reconcileRenames(pair, localFiles, remoteFiles, prevState, folderCache, folderPromises, remoteNodes, summary) {
    const handled = new Set();

    // 1. Drive-side rename / move: match by immutable Drive `file_id` (0 bytes downloaded!)
    if (pair.mode !== "upload_only") {
      const remoteById = new Map();
      for (const [newRel, item] of Object.entries(remoteFiles)) {
        if (!prevState[newRel] && !localFiles[newRel]) {
          remoteById.set(item.file_id, { rel: newRel, item });
        }
      }

      for (const [oldRel, prev] of Object.entries(prevState)) {
        if (handled.has(oldRel) || remoteFiles[oldRel] || !localFiles[oldRel]) continue;
        const match = remoteById.get(prev.drive_file_id);
        if (!match || handled.has(match.rel)) continue;

        const { md5: lmd5 } = await this._getLocalMD5(localFiles[oldRel], prev);
        if (lmd5 !== prev.local_md5) continue; // local content also changed -> let normal sync handle

        const newRel = match.rel;
        const remoteItem = match.item;
        summary.renamed_local++;
        this._emit(summary, pair, "rename_local", `${oldRel} → ${newRel}`, "Drive側リネームをローカルへ反映（再DLなし）");
        handled.add(oldRel);
        handled.add(newRel);

        if (!this.dryRun) {
          const oldFull = localFiles[oldRel];
          const newFull = path.join(pair.local_path, ...newRel.split("/"));
          await fs.promises.mkdir(path.dirname(newFull), { recursive: true });
          await fs.promises.rename(oldFull, newFull);
          const st = await fs.promises.stat(newFull);
          this.store.delete(pair.id, oldRel);
          this.store.upsert({
            pair_id: pair.id,
            rel_path: newRel,
            drive_file_id: remoteItem.file_id,
            local_mtime: st.mtimeMs,
            local_size: st.size,
            local_md5: lmd5,
            remote_md5: remoteItem.md5_checksum || lmd5,
            remote_modified_time: remoteItem.modified_time || "",
          });
          localFiles[newRel] = newFull;
          delete localFiles[oldRel];
          delete prevState[oldRel];
          prevState[newRel] = this.store.getPair(pair.id)[newRel];
        }
      }
    }

    // 2. Local-side rename / move: match missing local file to new local file by size + MD5 (0 bytes uploaded!)
    if (pair.mode !== "download_only" && typeof this.backend.moveOrRenameFile === "function") {
      // Index missing local files that still exist unchanged on Drive
      const missingBySize = new Map();
      for (const [oldRel, prev] of Object.entries(prevState)) {
        if (handled.has(oldRel) || localFiles[oldRel] || !remoteFiles[oldRel]) continue;
        if (!prev.local_md5) continue;
        if (remoteFiles[oldRel].md5_checksum && remoteFiles[oldRel].md5_checksum !== prev.remote_md5) continue;
        let list = missingBySize.get(prev.local_size);
        if (!list) {
          list = [];
          missingBySize.set(prev.local_size, list);
        }
        list.push({ oldRel, prev, remoteItem: remoteFiles[oldRel] });
      }

      if (missingBySize.size > 0) {
        for (const [newRel, newFull] of Object.entries(localFiles)) {
          if (handled.has(newRel) || prevState[newRel] || remoteFiles[newRel]) continue;
          const st = await fs.promises.stat(newFull);
          const candidates = missingBySize.get(st.size);
          if (!candidates || candidates.length === 0) continue;

          const newMd5 = await computeMD5Async(newFull);
          const idx = candidates.findIndex((c) => !handled.has(c.oldRel) && c.prev.local_md5 === newMd5);
          if (idx < 0) continue;

          const { oldRel, remoteItem } = candidates.splice(idx, 1)[0];
          summary.renamed_remote++;
          this._emit(summary, pair, "rename_remote", `${oldRel} → ${newRel}`, "ローカルリネームをDrive側へ反映（再ULなし）");
          handled.add(oldRel);
          handled.add(newRel);

          if (!this.dryRun) {
            const newParentId = await this._ensureRemoteParent(
              newRel,
              pair.remote_folder_id || "root",
              folderCache,
              folderPromises,
              remoteNodes
            );
            const moved = await this.backend.moveOrRenameFile(
              remoteItem.file_id,
              remoteItem.parent_id,
              newParentId,
              path.basename(newFull)
            );
            if (remoteNodes) {
              remoteNodes[moved.file_id] = {
                id: moved.file_id,
                name: moved.name,
                parent_id: moved.parent_id,
                mime_type: moved.mime_type || remoteItem.mime_type,
                md5_checksum: moved.md5_checksum || newMd5,
                modified_time: moved.modified_time || remoteItem.modified_time,
                size: moved.size || st.size,
              };
            }
            this.store.delete(pair.id, oldRel);
            this.store.upsert({
              pair_id: pair.id,
              rel_path: newRel,
              drive_file_id: moved.file_id,
              local_mtime: st.mtimeMs,
              local_size: st.size,
              local_md5: newMd5,
              remote_md5: moved.md5_checksum || newMd5,
              remote_modified_time: moved.modified_time || "",
            });
            remoteFiles[newRel] = { ...moved, rel_path: newRel };
            delete remoteFiles[oldRel];
            delete prevState[oldRel];
            prevState[newRel] = this.store.getPair(pair.id)[newRel];
          }
        }
      }
    }

    return handled;
  }

  async syncPair(pair) {
    const summary = {
      uploaded: 0,
      downloaded: 0,
      renamed_local: 0,
      renamed_remote: 0,
      deleted_remote: 0,
      deleted_local: 0,
      ignored: 0,
      conflicts: 0,
      errors: 0,
      events: [],
      used_delta: false,
      drignore_updated: false,
    };

    if (!pair.local_path || !fs.existsSync(pair.local_path)) {
      summary.errors++;
      this._emit(summary, pair, "error", pair.local_path || "(未設定)", "ローカルフォルダが存在しません");
      return summary;
    }

    let ig = IgnoreEngine.loadForRoot(pair.local_path, this.globalRules, pair.respect_gitignore !== false);
    for (const err of ig.errors) {
      summary.errors++;
      this._emit(summary, pair, "error", err.source, `行 ${err.line_number}: ${err.message}`);
    }

    let localFiles;
    let remoteResult;
    try {
      [localFiles, remoteResult] = await Promise.all([
        this._scanLocal(pair.local_path, ig, pair, summary),
        this._loadRemoteTree(pair, ig),
      ]);
    } catch (err) {
      summary.errors++;
      this._emit(summary, pair, "error", pair.remote_folder_name || "Drive", err.message);
      return summary;
    }

    let prevState = this.store.getPair(pair.id);

    const drignoreChanged = await this._syncRemoteDrignoreFirst(pair, remoteResult.items, prevState, summary);
    if (drignoreChanged) {
      summary.drignore_updated = true;
      if (!this.dryRun) {
        ig = IgnoreEngine.loadForRoot(pair.local_path, this.globalRules, pair.respect_gitignore !== false);
        for (const err of ig.errors) {
          summary.errors++;
          this._emit(summary, pair, "error", err.source, `行 ${err.line_number}: ${err.message}`);
        }
        localFiles = await this._scanLocal(pair.local_path, ig, pair, summary);
        if (!remoteResult.usedDelta) {
          remoteResult = await this._loadRemoteTree(pair, ig, true);
        }
        prevState = this.store.getPair(pair.id);
      }
    }

    summary.used_delta = remoteResult.usedDelta;
    const remoteTree = remoteResult.items;
    const remoteNodes = remoteResult.nodes;

    const folderCache = { "": pair.remote_folder_id || "root" };
    const folderPromises = new Map();
    const remoteFiles = {};
    let remoteScanned = 0;
    for (const [rel, item] of Object.entries(remoteTree)) {
      remoteScanned += 1;
      if (remoteScanned % 100 === 0) await yieldToEventLoop();
      if (item.is_dir) {
        folderCache[rel] = item.file_id;
        continue;
      }
      const res = ig.evaluate(rel, false);
      if (res.ignored) {
        summary.ignored++;
        this._emit(summary, pair, "ignored", rel, `リモート除外 — ${res.summary}`);
        continue;
      }
      remoteFiles[rel] = item;
    }

    // Zero-transfer rename/move pass before parallel upload/download
    const handledByRename = await this._reconcileRenames(
      pair,
      localFiles,
      remoteFiles,
      prevState,
      folderCache,
      folderPromises,
      remoteNodes,
      summary
    );

    const allPaths = [...new Set([...Object.keys(localFiles), ...Object.keys(remoteFiles), ...Object.keys(prevState)])]
      .filter((rel) => !handledByRename.has(rel))
      .sort();
    const totalCount = allPaths.length;

    let cursor = 0;
    let completed = 0;

    const worker = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= totalCount) break;
        const rel = allPaths[idx];
        try {
          const didRemoteIO = await this._reconcile(
            pair,
            rel,
            localFiles[rel],
            remoteFiles[rel],
            prevState[rel],
            folderCache,
            folderPromises,
            remoteNodes,
            summary
          );
          if (didRemoteIO && this.throttleMs > 0) {
            await sleep(this.throttleMs);
          }
        } catch (err) {
          summary.errors++;
          this._emit(summary, pair, "error", rel, err.message);
        }
        completed += 1;
        if (completed % 10 === 0 || completed === totalCount) {
          if (this.onProgress) {
            this.onProgress(`${pair.name}: 同期中 (${completed}/${totalCount}・並列${this.maxConcurrency})`);
          }
        }
      }
    };

    try {
      const workerCount = Math.min(this.maxConcurrency, Math.max(1, totalCount));
      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      if (!this.dryRun && remoteNodes && remoteResult.pageToken) {
        this.store.setRemoteCache(pair.id, {
          root_folder_id: pair.remote_folder_id || "root",
          page_token: remoteResult.pageToken,
          nodes: remoteNodes,
        });
      }
    } finally {
      this.store.flush();
    }
    return summary;
  }

  async _doUpload(pair, rel, localPath, existingRemote, folderCache, folderPromises, remoteNodes, summary, reason) {
    summary.uploaded++;
    this._emit(summary, pair, "upload", rel, reason);
    if (this.dryRun) return false;

    const stBefore = await fs.promises.stat(localPath);
    const runUpload = async () => {
      const transferId = this._nextTransferId(pair.id);
      if (this.onTransferStart) {
        this.onTransferStart({
          id: transferId,
          kind: "upload",
          rel_path: rel,
          pair_name: pair.name,
          transferred: 0,
          total: stBefore.size,
          percent: 0,
        });
      }
      try {
        const parentId = await this._ensureRemoteParent(
          rel,
          pair.remote_folder_id || "root",
          folderCache,
          folderPromises,
          remoteNodes
        );
        const uploaded = await this.backend.uploadFile(
          localPath,
          parentId,
          path.basename(localPath),
          existingRemote?.file_id || null,
          (transferred, total) => {
            if (this.onTransferProgress) this.onTransferProgress(transferId, transferred, total);
          }
        );
        const st = await fs.promises.stat(localPath);
        const lmd5 = uploaded.local_md5 || (await computeMD5Async(localPath));
        if (remoteNodes) {
          remoteNodes[uploaded.file_id] = {
            id: uploaded.file_id,
            name: uploaded.name,
            parent_id: parentId,
            mime_type: uploaded.mime_type || "application/octet-stream",
            md5_checksum: uploaded.md5_checksum || lmd5,
            modified_time: uploaded.modified_time || "",
            size: uploaded.size || st.size,
          };
        }
        this.store.upsert({
          pair_id: pair.id,
          rel_path: rel,
          drive_file_id: uploaded.file_id,
          local_mtime: st.mtimeMs,
          local_size: st.size,
          local_md5: lmd5,
          remote_md5: uploaded.md5_checksum || lmd5,
          remote_modified_time: uploaded.modified_time || "",
        });
      } finally {
        if (this.onTransferEnd) this.onTransferEnd(transferId);
      }
    };

    if (stBefore.size >= this.largeFileThreshold) {
      await this.largeTransferSem.run(runUpload);
    } else {
      await runUpload();
    }
    return true;
  }

  async _doDownload(pair, rel, remoteItem, summary, reason) {
    summary.downloaded++;
    this._emit(summary, pair, "download", rel, reason);
    if (this.dryRun) return false;

    const runDownload = async () => {
      const transferId = this._nextTransferId(pair.id);
      if (this.onTransferStart) {
        this.onTransferStart({
          id: transferId,
          kind: "download",
          rel_path: rel,
          pair_name: pair.name,
          transferred: 0,
          total: remoteItem.size || 0,
          percent: 0,
        });
      }
      try {
        const dest = path.join(pair.local_path, ...rel.split("/"));
        const dl = await this.backend.downloadFile(
          remoteItem.file_id,
          dest,
          remoteItem.size || 0,
          (transferred, total) => {
            if (this.onTransferProgress) this.onTransferProgress(transferId, transferred, total);
          }
        );
        const st = await fs.promises.stat(dest);
        const lmd5 = (dl && dl.local_md5) || (await computeMD5Async(dest));
        this.store.upsert({
          pair_id: pair.id,
          rel_path: rel,
          drive_file_id: remoteItem.file_id,
          local_mtime: st.mtimeMs,
          local_size: st.size,
          local_md5: lmd5,
          remote_md5: remoteItem.md5_checksum || lmd5,
          remote_modified_time: remoteItem.modified_time || "",
        });
      } finally {
        if (this.onTransferEnd) this.onTransferEnd(transferId);
      }
    };

    if ((remoteItem.size || 0) >= this.largeFileThreshold) {
      await this.largeTransferSem.run(runDownload);
    } else {
      await runDownload();
    }
    return true;
  }

  async _doDeleteRemote(pair, rel, remoteItem, remoteNodes, summary, reason) {
    summary.deleted_remote++;
    this._emit(summary, pair, "delete_remote", rel, reason);
    if (this.dryRun) return false;
    await this.backend.deleteFile(remoteItem.file_id, this.trashOnDelete);
    if (remoteNodes) delete remoteNodes[remoteItem.file_id];
    this.store.delete(pair.id, rel);
    return true;
  }

  async _doDeleteLocal(pair, rel, localPath, summary, reason) {
    summary.deleted_local++;
    this._emit(summary, pair, "delete_local", rel, reason);
    if (this.dryRun) return false;
    if (fs.existsSync(localPath)) await fs.promises.unlink(localPath);
    this.store.delete(pair.id, rel);
    return false;
  }

  async _reconcile(pair, rel, localPath, remoteItem, prev, folderCache, folderPromises, remoteNodes, summary) {
    if (!localPath && !remoteItem) {
      if (prev && !this.dryRun) this.store.delete(pair.id, rel);
      return false;
    }

    if (pair.mode === "upload_only") {
      if (localPath) {
        const { md5: lmd5, stat: st } = await this._getLocalMD5(localPath, prev);
        if (!remoteItem) {
          return this._doUpload(pair, rel, localPath, null, folderCache, folderPromises, remoteNodes, summary, "新規アップロード");
        }
        if (remoteItem.md5_checksum !== lmd5) {
          return this._doUpload(pair, rel, localPath, remoteItem, folderCache, folderPromises, remoteNodes, summary, "更新アップロード");
        }
        if (!prev && !this.dryRun) {
          this.store.upsert({
            pair_id: pair.id, rel_path: rel, drive_file_id: remoteItem.file_id,
            local_mtime: st.mtimeMs, local_size: st.size, local_md5: lmd5,
            remote_md5: remoteItem.md5_checksum, remote_modified_time: remoteItem.modified_time,
          });
        }
      } else if (remoteItem && prev) {
        return this._doDeleteRemote(pair, rel, remoteItem, remoteNodes, summary, "ローカル削除を反映");
      }
      return false;
    }

    if (pair.mode === "download_only") {
      if (remoteItem) {
        if (!localPath) {
          return this._doDownload(pair, rel, remoteItem, summary, "新規ダウンロード");
        }
        const { md5: lmd5 } = await this._getLocalMD5(localPath, prev);
        if (remoteItem.md5_checksum && remoteItem.md5_checksum !== lmd5) {
          return this._doDownload(pair, rel, remoteItem, summary, "更新ダウンロード");
        }
      } else if (localPath && prev) {
        return this._doDeleteLocal(pair, rel, localPath, summary, "リモート削除を反映");
      }
      return false;
    }

    // Two-way three-way merge
    if (localPath && !remoteItem) {
      if (!prev) {
        return this._doUpload(pair, rel, localPath, null, folderCache, folderPromises, remoteNodes, summary, "新規アップロード");
      }
      const { md5: lmd5 } = await this._getLocalMD5(localPath, prev);
      if (lmd5 === prev.local_md5) {
        return this._doDeleteLocal(pair, rel, localPath, summary, "Drive側で削除されたためローカル削除");
      }
      return this._doUpload(pair, rel, localPath, null, folderCache, folderPromises, remoteNodes, summary, "ローカル更新を優先し再アップロード");
    }

    if (remoteItem && !localPath) {
      if (!prev) {
        return this._doDownload(pair, rel, remoteItem, summary, "新規ダウンロード");
      }
      if (remoteItem.md5_checksum === prev.remote_md5) {
        return this._doDeleteRemote(pair, rel, remoteItem, remoteNodes, summary, "ローカル削除をDrive側へ反映");
      }
      return this._doDownload(pair, rel, remoteItem, summary, "Drive側更新を優先し再ダウンロード");
    }

    const { md5: lmd5, stat: st } = await this._getLocalMD5(localPath, prev);
    if (remoteItem.md5_checksum && lmd5 === remoteItem.md5_checksum) {
      if (!prev && !this.dryRun) {
        this.store.upsert({
          pair_id: pair.id, rel_path: rel, drive_file_id: remoteItem.file_id,
          local_mtime: st.mtimeMs, local_size: st.size, local_md5: lmd5,
          remote_md5: remoteItem.md5_checksum, remote_modified_time: remoteItem.modified_time,
        });
      }
      return false;
    }

    const localChanged = !prev || lmd5 !== prev.local_md5;
    const remoteChanged = !prev || remoteItem.md5_checksum !== prev.remote_md5;

    if (localChanged && !remoteChanged) {
      return this._doUpload(pair, rel, localPath, remoteItem, folderCache, folderPromises, remoteNodes, summary, "ローカル変更をアップロード");
    }
    if (remoteChanged && !localChanged) {
      return this._doDownload(pair, rel, remoteItem, summary, "Drive変更をダウンロード");
    }

    summary.conflicts++;
    const policy = pair.conflict_policy || "newest";
    if (policy === "local") {
      this._emit(summary, pair, "conflict", rel, "競合検出 → ローカル優先");
      return this._doUpload(pair, rel, localPath, remoteItem, folderCache, folderPromises, remoteNodes, summary, "競合解決（ローカル優先）");
    }
    if (policy === "remote") {
      this._emit(summary, pair, "conflict", rel, "競合検出 → Drive優先");
      return this._doDownload(pair, rel, remoteItem, summary, "競合解決（Drive優先）");
    }
    if (policy === "conflict_copy") {
      const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 15);
      const ext = path.extname(localPath);
      const base = path.basename(localPath, ext);
      const conflictName = `${base} (conflict ${stamp})${ext}`;
      const conflictPath = path.join(path.dirname(localPath), conflictName);
      this._emit(summary, pair, "conflict", rel, `競合コピーを作成: ${conflictName}`);
      if (!this.dryRun) await fs.promises.copyFile(localPath, conflictPath);
      return this._doDownload(pair, rel, remoteItem, summary, "競合解決（コピー退避後にDrive版を取得）");
    }
    const localMs = st.mtimeMs;
    const remoteMs = Date.parse(remoteItem.modified_time || "") || 0;
    if (localMs >= remoteMs) {
      this._emit(summary, pair, "conflict", rel, "競合検出 → 新しいローカル版を採用");
      return this._doUpload(pair, rel, localPath, remoteItem, folderCache, folderPromises, remoteNodes, summary, "競合解決（新しい方を優先）");
    }
    this._emit(summary, pair, "conflict", rel, "競合検出 → 新しいDrive版を採用");
    return this._doDownload(pair, rel, remoteItem, summary, "競合解決（新しい方を優先）");
  }
}

module.exports = { SyncEngine, computeMD5Async, buildTreeFromNodes };
