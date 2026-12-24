// lib/rules.js — 自动维护 recall-rules.json
//
// 背景：症状召回依赖 recall-rules.json 里的「特征词 → 条目 ID」。过去这张表要人手写，
// 新写的坑不补规则就永远召回不到（漂移）。现在 memory_write 写完 pitfall 就自动补一条，
// backfill 可以给存量条目补规则。
//
// 规则只增不删；重复（同一 ID 已有规则）直接跳过。单条最多 6 个特征词，
// 太通用的词在 STOP 里，避免「成本」「文件」一出现就召回一堆。

import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync, withBookLock } from "./file-lock.js";

const STOP = new Set([
  "the", "and", "for", "with", "com", "exe", "app", "http", "https", "www",
  "问题", "文件", "使用", "可以", "需要", "方法", "处理", "保存", "注意", "不要",
  "正确", "做法", "现象", "根因", "原因", "解决", "出现", "时候", "这里", "那个",
  "md", "doc", "txt", "csv", "file", "node", "ps", "bin", "local", "update", "config",
]);

// 单靠这些词命中说明不了什么（到处都是），必须搭配一个更有区分度的词才建规则
const GENERIC = new Set([
  "python", "node", "npm", "bun", "ps", "bash", "cmd", "powershell", "wps", "pptx",
  "xlsx", "docx", "pdf", "md", "txt", "csv", "json", "html", "com", "exe", "app",
  "url", "http", "api", "git", "docker", "sqlite", "db", "sql", "windows", "win",
  "localhost", "tcp", "port", "file", "path",
]);

// 英文功能词：出现频率太高，做特征词只会带来噪音
const EN_STOP = new Set([
  "is", "not", "true", "false", "null", "next", "call", "home", "path", "tool", "hook",
  "agent", "internal", "file", "line", "name", "type", "data", "test", "value", "error",
  "page", "mode", "user", "item", "list", "map", "set", "get", "put", "add", "run",
  "new", "old", "use", "all", "any", "and", "the", "for", "with", "from", "into",
  "version", "string", "code", "function", "dir", "message", "open", "stable", "cannot",
  "where", "expected", "edit", "split", "on", "in", "to", "of", "at", "by", "as", "or",
]);

function zhLen(s) {
  return [...String(s)].length;
}

/** 从标题 / 标签 / 正文里挑出可以用作症状召回的特征词 */
export function deriveTokens({ title = "", tags = [], body = "" } = {}) {
  const out = [];
  const seen = new Set();
  const add = (t) => {
    let s = String(t || "").trim().toLowerCase();
    // 去掉反引号/引号/括号等首尾噪声，避免造出 "`& gbrai" 这种词
    s = s.replace(/^[^a-z0-9\u4e00-\u9fff]+/, "").replace(/[^a-z0-9\u4e00-\u9fff]+$/, "");
    if (!s || /\s/.test(s)) return "";
    if (STOP.has(s) || EN_STOP.has(s)) return "";
    if (s.length < 3) return "";
    if (seen.has(s)) return "";
    seen.add(s);
    out.push(s);
    return s;
  };
  const tagTokens = [];

  for (const tag of tags || []) {
    const tok = add(String(tag).replace(/^#/, "").split("/").pop());
    if (tok) tagTokens.push(tok);
  }
  for (const m of String(title).matchAll(/[A-Za-z][A-Za-z0-9_.+-]{1,}/g)) add(m[0]);
  // 中文标题取前 8 个字当特征词：用户复述症状时往往就是这几个字。
  // 含引号/反引号的片段跳过，避免造出残句。
  for (const chunk of String(title).split(/[·：:（）()、，,。！!？?\/|\s]+/)) {
    const c = chunk.trim();
    if (!c) continue;
    if (/[`"'“”‘’「」『』]/.test(c)) continue;
    if (/^[\u4e00-\u9fff]+$/.test(c) && zhLen(c) >= 6) add([...c].slice(0, 8).join(""));
  }
  // 「现象：」这一段通常就是复现时最容易命中的描述
  const phen = String(body).match(/现象[：:]\s*(.+)/);
  if (phen) {
    for (const chunk of phen[1].split(/[，,。；;：:、]/)) {
      const c = chunk.trim();
      if (!c) continue;
      // 中英混排的句子只取英文词，别把整句中文当特征词
      if (/[\u4e00-\u9fff]/.test(c) && /[a-z]/i.test(c)) {
        for (const m of c.matchAll(/[A-Za-z][A-Za-z0-9_.+-]{2,}/g)) add(m[0]);
        continue;
      }
      if (!/[0-9]/.test(c)) add(zhLen(c) > 10 ? [...c].slice(0, 8).join("") : c);
      if (out.length >= 6) break;
    }
  }
  const tokens = out.slice(0, 8);
  // 有区分度的词才配进 match；全是通用词（python/wps/opencode…）宁可不要这条规则。
  // 用户显式给的 tags 例外：那是他明确要求的症状词。
  const strong = tokens.filter((t) => tagTokens.includes(t) || !GENERIC.has(t));
  return strong.slice(0, 6);
}

function readRules(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object") throw new Error("bad");
    if (!Array.isArray(raw.rules)) raw.rules = [];
    return raw;
  } catch {
    return null;
  }
}

/**
 * 给一条 pitfall 补召回规则。
 * @returns {{added:boolean, tokens?:string[], reason?:string, file?:string}}
 */
function appendAutoRuleImpl(bookDir, { id, title, tags, body, maxRules = 400, refreshAuto = false } = {}) {
  if (!bookDir || !id) return { added: false, reason: "bad-input" };
  const file = path.join(bookDir, "recall-rules.json");
  const raw = readRules(file) || {
    _note: "自动召回规则：match 放症状特征词（小写子串），ids 指向 ref/ 里条目的编号。",
    enabled: true,
    maxEntries: 2,
    maxChars: 600,
    rules: [],
  };

  const existing = raw.rules.find((r) => r && Array.isArray(r.ids) && r.ids.includes(id));
  if (existing) {
    if (!(refreshAuto && existing.auto)) return { added: false, reason: "exists", file };
    const tokens = deriveTokens({ title, tags, body });
    if (!tokens.length) return { added: false, reason: "no-tokens", file };
    existing.match = tokens;
    existing.updated = new Date().toISOString().slice(0, 10);
    atomicWriteFileSync(file, JSON.stringify(raw, null, 2) + "\n");
    return { added: false, updated: true, tokens, file };
  }
  if (raw.rules.length >= maxRules) return { added: false, reason: "too-many", file };

  const tokens = deriveTokens({ title, tags, body });
  if (!tokens.length) return { added: false, reason: "no-tokens", file };

  raw.rules.push({
    match: tokens,
    ids: [id],
    auto: true,
    created: new Date().toISOString().slice(0, 10),
  });
  atomicWriteFileSync(file, JSON.stringify(raw, null, 2) + "\n");
  return { added: true, tokens, file };
}

/** 给存量 pitfall 条目补规则（缺规则的才补；refreshAuto 时连自动规则一起刷新） */
export function appendAutoRule(bookDir, args = {}) {
  return withBookLock(bookDir, () => appendAutoRuleImpl(bookDir, args));
}

export function backfillRules(bookDir, entries, opts = {}) {
  return withBookLock(bookDir, () => backfillRulesImpl(bookDir, entries, opts));
}

function backfillRulesImpl(bookDir, entries, { refreshAuto = false } = {}) {
  const added = [];
  const updated = [];
  const skipped = [];
  for (const [id, e] of entries) {
    let tags = [];
    try {
      const text = fs.readFileSync(e.file, "utf8");
      const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      const tagLine = fm && fm[1].match(/^tags:\s*\[([^\]]*)\]/m);
      if (tagLine) tags = tagLine[1].split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    } catch {
      /* 读不到就只靠标题/正文 */
    }
    const r = appendAutoRule(bookDir, { id, title: e.title, body: e.body, tags, refreshAuto });
    if (r.added) added.push({ id, tokens: r.tokens });
    else if (r.updated) updated.push({ id, tokens: r.tokens });
    else skipped.push({ id, reason: r.reason });
  }
  return { added, updated, skipped };
}
