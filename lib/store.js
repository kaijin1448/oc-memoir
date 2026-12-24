// lib/store.js — 记忆册的读写入层：分档落盘、写入门、索引维护
//
// 设计依据（都在 README 的"为什么"里）：
//   - 写入只拦三类：遥测快照 / 结构缺失 / 高度重复。不拦文风。
//   - 每写一条，同时维护 MEMORY.md 的「最近」清单（最多 5 条）。
//   - 所有写操作幂等、可审计：文件名确定，重复写同一标题会走"已存在"分支。

import fs from "node:fs";
import { atomicWriteFileSync, withBookLock } from "./file-lock.js";
import path from "node:path";
import { appendAutoRule } from "./rules.js";
import { walkMarkdown } from "./book.js";
import { invalidate as invalidateIndex } from "./sqlite-index.js";

export const TIERS = ["preference", "project", "decision", "note", "pitfall"];

// MEMORY.md 是索引，不是内容：超限只提示，不截断（截断会丢人写的段落）
export const INDEX_MAX_LINES = 200;
export const INDEX_MAX_BYTES = 25600;

/**
 * 量一份索引文本的体积，用于 doctor / 写回执的硬闸提示。
 * @param {string} text
 * @returns {{lines:number, bytes:number, blankLines:number, over:boolean}}
 */
export function indexHealth(text) {
  const s = String(text ?? "");
  const rows = s.split(/\r?\n/);
  return {
    lines: rows.length,
    bytes: Buffer.byteLength(s, "utf8"),
    blankLines: rows.filter((l) => l.trim() === "").length,
    over: rows.length > INDEX_MAX_LINES || Buffer.byteLength(s, "utf8") > INDEX_MAX_BYTES,
  };
}

const TIER_DIR = {
  preference: "10-profile",
  project: "20-projects",
  decision: "30-decisions",
  note: "40-daily",
  pitfall: "ref",
};

// 遥测门只拦「指标 + 数值」形态的遥测快照，不拦谈论 mtime / pid / hash / exit code 概念的工程结论或踩坑。
const TELEMETRY = [
  /\bmtime\s*[:=]?\s*\d{5,}/i,                          // mtime 带数值时间戳
  /\bpid\s*[:=#]?\s*\d{2,}\b/i,                        // pid 带具体进程号
  /exit\s*code\s*[:=]?\s*[-+]?\d+\b/i,                // exit code 带具体数值
  /\bhash\s*[:=#]\s*[0-9a-f]{7,}\b/i,                  // hash: 9f8e7d6 形式
  /通过率\s*[:：]?\s*\d+(\.\d+)?\s*%?/,              // 通过率带百分比/数值
  /耗时\s*[:：]?\s*\d+(\.\d+)?\s*(ms|毫秒|秒|s)(?![a-z])/i, // 耗时带数值与单位
  /\bpass(ed)?\s*\d+\s*\/\s*\d+/i,                 // passed 3/5 形式
];

export function today(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function slugify(s, max = 40) {
  return String(s || "untitled")
    .replace(/[\\/:*?"<>|]/g, "")
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max) || "untitled";
}

function bigrams(s) {
  const t = String(s).replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, "").toLowerCase();
  const out = new Set();
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
}

function similarity(a, b) {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

function appendOnce(file, block, marker) {
  ensureDir(path.dirname(file));
  let prev = "";
  try {
    prev = fs.readFileSync(file, "utf8");
  } catch {
    /* 新文件 */
  }
  if (marker && prev.includes(marker)) return { file, skipped: "duplicate-marker" };
  const body = (prev ? (prev.endsWith("\n") ? prev : prev + "\n") : "") + block;
  atomicWriteFileSync(file, body);
  return { file, skipped: "" };
}

/** 收集某档目录下所有条目的标题行（去掉 # 和前置编号），用于查重 */
function headingsIn(dir) {
  const out = [];
  const walk = (d, depth = 0) => {
    if (depth > 3) return;
    let items = [];
    try {
      items = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const it of items) {
      if (it.name.startsWith(".")) continue;
      const p = path.join(d, it.name);
      if (it.isDirectory()) walk(p, depth + 1);
      else if (it.name.toLowerCase().endsWith(".md")) {
        let text = "";
        try {
          text = fs.readFileSync(p, "utf8");
        } catch {
          continue;
        }
        for (const line of text.split(/\r?\n/)) {
          const t = line.trim();
          if (!t.startsWith("#")) continue;
          const body = t
            .replace(/^#+\s*/, "")
            .replace(/^[A-Za-z]{1,6}-?\d{0,12}\s+/, "") // 去掉 ABC-123 / 20260101-01 / ENV-26010101
            .trim();
          if (body) out.push(body);
        }
      }
    }
  };
  walk(dir);
  return out;
}

/** 收集 book 里所有条目的纯文本，用于查重 */
export function allText(bookDir) {
  const parts = [];
  const walk = (dir, depth = 0) => {
    if (depth > 4) return;
    let items = [];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const it of items) {
      if (it.name.startsWith(".")) continue;
      const p = path.join(dir, it.name);
      if (it.isDirectory()) walk(p, depth + 1);
      else if (it.name.toLowerCase().endsWith(".md")) {
        try {
          parts.push(fs.readFileSync(p, "utf8"));
        } catch {
          /* ignore */
        }
      }
    }
  };
  walk(bookDir);
  return parts.join("\n");
}

/** 索引：MEMORY.md 的「最近 5 条」
 *  写前把末尾连续空行收敛成一个换行——否则每写一次尾巴就长一行空白。 */
function writeIndexFile(file, out) {
  const text = String(out).replace(/\s+$/, "\n");
  atomicWriteFileSync(file, text);
  return indexHealth(text);
}

function touchIndex(bookDir, line) {
  const file = path.join(bookDir, "MEMORY.md");
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    text = "# MEMORY · 工作记忆索引\n\n## 最近 5 条（新→旧）\n\n";
  }
  const sep = "## 最近 5 条（新→旧）";
  const at = text.indexOf(sep);
  if (at < 0) {
    return writeIndexFile(file, text.replace(/\s*$/, "\n\n") + sep + "\n\n- " + line + "\n");
  }
  const head = text.slice(0, at + sep.length);
  const after = text.slice(at + sep.length);
  // 「最近 5 条」只到下一个二级标题为止；后面的「索引」段原样保留
  const next = after.search(/\n##\s/);
  const section = next >= 0 ? after.slice(0, next) : after;
  const tail = next >= 0 ? after.slice(next) : "";
  const existing = section
    .split(/\r?\n/)
    .filter((l) => l.trim().startsWith("-"))
    .map((l) => l.trim());
  const merged = ["- " + line, ...existing.filter((l) => l !== "- " + line)].slice(0, 5);
  const out = head + "\n\n" + merged.join("\n") + (tail ? "\n" + tail.replace(/^\n+/, "") : "") + "\n";
  return writeIndexFile(file, out);
}

/** 在 frontmatter 行数组里设字段：已有则覆盖，没有则追加 */
function setFmField(lines, key, value) {
  const re = new RegExp("^" + key + "\\s*:");
  const i = lines.findIndex((l) => re.test(l));
  const line = `${key}: ${value}`;
  if (i >= 0) lines[i] = line;
  else lines.push(line);
}

function fmValue(lines, key) {
  const re = new RegExp("^" + key + "\\s*:\\s*(.+)$");
  for (const l of lines) {
    const m = l.match(re);
    if (m) return m[1].trim();
  }
  return "";
}

/**
 * 给一页打文件级 modified 时间戳（ISO）。有 frontmatter 就覆盖/追加字段，
 * 没有就在文件头插一个新的 frontmatter 块。项目页是聚合文件，靠它判新鲜度。
 */
function upsertModified(file, iso) {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (fm) {
    const lines = fm[1].split(/\r?\n/);
    setFmField(lines, "modified", iso);
    atomicWriteFileSync(file, `---\n${lines.join("\n")}\n---\n` + text.slice(fm[0].length));
    return iso;
  }
  atomicWriteFileSync(file, `---\nmodified: ${iso}\n---\n` + text);
  return iso;
}

/**
 * 把旧的页标成「已作废，替代 → 新页」，原文保留可追溯。
 * 同时写结构化有效期：status / valid_from / invalidated_at / superseded_by，
 * 让检索能按 as_of 日期回看「某天的结论是什么」。正文首行的 ⚠️ 标记保留（人眼用）。
 */
function markSupersededImpl(bookDir, ref, newRel, stamp = today()) {
  if (!ref) return { ok: false, reason: "no-ref" };
  const file = resolveEntryFile(bookDir, ref);
  if (!file) return { ok: false, reason: "not-found" };
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { ok: false, reason: "unreadable" };
  }

  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  const lines = fm ? fm[1].split(/\r?\n/) : [];
  const rest = fm ? text.slice(fm[0].length) : text;

  // valid_from 优先取旧页原有值，其次 frontmatter 的 updated，最后文件 mtime
  let validFrom = fmValue(lines, "valid_from");
  if (!validFrom) validFrom = fmValue(lines, "updated");
  if (!validFrom) {
    try {
      validFrom = today(fs.statSync(file).mtime);
    } catch {
      validFrom = stamp;
    }
  }

  setFmField(lines, "status", "superseded");
  setFmField(lines, "valid_from", validFrom);
  setFmField(lines, "invalidated_at", stamp);
  setFmField(lines, "superseded_by", newRel);

  const hadMarker = /作废[，,]\s*替代/.test(text);
  const marker = hadMarker ? "" : `> ⚠️ ${stamp} 作废，替代 → ${newRel}\n\n`;
  const head = `---\n${lines.join("\n")}\n---\n`;
  atomicWriteFileSync(file, head + marker + rest);
  return { ok: true, file, already: hadMarker, validFrom, invalidatedAt: stamp };
}

function resolveEntryFile(bookDir, ref) {
  const s = String(ref || "").trim();
  if (!s) return "";
  const direct = path.isAbsolute(s) ? s : path.join(bookDir, s);
  try {
    if (fs.statSync(direct).isFile()) return direct;
  } catch {
    /* 继续按编号找 */
  }
  for (const f of walkMarkdown(bookDir)) {
    const rel = path.relative(bookDir, f).replace(/\\/g, "/");
    const base = path.basename(f, ".md");
    const key = s.replace(/\\/g, "/").replace(/\.md$/i, "");
    if (rel === key || base === key || base.startsWith(key) || rel.includes(key)) return f;
  }
  return "";
}

/** 读一页的元信息（给 CLI / 审计用）：档位、标题、是否作废、替代目标 */
export function pageMeta(file, bookDir) {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const rel = path.relative(bookDir, file).replace(/\\/g, "/");
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const status = fm && (fm[1].match(/^status:\s*(\S+)/m) || [])[1];
  const sup = text.match(/作废[，,]\s*替代\s*→\s*(\S+)/);
  const h1 = text.match(/^#+\s+(.+)$/m);
  return {
    rel,
    title: (h1 ? h1[1] : path.basename(file, ".md")).replace(/^\d{8}-\d{2}\s+/, "").trim(),
    status: status || "",
    superseded: /作废[，,]\s*替代/.test(text) || status === "superseded",
    supersededBy: sup ? sup[1] : "",
  };
}

/**
 * 写一条记忆。
 * @returns {{ok:boolean, ok2?:boolean, file?:string, reason?:string, hint?:string, id?:string}}
 */
function writeImpl({ bookDir, tier, title, text, tags, aliases, supersedes }) {
  if (!bookDir) return { ok: false, reason: "no-book" };
  if (!TIERS.includes(tier)) return { ok: false, reason: "bad-tier", hint: "可用：" + TIERS.join(" / ") };

  const body = String(text || "").trim();
  if (!body) return { ok: false, reason: "empty" };
  if (tier === "decision" && body.length < 20) {
    return { ok: false, reason: "decision-needs-body", hint: "决策要写清「为什么这么定」，至少一句理由" };
  }

  const tele = TELEMETRY.find((re) => re.test(body));
  if (tele) {
    return {
      ok: false,
      reason: "telemetry",
      hint: "遥测快照（mtime/哈希/PID/通过率/耗时）三个月后没人查，不记。要记就记结论。",
    };
  }

  const ref = path.join(bookDir, TIER_DIR[tier]);
  ensureDir(ref);

  // 查重：标题跟同档已有条目的标题比（逐条比，不要跟整篇正文比）
  if (title) {
    const sig = String(title).trim();
    const heads = headingsIn(ref);
    let worst = 0;
    for (const h of heads) {
      const s = h.includes(sig) ? 1 : similarity(sig, h); // 标题带编号前缀时用包含判断
      if (s > worst) worst = s;
    }
    if (worst >= 0.9) {
      return {
        ok: false,
        reason: "duplicate",
        hint: "已有高度相似条目（标题相似度 " + worst.toFixed(2) + "），先 memory_search 看看，能补充就别新写",
      };
    }
  }

  const stamp = today();
  const iso = new Date().toISOString();
  const slug = slugify(title || body.slice(0, 30));
  const tagLine = tags && tags.length ? `tags: [${tags.join(", ")}]` : "";
  const aliasLine = Array.isArray(aliases) && aliases.length ? `aliases: [${aliases.join(", ")}]` : "";
  const supLine = supersedes ? `supersedes: ${String(supersedes).replace(/^.*[\\/]/, "").replace(/\.md$/, "")}` : "";
  const fm = ["---", `tier: ${tier}`, tagLine, aliasLine, supLine, `updated: ${stamp}`, `modified: ${iso}`, `valid_from: ${stamp}`, "---"]
    .filter(Boolean)
    .join("\n");

  let result;
  if (tier === "note") {
    result = appendOnce(
      path.join(ref, `${stamp}.md`),
      `\n- ${stamp} ${body}${tags && tags.length ? "　`#" + tags.join("` `#") + "`" : ""}\n`,
      body.slice(0, 24),
    );
  } else if (tier === "preference") {
    result = appendOnce(path.join(ref, "preferences.md"), `\n- ${body}${tagLine ? "　" + tagLine : ""}\n`, body.slice(0, 24));
  } else if (tier === "project") {
    const file = path.join(ref, `${slug}.md`);
    result = appendOnce(file, `\n## ${stamp} ${title || ""}\n\n- ${body.replace(/\n/g, "\n- ")}\n`, body.slice(0, 24));
    if (!result.skipped) upsertModified(file, iso);
  } else if (tier === "decision") {
    const dayPrefix = stamp.replace(/-/g, "") + "-";
    const seqRe = /^(\d{8})-(\d+)-/;
    let maxSeq = 0;
    for (const f of fs.readdirSync(ref)) {
      const m = f.match(seqRe);
      if (m && m[1] + "-" === dayPrefix) maxSeq = Math.max(maxSeq, Number(m[2]) || 0);
    }
    let seq = maxSeq + 1;
    let id = "", file = "";
    do {
      id = dayPrefix + String(seq++).padStart(2, "0");
      file = path.join(ref, `${id}-${slug}.md`);
    } while (fs.existsSync(file));
    result = appendOnce(
      file,
      `${fm}\n# ${id} ${title || slug}\n\n${body}\n`,
      `# ${id} `,
    );
  } else {
    // pitfall：带 ID 的条目，recall 靠它命中
    const base = (tags && tags[0]) || "PIT";
    const tagPart = base.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6) || "PIT";
    const yy = stamp.replace(/-/g, "").slice(2);
    const tailRe = new RegExp("-" + yy + "(\\d{2,})\\.md$", "i");
    let maxSeq = 0;
    for (const f of fs.readdirSync(ref)) {
      const m = f.match(tailRe);
      if (m) maxSeq = Math.max(maxSeq, Number(m[1]) || 0);
    }
    let seq = maxSeq + 1;
    let id = "", file = "";
    do {
      id = `${tagPart}-${yy}${String(seq++).padStart(2, "0")}`;
      file = path.join(ref, `${id}.md`);
    } while (fs.existsSync(file));
    result = appendOnce(
      file,
      `${fm}\n### ${id} ${title || slug}\n\n${body.replace(/\n/g, "\n")}\n`,
      `### ${id} `,
    );
    if (!result.skipped) {
      const index = touchIndex(bookDir, `${stamp} \`${id}\` ${title || slug}`);
      const rule = appendAutoRule(bookDir, { id, title: title || "", tags: tags || [], body });
      const sup = supersedes
        ? markSuperseded(bookDir, supersedes, path.relative(bookDir, file).replace(/\\/g, "/"), stamp)
        : null;
      try {
        invalidateIndex(bookDir);
      } catch {
        /* ignore */
      }
      return { ...result, ok: true, id, rule, superseded: sup, index };
    }
    return { ...result, ok: false, reason: "duplicate", id };
  }

  if (result.skipped) return { ok: false, reason: result.skipped, file: result.file };
  const index = touchIndex(bookDir, `${stamp} ${tier} · ${(title || body).slice(0, 40)}`);
  const sup = supersedes
    ? markSuperseded(bookDir, supersedes, path.relative(bookDir, result.file).replace(/\\/g, "/"), stamp)
    : null;
  try {
    invalidateIndex(bookDir);
  } catch {
    /* ignore */
  }
  return { ...result, ok: true, superseded: sup, index };
}

export function markSuperseded(bookDir, ref, newRel, stamp = today()) {
  return withBookLock(bookDir, () => markSupersededImpl(bookDir, ref, newRel, stamp));
}

export function write(args = {}) {
  return withBookLock(args?.bookDir, () => writeImpl(args));
}

/** 目录骨架 */
export function scaffold(bookDir) {
  const made = [];
  const dirs = [
    "",
    "10-profile",
    "20-projects",
    "30-decisions",
    "40-daily",
    "50-weekly",
    "archive",
    "ref",
  ];
  for (const d of dirs) {
    const p = path.join(bookDir, d);
    ensureDir(p);
    made.push(p);
  }
  return made;
}
