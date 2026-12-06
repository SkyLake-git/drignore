const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { GoogleDriveClient } = require("../src/main/drive_client");

test("uploadFile uses chunked resumable upload for large files and downloadFile streams with exact MD5", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drignore-stream-"));
  const receivedChunks = [];
  const rangeHeaders = [];
  let storedBuffer = null;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST" && u.pathname === "/upload/files" && u.searchParams.get("uploadType") === "resumable") {
      req.resume();
      req.on("end", () => {
        const addr = server.address();
        res.writeHead(200, { Location: `http://127.0.0.1:${addr.port}/session/abc` });
        res.end();
      });
      return;
    }
    if (req.method === "PUT" && u.pathname === "/session/abc") {
      rangeHeaders.push(req.headers["content-range"]);
      const parts = [];
      req.on("data", (c) => parts.push(c));
      req.on("end", () => {
        const buf = Buffer.concat(parts);
        receivedChunks.push(buf);
        const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(req.headers["content-range"] || "");
        const end = Number(match[2]);
        const total = Number(match[3]);
        if (end + 1 < total) {
          res.writeHead(308);
          res.end();
        } else {
          storedBuffer = Buffer.concat(receivedChunks);
          const md5 = crypto.createHash("md5").update(storedBuffer).digest("hex");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: "file_large_1",
              name: "big.bin",
              mimeType: "application/octet-stream",
              md5Checksum: md5,
              modifiedTime: new Date().toISOString(),
              size: String(storedBuffer.length),
            })
          );
        }
      });
      return;
    }
    if (req.method === "GET" && u.pathname === "/api/files/file_large_1" && u.searchParams.get("alt") === "media") {
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(storedBuffer.length) });
      // Send in small pieces to exercise streaming reader & backpressure
      const step = 64 * 1024;
      for (let i = 0; i < storedBuffer.length; i += step) {
        res.write(storedBuffer.subarray(i, Math.min(i + step, storedBuffer.length)));
      }
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const srcPath = path.join(dir, "big.bin");
    const payload = crypto.randomBytes(800 * 1024); // 800 KB
    const expectedMd5 = crypto.createHash("md5").update(payload).digest("hex");
    fs.writeFileSync(srcPath, payload);

    const client = new GoogleDriveClient(path.join(dir, "token.json"), {
      apiBase: `http://127.0.0.1:${port}/api`,
      uploadBase: `http://127.0.0.1:${port}/upload`,
      resumableThreshold: 100 * 1024, // 100 KB threshold for test
      uploadChunkSize: 256 * 1024,    // 256 KB chunks -> 4 chunks for 800 KB
    });
    client.token = { access_token: "test-token", expiry: Date.now() + 60000 };

    const uploaded = await client.uploadFile(srcPath, "root", "big.bin", null);
    assert.equal(rangeHeaders.length, 4);
    assert.equal(rangeHeaders[0], `bytes 0-${256 * 1024 - 1}/${payload.length}`);
    assert.equal(rangeHeaders[3], `bytes ${768 * 1024}-${payload.length - 1}/${payload.length}`);
    assert.equal(uploaded.local_md5, expectedMd5);
    assert.equal(uploaded.md5_checksum, expectedMd5);
    assert.ok(storedBuffer.equals(payload));

    const dlPath = path.join(dir, "downloaded.bin");
    const dl = await client.downloadFile("file_large_1", dlPath);
    assert.equal(dl.local_md5, expectedMd5);
    assert.equal(dl.size, payload.length);
    assert.ok(fs.readFileSync(dlPath).equals(payload));
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
