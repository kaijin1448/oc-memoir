#!/usr/bin/env node
// scripts/backfill-validity.cjs — 把正文里人眼用的「⚠️ YYYY-MM-DD 作废，替代 → X」
// 回填成结构化 frontmatter 字段（status / valid_from / invalidated_at / superseded_by）。
//
// 纪律：
//   - 只写 frontmatter，正文一个字节不动；
//   - 已有对应字段就跳过（幂等，可反复跑）；
//   - 写前把原文件备份到 %TEMP%\ocmemoir-validity-s4\backup\<相对路径>；
//   - --dry-run 只报待改清单。
//
// 用法：
//   node scripts/backfill-validity.cjs [--dry-run] [--book <memoryDir>] [--quiet]

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const MARKER_RE = /⚠️\s*(\d{4}-\d{2}-\d{2})\s*作废/;
const REPLACE_RE = /替代\s*→\s*(\S+)/;

const args = process.argv.slice(2);
const DRY = args.includes("--dry-run");
const QUIET = args.includes("--quiet");
const bookArgIdx = args.indexOf("--book");
const BOOK = bookArgIdx >= 0 && args[bookArgIdx + 1]
  ? path.resolve(args[bookArgIdx + 1])
  : path.resolve(__dirname, "..", "..", "memory");

const BACKUP_ROOT = path.join(os.tmpdir(), "ocmemoir-validity-s4", "backup");

function walk(dir, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name.startsWith(".")) continue;
      walk(abs, out);
    } else if (e.isFile() && e.name.toLowerCase().endsWith(".md")) {
      out.push(abs);
    }
  }
  return out;
}

// 只扫 projects / decisions / ref 三个域
function collectFiles() {
  const files = [];
  for (const sub of ["20-projects", "30-decisions"]) walk(path.join(BOOK, sub), files);
  for (const f of walk(path.join(BOOK, "ref"))) files.push(f);
  return files;
}

function splitFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { fm: null, rest: text, eol: text.includes("\r\n") ? "\r\n" : "\n" };
  const eol = m[0].includes("\r\n") ? "\r\n" : "\n";
  return { fm: m[1], rest: text.slice(m[0].length), eol };
}

function fmHas(fm, key) {
  if (fm == null) return false;
  return new RegExp("^" + key + "\\s*:", "m").test(fm);
}

function localDate(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function titleDate(body) {
  for (const line of body.split(/\r?\n/)) {
    if (!/^\s{0,3}#{1,6}\s/.test(line)) continue;
    const m = line.match(/(\d{4}-\d{2}-\d{2})/);
    if (m) return m[1];
  }
  return "";
}

const changes = [];
const skipped = [];
const noMarker = [];

for (const file of collectFiles()) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    skipped.push({ file, why: "unreadable" });
    continue;
  }
  const rel = path.relative(BOOK, file).replace(/\\/g, "/");
  const { fm, rest, eol } = splitFrontmatter(text);
  const body = rest;

  const mm = body.match(MARKER_RE);
  if (!mm) {
    noMarker.push(rel);
    continue;
  }

  const invalidatedAt = mm[1];
  // 替代目标取「标记所在行」
  const markerLine = body.split(/\r?\n/).find((l) => MARKER_RE.test(l)) || "";
  const rm = markerLine.match(REPLACE_RE);
  const supersededBy = rm ? rm[1].replace(/`/g, "").trim() : "";

  let validFrom = titleDate(body);
  if (!validFrom) {
    try {
      validFrom = localDate(fs.statSync(file).mtime);
    } catch {
      validFrom = invalidatedAt;
    }
  }

  const wanted = [
    ["status", "superseded"],
    ["valid_from", validFrom],
    ["invalidated_at", invalidatedAt],
  ];
  if (supersededBy) wanted.push(["superseded_by", supersededBy]);

  const toAdd = wanted.filter(([k]) => !fmHas(fm, k));
  if (!toAdd.length) {
    skipped.push({ file: rel, why: "already-full" });
    continue;
  }

  const lines = fm == null ? [] : fm.split(/\r?\n/);
  for (const [k, v] of toAdd) lines.push(`${k}: ${v}`);
  const head = `---${eol}${lines.join(eol)}${eol}---${eol}`;
  const next = head + rest;

  changes.push({ file, rel, toAdd, validFrom, invalidatedAt, supersededBy });

  if (DRY) continue;

  // 备份（保留相对路径结构）
  const bak = path.join(BACKUP_ROOT, rel);
  fs.mkdirSync(path.dirname(bak), { recursive: true });
  if (!fs.existsSync(bak)) fs.writeFileSync(bak, text, "utf8");

  fs.writeFileSync(file, next, "utf8");
}

const show = (c) =>
  `  ${c.rel}${c.toAdd.length ? "  +" + c.toAdd.map(([k, v]) => `${k}=${v}`).join(" ") : ""}`;

if (!QUIET) {
  console.log(`book: ${BOOK}`);
  console.log(`${DRY ? "[dry-run] 待改" : "已改"} ${changes.length} 页：`);
  for (const c of changes) console.log(show(c));
  const dup = skipped.filter((s) => s.why === "already-full");
  if (dup.length) {
    console.log(`跳过（字段已齐） ${dup.length} 页：`);
    for (const s of dup) console.log(`  ${s.file}`);
  }
  const bad = skipped.filter((s) => s.why !== "already-full");
  if (bad.length) {
    console.log(`跳过（读不了） ${bad.length} 页：`);
    for (const s of bad) console.log(`  ${s.file}`);
  }
  if (!DRY && changes.length) console.log(`备份：${BACKUP_ROOT}`);
}

process.exitCode = 0;
