// lib/book.js — memory book 的加载与召回（纯函数，不依赖宿主，便于单测）
//
// Book 格式约定（最小契约）：
//   目录下任意 *.md，条目以三级标题开头：   ### <ID> <标题>
//   ID 允许字母或数字开头、前缀不含连字符、以 -数字 结尾
//   条目正文为标题到下一个标题之间的内容，按 "- " 开头的列表行组织最好
//   规则文件 recall-rules.json：{ enabled, maxEntries, maxChars, rules:[{match:[],ids:[]}] }

import fs from "node:fs";
import path from "node:path";

export const ENTRY_RE = /^###\s+([A-Za-z0-9][A-Za-z0-9_.]*-\d+)\s+([^\n]*)$/gm;
const SKIP_DIRS = new Set(["node_modules", ".git", ".svn", ".hg", "dist", "build"]);

export function walkMarkdown(dir, out = [], depth = 0) {
  if (depth > 6) return out;
  let items;
  try {
    items = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const it of items) {
    if (it.name.startsWith(".")) continue;
    const p = path.join(dir, it.name);
    if (it.isDirectory()) {
      if (SKIP_DIRS.has(it.name)) continue;
      walkMarkdown(p, out, depth + 1);
    } else if (it.isFile() && it.name.toLowerCase().endsWith(".md")) {
      out.push(p);
    }
  }
  return out;
}

/** 解析一本 book：返回 Map<ID, {body, file, title}> */
export function loadBook(dir) {
  const entries = new Map();
  if (!dir || !fs.existsSync(dir)) return entries;

  for (const file of walkMarkdown(dir)) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const matches = [...text.matchAll(ENTRY_RE)];
    for (let i = 0; i < matches.length; i++) {
      const id = matches[i][1];
      const title = (matches[i][2] || "").trim();
      const start = matches[i].index + matches[i][0].length;
      const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
      const body = text.slice(start, end).trim();
      if (!entries.has(id)) entries.set(id, { body, file, title });
    }
  }
  return entries;
}

function sleepSyncMs(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ }
}

export function loadRules(file, retries = 3) {
  const maxAttempts = Math.max(1, Number(retries) || 1);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("rules-not-object");
      return {
        enabled: raw.enabled !== false,
        maxEntries: Math.max(1, Number(raw.maxEntries) || 2),
        maxChars: Math.max(120, Number(raw.maxChars) || 600),
        rules: Array.isArray(raw.rules) ? raw.rules : [],
      };
    } catch {
      if (attempt + 1 < maxAttempts) sleepSyncMs(12 * (attempt + 1));
    }
  }
  // 读取失败（外部编辑器写坏/半截文件）只停用规则匹配，绝不关掉卡片与提及召回（enabled 保持 true）
  return { enabled: true, maxEntries: 2, maxChars: 600, rules: [], error: "rules-unreadable" };
}

/** 轻量跨进程变更指纹：用于即时失效缓存，发现另一 Harness 刚写入的记忆与规则 */
export function bookStamp(dir) {
  if (!dir) return "";
  let out = "";
  for (const rel of ["MEMORY.md", "recall-rules.json", "10-profile", "20-projects", "30-decisions", "ref", "50-weekly"]) {
    try {
      const st = fs.statSync(path.join(dir, rel));
      out += rel + ":" + st.mtimeMs + ":" + st.size + ";";
    } catch {
      out += rel + ":x;";
    }
  }
  return out;
}

/** 从条目正文里挑最有用的几行（正确做法优先，其次现象/规则） */
export function pickLines(body, maxChars = 240) {
  const lines = String(body).split(/\r?\n/);
  const wanted = ["- 正确做法", "- 铁律", "- 结论", "- 现象", "- 关键坑"];
  const picked = [];
  for (const key of wanted) {
    const hit = lines.find((l) => l.trim().startsWith(key));
    if (hit) picked.push(hit.trim());
  }
  let out = picked.join("\n");
  if (!out) out = lines.filter((l) => l.trim().startsWith("- ")).slice(0, 3).join("\n");
  if (!out) out = lines.filter((l) => l.trim()).slice(0, 2).join("\n");
  return out.length > maxChars ? out.slice(0, maxChars) + "…" : out;
}

/** 按症状词匹配规则，命中词越「少见」权重越高（IDF），避免「乱码」这类大众词压过专有词 */
export function matchRules(rules, text) {
  const t = String(text || "").toLowerCase();
  if (t.length < 3) return [];

  // 每个特征词出现在多少条规则里
  const df = new Map();
  for (const r of rules) {
    if (!r || !Array.isArray(r.match)) continue;
    for (const tok of new Set(r.match.map((x) => String(x).toLowerCase()))) {
      df.set(tok, (df.get(tok) || 0) + 1);
    }
  }
  const total = Math.max(1, rules.length);

  const scored = [];
  for (const r of rules) {
    if (!r || !Array.isArray(r.match) || !Array.isArray(r.ids)) continue;
    let hits = 0;
    let weight = 0;
    let maxLen = 0;
    for (const token of r.match) {
      const tok = String(token || "").toLowerCase();
      if (!tok || !t.includes(tok)) continue;
      hits++;
      maxLen = Math.max(maxLen, [...tok].length);
      weight += 1 + Math.log(total / (df.get(tok) || 1));
    }
    if (hits > 0) scored.push({ hits, weight, maxLen, ids: r.ids });
  }
  scored.sort((a, b) => b.weight - a.weight || b.maxLen - a.maxLen || b.hits - a.hits);
  return scored;
}

/**
 * 组装注入文本。返回 { block, ids }。
 * 未命中返回 { block: "", ids: [] }。
 */
export function recall({ entries, cfg, text, header = "【记忆召回 · 自动】命中历史记录（详文见 book 原文）" }) {
  const scored = matchRules(cfg.rules, text);
  if (!scored.length) return { block: "", ids: [] };

  const ids = [];
  for (const s of scored) {
    for (const id of s.ids) {
      if (!ids.includes(id)) ids.push(id);
      if (ids.length >= cfg.maxEntries) break;
    }
    if (ids.length >= cfg.maxEntries) break;
  }

  const budget = cfg.maxChars - header.length - 8;
  const blocks = [];
  const used = [];
  let length = 0;
  for (const id of ids) {
    const e = entries.get(id);
    if (!e) continue;
    const seg = `${id}: ${pickLines(e.body, 240)}`.replace(/\n/g, " ｜ ");
    if (length + seg.length > budget) break;
    blocks.push(seg);
    used.push(id);
    length += seg.length;
  }
  if (!blocks.length) return { block: "", ids: [] };
  return { block: `${header}\n${blocks.join("\n")}`, ids: used };
}
