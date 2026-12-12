// lib/audit.js — memory book 自身的一致性检查
//
// 检查三件事（全部基于 book 目录内的 .md，不外连）：
//   1. 悬空引用：文中出现了某前缀的编号，但没有对应条目定义
//   2. 孤立条目：有定义，但除自己的标题外无人引用
//   3. 近似重复：两条标题的 bigram Jaccard 相似度偏高，可能该合并

import fs from "node:fs";
import path from "node:path";
import { ENTRY_RE, walkMarkdown } from "./book.js";

const TOKEN_RE = /\b([A-Za-z][A-Za-z0-9_.-]*-\d+)(?![A-Za-z0-9_\\])/g;

function prefixOf(id) {
  const i = id.lastIndexOf("-");
  return i > 0 ? id.slice(0, i) : id;
}

function bigrams(s) {
  const t = String(s).replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, "");
  const out = new Set();
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/** 把 "ABC-01~ABC-08" 这类区间展开成具体编号 */
export function expandIds(specs) {
  const out = new Set();
  for (const s of specs || []) {
    const str = String(s);
    const m = str.match(/^([A-Za-z][A-Za-z0-9_.]*-)(\d+)\s*[~～-]\s*(?:[A-Za-z][A-Za-z0-9_.]*-)?(\d+)$/);
    if (m) {
      const [, prefix, a, b] = m;
      const lo = Number(a);
      const hi = Number(b);
      if (lo <= hi && hi - lo <= 500) {
        const width = String(a).length;
        for (let i = lo; i <= hi; i++) out.add(prefix + String(i).padStart(width, "0"));
        continue;
      }
    }
    out.add(str.trim());
  }
  return out;
}

export function audit(bookDir, { dupThreshold = 0.34, ignore = [] } = {}) {
  const defined = new Map(); // id -> {title, file}
  const defCount = new Map(); // id -> 标题出现次数
  const refCount = new Map(); // id -> 全文出现次数
  const files = [];
  const errors = [];
  const superseded = [];
  const ignored = expandIds(ignore);

  if (!bookDir || !fs.existsSync(bookDir)) {
    return { error: "book-not-found", bookDir, defined: 0, dangling: [], orphan: [], dups: [] };
  }

  for (const file of walkMarkdown(bookDir)) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (e) {
      errors.push(`${file}: ${e.message}`);
      continue;
    }
    files.push(file);

    const sup = text.slice(0, 600).match(/作废[，,]\s*替代\s*→\s*(\S+)/);
    if (sup) {
      const h1 = text.match(/^#+\s+(.+)$/m);
      superseded.push({
        file: path.relative(bookDir, file).replace(/\\/g, "/"),
        title: (h1 ? h1[1] : "").trim(),
        by: sup[1],
      });
    }

    for (const m of text.matchAll(ENTRY_RE)) {
      const id = m[1];
      if (!defined.has(id)) defined.set(id, { title: (m[2] || "").trim(), file });
      defCount.set(id, (defCount.get(id) || 0) + 1);
    }
    for (const m of text.matchAll(TOKEN_RE)) {
      refCount.set(m[1], (refCount.get(m[1]) || 0) + 1);
    }
  }

  const prefixes = new Set([...defined.keys()].map(prefixOf));

  const dangling = [];
  for (const [tok, n] of refCount) {
    if (defined.has(tok)) continue;
    if (ignored.has(tok)) continue; // 已在 recall-rules.json 的 lostIds 里声明为"已知缺失"
    if (!prefixes.has(prefixOf(tok))) continue; // 只报同前缀的编号，避开 UTF-8 / x86-64 这类
    dangling.push({ id: tok, refs: n });
  }
  dangling.sort((a, b) => b.refs - a.refs);

  const orphan = [];
  for (const [id, info] of defined) {
    const refs = (refCount.get(id) || 0) - (defCount.get(id) || 0);
    if (refs <= 0) orphan.push({ id, title: info.title });
  }

  const ids = [...defined.keys()].sort();
  const grams = new Map(ids.map((id) => [id, bigrams(defined.get(id).title)]));
  const dups = [];
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const s = jaccard(grams.get(ids[i]), grams.get(ids[j]));
      if (s >= dupThreshold) {
        dups.push({
          a: ids[i],
          b: ids[j],
          score: Math.round(s * 100) / 100,
          titleA: defined.get(ids[i]).title,
          titleB: defined.get(ids[j]).title,
        });
      }
    }
  }
  dups.sort((x, y) => y.score - x.score);

  return { bookDir, files: files.length, defined: defined.size, dangling, orphan, dups, superseded, errors };
}
