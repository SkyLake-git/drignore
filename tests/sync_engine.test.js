const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { StateStore } = require("../src/main/state");
const { SyncEngine } = require("../src/main/sync_engine");
const { FOLDER_MIME } = require("../src/main/drive_client");

class FakeDriveBackend {
  constructor() {
    this.seq = 0;
    this.listTreeCalls = 0;
    this.listChangesCalls = 0;
    this.ensureFolderCalls = 0;
    this.moveCalls = 0;
    this.uploadCalls = 0;
    this.downloadCalls = 0;
    this.downloadOrder = [];
    this.pendingChanges = [];
    this.pageTokenSeq = 1;
    this.objs = {
      root: {
        id: "root",
        name: "root",
        parent_id: "",
        mime_type: FOLDER_MIME,
        content: Buffer.alloc(0),
        modified_time: "",
        trashed: false,
      },
    };
  }
  nextId() {
    this.seq += 1;
    return `id_${this.seq}`;
  }
  async getStartPageToken() {
    return String(this.pageTokenSeq);
  }
  async listChanges() {
    this.listChangesCalls += 1;
    const changes = this.pendingChanges.splice(0);
    this.pageTokenSeq += 1;
    return { changes, newStartPageToken: String(this.pageTokenSeq) };
  }
  async ensureFolder(parentId, name) {
    this.ensureFolderCalls += 1;
    await new Promise((r) => setTimeout(r, 5));
    for (const o of Object.values(this.objs)) {
      if (!o.trashed && o.parent_id === parentId && o.name === name && o.mime_type === FOLDER_MIME) {
        return { file_id: o.id, name: o.name, rel_path: name, parent_id: parentId, mime_type: FOLDER_MIME, is_dir: true, md5_checksum: "", modified_time: o.modified_time, size: 0 };
      }
    }
    const id = this.nextId();
    this.objs[id] = { id, name, parent_id: parentId, mime_type: FOLDER_MIME, content: Buffer.alloc(0), modified_time: new Date().toISOString(), trashed: false };
    return { file_id: id, name, rel_path: name, parent_id: parentId, mime_type: FOLDER_MIME, is_dir: true, md5_checksum: "", modified_time: "", size: 0 };
  }
  async moveOrRenameFile(fileId, _oldParentId, newParentId, newName) {
    this.moveCalls += 1;
    const o = this.objs[fileId];
    o.parent_id = newParentId;
    o.name = newName;
    o.modified_time = new Date().toISOString();
    const md5 = crypto.createHash("md5").update(o.content).digest("hex");
    return {
      file_id: o.id,
      name: o.name,
      parent_id: o.parent_id,
      mime_type: o.mime_type,
      is_dir: false,
      md5_checksum: md5,
      modified_time: o.modified_time,
      size: o.content.length,
    };
  }
  async addRemote(rel, buf, emitChange = false) {
    const parts = rel.split("/");
    let parent = "root";
    for (const d of parts.slice(0, -1)) parent = (await this.ensureFolder(parent, d)).file_id;
    const id = this.nextId();
    const content = Buffer.from(buf);
    const now = new Date().toISOString();
    this.objs[id] = { id, name: parts[parts.length - 1], parent_id: parent, mime_type: "application/octet-stream", content, modified_time: now, trashed: false };
    if (emitChange) {
      const md5 = crypto.createHash("md5").update(content).digest("hex");
      this.pendingChanges.push({
        fileId: id,
        removed: false,
        file: {
          id,
          name: parts[parts.length - 1],
          parents: [parent],
          mimeType: "application/octet-stream",
          md5Checksum: md5,
          modifiedTime: now,
          size: String(content.length),
          trashed: false,
        },
      });
    }
    return id;
  }
  updateRemoteById(id, buf, emitChange = true) {
    const o = this.objs[id];
    const content = Buffer.from(buf);
    const now = new Date().toISOString();
    o.content = content;
    o.modified_time = now;
    if (emitChange) {
      const md5 = crypto.createHash("md5").update(content).digest("hex");
      this.pendingChanges.push({
        fileId: id,
        removed: false,
        file: {
          id,
          name: o.name,
          parents: [o.parent_id],
          mimeType: o.mime_type,
          md5Checksum: md5,
          modifiedTime: now,
          size: String(content.length),
          trashed: false,
        },
      });
    }
  }
  renameRemoteById(id, newName, emitChange = true) {
    const o = this.objs[id];
    o.name = newName;
    o.modified_time = new Date().toISOString();
    if (emitChange) {
      const md5 = crypto.createHash("md5").update(o.content).digest("hex");
      this.pendingChanges.push({
        fileId: id,
        removed: false,
        file: {
          id,
          name: o.name,
          parents: [o.parent_id],
          mimeType: o.mime_type,
          md5Checksum: md5,
          modifiedTime: o.modified_time,
          size: String(o.content.length),
          trashed: false,
        },
      });
    }
  }
  async listTree(rootFolderId) {
    this.listTreeCalls += 1;
    const items = {};
    const nodes = {};
    const walk = (pid, prefix) => {
      for (const o of Object.values(this.objs)) {
        if (o.trashed || o.parent_id !== pid) continue;
        const rel = prefix ? `${prefix}/${o.name}` : o.name;
        const is_dir = o.mime_type === FOLDER_MIME;
        const md5 = is_dir ? "" : crypto.createHash("md5").update(o.content).digest("hex");
        items[rel] = { file_id: o.id, name: o.name, rel_path: rel, parent_id: pid, mime_type: o.mime_type, is_dir, md5_checksum: md5, modified_time: o.modified_time, size: o.content.length };
        nodes[o.id] = { id: o.id, name: o.name, parent_id: pid, mime_type: o.mime_type, md5_checksum: md5, modified_time: o.modified_time, size: o.content.length };
        if (is_dir) walk(o.id, rel);
      }
    };
    walk(rootFolderId, "");
    return { items, nodes };
  }
  async uploadFile(localPath, parentId, name, existingFileId, onProgress) {
    this.uploadCalls += 1;
    const data = await fs.promises.readFile(localPath);
    if (onProgress) {
      onProgress(0, data.length);
      onProgress(data.length, data.length);
    }
    const now = new Date().toISOString();
    let id = existingFileId;
    if (id && this.objs[id]) {
      this.objs[id].content = data;
      this.objs[id].modified_time = now;
    } else {
      id = this.nextId();
      this.objs[id] = { id, name, parent_id: parentId, mime_type: "application/octet-stream", content: data, modified_time: now, trashed: false };
    }
    const md5 = crypto.createHash("md5").update(data).digest("hex");
    return { file_id: id, name, rel_path: name, parent_id: parentId, mime_type: "application/octet-stream", is_dir: false, md5_checksum: md5, local_md5: md5, modified_time: now, size: data.length };
  }
  async downloadFile(fileId, destPath, expectedSize, onProgress) {
    this.downloadCalls += 1;
    this.downloadOrder.push(this.objs[fileId].name);
    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
    const data = this.objs[fileId].content;
    if (onProgress) {
      onProgress(0, expectedSize || data.length);
      onProgress(data.length, expectedSize || data.length);
    }
    await fs.promises.writeFile(destPath, data);
    const md5 = crypto.createHash("md5").update(data).digest("hex");
    return { local_md5: md5, size: data.length };
  }
  async deleteFile(fileId, trash) {
    if (trash) this.objs[fileId].trashed = true;
    else delete this.objs[fileId];
  }
}

test("upload_only respects regex and .gitignore rules", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drignore-sync-"));
  try {
    const proj = path.join(dir, "proj");
    fs.mkdirSync(path.join(proj, "logs"), { recursive: true });
    fs.mkdirSync(path.join(proj, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(proj, "keep.txt"), "hello");
    fs.writeFileSync(path.join(proj, "temp.tmp"), "skip");
    fs.writeFileSync(path.join(proj, "logs", "debug-2026-12-06.log"), "skip");
    fs.writeFileSync(path.join(proj, "logs", "summary.log"), "keep");
    fs.writeFileSync(path.join(proj, "node_modules", "pkg.js"), "huge");

    const backend = new FakeDriveBackend();
    const store = new StateStore(path.join(dir, "state.json"));
    const eng = new SyncEngine({
      backend,
      store,
      maxConcurrency: 4,
      globalRules: "node_modules/\n*.tmp\nre:^logs/debug-\\d{4}-\\d{2}-\\d{2}\\.log$\n",
    });

    const summary = await eng.syncPair({ id: "p1", name: "Proj", local_path: proj, remote_folder_id: "root", mode: "upload_only", enabled: true });
    assert.equal(summary.errors, 0);
    assert.equal(summary.uploaded, 2);
    assert.equal(summary.ignored, 3);

    const { items } = await backend.listTree("root");
    assert.ok(items["keep.txt"]);
    assert.ok(items["logs/summary.log"]);
    assert.equal(items["logs/debug-2026-12-06.log"], undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("local and remote renames perform zero-transfer rename without re-uploading or re-downloading", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drignore-rename-"));
  try {
    const proj = path.join(dir, "proj");
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, "video_v1.bin"), "very-large-video-content-123456");

    const backend = new FakeDriveBackend();
    const store = new StateStore(path.join(dir, "state.json"));
    const eng = new SyncEngine({ backend, store, maxConcurrency: 4 });
    const pair = { id: "p_ren", name: "Rename", local_path: proj, remote_folder_id: "root", mode: "two_way", enabled: true };

    // Initial upload
    const s1 = await eng.syncPair(pair);
    assert.equal(s1.uploaded, 1);
    assert.equal(backend.uploadCalls, 1);

    // 1. Local rename + move into subfolder -> Drive should rename/move with 0 uploads & 0 deletes!
    fs.mkdirSync(path.join(proj, "archive"), { recursive: true });
    fs.renameSync(path.join(proj, "video_v1.bin"), path.join(proj, "archive", "video_final.bin"));

    const s2 = await eng.syncPair(pair);
    assert.equal(s2.renamed_remote, 1);
    assert.equal(s2.uploaded, 0);
    assert.equal(s2.deleted_remote, 0);
    assert.equal(backend.uploadCalls, 1); // still 1 (no re-upload!)
    assert.equal(backend.moveCalls, 1);

    const afterLocalRen = (await backend.listTree("root")).items;
    assert.ok(afterLocalRen["archive/video_final.bin"]);
    assert.equal(afterLocalRen["video_v1.bin"], undefined);

    // 2. Drive-side rename -> Local should rename in-place with 0 downloads & 0 deletes!
    const fid = afterLocalRen["archive/video_final.bin"].file_id;
    backend.renameRemoteById(fid, "video_released.bin", true);

    const s3 = await eng.syncPair(pair);
    assert.equal(s3.renamed_local, 1);
    assert.equal(s3.downloaded, 0);
    assert.equal(s3.deleted_local, 0);
    assert.equal(backend.downloadCalls, 0);
    assert.equal(fs.existsSync(path.join(proj, "archive", "video_final.bin")), false);
    assert.equal(fs.readFileSync(path.join(proj, "archive", "video_released.bin"), "utf8"), "very-large-video-content-123456");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("transfer progress hooks track active transfers and clear on completion", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drignore-prog-"));
  try {
    const proj = path.join(dir, "proj");
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, "a.txt"), "hello world");

    const active = new Map();
    let maxSeen = 0;
    let progressEvents = 0;

    const backend = new FakeDriveBackend();
    const store = new StateStore(path.join(dir, "state.json"));
    const eng = new SyncEngine({
      backend,
      store,
      onTransferStart: (t) => {
        active.set(t.id, t);
        if (active.size > maxSeen) maxSeen = active.size;
      },
      onTransferProgress: () => {
        progressEvents += 1;
      },
      onTransferEnd: (id) => {
        active.delete(id);
      },
    });

    await eng.syncPair({ id: "p_pr", name: "Prog", local_path: proj, remote_folder_id: "root", mode: "upload_only", enabled: true });
    assert.equal(maxSeen, 1);
    assert.ok(progressEvents >= 2);
    assert.equal(active.size, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent uploads deduplicate shared folder creation and use Changes API delta on 2nd pass", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drignore-parallel-"));
  try {
    const proj = path.join(dir, "many");
    fs.mkdirSync(path.join(proj, "shared_sub"), { recursive: true });
    for (let i = 0; i < 24; i++) {
      fs.writeFileSync(path.join(proj, "shared_sub", `f_${i}.txt`), `payload-${i}`);
    }

    const backend = new FakeDriveBackend();
    const store = new StateStore(path.join(dir, "state.json"), { batchSize: 100 });
    const eng = new SyncEngine({ backend, store, maxConcurrency: 6, maxSummaryEvents: 10 });
    const pair = { id: "p_par", name: "Parallel", local_path: proj, remote_folder_id: "root", mode: "two_way", enabled: true };

    const s1 = await eng.syncPair(pair);
    assert.equal(s1.uploaded, 24);
    assert.equal(s1.events.length, 10);
    assert.equal(s1.used_delta, false);
    assert.equal(backend.listTreeCalls, 1);
    assert.equal(backend.ensureFolderCalls, 1);

    await backend.addRemote("remote_new.txt", "hello from delta", true);
    const s2 = await eng.syncPair(pair);
    assert.equal(s2.used_delta, true);
    assert.equal(backend.listTreeCalls, 1);
    assert.equal(backend.listChangesCalls, 1);
    assert.equal(s2.downloaded, 1);
    assert.equal(fs.readFileSync(path.join(proj, "remote_new.txt"), "utf8"), "hello from delta");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("remote .drignore update is downloaded FIRST and applied before syncing other delta files", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drignore-first-"));
  try {
    const proj = path.join(dir, "proj");
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, ".drignore"), "# initial\n");
    fs.writeFileSync(path.join(proj, "keep.txt"), "v1");

    const backend = new FakeDriveBackend();
    const store = new StateStore(path.join(dir, "state.json"));
    const eng = new SyncEngine({ backend, store, maxConcurrency: 4 });
    const pair = { id: "p_dr", name: "DrFirst", local_path: proj, remote_folder_id: "root", mode: "two_way", enabled: true };

    const s1 = await eng.syncPair(pair);
    assert.equal(s1.uploaded, 2);

    const { items } = await backend.listTree("root");
    const drId = items[".drignore"].file_id;
    backend.updateRemoteById(drId, "*.log\n", true);
    await backend.addRemote("remote_skip.log", "should NOT be downloaded", true);
    await backend.addRemote("remote_keep.txt", "should be downloaded", true);

    fs.writeFileSync(path.join(proj, "local_skip.log"), "should NOT be uploaded");
    fs.writeFileSync(path.join(proj, "local_keep.txt"), "should be uploaded");

    backend.downloadOrder = [];
    const s2 = await eng.syncPair(pair);

    assert.equal(s2.drignore_updated, true);
    assert.equal(backend.downloadOrder[0], ".drignore");
    assert.equal(fs.readFileSync(path.join(proj, ".drignore"), "utf8"), "*.log\n");
    assert.equal(fs.existsSync(path.join(proj, "remote_keep.txt")), true);
    assert.equal(fs.existsSync(path.join(proj, "remote_skip.log")), false);

    const after = (await backend.listTree("root")).items;
    assert.ok(after["local_keep.txt"]);
    assert.equal(after["local_skip.log"], undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("two_way sync handles conflict_copy", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drignore-twoway-"));
  try {
    const localDir = path.join(dir, "sync");
    fs.mkdirSync(localDir, { recursive: true });
    fs.writeFileSync(path.join(localDir, "doc.txt"), "v1");

    const backend = new FakeDriveBackend();
    const store = new StateStore(path.join(dir, "state.json"));
    const eng = new SyncEngine({ backend, store, maxConcurrency: 4 });
    const pair = { id: "p2", name: "TwoWay", local_path: localDir, remote_folder_id: "root", mode: "two_way", conflict_policy: "conflict_copy", enabled: true };

    assert.equal((await eng.syncPair(pair)).uploaded, 1);

    fs.writeFileSync(path.join(localDir, "doc.txt"), "local edit");
    const { items } = await backend.listTree("root");
    const docId = items["doc.txt"].file_id;
    backend.updateRemoteById(docId, "remote edit", true);

    const s2 = await eng.syncPair(pair);
    assert.equal(s2.conflicts, 1);
    assert.equal(fs.readFileSync(path.join(localDir, "doc.txt"), "utf8"), "remote edit");
    const conflicts = fs.readdirSync(localDir).filter((n) => n.startsWith("doc (conflict "));
    assert.equal(conflicts.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
