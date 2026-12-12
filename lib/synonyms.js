// lib/synonyms.js — 同义词查询扩展：内置极小核心组 + <book>/synonyms.json 自定义
//
// 定位：别名（aliases）管「项目专有叫法」，这里只给「通用近义词」兜底。
// 内置组故意很少；领域同义词写进 <book>/synonyms.json，不改代码。
//
// synonyms.json 两种写法都认：
//   [["功耗墙", "功耗上限", "power limit"], ["掉帧", "卡顿"]]
//   { "enabled": true, "builtin": true, "maxPerToken": 2, "groups": [[...], [...]] }
//
// 同义词只用于「把候选页找回来」，回执覆盖率仍按原始查询词算（见 search.js）。

import fs from "node:fs";
import path from "node:path";
import { tokenize } from "./tokenize.js";

export const SYNONYMS_FILE = "synonyms.json";

const BUILTIN_GROUPS = [
  ["问题", "bug", "故障", "异常"],
  ["修复", "fix", "解决"],
  ["配置", "设置", "config"],
  ["测试", "test", "验证"],
  ["文档", "doc", "说明"],
  ["错误", "error", "报错"],
];

const cache = new Map(); // bookDir → { sig, state }

function norm(w) {
  return String(w ?? "").trim().toLowerCase();
}

function cleanGroups(list) {
  const out = [];
  for (const g of Array.isArray(list) ? list : []) {
    if (!Array.isArray(g)) continue;
    const words = [...new Set(g.map(norm).filter(Boolean))];
    if (words.length >= 2) out.push(words);
  }
  return out;
}

function buildMap(groups) {
  const map = new Map();
  for (const group of groups) {
    for (const word of group) {
      if (!map.has(word)) map.set(word, []);
      const list = map.get(word);
      for (const syn of group) if (syn !== word && !list.includes(syn)) list.push(syn);
    }
  }
  return map;
}

function readCustom(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return { exists: false };
  }
  try {
    const data = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (Array.isArray(data)) return { exists: true, groups: cleanGroups(data) };
    if (data && typeof data === "object") {
      return {
        exists: true,
        groups: cleanGroups(data.groups),
        enabled: data.enabled !== false,
        builtin: data.builtin !== false,
        maxPerToken: Number(data.maxPerToken) > 0 ? Number(data.maxPerToken) : undefined,
      };
    }
    return { exists: true, error: "格式应为数组，或含 groups 的对象" };
  } catch (e) {
    return { exists: true, error: "JSON 解析失败：" + String((e && e.message) || e).slice(0, 80) };
  }
}

/** 读取并缓存（按 synonyms.json 的 mtime+size 失效，改文件立即生效） */
export function loadSynonyms(bookDir) {
  const file = bookDir ? path.join(bookDir, SYNONYMS_FILE) : "";
  let sig = "none";
  if (file) {
    try {
      const st = fs.statSync(file);
      sig = `${Math.round(st.mtimeMs)}:${st.size}`;
    } catch {
      sig = "none";
    }
  }
  const key = bookDir || "";
  const hit = cache.get(key);
  if (hit && hit.sig === sig) return hit.state;

  const custom = file && sig !== "none" ? readCustom(file) : { exists: false };
  const customGroups = custom.groups || [];
  const useBuiltin = custom.builtin !== false;
  const groups = [...(useBuiltin ? BUILTIN_GROUPS : []), ...customGroups];
  const state = {
    file,
    exists: !!custom.exists,
    enabled: custom.enabled !== false,
    error: custom.error || "",
    builtin: useBuiltin ? BUILTIN_GROUPS.length : 0,
    custom: customGroups.length,
    maxPerToken: custom.maxPerToken || 2,
    map: buildMap(groups),
  };
  cache.set(key, { sig, state });
  return state;
}

/**
 * 查询扩展：tokens + 同义词（同义词过一遍分词器，保证和索引里的 token 同形）。
 * @param {string[]} tokens 原始查询词
 * @param {string} bookDir  记忆册目录（可空：只用内置组）
 * @param {{maxSynonymsPerToken?:number, query?:string}} opts
 *        query 传原始问句时，超过分词长度的多字词（如「功耗上限过高」）也能当键命中
 */
export function expandSynonyms(tokens, bookDir, opts = {}) {
  const list = Array.isArray(tokens) ? tokens : [];
  const st = loadSynonyms(bookDir);
  if (!st.enabled || !st.map.size) return [...list];
  const max = Number(opts.maxSynonymsPerToken) > 0 ? Number(opts.maxSynonymsPerToken) : st.maxPerToken;
  const expanded = new Set(list);
  const have = new Set(list);
  const q = norm(opts.query);
  for (const [word, syns] of st.map) {
    if (!have.has(word) && !(q && q.includes(word))) continue;
    for (const s of syns.slice(0, max)) for (const t of tokenize(s)) expanded.add(t);
  }
  return [...expanded];
}

export function getSynonyms(word, bookDir) {
  return loadSynonyms(bookDir).map.get(norm(word)) || [];
}

export function areSynonyms(a, b, bookDir) {
  return getSynonyms(a, bookDir).includes(norm(b));
}

export function synonymStats(bookDir) {
  const st = loadSynonyms(bookDir);
  return {
    file: st.file,
    exists: st.exists,
    enabled: st.enabled,
    error: st.error,
    builtin: st.builtin,
    custom: st.custom,
    words: st.map.size,
    maxPerToken: st.maxPerToken,
  };
}

/** init 用的模板：默认不加任何自定义组，只留写法示例 */
export const SYNONYMS_TEMPLATE = `{
  "_note": "自定义同义词：每组是一串互为同义的词，查询里出现其中一个，就把同组其它词也拿去找候选页。只扩候选，不影响 memory_search 的回执。项目专有叫法优先写进页面的 aliases，这里放通用近义词。",
  "enabled": true,
  "builtin": true,
  "maxPerToken": 2,
  "groups": []
}
`;
