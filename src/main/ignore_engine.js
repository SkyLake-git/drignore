const fs = require("fs");
const path = require("path");

function normalizeRelPath(p) {
  let out = String(p || "").trim().replace(/\\/g, "/");
  while (out.startsWith("./")) out = out.slice(2);
  return out.replace(/^\/+|\/+$/g, "");
}

function escapeRegexChar(ch) {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegex(glob, anchored) {
  let out = "";
  let i = 0;
  const n = glob.length;
  while (i < n) {
    const c = glob[i];
    if (c === "*") {
      if (i + 1 < n && glob[i + 1] === "*") {
        if (i + 2 < n && glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
      } else {
        out += "[^/]*";
        i += 1;
      }
    } else if (c === "?") {
      out += "[^/]";
      i += 1;
    } else if (c === "[") {
      let j = i + 1;
      if (j < n && (glob[j] === "!" || glob[j] === "^")) j++;
      if (j < n && glob[j] === "]") j++;
      while (j < n && glob[j] !== "]") j++;
      if (j >= n) {
        out += "\\[";
        i += 1;
      } else {
        let stuff = glob.slice(i + 1, j).replace(/\\/g, "\\\\");
        if (stuff.startsWith("!")) stuff = "^" + stuff.slice(1);
        out += `[${stuff}]`;
        i = j + 1;
      }
    } else {
      out += escapeRegexChar(c);
      i += 1;
    }
  }
  return anchored ? `^${out}$` : `(?:^|/)${out}$`;
}

const SLASH_REGEX_RE = /^\/(.+)\/([a-zA-Z]*)$/;

function ruleMatches(rule, relPath, isDir) {
  const norm = normalizeRelPath(relPath);
  if (!norm) return false;

  let scoped = norm;
  if (rule.basePrefix) {
    const prefix = rule.basePrefix.replace(/\/+$/, "") + "/";
    if (!norm.startsWith(prefix)) return false;
    scoped = norm.slice(prefix.length);
  }

  if (rule.dirOnly) {
    const parts = scoped.split("/");
    for (let i = 1; i < parts.length; i++) {
      const ancestor = parts.slice(0, i).join("/");
      if (rule.pattern.test(ancestor)) return true;
    }
    return Boolean(isDir && rule.pattern.test(scoped));
  }
  return rule.pattern.test(scoped);
}

function parseRules(text, source = ".drignore", basePrefix = "") {
  const rules = [];
  const errors = [];
  const normBase = normalizeRelPath(basePrefix);
  const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNumber = idx + 1;
    const rawLine = lines[idx];
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    let negated = false;
    let work = line;
    if (work.startsWith("!")) {
      negated = true;
      work = work.slice(1).trim();
      if (!work) continue;
    }

    // 1. Explicit `re:<pattern>`
    if (work.startsWith("re:")) {
      const expr = work.slice(3);
      try {
        const pattern = new RegExp(expr);
        rules.push({ raw: line, lineNumber, source, negated, isRegex: true, dirOnly: false, basePrefix: normBase, pattern });
      } catch (err) {
        errors.push({ line_number: lineNumber, raw: rawLine, source, message: `正規表現エラー: ${err.message}` });
      }
      continue;
    }

    // 2. Slash-delimited regex `/pattern/flags`
    const m = SLASH_REGEX_RE.exec(work);
    if (m && !work.startsWith("//")) {
      const [, expr, flags] = m;
      const isExplicitRegex = Boolean(flags) || /[\^$\\()+|{}]/.test(expr);
      if (isExplicitRegex) {
        const badFlags = [...flags].filter((f) => !["i", "m", "s"].includes(f));
        if (badFlags.length > 0) {
          errors.push({
            line_number: lineNumber,
            raw: rawLine,
            source,
            message: `未対応の正規表現フラグ: ${badFlags.join("")} (使用可能: i, m, s)`,
          });
          continue;
        }
        try {
          const pattern = new RegExp(expr, flags);
          rules.push({ raw: line, lineNumber, source, negated, isRegex: true, dirOnly: false, basePrefix: normBase, pattern });
        } catch (err) {
          errors.push({ line_number: lineNumber, raw: rawLine, source, message: `正規表現エラー: ${err.message}` });
        }
        continue;
      }
    }

    // 3. .gitignore-style glob
    const dirOnly = work.endsWith("/");
    if (dirOnly) work = work.replace(/\/+$/, "");
    if (!work) continue;

    const anchored = work.startsWith("/") || work.includes("/");
    work = work.replace(/^\/+/, "");
    try {
      const pattern = new RegExp(globToRegex(work, anchored));
      rules.push({ raw: line, lineNumber, source, negated, isRegex: false, dirOnly, basePrefix: normBase, pattern });
    } catch (err) {
      errors.push({ line_number: lineNumber, raw: rawLine, source, message: `パターン変換エラー: ${err.message}` });
    }
  }
  return { rules, errors };
}

class IgnoreEngine {
  constructor(rules = [], errors = []) {
    this.rules = rules;
    this.errors = errors;
  }

  static fromText(text, source = ".drignore") {
    const { rules, errors } = parseRules(text, source, "");
    return new IgnoreEngine(rules, errors);
  }

  static loadForRoot(rootDir, globalRulesText = "", respectGitignore = true) {
    const allRules = [];
    const allErrors = [];
    if (String(globalRulesText || "").trim()) {
      const { rules, errors } = parseRules(globalRulesText, "グローバル設定", "");
      allRules.push(...rules);
      allErrors.push(...errors);
    }

    if (rootDir && fs.existsSync(rootDir)) {
      const discovered = [];
      const walk = (dir) => {
        let entries;
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (entry.isDirectory()) {
            if (entry.name === ".git" || entry.name === "node_modules") continue;
            walk(path.join(dir, entry.name));
          } else if (entry.name === ".drignore" || (respectGitignore && entry.name === ".gitignore")) {
            const relDir = path.relative(rootDir, dir);
            const relPrefix = relDir === "" ? "" : normalizeRelPath(relDir);
            const depth = relPrefix === "" ? 0 : relPrefix.split("/").length;
            const label = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
            discovered.push({ depth, relPrefix, isDrig: entry.name === ".drignore", fullPath: path.join(dir, entry.name), label });
          }
        }
      };
      walk(rootDir);

      discovered.sort((a, b) => {
        if (a.depth !== b.depth) return a.depth - b.depth;
        if (a.relPrefix !== b.relPrefix) return a.relPrefix.localeCompare(b.relPrefix);
        return Number(a.isDrig) - Number(b.isDrig);
      });

      for (const item of discovered) {
        try {
          const content = fs.readFileSync(item.fullPath, "utf8");
          const { rules, errors } = parseRules(content, item.label, item.relPrefix);
          allRules.push(...rules);
          allErrors.push(...errors);
        } catch {
          // ignore unreadable rule file
        }
      }
    }
    return new IgnoreEngine(allRules, allErrors);
  }

  evaluate(relPath, isDir = false) {
    const norm = normalizeRelPath(relPath);
    if (!norm) return { ignored: false, summary: "同期対象（一致ルールなし）" };

    let ignored = false;
    let matched = null;
    for (const rule of this.rules) {
      if (ruleMatches(rule, norm, isDir)) {
        ignored = !rule.negated;
        matched = rule;
      }
    }
    if (!matched) {
      return { ignored: false, summary: "同期対象（一致ルールなし）" };
    }
    const label = ignored ? "除外" : "同期対象（例外ルールで再包含）";
    return {
      ignored,
      rule_raw: matched.raw,
      rule_source: matched.source,
      rule_line: matched.lineNumber,
      summary: `${label}: ${matched.raw} (${matched.source}:${matched.lineNumber})`,
    };
  }

  isIgnored(relPath, isDir = false) {
    return this.evaluate(relPath, isDir).ignored;
  }
}

module.exports = { IgnoreEngine, normalizeRelPath, parseRules };
