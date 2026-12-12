// lib/links.js — 关联召回：命中页之外，再带出「跟它相连」的页
//
// 借鉴同类记忆系统的「with what is connected to it」：一次检索给 3 页匹配 + 最多 2 页关联。
// 关联来源（每种都带一个可读的 why，让模型知道为什么把这一页带出来）：
//   1. 替代链   —— 旧页被新页取代，反之亦然
//   2. 同标签   —— 共享一个「稀有」标签（该标签只出现在少数页）
//   3. 同见于   —— 同一篇 daily / weekly 里被一起引用
//   4. 显式链接 —— 正文里的 [..](x.md) 或 [[x]]
//   5. 共现稀有词 —— 与命中页共享若干「只在少数页出现」的词
//
// 全部只读，不改文件。关联只用于 memory_search 与每轮召回，不参与回执置信度。

import fs from "node:fs";
import path from "node:path";
import { tokenize } from "./tokenize.js";

const RARE_TAG_MAX = 12; // 标签出现在 ≤12 页才算「稀有」，否则「项目」这种会连成一片
const RARE_TOKEN_DF = 6; // 词只在 ≤6 页出现才算稀有

/** 兼容两种索引形态：旧 JSON(docs.toks) 与新 JSON(docs.tf=[[tok,tf]]) */
function docToks(d) {
  if (Array.isArray(d.toks)) return d.toks;
  if (Array.isArray(d.tf)) return d.tf.map((e) => (Array.isArray(e) ? e[0] : e));
  return [];
}

function basename(rel) {
  return path.basename(rel, ".md");
}

function dirOf(rel) {
  const i = rel.lastIndexOf("/");
  return i >= 0 ? rel.slice(0, i) : "";
}

/** 把正文里的链接目标解析成 book 内的 rel */
function resolveLink(fromRel, target, relSet, byBase) {
  let t = String(target).trim();
  if (!t) return "";
  t = t.replace(/^\.\//, "");
  // 绝对链接 http(s) 跳过
  if (/^[a-z]+:\/\//i.test(t)) return "";
  if (t.includes("://")) return "";
  const cand = [];
  const raw = t.replace(/^\[\[|\]\]$/g, "").split("|")[0].split("#")[0].trim();
  const relJoin = path.posix.normalize(path.posix.join(dirOf(fromRel), raw)).replace(/\\/g, "/");
  cand.push(relJoin, relJoin + ".md", raw, raw + ".md");
  for (const c of cand) {
    const norm = c.replace(/\\/g, "/").replace(/^\/+/, "");
    if (relSet.has(norm)) return norm;
  }
  const b = basename(raw);
  if (byBase.has(b)) return byBase.get(b);
  return "";
}

/**
 * 建立连接上下文。cards: buildCards 结果；docs: index.docs，用于稀有词。
 * 返回 { tag, coCite, links, sup, byRel }。
 */
export function buildLinkContext(bookDir, { cards = [], docs = [] } = {}) {
  const byRel = new Map(cards.map((c) => [c.rel, c]));
  const relSet = new Set(docs.map((d) => d.rel));
  const byBase = new Map();
  for (const d of docs) byBase.set(basename(d.rel), d.rel);

  // 1) 替代链（新→旧、旧→新）
  const sup = new Map(); // rel → {to, why}
  for (const c of cards) {
    if (c.supersededBy) {
      const target = c.supersededBy.replace(/\\/g, "/");
      sup.set(c.rel, { to: target, why: "已被取代，替代 → " + target });
    }
  }

  // 2) 标签索引
  const tagPages = new Map();
  for (const c of cards) {
    for (const t of c.tags || []) {
      if (!tagPages.has(t)) tagPages.set(t, []);
      tagPages.get(t).push(c.rel);
    }
  }
  const rareTags = new Map();
  for (const [t, rels] of tagPages) {
    if (rels.length >= 2 && rels.length <= RARE_TAG_MAX) rareTags.set(t, rels);
  }

  // 3) 同见于：扫 daily / weekly，记下每篇里被引用的页 basename
  const coCite = new Map(); // rel → Map(otherRel → {date, file})
  const citeFileRe = /(40-daily|50-weekly)/;
  for (const d of docs) {
    if (!citeFileRe.test(d.rel)) continue;
    let text = "";
    try {
      text = fs.readFileSync(path.join(bookDir, d.rel), "utf8");
    } catch {
      continue;
    }
    const refs = new Set();
    for (const b of byBase.keys()) {
      if (b.length >= 4 && text.includes(b)) refs.add(byBase.get(b));
    }
    const arr = [...refs];
    if (arr.length < 2) continue;
    const date = d.rel.match(/(\d{4}-\d{2}-\d{2}|\d{8})/)?.[1] || basename(d.rel);
    for (const a of arr) {
      for (const b of arr) {
        if (a === b) continue;
        if (!coCite.has(a)) coCite.set(a, new Map());
        coCite.get(a).set(b, { date, file: d.rel });
      }
    }
  }

  // 4) 显式链接
  const links = new Map(); // rel → Set(target)
  for (const c of cards) {
    let text = "";
    try {
      text = fs.readFileSync(path.join(bookDir, c.rel), "utf8");
    } catch {
      continue;
    }
    const targets = new Set();
    for (const m of text.matchAll(/\]\(([^)\s]+\.md)(?:#[^)]*)?\)/g)) {
      const r = resolveLink(c.rel, m[1], relSet, byBase);
      if (r && r !== c.rel) targets.add(r);
    }
    for (const m of text.matchAll(/\[\[([^\]]+)\]\]/g)) {
      const r = resolveLink(c.rel, m[1], relSet, byBase);
      if (r && r !== c.rel) targets.add(r);
    }
    if (targets.size) links.set(c.rel, targets);
  }

  return { tagPages: rareTags, coCite, links, sup, byRel, docs };
}

/** 稀有词的重合：给定 seed doc 的 token 集，找与它共享稀有词的其它页 */
function rareTokenNeighbors(seedDoc, docs, df, { exclude, limit = 6 }) {
  if (!seedDoc) return [];
  const rareOf = (doc) => docToks(doc).filter((t) => (df.get(t) || 0) <= RARE_TOKEN_DF);
  const seedRare = new Set(rareOf(seedDoc));
  if (!seedRare.size) return [];
  const out = [];
  for (const d of docs) {
    if (d.rel === seedDoc.rel || exclude.has(d.rel)) continue;
    let shared = 0;
    const words = [];
    for (const t of docToks(d)) {
      if (seedRare.has(t)) {
        shared++;
        if (words.length < 3) words.push(t);
      }
    }
    if (shared >= 2) out.push({ rel: d.rel, score: shared, why: "共现稀有词：" + words.join("/") });
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, limit);
}

/**
 * 给一组命中页找关联页。
 * @returns {Array<{rel,title,tier,why}>}
 */
export function connectedPages(seedRels, ctx, { max = 2 } = {}) {
  const { tagPages, coCite, links, sup, byRel, docs } = ctx;
  const docByRel = new Map(docs.map((d) => [d.rel, d]));
  const df = new Map();
  for (const d of docs) for (const t of docToks(d)) df.set(t, (df.get(t) || 0) + 1);

  const seeds = new Set(seedRels.filter(Boolean));
  const cand = new Map(); // rel → {score, why[]}

  const add = (rel, score, why) => {
    if (!rel || seeds.has(rel)) return;
    const card = byRel.get(rel);
    if (card && (card.superseded || card.stale)) return; // 已作废的不带
    if (!cand.has(rel)) cand.set(rel, { score: 0, why: [] });
    const c = cand.get(rel);
    c.score += score;
    if (!c.why.includes(why)) c.why.push(why);
  };

  for (const seed of seeds) {
    // 替代链
    const s1 = sup.get(seed);
    if (s1 && s1.to) add(s1.to, 3, s1.why);
    for (const [rel, v] of sup) if (v.to === seed) add(rel, 3, "取代了本页");

    // 同标签（稀有）
    const card = byRel.get(seed);
    if (card) {
      for (const t of card.tags || []) {
        const rels = tagPages.get(t);
        if (!rels) continue;
        for (const r of rels) if (r !== seed) add(r, 1.5, "同标签 #" + t);
      }
    }

    // 同见于
    const cc = coCite.get(seed);
    if (cc) for (const [r, info] of cc) add(r, 2, "同见于 " + info.file);

    // 显式链接（双向）
    for (const r of links.get(seed) || []) add(r, 2.5, "正文链接");
    for (const [rel, tgts] of links) if (tgts.has(seed)) add(rel, 2.5, "链接到本页");

    // 共现稀有词
    const doc = docByRel.get(seed);
    if (doc) {
      for (const nb of rareTokenNeighbors(doc, docs, df, { exclude: seeds })) add(nb.rel, 1 + 0.2 * nb.score, nb.why);
    }
  }

  return [...cand.entries()]
    .map(([rel, v]) => {
      const card = byRel.get(rel);
      const doc = docByRel.get(rel);
      return {
        rel,
        title: (card && card.title) || (doc && doc.title) || basename(rel),
        tier: (card && card.tier) || (doc && doc.tier) || "",
        why: v.why.slice(0, 2).join("；"),
        score: v.score,
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, max);
}
