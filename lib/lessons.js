// lib/lessons.js — 经验卡：一条教训被反复「用到」后，长成一张技能页
//
// 借鉴同类记忆系统的「lessons carry over / grow into skills」，但保留本项目「入册靠判断」的原则：
//   自动只做「草拟」——反复被召回 / 被检索到的教训，写成一张 [draft] 技能页放进 50-weekly/skills/，
//   由人和模型在下次看到时决定要不要当真。绝不自动把它当结论注入。
//
// 计数落在 <book>/.state/lessons.json（隐藏目录，不进索引、不进 git 的正文）：
//   { id: { offered, searched, days:{"YYYY-MM-DD":1}, first, last, promoted } }
//    offered  = 被症状召回注入的次数
//    searched = 在 memory_search 命中里被翻到的次数
//    days     = 出现过的不同日期数（跨任务的证据）
//
// 升级条件（默认）：searched ≥ 3 且出现在 ≥ 2 个不同日期。升级后写技能页并记 promoted。
// 沉降条件：last 距今 > 60 天 → 标记 retired（技能页不改，只是体检里提示该清理）。

import fs from "node:fs";
import path from "node:path";

const STATE_DIR = ".state";
const STATE_FILE = "lessons.json";
const SKILLS_DIR = "50-weekly/skills";

export function lessonsPath(bookDir) {
  return path.join(bookDir, STATE_DIR, STATE_FILE);
}

export function loadLessons(bookDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(lessonsPath(bookDir), "utf8"));
    if (raw && typeof raw === "object" && raw.lessons) return raw;
  } catch {
    /* 无状态文件 */
  }
  return { v: 1, lessons: {} };
}

function saveLessons(bookDir, data) {
  const file = lessonsPath(bookDir);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}

function todayStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 记账：kind = "offered" | "searched"。
 * ids 是条目的稳定键（pitfall 的 ID 或页 basename）。
 * @returns {{recorded:number, file:string}}
 */
export function record(bookDir, ids, kind = "searched", { date = todayStr() } = {}) {
  const clean = [...new Set((ids || []).map((s) => String(s || "").trim()).filter(Boolean))];
  if (!bookDir || !clean.length) return { recorded: 0, file: lessonsPath(bookDir) };
  const data = loadLessons(bookDir);
  for (const id of clean) {
    const l = data.lessons[id] || { offered: 0, searched: 0, days: {}, first: date, last: date, promoted: false };
    if (kind === "offered") l.offered += 1;
    else l.searched += 1;
    l.days = l.days || {};
    l.days[date] = (l.days[date] || 0) + 1;
    if (!l.first) l.first = date;
    l.last = date;
    data.lessons[id] = l;
  }
  saveLessons(bookDir, data);
  return { recorded: clean.length, file: lessonsPath(bookDir) };
}

/**
 * 评估：哪些该长成技能、哪些该沉降。
 * @returns {{promotions:Array, decayed:Array, total:number}}
 */
export function evaluate(bookDir, { minSearched = 3, minDays = 2, decayDays = 60, now = new Date() } = {}) {
  const data = loadLessons(bookDir);
  const promotions = [];
  const decayed = [];
  const cutoff = new Date(now.getTime() - decayDays * 86400000).toISOString().slice(0, 10);
  for (const [id, l] of Object.entries(data.lessons || {})) {
    const dayCount = Object.keys(l.days || {}).length;
    if (!l.promoted && l.searched >= minSearched && dayCount >= minDays) {
      promotions.push({ id, offered: l.offered, searched: l.searched, days: dayCount });
    }
    if (l.promoted && l.last && l.last < cutoff) {
      decayed.push({ id, last: l.last });
    }
  }
  promotions.sort((a, b) => b.searched - a.searched);
  return { promotions, decayed, total: Object.keys(data.lessons || {}).length };
}

function findSourceFile(bookDir, id) {
  // 先按 ref/<id>.md，再按 basename 在 book 内搜
  const direct = path.join(bookDir, "ref", id + ".md");
  try {
    if (fs.statSync(direct).isFile()) return direct;
  } catch {
    /* ignore */
  }
  const walk = (dir, depth = 0) => {
    if (depth > 6) return "";
    let items = [];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return "";
    }
    for (const it of items) {
      if (it.name.startsWith(".")) continue;
      const p = path.join(dir, it.name);
      if (it.isDirectory()) {
        const r = walk(p, depth + 1);
        if (r) return r;
      } else if (it.name.toLowerCase().endsWith(".md")) {
        if (path.basename(it.name, ".md") === id) return p;
      }
    }
    return "";
  };
  return walk(bookDir);
}

function slugify(s) {
  return String(s || "skill")
    .replace(/[\\/:*?"<>|]/g, "")
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "skill";
}

const BODY_MAX_LINES = 12;
const DRAFT_HINT = /^\s*>\s*\[draft\]/;

/**
 * 从源页正文抽取技能页正文，按优先级取第一个非空结果。
 * 所有返回内容逐字来自原文，只做行首尾空白裁剪，不改写、不补句。
 *   a) 「现象 / 正确做法 / 结论 / 铁律 / 关键坑 / 根因」行；
 *   b) 首个标题之后到下一个同级或更高级标题之前的正文（去掉 draft 提示行，≤12 个非空行）；
 *   c) 首个标题之后的头 3 个非空行（无标题则取全文头 3 个非空行）。
 * @returns {string} 空串表示抽不出实质内容
 */
export function extractBody(raw) {
  if (!raw) return "";
  const noFm = String(raw).replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n?/, "");
  const lines = noFm.split(/\r?\n/);

  // a) 关键词行
  const kw = lines
    .map((l) => l.trim())
    .filter((l) => /^(-|\*)?\s*(现象|正确做法|结论|铁律|关键坑|根因)\s*[：:]/.test(l));
  if (kw.length) return kw.join("\n");

  // 定位首个标题（H1..H6 都算，ref/ 下的 pitfall 页常用 ###）
  let hIdx = -1;
  let hLevel = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(#{1,6})\s+/);
    if (m) {
      hIdx = i;
      hLevel = m[1].length;
      break;
    }
  }
  const start = hIdx >= 0 ? hIdx + 1 : 0;

  // b) 标题后的正文块，到下一个同级/更高级标题为止，整块不超过 12 行
  if (hIdx >= 0) {
    const out = [];
    for (let i = start; i < lines.length; i++) {
      const l = lines[i];
      const m = l.match(/^(#{1,6})\s+/);
      if (m && m[1].length <= hLevel) break;
      if (DRAFT_HINT.test(l)) continue;
      if (!l.trim()) {
        if (out.length) out.push("");
        continue;
      }
      out.push(l.replace(/\s+$/, ""));
      if (out.length >= BODY_MAX_LINES) break;
    }
    while (out.length && !out[out.length - 1].trim()) out.pop();
    const block = out.join("\n").trim();
    if (block) return block;
  }

  // c) 头 3 个非空行
  const pick = (from) =>
    lines
      .slice(from)
      .map((l) => l.replace(/\s+$/, ""))
      .filter((l) => l.trim() && !DRAFT_HINT.test(l))
      .slice(0, 3)
      .join("\n")
      .trim();
  return pick(start) || (hIdx < 0 ? pick(0) : "");
}

/**
 * 把一条教训升级成技能页草稿。已存在则跳过。
 * 源页抽不出实质正文时不生成页面（reason: empty-body），避免产出只有来源条目的空壳。
 * @returns {{ok:boolean, file?:string, reason?:string}}
 */
export function promote(bookDir, id, { date = todayStr(), title = "", howto = "" } = {}) {
  if (!bookDir || !id) return { ok: false, reason: "bad-input" };
  const file = path.join(bookDir, SKILLS_DIR, `${slugify(id)}.md`);
  if (fs.existsSync(file)) {
    markPromoted(bookDir, id);
    return { ok: false, reason: "exists", file };
  }
  const src = findSourceFile(bookDir, id);
  let bodyText = "";
  let srcTitle = title;
  let srcTags = [];
  let srcAliases = [];
  if (src) {
    try {
      const t = fs.readFileSync(src, "utf8");
      const h = t.match(/^#+\s+(.+)$/m);
      if (!srcTitle && h) srcTitle = h[1].replace(/^[A-Za-z0-9][A-Za-z0-9_.]*-\d+\s*/, "").trim();
      const fm = t.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      if (fm) {
        const tagLine = fm[1].match(/^tags:\s*\[([^\]]*)\]/m);
        if (tagLine) srcTags = tagLine[1].split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
        const aliasLine = fm[1].match(/^aliases:\s*\[([^\]]*)\]/m);
        if (aliasLine) srcAliases = aliasLine[1].split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
      }
      // 逐字抽取源页正文（关键词行 → 标题后正文块 → 头 3 个非空行）
      bodyText = extractBody(t);
    } catch {
      /* ignore */
    }
  }
  if (!bodyText) bodyText = String(howto || "").trim();
  if (!bodyText) return { ok: false, reason: "empty-body" };
  const md = [
    "---",
    "tier: weekly",
    "kind: skill",
    `status: draft`,
    `from: ${id}`,
    srcTags.length ? `tags: [${srcTags.join(", ")}]` : "",
    srcAliases.length ? `aliases: [${srcAliases.join(", ")}]` : "",
    `updated: ${date}`,
    "---",
    `# 技能：${srcTitle || id}`,
    "",
    "> [draft] 由 oc-memoir 根据反复出现的教训草拟。确认可用后再去掉 draft 标记。",
    "",
    bodyText,
    "",
    howto ? `- 使用要点：${howto}` : "",
    "",
  ]
    .filter(Boolean)
    .join("\n");
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, md.replace(/\n{3,}/g, "\n\n"), "utf8");
  } catch (e) {
    return { ok: false, reason: "write-failed", file };
  }
  markPromoted(bookDir, id);
  return { ok: true, file };
}

/**
 * 自动草拟：只考察传入的 ids（不做全量扫描），达阈值且未升级的按 searched 降序取前 max 条升级。
 * 逐条隔离：单条失败不影响其他。
 * @returns {Array<{id:string, file:string, searched:number, days:number}>} 实际草拟的条目
 */
export function autoDraft(bookDir, { ids, max = 3, minSearched = 3, minDays = 2, date = todayStr() } = {}) {
  if (!bookDir) return [];
  const want = [...new Set((ids || []).map((s) => String(s || "").trim()).filter(Boolean))];
  if (!want.length) return [];
  const data = loadLessons(bookDir);
  const cand = [];
  for (const id of want) {
    const l = data.lessons[id];
    if (!l || l.promoted === true) continue;
    const dayCount = Object.keys(l.days || {}).length;
    if ((l.searched || 0) >= minSearched && dayCount >= minDays) {
      cand.push({ id, searched: l.searched || 0, days: dayCount });
    }
  }
  cand.sort((a, b) => b.searched - a.searched || String(a.id).localeCompare(String(b.id)));
  const limit = Number.isFinite(Number(max)) ? Math.max(0, Number(max)) : 3;
  const out = [];
  for (const c of cand.slice(0, limit)) {
    try {
      const r = promote(bookDir, c.id, { date });
      if (r.ok) out.push({ id: c.id, file: r.file, searched: c.searched, days: c.days });
    } catch {
      /* 单条失败（写盘 / 解析）不影响其余 */
    }
  }
  return out;
}

function markPromoted(bookDir, id) {
  const data = loadLessons(bookDir);
  if (data.lessons[id]) {
    data.lessons[id].promoted = true;
    saveLessons(bookDir, data);
  }
}

/** 列出已有技能页 */
export function listSkills(bookDir) {
  const dir = path.join(bookDir, SKILLS_DIR);
  const out = [];
  let items = [];
  try {
    items = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const f of items) {
    if (!f.toLowerCase().endsWith(".md")) continue;
    const file = path.join(dir, f);
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const draft = /status:\s*draft/.test(text.slice(0, 200));
    const title = (text.match(/^#\s+(.+)$/m) || [])[1] || f;
    out.push({ file: path.relative(bookDir, file).replace(/\\/g, "/"), title, draft });
  }
  return out;
}
