const test = require("node:test");
const assert = require("node:assert/strict");
const { compareSemver, selectWindowsAsset } = require("../src/main/updater");

test("compareSemver compares versions accurately", () => {
  assert.ok(compareSemver("0.6.0", "0.5.1") > 0);
  assert.ok(compareSemver("v1.0.0", "0.9.9") > 0);
  assert.equal(compareSemver("v0.6.0", "0.6.0"), 0);
  assert.ok(compareSemver("0.5.1", "0.6.0") < 0);
  assert.ok(compareSemver("0.6.1-beta.1", "0.6.0") > 0);
});

test("selectWindowsAsset prefers windows-x64 zip asset", () => {
  const assets = [
    { name: "drignore.exe", browser_download_url: "https://example.com/drignore.exe" },
    { name: "drignore-v0.6.0-windows-x64.zip", browser_download_url: "https://example.com/win.zip" },
    { name: "source.zip", browser_download_url: "https://example.com/source.zip" },
  ];
  const picked = selectWindowsAsset(assets);
  assert.equal(picked.name, "drignore-v0.6.0-windows-x64.zip");
});
