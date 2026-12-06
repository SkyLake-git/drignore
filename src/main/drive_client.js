const crypto = require("crypto");
const { once } = require("events");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { getAppDataDir } = require("./config");

const SCOPE_DRIVE = "https://www.googleapis.com/auth/drive";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const GOOGLE_APPS_MIME_PREFIX = "application/vnd.google-apps.";
const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const OAUTH_REVOKE_URL = "https://oauth2.googleapis.com/revoke";

const DEFAULT_RESUMABLE_THRESHOLD = 5 * 1024 * 1024; // 5 MB
const DEFAULT_UPLOAD_CHUNK_SIZE = 8 * 1024 * 1024;   // 8 MB

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function base64UrlEncode(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

class GoogleDriveClient {
  constructor(tokenPath, options = {}) {
    this.tokenPath = tokenPath || path.join(getAppDataDir(), "token.json");
    this.token = null;
    this._refreshPromise = null;
    this.apiBase = options.apiBase || DRIVE_API;
    this.uploadBase = options.uploadBase || DRIVE_UPLOAD;
    this.resumableThreshold = options.resumableThreshold ?? DEFAULT_RESUMABLE_THRESHOLD;
    this.uploadChunkSize = options.uploadChunkSize ?? DEFAULT_UPLOAD_CHUNK_SIZE;
    this.encryptString = options.encryptString || null;
    this.decryptString = options.decryptString || null;
  }

  isAuthenticated() {
    return Boolean(this.token && (this.token.access_token || this.token.refresh_token));
  }

  _readStoredToken() {
    const raw = fs.readFileSync(this.tokenPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && parsed.encrypted === true && typeof parsed.data === "string" && this.decryptString) {
      return JSON.parse(this.decryptString(Buffer.from(parsed.data, "base64")));
    }
    return parsed;
  }

  _saveToken() {
    fs.mkdirSync(path.dirname(this.tokenPath), { recursive: true });
    const jsonStr = JSON.stringify(this.token, null, 2);
    if (this.encryptString) {
      const encBuf = this.encryptString(jsonStr);
      const wrapper = { encrypted: true, data: encBuf.toString("base64") };
      fs.writeFileSync(this.tokenPath, JSON.stringify(wrapper, null, 2), "utf8");
    } else {
      fs.writeFileSync(this.tokenPath, jsonStr, "utf8");
    }
  }

  async tryLoadExistingToken() {
    if (!fs.existsSync(this.tokenPath)) return false;
    try {
      const tok = this._readStoredToken();
      if (!tok || (!tok.access_token && !tok.refresh_token)) return false;
      this.token = tok;
      await this._getValidAccessToken();
      return true;
    } catch {
      this.token = null;
      return false;
    }
  }

  /**
   * RFC 8252 Desktop OAuth 2.0 loopback flow with PKCE (S256).
   */
  async authenticate(credentialsPath, openExternal) {
    if (!credentialsPath || !fs.existsSync(credentialsPath)) {
      throw new Error(`credentials.json が見つかりません: ${credentialsPath}`);
    }
    const parsed = JSON.parse(fs.readFileSync(credentialsPath, "utf8"));
    const creds = parsed.installed || parsed.web;
    if (!creds || !creds.client_id) {
      throw new Error("credentials.json に client_id が含まれていません");
    }
    const authUri = creds.auth_uri || "https://accounts.google.com/o/oauth2/auth";
    const tokenUri = creds.token_uri || "https://oauth2.googleapis.com/token";
    const state = crypto.randomBytes(16).toString("hex");
    const codeVerifier = base64UrlEncode(crypto.randomBytes(32));
    const codeChallenge = base64UrlEncode(crypto.createHash("sha256").update(codeVerifier).digest());

    const code = await new Promise((resolve, reject) => {
      let timer;
      const server = http.createServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname !== "/callback") {
          res.writeHead(404);
          res.end();
          return;
        }
        if (u.searchParams.get("state") !== state) {
          res.writeHead(400);
          res.end("Invalid state");
          clearTimeout(timer);
          server.close();
          reject(new Error("OAuth state が一致しません"));
          return;
        }
        const err = u.searchParams.get("error");
        if (err) {
          res.writeHead(400);
          res.end("Authentication cancelled");
          clearTimeout(timer);
          server.close();
          reject(new Error(`Google 認証がキャンセルされました: ${err}`));
          return;
        }
        const authCode = u.searchParams.get("code");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><html><body style="font-family:'Yu Gothic UI',sans-serif;text-align:center;padding:60px;"><h2>drignore へのログインが完了しました</h2><p>このタブを閉じてアプリに戻ってください。</p></body></html>`
        );
        clearTimeout(timer);
        server.close();
        resolve(authCode);
      });

      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address();
        const redirectUri = `http://127.0.0.1:${port}/callback`;
        this._lastRedirectUri = redirectUri;
        const params = new URLSearchParams({
          client_id: creds.client_id,
          redirect_uri: redirectUri,
          response_type: "code",
          scope: SCOPE_DRIVE,
          access_type: "offline",
          prompt: "consent",
          state,
          code_challenge: codeChallenge,
          code_challenge_method: "S256",
        });
        openExternal(`${authUri}?${params.toString()}`);
      });

      timer = setTimeout(() => {
        server.close();
        reject(new Error("ログインがタイムアウトしました（3分）"));
      }, 180000);
    });

    const tokResp = await this._exchangeToken(tokenUri, {
      code,
      client_id: creds.client_id,
      client_secret: creds.client_secret || "",
      redirect_uri: this._lastRedirectUri,
      grant_type: "authorization_code",
      code_verifier: codeVerifier,
    });

    this.token = {
      client_id: creds.client_id,
      client_secret: creds.client_secret || "",
      token_uri: tokenUri,
      access_token: tokResp.access_token,
      refresh_token: tokResp.refresh_token,
      expiry: Date.now() + Math.max(60, (tokResp.expires_in || 3600) - 60) * 1000,
    };
    this._saveToken();
    return this.getAccountInfo();
  }

  async signOut() {
    const tokenToRevoke = this.token?.refresh_token || this.token?.access_token;
    this.token = null;
    if (fs.existsSync(this.tokenPath)) {
      fs.unlinkSync(this.tokenPath);
    }
    if (tokenToRevoke) {
      try {
        await fetch(OAUTH_REVOKE_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: tokenToRevoke }).toString(),
        });
      } catch {
        // best-effort remote revocation
      }
    }
  }

  async _exchangeToken(tokenUri, fields) {
    const res = await fetch(tokenUri, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    });
    const data = await res.json();
    if (!res.ok || data.error) {
      throw new Error(`OAuth トークン取得失敗: ${data.error || res.status} ${data.error_description || ""}`);
    }
    return data;
  }

  async _getValidAccessToken() {
    if (!this.token) throw new Error("Google アカウントにログインしていません");
    if (this.token.access_token && Date.now() < (this.token.expiry || 0)) {
      return this.token.access_token;
    }
    if (!this.token.refresh_token) {
      throw new Error("アクセストークンの有効期限が切れました。再ログインしてください");
    }
    if (!this._refreshPromise) {
      this._refreshPromise = (async () => {
        try {
          const refreshed = await this._exchangeToken(this.token.token_uri, {
            client_id: this.token.client_id,
            client_secret: this.token.client_secret || "",
            refresh_token: this.token.refresh_token,
            grant_type: "refresh_token",
          });
          this.token.access_token = refreshed.access_token;
          this.token.expiry = Date.now() + Math.max(60, (refreshed.expires_in || 3600) - 60) * 1000;
          this._saveToken();
          return this.token.access_token;
        } finally {
          this._refreshPromise = null;
        }
      })();
    }
    return this._refreshPromise;
  }

  async _fetchWithRetry(url, initFactory, { maxRetries = 4, acceptStatuses = [] } = {}) {
    let attempt = 0;
    while (true) {
      const access = await this._getValidAccessToken();
      const init = initFactory(access);
      let res;
      try {
        res = await fetch(url, init);
      } catch (netErr) {
        if (attempt >= maxRetries) throw netErr;
        await sleep(300 * Math.pow(2, attempt) + Math.random() * 200);
        attempt += 1;
        continue;
      }

      if (res.ok || acceptStatuses.includes(res.status)) return res;

      const retryableStatus =
        res.status === 429 || res.status === 500 || res.status === 502 || res.status === 503 || res.status === 504;
      let errText = "";
      if (res.status === 403) {
        errText = await res.text();
        const isRateLimit = errText.includes("rateLimitExceeded") || errText.includes("userRateLimitExceeded");
        if (isRateLimit && attempt < maxRetries) {
          await sleep(500 * Math.pow(2, attempt) + Math.random() * 300);
          attempt += 1;
          continue;
        }
        throw new Error(`Drive API エラー (403): ${errText.slice(0, 500)}`);
      }

      if (retryableStatus && attempt < maxRetries) {
        const retryAfter = Number(res.headers.get("retry-after") || 0);
        const delayMs = retryAfter > 0 ? retryAfter * 1000 : 400 * Math.pow(2, attempt) + Math.random() * 250;
        if (res.body) {
          try {
            await res.body.cancel();
          } catch {
            // ignore
          }
        }
        await sleep(delayMs);
        attempt += 1;
        continue;
      }

      errText = errText || (await res.text());
      throw new Error(`Drive API エラー (${res.status}): ${errText.slice(0, 500)}`);
    }
  }

  async _apiJSON(method, url, bodyObj = null) {
    const body = bodyObj !== null ? JSON.stringify(bodyObj) : undefined;
    const res = await this._fetchWithRetry(url, (access) => {
      const headers = { Authorization: `Bearer ${access}` };
      if (body !== undefined) headers["Content-Type"] = "application/json; charset=utf-8";
      return { method, headers, body };
    });
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  }

  async getAccountInfo() {
    const data = await this._apiJSON(
      "GET",
      `${this.apiBase}/about?fields=user(displayName,emailAddress),storageQuota(usage,limit)`
    );
    return {
      display_name: data.user?.displayName || "Google ユーザー",
      email: data.user?.emailAddress || "",
      storage_used: Number(data.storageQuota?.usage || 0),
      storage_limit: Number(data.storageQuota?.limit || 0),
    };
  }

  async listChildFolders(parentId = "root") {
    const folders = [];
    let pageToken = "";
    const q = `'${parentId}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`;
    while (true) {
      const params = new URLSearchParams({
        q,
        spaces: "drive",
        fields: "nextPageToken,files(id,name)",
        orderBy: "name",
        pageSize: "200",
      });
      if (pageToken) params.set("pageToken", pageToken);
      const data = await this._apiJSON("GET", `${this.apiBase}/files?${params.toString()}`);
      folders.push(...(data.files || []));
      if (!data.nextPageToken) break;
      pageToken = data.nextPageToken;
    }
    return folders;
  }

  async getStartPageToken() {
    const data = await this._apiJSON("GET", `${this.apiBase}/changes/startPageToken`);
    return data.startPageToken || "";
  }

  async listChanges(pageToken) {
    const changes = [];
    let token = pageToken;
    let newStartPageToken = pageToken;

    while (token) {
      const params = new URLSearchParams({
        pageToken: token,
        spaces: "drive",
        pageSize: "1000",
        fields:
          "nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,parents,mimeType,md5Checksum,modifiedTime,size,trashed))",
      });
      const data = await this._apiJSON("GET", `${this.apiBase}/changes?${params.toString()}`);
      if (Array.isArray(data.changes)) {
        changes.push(...data.changes);
      }
      if (data.newStartPageToken) {
        newStartPageToken = data.newStartPageToken;
      }
      token = data.nextPageToken || "";
    }
    return { changes, newStartPageToken };
  }

  async listTree(rootFolderId, { concurrency = 8, ignoreEngine = null, onProgress = null } = {}) {
    const result = {};
    const nodes = {};
    const queue = [{ folderId: rootFolderId, prefix: "" }];
    let active = 0;
    let listedCount = 0;
    let foldersDone = 0;
    let firstError = null;

    const listOneFolder = async (folderId, prefix) => {
      let pageToken = "";
      const q = `'${folderId}' in parents and trashed = false`;
      while (true) {
        if (firstError) return;
        const params = new URLSearchParams({
          q,
          spaces: "drive",
          fields: "nextPageToken,files(id,name,parents,mimeType,md5Checksum,modifiedTime,size)",
          pageSize: "1000",
        });
        if (pageToken) params.set("pageToken", pageToken);
        const data = await this._apiJSON("GET", `${this.apiBase}/files?${params.toString()}`);
        for (const f of data.files || []) {
          const mime = f.mimeType || "";
          if (mime.startsWith(GOOGLE_APPS_MIME_PREFIX) && mime !== FOLDER_MIME) continue;
          const rel = prefix ? `${prefix}/${f.name}` : f.name;
          const isDir = mime === FOLDER_MIME;
          const item = {
            file_id: f.id,
            name: f.name,
            rel_path: rel,
            parent_id: folderId,
            mime_type: mime,
            is_dir: isDir,
            md5_checksum: f.md5Checksum || "",
            modified_time: f.modifiedTime || "",
            size: Number(f.size || 0),
          };
          nodes[f.id] = {
            id: f.id,
            name: f.name,
            parent_id: (f.parents && f.parents[0]) || folderId,
            mime_type: mime,
            md5_checksum: f.md5Checksum || "",
            modified_time: f.modifiedTime || "",
            size: Number(f.size || 0),
          };
          result[rel] = item;
          listedCount += 1;

          if (isDir) {
            if (ignoreEngine && ignoreEngine.isIgnored(rel, true)) {
              continue;
            }
            queue.push({ folderId: f.id, prefix: rel });
          }
        }
        if (!data.nextPageToken) break;
        pageToken = data.nextPageToken;
      }
      foldersDone += 1;
      if (onProgress && foldersDone % 5 === 0) {
        onProgress(`Drive 一覧を取得中... (${listedCount}件 / ${foldersDone}フォルダ)`);
      }
    };

    await new Promise((resolve, reject) => {
      const pump = () => {
        if (firstError) {
          if (active === 0) reject(firstError);
          return;
        }
        if (queue.length === 0 && active === 0) {
          resolve();
          return;
        }
        while (active < concurrency && queue.length > 0) {
          const next = queue.shift();
          active += 1;
          listOneFolder(next.folderId, next.prefix)
            .catch((err) => {
              if (!firstError) firstError = err;
            })
            .finally(() => {
              active -= 1;
              pump();
            });
        }
      };
      pump();
    });

    return { items: result, nodes };
  }

  async ensureFolder(parentId, name) {
    const escaped = name.replace(/'/g, "\\'");
    const q = `'${parentId}' in parents and name = '${escaped}' and mimeType = '${FOLDER_MIME}' and trashed = false`;
    const params = new URLSearchParams({ q, spaces: "drive", fields: "files(id,name,modifiedTime)", pageSize: "1" });
    const list = await this._apiJSON("GET", `${this.apiBase}/files?${params.toString()}`);
    if (list.files && list.files.length > 0) {
      const f = list.files[0];
      return {
        file_id: f.id,
        name: f.name,
        rel_path: name,
        parent_id: parentId,
        mime_type: FOLDER_MIME,
        is_dir: true,
        md5_checksum: "",
        modified_time: f.modifiedTime || "",
        size: 0,
      };
    }
    const created = await this._apiJSON("POST", `${this.apiBase}/files?fields=id,name,modifiedTime`, {
      name,
      mimeType: FOLDER_MIME,
      parents: [parentId],
    });
    return {
      file_id: created.id,
      name: created.name,
      rel_path: name,
      parent_id: parentId,
      mime_type: FOLDER_MIME,
      is_dir: true,
      md5_checksum: "",
      modified_time: created.modifiedTime || "",
      size: 0,
    };
  }

  async moveOrRenameFile(fileId, oldParentId, newParentId, newName) {
    const params = new URLSearchParams({
      fields: "id,name,parents,mimeType,md5Checksum,modifiedTime,size",
    });
    if (newParentId && oldParentId && newParentId !== oldParentId) {
      params.set("addParents", newParentId);
      params.set("removeParents", oldParentId);
    }
    const out = await this._apiJSON("PATCH", `${this.apiBase}/files/${fileId}?${params.toString()}`, {
      name: newName,
    });
    return {
      file_id: out.id,
      name: out.name,
      parent_id: (out.parents && out.parents[0]) || newParentId || oldParentId,
      mime_type: out.mimeType || "",
      is_dir: out.mimeType === FOLDER_MIME,
      md5_checksum: out.md5Checksum || "",
      modified_time: out.modifiedTime || "",
      size: Number(out.size || 0),
    };
  }

  async uploadFile(localPath, parentId, name, existingFileId = null, onProgress = null) {
    const st = await fs.promises.stat(localPath);
    if (st.size > this.resumableThreshold) {
      return this._uploadResumable(localPath, st.size, parentId, name, existingFileId, onProgress);
    }
    return this._uploadMultipart(localPath, st.size, parentId, name, existingFileId, onProgress);
  }

  async _uploadMultipart(localPath, fileSize, parentId, name, existingFileId = null, onProgress = null) {
    if (onProgress) onProgress(0, fileSize);
    const content = await fs.promises.readFile(localPath);
    const localMd5 = crypto.createHash("md5").update(content).digest("hex");
    const boundary = "drignore_" + crypto.randomBytes(12).toString("hex");
    const meta = existingFileId ? { name } : { name, parents: [parentId] };

    const head = Buffer.from(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
      "utf8"
    );
    const tail = Buffer.from(`\r\n--${boundary}--`, "utf8");
    const payload = Buffer.concat([head, content, tail]);

    const method = existingFileId ? "PATCH" : "POST";
    const url = existingFileId
      ? `${this.uploadBase}/files/${existingFileId}?uploadType=multipart&fields=id,name,mimeType,md5Checksum,modifiedTime,size`
      : `${this.uploadBase}/files?uploadType=multipart&fields=id,name,mimeType,md5Checksum,modifiedTime,size`;

    const res = await this._fetchWithRetry(url, (access) => ({
      method,
      headers: {
        Authorization: `Bearer ${access}`,
        "Content-Type": `multipart/related; boundary=${boundary}`,
      },
      body: payload,
    }));
    const out = await res.json();
    if (onProgress) onProgress(fileSize, fileSize);
    return {
      file_id: out.id,
      name: out.name,
      rel_path: name,
      parent_id: parentId,
      mime_type: out.mimeType || "",
      is_dir: false,
      md5_checksum: out.md5Checksum || localMd5,
      local_md5: localMd5,
      modified_time: out.modifiedTime || "",
      size: Number(out.size || content.length),
    };
  }

  async _uploadResumable(localPath, fileSize, parentId, name, existingFileId = null, onProgress = null) {
    if (onProgress) onProgress(0, fileSize);
    const meta = existingFileId ? { name } : { name, parents: [parentId] };
    const metaBody = JSON.stringify(meta);
    const initMethod = existingFileId ? "PATCH" : "POST";
    const initUrl = existingFileId
      ? `${this.uploadBase}/files/${existingFileId}?uploadType=resumable&fields=id,name,mimeType,md5Checksum,modifiedTime,size`
      : `${this.uploadBase}/files?uploadType=resumable&fields=id,name,mimeType,md5Checksum,modifiedTime,size`;

    const initRes = await this._fetchWithRetry(initUrl, (access) => ({
      method: initMethod,
      headers: {
        Authorization: `Bearer ${access}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": "application/octet-stream",
        "X-Upload-Content-Length": String(fileSize),
      },
      body: metaBody,
    }));
    const sessionUrl = initRes.headers.get("location");
    if (!sessionUrl) {
      throw new Error("Resumable upload セッション URL (Location ヘッダ) を取得できませんでした");
    }

    const chunkSize = this.uploadChunkSize;
    const chunkBuf = Buffer.allocUnsafe(Math.min(chunkSize, fileSize));
    const md5Hash = crypto.createHash("md5");
    const fh = await fs.promises.open(localPath, "r");

    let offset = 0;
    let finalOut = null;

    try {
      while (offset < fileSize) {
        const toRead = Math.min(chunkBuf.length, fileSize - offset);
        const { bytesRead } = await fh.read(chunkBuf, 0, toRead, offset);
        if (bytesRead <= 0) break;

        const slice = bytesRead === chunkBuf.length ? chunkBuf : chunkBuf.subarray(0, bytesRead);
        md5Hash.update(slice);
        const end = offset + bytesRead - 1;
        const contentRange = `bytes ${offset}-${end}/${fileSize}`;

        const putRes = await this._fetchWithRetry(
          sessionUrl,
          (access) => ({
            method: "PUT",
            headers: {
              Authorization: `Bearer ${access}`,
              "Content-Type": "application/octet-stream",
              "Content-Length": String(bytesRead),
              "Content-Range": contentRange,
            },
            body: slice,
          }),
          { acceptStatuses: [308] }
        );

        offset += bytesRead;
        if (onProgress) onProgress(offset, fileSize);
        if (putRes.status === 200 || putRes.status === 201) {
          finalOut = await putRes.json();
          break;
        }
        if (putRes.body) {
          try {
            await putRes.body.cancel();
          } catch {
            // ignore
          }
        }
      }
    } finally {
      await fh.close();
    }

    if (!finalOut) {
      throw new Error("Resumable upload が完了レスポンスなしで終了しました");
    }

    const localMd5 = md5Hash.digest("hex");
    return {
      file_id: finalOut.id,
      name: finalOut.name,
      rel_path: name,
      parent_id: parentId,
      mime_type: finalOut.mimeType || "",
      is_dir: false,
      md5_checksum: finalOut.md5Checksum || localMd5,
      local_md5: localMd5,
      modified_time: finalOut.modifiedTime || "",
      size: Number(finalOut.size || fileSize),
    };
  }

  async downloadFile(fileId, destPath, expectedSize = 0, onProgress = null) {
    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
    const res = await this._fetchWithRetry(`${this.apiBase}/files/${fileId}?alt=media`, (access) => ({
      method: "GET",
      headers: { Authorization: `Bearer ${access}` },
    }));

    const totalHeader = Number(res.headers.get("content-length") || 0) || expectedSize || 0;
    if (onProgress) onProgress(0, totalHeader);

    const tmp = destPath + ".drignore_part";
    const hash = crypto.createHash("md5");
    const writer = fs.createWriteStream(tmp);
    let totalBytes = 0;
    let lastReportBytes = 0;

    try {
      if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          hash.update(chunk);
          totalBytes += chunk.length;
          if (!writer.write(chunk)) {
            await once(writer, "drain");
          }
          if (onProgress && totalBytes - lastReportBytes >= 256 * 1024) {
            lastReportBytes = totalBytes;
            onProgress(totalBytes, totalHeader || totalBytes);
          }
        }
      } else {
        const buf = Buffer.from(await res.arrayBuffer());
        hash.update(buf);
        totalBytes = buf.length;
        if (!writer.write(buf)) {
          await once(writer, "drain");
        }
      }
      await new Promise((resolve, reject) => {
        writer.on("finish", resolve);
        writer.on("error", reject);
        writer.end();
      });
      await fs.promises.rename(tmp, destPath);
      if (onProgress) onProgress(totalBytes, totalHeader || totalBytes);
    } catch (err) {
      writer.destroy();
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }

    return { local_md5: hash.digest("hex"), size: totalBytes };
  }

  async deleteFile(fileId, trash = true) {
    if (trash) {
      await this._apiJSON("PATCH", `${this.apiBase}/files/${fileId}`, { trashed: true });
    } else {
      await this._apiJSON("DELETE", `${this.apiBase}/files/${fileId}`);
    }
  }
}

module.exports = {
  GoogleDriveClient,
  FOLDER_MIME,
  GOOGLE_APPS_MIME_PREFIX,
  DEFAULT_RESUMABLE_THRESHOLD,
  DEFAULT_UPLOAD_CHUNK_SIZE,
};
