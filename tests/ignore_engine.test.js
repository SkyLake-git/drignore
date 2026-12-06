const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { IgnoreEngine, normalizeRelPath } = require("../src/main/ignore_engine");

test("normalizeRelPath handles Windows and POSIX paths", () => {
  assert.equal(normalizeRelPath("src\\utils\\a.js"), "src/utils/a.js");
  assert.equal(normalizeRelPath("./logs/app.log/"), "logs/app.log");
});

test("gitignore globs, directory rules, anchoring, and negation", () => {
  const eng = IgnoreEngine.fromText(`
# comment
*.log
!important.log
node_modules/
/dist/
**/cache/**
`);
  assert.equal(eng.errors.length, 0);
  assert.equal(eng.isIgnored("app.log"), true);
  assert.equal(eng.isIgnored("sub/important.log"), false);
  assert.equal(eng.isIgnored("frontend/node_modules/pkg/index.js"), true);
  assert.equal(eng.isIgnored("dist/bundle.js"), true);
  assert.equal(eng.isIgnored("packages/app/dist/bundle.js"), false);
  assert.equal(eng.isIgnored("a/b/cache/data.bin"), true);
});

test("regex rules (re: and /.../flags) and negated regex", () => {
  const eng = IgnoreEngine.fromText(`
re:^logs/debug-\\d{4}-\\d{2}-\\d{2}\\.log$
!re:^logs/debug-2026-12-06\\.log$
/^(.*/)?~.*\\.(tmp|docx?)$/i
`);
  assert.equal(eng.errors.length, 0);
  assert.equal(eng.isIgnored("logs/debug-2026-12-05.log"), true);
  assert.equal(eng.isIgnored("logs/debug-2026-12-06.log"), false);
  assert.equal(eng.isIgnored("docs\\~$Report.DOCX"), true);
  assert.equal(eng.isIgnored("docs/report.docx"), false);
});

test("invalid regex reported without crashing and hierarchical loading works", () => {
  const bad = IgnoreEngine.fromText("*.tmp\nre:[unclosed\n/foo/z\n");
  assert.equal(bad.errors.length, 2);
  assert.equal(bad.isIgnored("a.tmp"), true);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drignore-test-"));
  try {
    fs.writeFileSync(path.join(dir, ".gitignore"), "*.pyc\n");
    fs.writeFileSync(path.join(dir, ".drignore"), "re:^secret_.*\\.txt$\n");
    fs.mkdirSync(path.join(dir, "sub"));
    fs.writeFileSync(path.join(dir, "sub", ".drignore"), "*.bak\n!keep.bak\n");

    const eng = IgnoreEngine.loadForRoot(dir, "*.tmp\n", true);
    assert.equal(eng.isIgnored("mod.pyc"), true);
    assert.equal(eng.isIgnored("secret_1.txt"), true);
    assert.equal(eng.isIgnored("sub/a.bak"), true);
    assert.equal(eng.isIgnored("sub/keep.bak"), false);
    assert.equal(eng.isIgnored("root.bak"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
