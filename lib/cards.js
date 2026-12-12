// lib/cards.js — 把记忆册里的「页」解析成卡片，供两层召回使用
//
// 与 book.js 的区别：
//   book.js  解析的是带编号的条目（### ABC-123 …），只用于症状词规则召回（踩坑）
//   cards.js 解析的是普通页（偏好 / 项目 / 决策），用于：
//     1) 会话开始：注入一份「定过的事」的紧凑索引
//     2) 每轮发言：用户提到页名 / 别名 / 标签时，把那一页带出来
//
// 全部是纯函数，不依赖宿主，便于单测。只读，不改任何文件。

import fs from "node:fs";
import path from "node:path";
import { walkMarkdown } from "./book.js";

const DIR_TIER = {
  "10-profile": "preference",
  "20-projects": "project",
  "30-decisions": "decision",
};

// 不进入索引的目录：情景流水（daily/weekly）、归档、踩坑（走规则召回）、日志
// 例外：50-weekly/skills 作为「技能卡」进召回
const SKIP_TOP = new Set(["archive", "40-daily", "50-weekly", "ref", "logs", "scripts"]);

// 太通用的词不当别名，否则「成本」「项目」一出现就召回一堆
const STOP_ALIAS = new Set([
  "项目", "偏好", "决策", "成本", "状态", "说明", "目标", "结论", "汇报", "测算",
  "数据库", "模板", "系统", "产线", "记录", "文档", "分析", "方案", "版本", "记忆",
  "备忘", "草稿", "总结", "清单", "总表", "进度",
]);

function tierOf(rel) {
  const top = rel.split("/")[0];
  return DIR_TIER[top] || "";
}

function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { fm: {}, body: text };
  const fm = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (!kv) continue;
    let v = kv[2].trim();
    if (v.startsWith("[") && v.endsWith("]")) {
      v = v
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
    }
    fm[kv[1]] = v;
  }
  return { fm, body: text.slice(m[0].length) };
}

function normTags(list) {
  return (Array.isArray(list) ? list : [])
    .map((t) => String(t).replace(/^#/, "").trim())
    .filter(Boolean);
}

/** 正文里的 `标签：`#项目/demo` `#口径/成本`` 与 frontmatter 之外的内联 tags */
function inlineTags(body) {
  const out = [];
  const line = body.split(/\r?\n/).find((l) => /^标签[：:]/.test(l.trim()));
  if (line) {
    for (const m of line.matchAll(/`?#([^`\s]+)`?/g)) out.push(m[1]);
  }
  for (const m of body.matchAll(/\btags:\s*\[([^\]]+)\]/g)) {
    for (const t of m[1].split(",")) out.push(t.trim().replace(/^#/, ""));
  }
  return out.filter(Boolean);
}

function dateOf(fm, body, rel) {
  const m1 = String(fm.updated || "").match(/\d{4}-\d{2}-\d{2}/);
  if (m1) return m1[0];
  const m1b = String(fm.modified || "").match(/\d{4}-\d{2}-\d{2}/);
  if (m1b) return m1b[0];
  const m2 = body.match(/^更新[：:]\s*(\d{4}-\d{2}-\d{2})/m);
  if (m2) return m2[1];
  const m2b = body.match(/^##\s*(\d{4}-\d{2}-\d{2})/m);
  if (m2b) return m2b[1];
  const m3 = rel.match(/(\d{4})(\d{2})(\d{2})-/);
  if (m3) return `${m3[1]}-${m3[2]}-${m3[3]}`;
  return "";
}

function cleanTitle(s) {
  return String(s || "")
    .replace(/^[#\s]+/, "")
    .replace(/^\d{8}-\d{2}\s+/, "")
    .replace(/^项目\s*[：:·]\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function zhLen(s) {
  return [...String(s)].length;
}

/** 从标题 / 文件名 / 标签推导可用作召回的别名 */
export function deriveAliases(title, stem, tags) {
  const out = [];
  const seen = new Set();
  const add = (text, weight) => {
    const t = String(text || "").trim();
    if (!t) return;
    const lower = t.toLowerCase();
    if (seen.has(lower)) return;
    if (STOP_ALIAS.has(t)) return;
    const isAscii = /^[a-z0-9][a-z0-9_.+-]*$/i.test(t);
    if (isAscii ? t.length < 3 : zhLen(t) < 3) return;
    seen.add(lower);
    out.push({ text: lower, weight });
  };

  const t = cleanTitle(title);
  add(t, 3);
  for (const chunk of t.split(/[·：:（）()、，,。\/|]+|\s+/)) {
    const c = chunk.trim();
    if (!c) continue;
    add(c, 2);
    if (/^[\u4e00-\u9fff]+$/.test(c)) {
      // 长中文标题补前缀：用户往往只说前几个字
      if (zhLen(c) >= 6) add([...c].slice(0, 4).join(""), 1.5);
      if (zhLen(c) >= 8) add([...c].slice(0, 8).join(""), 1.5);
    }
  }
  for (const m of t.matchAll(/[A-Za-z][A-Za-z0-9_.+-]{2,}/g)) add(m[0], 2);
  add(cleanTitle(stem).replace(/[-_]+/g, " "), 1.5);
  for (const tag of tags || []) {
    const seg = String(tag).split("/").pop();
    add(seg, 2);
  }
  return out;
}

function summaryLines(body, max = 2) {
  const out = [];
  for (const raw of body.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l) continue;
    if (/^(?:[-*]\s*)?\*{0,2}(结论|口径|状态|目标|关键数字|当前状态|正确做法|铁律)\*{0,2}\s*[：:]/.test(l)) {
      out.push(l.replace(/^[-*]\s*/, "").replace(/\*+/g, "").slice(0, 140));
      if (out.length >= max) break;
    }
  }
  return out;
}

/** 解析一本 book，返回可召回的卡片数组（不含 daily/weekly/archive/ref） */
export function buildCards(bookDir) {
  if (!bookDir || !fs.existsSync(bookDir)) return [];
  const cards = [];
  for (const file of walkMarkdown(bookDir)) {
    const rel = path.relative(bookDir, file).replace(/\\/g, "/");
    const top = rel.split("/")[0];
    let tier;
    if (top === "50-weekly") {
      if (!rel.startsWith("50-weekly/skills/")) continue; // 普通周报仍不进索引
      tier = "skill";
    } else {
      if (SKIP_TOP.has(top)) continue;
      tier = tierOf(rel);
    }
    if (!tier) continue;

    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const { fm, body } = parseFrontmatter(text);
    // 技能页草稿（status: draft）不进卡片 → 不进站立索引；仍可被 memory_search 检索命中
    if (tier === "skill" && String(fm.status || "").trim().toLowerCase() === "draft") continue;
    const h1 = body.match(/^#\s+(.+)$/m);
    const stem = path.basename(file, ".md");
    let title = cleanTitle(h1 ? h1[1] : stem);
    if (!title || /^preferences$/i.test(stem)) title = tier === "preference" ? "用户偏好" : stem;

    const tags = [...new Set([...normTags(fm.tags), ...inlineTags(body)])];
    // 路由页/索引页本身不是结论，进索引只会挤掉真正的内容页
    if (/(索引|入口|目录)$/.test(title)) continue;
    const date = dateOf(fm, body, rel);
    const sup = text.slice(0, 600).match(/作废[，,]\s*替代\s*→\s*(\S+)/);
    const superseded = String(fm.status || "") === "superseded" || !!sup;
    const stale = String(fm.status || "") === "stale";
    const aliases = deriveAliases(title, stem, tags);
    // frontmatter 里显式写的 aliases 也算（决策/技能常用）
    const fmAliases = Array.isArray(fm.aliases) ? fm.aliases : fm.aliases ? [fm.aliases] : [];
    for (const a of fmAliases) {
      const t = String(a).trim().toLowerCase();
      if (t && !aliases.some((x) => x.text === t)) aliases.push({ text: t, weight: 3 });
    }
    cards.push({
      rel,
      tier,
      title,
      date,
      modified: String(fm.modified || ""),
      tags,
      aliases,
      superseded,
      stale,
      supersededBy: sup ? sup[1] : "",
      summary: tier === "preference" ? preferenceBullets(body) : summaryLines(body),
    });
  }
  return cards;
}

function preferenceBullets(body) {
  const out = [];
  for (const raw of body.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l.startsWith("- ")) continue;
    out.push(l.slice(2).replace(/\s*[\u3000]tags:.*$/, "").slice(0, 140));
    if (out.length >= 2) break;
  }
  return out;
}

/** 卡片的一行摘要，用于注入 */
export function cardLine(card, { withSummary = false, shortPath = false } = {}) {
  const d = card.date ? " " + card.date.slice(5) : "";
  let line = `[${card.tier}${d}] ${card.title}`;
  if (withSummary && card.summary.length) {
    const s = card.summary.join("；");
    if (s && s !== card.title) line += ` —— ${s}`;
  }
  const p = shortPath ? card.rel.split("/").pop() : card.rel;
  line += `（${p}）`;
  return line.length > 220 ? line.slice(0, 219) + "…" : line;
}

/**
 * 会话开始注入的「定过的事」索引。
 * 顺序：偏好 → 最近 5 条决策（新→旧）→ 项目 → 其余决策标题。
 * 只在预算内输出，返回 { block, count, rels, truncated }；rels 与 block 里的行一一对应（按输出顺序）。
 * maxEntries：行数上限，到了就停（多出来的条目不算丢失证据，可以用 memory_search 取）。
 */
export function standingIndex(cards, { maxChars = 1100, maxEntries = 30 } = {}) {
  const active = cards.filter((c) => !c.superseded && !c.stale);
  const byDate = (a, b) => String(b.date).localeCompare(String(a.date));
  const prefs = active.filter((c) => c.tier === "preference");
  const decisions = active.filter((c) => c.tier === "decision").sort(byDate);
  const projects = active.filter((c) => c.tier === "project").sort(byDate);
  const head = "【记忆索引 · 定过的事】以下是记忆册里的长期结论（详细内容用 memory_search 查，不要凭标题猜数字）";
  const picked = [];
  const push = (c) => {
    if (!c || picked.includes(c)) return;
    picked.push(c);
  };
  prefs.slice(0, 3).forEach(push);
  decisions.slice(0, 5).forEach(push);
  projects.forEach(push);
  // 技能页：主动带出，让新会话知道「有这些套路可用」
  active.filter((c) => c.tier === "skill").slice(0, 3).forEach(push);
  decisions.slice(5).forEach(push);

  const lines = [];
  const rels = [];
  let len = head.length + 1;
  for (const c of picked) {
    if (lines.length >= maxEntries) break;
    const line = "- " + cardLine(c, { shortPath: true });
    if (len + line.length + 1 > maxChars) break;
    lines.push(line);
    rels.push(c.rel);
    len += line.length + 1;
  }
  const truncated = lines.length < picked.length;
  if (!lines.length) return { block: "", count: 0, rels: [], truncated };
  return { block: head + "\n" + lines.join("\n"), count: lines.length, rels, truncated };
}

/** 每轮发言：消息里点到了页名 / 别名 / 标签 → 返回这些卡片 */
export function matchMentions(cards, text, { max = 2 } = {}) {
  const t = String(text || "").toLowerCase();
  if (t.length < 6) return [];
  const scored = [];
  for (const card of cards) {
    if (card.superseded || card.stale) continue;
    let score = 0;
    const hits = [];
    for (const a of card.aliases) {
      if (a.text && t.includes(a.text)) {
        score += a.weight;
        hits.push(a.text);
      }
    }
    if (score > 0) scored.push({ card, score, hits });
  }
  scored.sort((a, b) => b.score - a.score || String(b.card.date).localeCompare(String(a.card.date)));
  return scored.slice(0, max);
}

/** 把命中的卡片拼成一段可注入文本 */
export function recallCards({ cards, text, max = 2, maxChars = 600 }) {
  const hits = matchMentions(cards, text, { max });
  if (!hits.length) return { block: "", ids: [] };
  const head = "【记忆召回 · 提到的事】用户这句话提到了记忆册里的记录（不是他这句话里说的内容）";
  const id = "用到就注明出处路径；不相关就忽略";
  const lines = [];
  const ids = [];
  let len = head.length + id.length + 2;
  for (const h of hits) {
    const line = "- " + cardLine(h.card, { withSummary: true });
    if (len + line.length + 1 > maxChars) break;
    lines.push(line);
    ids.push(h.card.rel);
    len += line.length + 1;
  }
  if (!lines.length) return { block: "", ids: [] };
  return { block: `${head}\n${lines.join("\n")}\n${id}`, ids };
}
