// lib/tokenize.js — 查询/文档共用的分词（中文二元组 + 英文词）
//
// tokenize     去重，供查询与「是否出现」判断
// tokenizeAll  保留重复，供词频（tf）统计与 BM25

function raw(q) {
  const s = String(q || "").toLowerCase();
  const en = s.match(/[a-z0-9_.-]{2,}/g) || [];
  const zh = s.match(/[\u4e00-\u9fff]{2,}/g) || [];
  const grams = [];
  for (const z of zh) {
    if (z.length <= 4) grams.push(z);
    for (let i = 0; i + 2 <= z.length; i++) grams.push(z.slice(i, i + 2));
  }
  return [...en, ...grams];
}

export function tokenizeAll(q) {
  return raw(q);
}

export function tokenize(q) {
  return [...new Set(raw(q))];
}
