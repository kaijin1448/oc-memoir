// lib/search.js — 在 memory book 里做词面检索
//
// 候选：优先 SQLite（BM25 排序），不可用回退 JSON（同样算 BM25）。
// 回执：direct / related / none，只看 book 内页的覆盖。
// strict：related → none。
//
// 两遍检索：先只带「原始词 + 同义词」跑一遍；direct 就收工（不注入同音弱候选、不建同音族），
// 只有 related / none 才带弱候选重跑。两遍共用 runPass，第二遍只多传 weakTokens。
//
// BM25 负责排序；覆盖率负责回执。两者分开，避免排序变化影响「能不能引用」。

import fs from "node:fs";
import path from "node:path";
import { loadIndex, tierOf, fmField } from "./index.js";
import * as sidx from "./sqlite-index.js";
import { tokenize } from "./tokenize.js";
import { connectedPages } from "./links.js";
import { expandSynonyms } from "./synonyms.js";
import { expandHomophones, PY_WEIGHT, pinyinOff, alwaysHomophones } from "./pinyin.js";
import { expandQuery } from "./qexp.js";
import { lookupEnrich, showEnrich } from "./enrich.js";

export { tokenize } from "./tokenize.js";

// I3 性能优化：文档内容缓存，减少重复读取
const docCache = new Map(); // abs → { text, at, mtime }
const DOC_CACHE_TTL = 120_000; // 2 分钟
const DOC_CACHE_MAX = Number(process.env.OC_MEMORY_DOC_CACHE) > 0 ? Number(process.env.OC_MEMORY_DOC_CACHE) : 2000;

function cachedReadFile(abs) {
  const now = Date.now();
  const cached = docCache.get(abs);
  if (cached && now - cached.at < DOC_CACHE_TTL) {
    // P1 修复：TTL 内命中也要比对 mtime。B1 把索引 TTL 降到 5s，索引 5s 就认出
    // 原地编辑后的新候选，但 body 层若仍吃 120s 的旧缓存，就会架空 stale/superseded
    // 降权，snippet / occurrences 还指向旧文本。stat 很便宜，变了就重读。
    try {
      if (fs.statSync(abs).mtimeMs === cached.mtime) return cached.text;
    } catch {
      // stat 失败（文件可能已删 / 不可访问）→ 丢缓存，落到下面重读由其决定返回值
      docCache.delete(abs);
    }
  }
  try {
    const st = fs.statSync(abs);
    const text = fs.readFileSync(abs, "utf8");
    docCache.set(abs, { text, at: now, mtime: st.mtimeMs });
    if (docCache.size > DOC_CACHE_MAX) {
      const oldest = [...docCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      docCache.delete(oldest[0]);
    }
    return text;
  } catch {
    docCache.delete(abs);
    return null;
  }
}

// asOf 专用：只读文件头 1KB 取 frontmatter 的 valid_from（sqlite 索引不带这一列）
const headCache = new Map(); // abs → { mtimeMs, vf }
function headValidFrom(abs) {
  try {
    const st = fs.statSync(abs);
    const hit = headCache.get(abs);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit.vf;
    const fd = fs.openSync(abs, "r");
    const buf = Buffer.alloc(1024);
    const n = fs.readSync(fd, buf, 0, 1024, 0);
    fs.closeSync(fd);
    const head = buf.toString("utf8", 0, n);
    let vf = "";
    const b = head.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (b) {
      const m = b[1].match(/^valid_from\s*:\s*(.+)$/m);
      vf = m ? m[1].trim() : "";
    }
    headCache.set(abs, { mtimeMs: st.mtimeMs, vf });
    if (headCache.size > 1000) headCache.delete(headCache.keys().next().value);
    return vf;
  } catch {
    return "";
  }
}

const COVERAGE_DIRECT = 0.6;
const K1 = 1.2;
const B = 0.75;
// P2：纯同义词（非原始查询词）在 BM25 里的降权系数，默认 0.3，可用 OC_MEMORY_SYN_WEIGHT 覆盖
const SYN_WEIGHT = (() => {
  const v = Number(process.env.OC_MEMORY_SYN_WEIGHT);
  return Number.isFinite(v) && v >= 0 ? v : 0.3;
})();
const MAX_CANDIDATES = Number(process.env.OC_MEMORY_CANDIDATES) > 0 ? Number(process.env.OC_MEMORY_CANDIDATES) : 400; // I3 性能优化：从 1000 降至 400，减少 60% 文件 I/O
// B 修复（JSON 回退路径）：扩词命中的页会被 MAX_CANDIDATES 截断切掉，单独留额度补齐。
// 与 lib/sqlite-index.js 的 QEXP_QUOTA 同口径（同一环境变量）。
const QEXP_QUOTA = Number(process.env.OC_MEMORY_QEXP_CANDIDATES) > 0 ? Number(process.env.OC_MEMORY_QEXP_CANDIDATES) : 120;

// C：tier 先验系数（只用于第三遍的 display 排序，不改 bm25、不回写 bm25Score/collectCandidates）。
// 空 tier / skill 不在表里 → 系数 1.00，即按其原始 bm25 排。
const TIER_FACTOR = { project: 1.25, decision: 1.2, pitfall: 1.15, preference: 1.1, weekly: 0.85, note: 0.8 };
function tierFactor(t) {
  return TIER_FACTOR[t] || 1;
}
// 默认开；显式 0/off/false/no 关。只在第三遍（非 direct 分支）下传，pass1/pass2 一律不传。
function tierPriorOn() {
  return !/^(0|off|false|no)$/i.test(String(process.env.OC_MEMORY_TIER_PRIOR ?? "").trim());
}

// D：qexp-only 命中的负样本闸——只留「你定的事」的核心 tier，其余（note/weekly/空 tier）直接丢弃。
// matchedRaw>0 的页（真有原词命中）一律保留，闸只作用在「没有任何原词命中」的扩词页上。
const QEXP_TIERS = new Set(["project", "decision", "pitfall", "preference"]);
function qexpTierGate() {
  const v = String(process.env.OC_MEMORY_QEXP_TIERS ?? "").trim();
  if (/^(off|none|all)$/i.test(v)) return null;
  return new Set((v || [...QEXP_TIERS].join(",")).split(",").map((s) => s.trim()).filter(Boolean));
}

// ---- 片段（snippet）取句口径 ----
// 老口径按行截断（lines[best].slice(0,160)），PDF/OCR 折行的句子会被切断。
// 新口径：先扩到整句（终止符或空行＝硬边界），再把折行拼回去，最后以命中词为中心截到 200 字符。
// line 仍指命中起始行，不随扩句漂移——引用必须能对上原文行号。
export const SNIPPET_MAX = 200;
const SENT_END_CH = /[。！？；：!?;:]/;
// CJK 判定含全角标点区（\uff00-\uffef），保证「，」两侧折行也不插空格
const CJK_CH = /[\u2e80-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const PARA_BREAK = /\r?\n[ \t]*\r?\n/g;

function isCJK(ch) {
  return !!ch && CJK_CH.test(ch);
}

// 句末判定：中文全角标点 + 英文 ! ? ; : ；半角句点只在「非数字后 + 后接空白/结束/引号」时算句末，
// 免得把 3.5 这种小数点当句末。需求里的终止符表写的是「。！？；!?:」，句点是其英文对应。
function isSentenceEnd(t, i) {
  const ch = t[i];
  if (!ch) return false;
  if (SENT_END_CH.test(ch)) return true;
  if (ch === ".") {
    const prev = t[i - 1] || "";
    const next = t[i + 1] || "";
    return !/\d/.test(prev) && (!next || /[\s"'”’)\]】]/.test(next));
  }
  return false;
}

// 硬换行还原：CJK↔CJK 直接拼；拉丁之间补一个空格；行尾连字符一律保留。
//
// 为什么不做「断词合并」（capa-\ncity → capacity）：曾经按「两侧小写 + 左片段不在复合词前缀集合」
// 判定断词，但这套启发式在领域文本里会出错——cache-\nstampede 被判成断词，拼成 cachestampede，
// 而「缓存雪崩」在这类文档里是高频通用说法，拼错比留个连字符更难发现；反过来 co-/well-/sub- 等
// 复合词又需要越来越长的前缀白名单才能兜住，永远漏。且这段只作用于片段显示层（enrich），
// 不改索引与检索，因此「宁可保留连字符」是纯增益：信息不丢，最坏情况只是多一个 "-"。
// 结论：不做任何合并判断，跨行处见 "-" 就保留（cache-stampede / capa-city / 2026-11-30 一致）。
// 连字符两侧的一切（大小写、是否数字、是否 CJK 混排）都不影响本规则，无需特判。
export function joinWrapped(s) {
  if (!s) return "";
  return s.replace(/-?\r?\n[ \t]*/g, (m, off, str) => {
    if (m.startsWith("-")) return "-"; // 行尾连字符：保留，不合并
    const left = str.slice(0, off).replace(/[ \t]+$/, "");
    const prev = left.slice(-1);
    const next = str.slice(off + m.length, off + m.length + 1);
    if (!prev || !next) return "";
    return isCJK(prev) && isCJK(next) ? "" : " ";
  });
}

// ---- PDF 双栏还原（只作用于片段，不改语料）----
// 转换层把双栏 PDF 一行写成「左栏文字 + 若干空格 + 右栏文字」，左栏续在下一行左栏、右栏续在下一行右栏。
// 命中落在这类行时，按命中所在栏取同栏文本流再扩句，否则整句会跳到隔壁栏去。
// 只在命中行附近确有双栏形态时才启用，避免把表格对齐、缩进误当栏。
function columnSplit(line) {
  const m = /[^\s][ \t]{2,}[^\s]/.exec(line);
  if (!m) return null;
  const bStart = m.index + m[0].length - 1; // 右侧第一字的下标
  return { a: line.slice(0, m.index + 1), b: line.slice(bStart), bStart };
}

// 命中所在栏的文本流（含 vHit 映射），非双栏返回 null
function columnStream(text, hitStart, hitEnd) {
  const lines = text.split(/\r?\n/);
  const starts = [0];
  for (const m of text.matchAll(/\r?\n/g)) starts.push(m.index + m[0].length);
  let li = 0;
  for (let i = 0; i < lines.length; i++) if (starts[i] <= hitStart) li = i;
  const cols = lines.map(columnSplit);
  const hitCol = cols[li];
  if (!hitCol) return null;
  let near = 0;
  for (let i = Math.max(0, li - 3); i <= Math.min(lines.length - 1, li + 3); i++) if (cols[i]) near++;
  if (near < 2) return null; // 单行偶发的多空格，不按双栏处理
  const inB = hitStart - starts[li] >= hitCol.a.length;
  let lo = li;
  let hi = li;
  while (lo > 0 && lines[lo - 1].trim()) lo--;
  while (hi < lines.length - 1 && lines[hi + 1].trim()) hi++;
  let vt = "";
  let vHit = -1;
  for (let i = lo; i <= hi; i++) {
    const c = cols[i];
    const segStart = c ? (inB ? c.bStart : 0) : 0;
    const seg = c ? (inB ? c.b : c.a) : lines[i];
    if (i === li) vHit = vt.length + Math.max(0, Math.min(seg.length, hitStart - starts[i] - segStart));
    vt += seg + (i < hi ? "\n" : "");
  }
  if (vHit < 0) return null;
  return { text: vt, hit: vHit, len: Math.max(1, hitEnd - hitStart) };
}

// 片段入口：双栏按栏取流，其余走普通扩句；最后压掉多空格
export function snippetAt(text, hitStart, hitLen = 1) {
  const hitEnd = hitStart + Math.max(1, hitLen);
  const col = columnStream(String(text || ""), hitStart, hitEnd);
  const out = col
    ? expandSnippet(col.text, col.hit, col.hit + col.len)
    : expandSnippet(text, hitStart, hitEnd);
  return out.replace(/[ \t]{2,}/g, " ").trim();
}

export function expandSnippet(text, hitStart, hitEnd = -1) {
  const t = String(text || "");
  const n = t.length;
  if (!n) return "";
  const start = Math.max(0, Math.min(Number(hitStart) || 0, n));
  const end0 = Math.max(start, Math.min(hitEnd >= 0 ? hitEnd : start + 1, n));

  // 空行＝段落硬边界：扩句只在段落内，不跨段、不进别的块
  let paraStart = 0;
  for (const m of t.matchAll(PARA_BREAK)) {
    if (m.index + m[0].length <= start) paraStart = m.index + m[0].length;
    else break;
  }
  let paraEnd = n;
  for (const m of t.matchAll(PARA_BREAK)) {
    if (m.index >= end0) {
      paraEnd = m.index;
      break;
    }
  }

  let s = Math.max(paraStart, start);
  while (s > paraStart && !isSentenceEnd(t, s - 1)) s--;
  let e = Math.min(paraEnd, end0);
  while (e < paraEnd) {
    const ch = t[e];
    e++;
    if (isSentenceEnd(t, e - 1)) break;
  }

  const rawSlice = t.slice(s, e);
  const leadTrim = rawSlice.length - rawSlice.replace(/^\s+/, "").length;
  const raw = rawSlice.replace(/^\s+/, "").replace(/\s+$/, "");
  if (!raw) return "";
  const relStart = Math.max(0, start - s - leadTrim);
  const relEnd = Math.max(relStart, end0 - s - leadTrim);

  let out = joinWrapped(raw);
  if (out.length <= SNIPPET_MAX) return out;

  // 超上限：以命中词为中心两侧均分（命中词本身最多占 40 字符额度）
  const hitPos = joinWrapped(raw.slice(0, relStart)).length;
  const hitLen = Math.max(1, joinWrapped(raw.slice(relStart, relEnd)).length);
  const half = Math.floor((SNIPPET_MAX - Math.min(hitLen, 40)) / 2);
  let from = Math.max(0, hitPos - half);
  if (from + SNIPPET_MAX > out.length) from = Math.max(0, out.length - SNIPPET_MAX);
  let body = out.slice(from, from + SNIPPET_MAX);
  if (from > 0) body = "…" + body.slice(1);
  if (from + SNIPPET_MAX < out.length) body = body.slice(0, SNIPPET_MAX - 1) + "…";
  return body;
}

function dateOf(text) {
  const m = text.match(/(?:updated|更新)[：:]\s*(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : "";
}

function bm25Score(tfm, tokens, df, N, dl, avgdl, rawSet, weakTokens, qexpTokens = null, enrichTokens = null) {
  let s = 0;
  for (const tok of tokens) {
    const tf = tfm.get(tok) || 0;
    if (!tf) continue;
    const dfi = df.get(tok) || 1;
    const idf = Math.log(1 + (N - dfi + 0.5) / (dfi + 0.5));
    // P2 修复：非原词降权。权重统一走 sidx.weightOf 查表（raw 1 / qexp 0.3 / py 0.25 / syn 0.3 / enrich 0.2），
    // 表只有一份，两处打分（本文件 JSON 回退、sqlite-index）不会漂移
    const w = sidx.weightOf(tok, { rawSet, weakTokens, qexpTokens, enrichTokens });
    s += w * idf * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * dl) / avgdl)));
  }
  return Math.round(s * 1000) / 1000;
}

function collectCandidates(bookDir, tokens, { tier, since, rawTokens, weakTokens, qexpTokens = null, enrichTokens = null } = {}) {
  // P2/P3：原词集合。未下传 rawTokens 时退化为「全部当原词」，不降权、不改排序（旧行为）
  const rawSet = new Set(Array.isArray(rawTokens) && rawTokens.length ? rawTokens : tokens);
  try {
    const sq = sidx.candidates(bookDir, tokens, { tier, since, rawTokens, weakTokens, qexpTokens, enrichTokens });
    if (sq && Array.isArray(sq.docs)) return { docs: sq.docs, df: sq.df, backend: "sqlite" };
  } catch {
    /* 回退 */
  }

  const idx = loadIndex(bookDir);
  if (!idx || !Array.isArray(idx.docs)) return null;
  const raw = [];
  for (const d of idx.docs) {
    const t = d.tier || tierOf(d.rel);
    if (tier && t !== tier) continue;
    if (since) {
      const dd = d.date || d.rel.match(/(\d{4}-\d{2}-\d{2})/)?.[1] || "";
      if (dd && dd < since) continue;
    }
    const tfm = new Map(d.tf || []);
    const matched = tokens.filter((tok) => tfm.has(tok));
    if (!matched.length) continue;
    // P3：原词命中数单独记，用作截断初筛主键，别让同义词命中虚增命中数
    const rawHits = matched.reduce((n, tok) => (rawSet.has(tok) ? n + 1 : n), 0);
    raw.push({ d, t, tfm, matched, rawHits });
  }
  let picked = raw;
  if (raw.length > MAX_CANDIDATES) {
    // P3：主键=原词命中数，次键=全量命中数；再以 dl / key 补二级键消除同 hits 边界的不确定
    const main = raw
      .slice()
      .sort(
        (a, b) =>
          b.rawHits - a.rawHits ||
          b.matched.length - a.matched.length ||
          (Number(b.d.dl) || 0) - (Number(a.d.dl) || 0) ||
          String(a.d.key || a.d.rel).localeCompare(String(b.d.key || b.d.rel)),
      )
      .slice(0, MAX_CANDIDATES);
    picked = main;
    // B 修复：扩词-only 命中（rawHits===0）在主序列里排最后，会被 MAX_CANDIDATES 整批切掉。
    // 单独挑「命中扩词、无原词命中」的页，按扩词命中数降序补 QEXP_QUOTA 个接到主序列后面。
    const qset = qexpTokens instanceof Set ? qexpTokens : qexpTokens ? new Set(qexpTokens) : null;
    if (qset && qset.size) {
      const seen = new Set(main.map((r) => String(r.d.key || r.d.rel)));
      const qpicked = raw
        .filter((r) => r.rawHits === 0 && !seen.has(String(r.d.key || r.d.rel)) && r.matched.some((t) => qset.has(t)))
        .map((r) => [r, r.matched.reduce((n, t) => (qset.has(t) ? n + 1 : n), 0)])
        .sort(
          (a, b) =>
            b[1] - a[1] ||
            (Number(b[0].d.dl) || 0) - (Number(a[0].d.dl) || 0) ||
            String(a[0].d.key || a[0].d.rel).localeCompare(String(b[0].d.key || b[0].d.rel)),
        )
        .slice(0, QEXP_QUOTA)
        .map((x) => x[0]);
      if (qpicked.length) picked = [...main, ...qpicked];
    }
  }
  const df = new Map();
  let sumdl = 0;
  for (const r of picked) {
    for (const tok of r.matched) df.set(tok, (df.get(tok) || 0) + 1);
    sumdl += Number(r.d.dl) || 0;
  }
  const N = picked.length;
  const avgdl = N ? sumdl / N || 1 : 1;
  const docs = picked.map((r) => ({
    key: r.d.key,
    rel: r.d.rel,
    tier: r.t,
    title: r.d.title,
    date: r.d.date,
    abs: r.d.abs,
    // 有效期窗口（老页/旧缓存可能为空 → 视为无失效日期）
    valid_from: r.d.valid_from || "",
    invalidated_at: r.d.invalidated_at || "",
    superseded_by: r.d.superseded_by || "",
    matched: r.matched,
    // P2：同义词在 BM25 里降权，精确原词页的分数不被同义词页挤下去
    bm25: bm25Score(r.tfm, r.matched, df, N, Number(r.d.dl) || 0, avgdl, rawSet, weakTokens, qexpTokens, enrichTokens),
  }));
  docs.sort((a, b) => b.bm25 - a.bm25);
  return { docs, df, backend: "json" };
}

// 单遍检索：collectCandidates（候选 + BM25 排序）+ 覆盖率/回执 + 只对展示页补摘要。
// 两遍检索复用这一份实现，第二遍只是多传 weakTokens（同音弱候选），不复制打分逻辑。
// 返回 null = 索引不可用；stats 里是这一遍自己的回执数据（不写 meta，避免两遍互相污染）。
function runPass(bookDir, tokens, rawTokens, opts = {}) {
  const {
    tier = "",
    since = "",
    asOf = "",
    limit = 5,
    explain = false,
    strict = false,
    weakTokens = null,
    qexpTokens = null,
    enrichTokens = null,
  } = opts;
  const cand = collectCandidates(bookDir, tokens, { tier, since, rawTokens, weakTokens, qexpTokens, enrichTokens });
  if (!cand) return null;
  const docs = Array.isArray(cand.docs) ? cand.docs : [];
  // sqlite 后端不存有效期列（json 索引才有）。asOf 需要 valid_from 判「当时是否已存在」，
  // 这里只对候选页补读文件头一小段，成本远低于整册建 json 索引。
  if (asOf) {
    for (const d of docs) {
      if (!d.valid_from && d.abs) d.valid_from = headValidFrom(d.abs);
    }
  }
  const N = Math.max(1, docs.length);
  const df = cand.df || new Map();
  const weightOf = (tok) => Math.log((N + 1) / ((df.get(tok) || 0) + 0.5));
  // 回执只按「原始查询词」算覆盖率；同义词/同音词只用于把候选页找回来，不稀释 direct 判定
  const rawSet = new Set(rawTokens);
  const totalWeight = rawTokens.reduce((n, tok) => n + weightOf(tok), 0) || 1;

  const hits = [];
  let notYetPages = 0;

  // 第一阶段：不读文件，用索引里的 matched/BM25/覆盖率 建候选（覆盖率只按原始词）
  for (const d of docs) {
    const matched = Array.isArray(d.matched) ? d.matched : [];
    if (!matched.length) continue;
    // as_of 早于该页诞生日：当时尚不存在 → 直接过滤掉（不是降权）。
    // 无 valid_from 的老页不过滤（向后兼容）。
    if (asOf && d.valid_from && d.valid_from > asOf) {
      notYetPages += 1;
      continue;
    }
    const matchedRaw = matched.filter((tok) => rawSet.has(tok));
    const matchedWeight = matchedRaw.reduce((n, tok) => n + weightOf(tok), 0);
    const coverage = matchedWeight / totalWeight;
    hits.push({
      file: d.rel,
      abs: d.abs || "",
      line: 1,
      snippet: "",
      title: d.title || "",
      tier: d.tier || tierOf(d.rel),
      date: d.date || "",
      matched,
      matchedRaw,
      coverage: Math.round(coverage * 100) / 100,
      score: Math.round(coverage * 10 * 100) / 100,
      bm25: d.bm25 || 0,
      superseded: !!d.sup,
      supersededBy: d.superseded_by || "",
      stale: !!d.stale,
      validFrom: d.valid_from || "",
      invalidatedAt: d.invalidated_at || "",
    });
  }

  // D：qexp-only 负样本闸。只丢「没有任何原词命中 + 命中扩词 + tier 不在白名单」的页；
  // 有原词命中（matchedRaw>0）的一律保留。只在第三遍带 opts.qexpTierGate 时生效，pass1/pass2 不传。
  if (opts.qexpTierGate) {
    const gate = opts.qexpTierGate;
    const qx = qexpTokens || null;
    const drop = (h) =>
      (!Array.isArray(h.matchedRaw) || h.matchedRaw.length === 0) &&
      !!qx &&
      Array.isArray(h.matched) &&
      h.matched.some((t) => qx.has(t)) &&
      !gate.has(h.tier);
    for (let i = hits.length - 1; i >= 0; i--) if (drop(hits[i])) hits.splice(i, 1);
  }

  const byBm25 = (a, b) => b.bm25 - a.bm25 || b.coverage - a.coverage;
  hits.sort(byBm25);
  // as_of 时要按「带惩罚的 score」重排，先多取几倍候选再截断
  const take = asOf ? Math.max(limit * 4, limit) : limit;
  // C：回执池 = 未加 tier 的原始 bm25 顺序 top（tier 只改下面 display 的顺序）
  const receiptHits = hits.slice(0, take);
  let ordered = hits;
  if (opts.tierPrior && !asOf) {
    ordered = hits
      .slice()
      .sort(
        (a, b) =>
          tierFactor(b.tier) * b.bm25 - tierFactor(a.tier) * a.bm25 || b.bm25 - a.bm25 || b.coverage - a.coverage,
      );
  }
  const top = ordered.slice(0, take);
  const hitCount = hits.length;

  // 第二阶段：只对最终展示的少量命中读文件，补摘要/行号/出现次数/作废标记
  const enrich = (hit) => {
    const text = cachedReadFile(hit.abs || path.join(bookDir, hit.file));
    if (!text) return;
    const lower = text.toLowerCase();
    const lines = text.split(/\r?\n/);
    let best = -1;
    let bestScore = 0;
    // 行首偏移：扩句要用全局字符位置，但对外报的行号仍取命中起始行
    const lineStarts = [0];
    for (const m of text.matchAll(/\r?\n/g)) lineStarts.push(m.index + m[0].length);
    lines.forEach((l, i) => {
      const ll = l.toLowerCase();
      let s = 0;
      for (const tok of hit.matched) if (ll.includes(tok)) s++;
      if (s > bestScore) {
        bestScore = s;
        best = i;
      }
    });
    const heading = lines.find((l) => l.trim().startsWith("#")) || "";
    const titleHit = hit.matched.some((tok) => heading.toLowerCase().includes(tok));
    const occ = hit.matched.reduce((n, tok) => {
      let c = 0;
      let i = lower.indexOf(tok);
      while (i >= 0 && c < 5) {
        c++;
        i = lower.indexOf(tok, i + tok.length);
      }
      return n + c;
    }, 0);
    const sup = text.slice(0, 600).match(/作废[，,]\s*替代\s*→\s*(\S+)/);
    const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    const stale = !!(fm && /^status:\s*stale/m.test(fm[1]));
    // 结构化有效期：文件正文是权威（老页没字段 → 空串 = 无失效日期，一直有效）
    const validFrom = fmField(text, "valid_from") || hit.validFrom || "";
    const invalidatedAt = fmField(text, "invalidated_at") || hit.invalidatedAt || "";
    const byFrontmatter = !!(fm && /^status:\s*superseded/m.test(fm[1]));
    // 作废惩罚：给了 as_of 就按「该时点是否已失效」判；没给就按现状（已作废/过时扣 2 分）
    const supersededNow = !!(sup || byFrontmatter || invalidatedAt);
    const validAtAsOf = asOf ? !invalidatedAt || invalidatedAt > asOf : null;
    const penalty =
      (asOf ? (validAtAsOf ? 0 : 2) : supersededNow || stale ? 2 : 0) + Math.min(1.5, text.length / 200000);
    const score = hit.coverage * 10 + Math.min(4, occ) * 0.5 + (titleHit ? 1.5 : 0) - penalty;
    hit.line = best + 1;
    // 整句口径：命中点定位到字符级再扩句；找不到命中点时退回原行截断
    let hitOffset = -1;
    let hitLen = 0;
    if (best >= 0) {
      const bl = (lines[best] || "").toLowerCase();
      let idx = -1;
      for (const tok of hit.matched) {
        const p = bl.indexOf(tok);
        if (p >= 0 && (idx < 0 || p < idx)) {
          idx = p;
          hitLen = tok.length;
        }
      }
      if (idx >= 0 && lineStarts[best] != null) hitOffset = lineStarts[best] + idx;
    }
    hit.snippet = hitOffset >= 0 ? snippetAt(text, hitOffset, hitLen) : (lines[best] || "").trim().slice(0, 160);
    hit.title = heading.replace(/^#+\s*/, "").trim() || hit.title;
    hit.date = dateOf(text) || hit.date;
    hit.modified = fmField(text, "modified") || "";
    hit.score = Math.round(score * 100) / 100;
    hit.superseded = !!(sup || byFrontmatter || invalidatedAt);
    hit.supersededBy = (sup ? sup[1] : "") || fmField(text, "superseded_by") || hit.supersededBy;
    hit.validFrom = validFrom;
    hit.invalidatedAt = invalidatedAt;
    hit.validAtAsOf = validAtAsOf;
    hit.stale = stale;
    hit.occ = occ;
    hit.titleHit = titleHit;
    hit.penalty = Math.round(penalty * 100) / 100;
  };
  for (const h of top) enrich(h);

  // 给了 as_of：按带惩罚的 score 重排后再截断；不给：维持现状（bm25 顺序）
  const byScore = (a, b) => b.score - a.score || b.bm25 - a.bm25;
  const out = asOf ? top.slice().sort(byScore).slice(0, limit) : top;

  const stats = {
    backend: cand.backend,
    memoryCount: hitCount,
    notYetPages,
    coverage: 0,
    bestScore: 0,
    confidence: "none",
    reason: "",
    strictBlocked: false,
    strictFrom: "",
    explain: undefined,
  };

  if (!out.length) {
    stats.reason = "no-hit";
    if (explain) stats.explain = buildExplain(rawTokens, df, weightOf, docs, [], 0, strict);
    return { out, docs, stats };
  }

  // 回执由「覆盖最高的内存页」决定，不随 BM25 排序漂移。
  // C：算在「未加 tier 的原始 bm25 顺序 top」上，tier 不得改写 confidence / coverage / reason。
  // as_of 分支不叠加 tier，保持旧的 out 口径（逐字节兼容）。
  const receiptPool = asOf ? out : receiptHits.length ? receiptHits : out;
  const best = receiptPool.reduce((acc, h) => (h.coverage > acc.coverage ? h : acc), receiptPool[0]);
  stats.coverage = best.coverage;
  stats.bestScore = best.score;
  const enoughTokens = rawTokens.length === 1 ? best.matchedRaw.length >= 1 : best.matchedRaw.length >= 2;
  if (best.coverage >= COVERAGE_DIRECT && enoughTokens) {
    stats.confidence = "direct";
  } else {
    stats.confidence = "related";
    stats.reason = "partial-coverage";
  }
  if (strict && stats.confidence === "related") {
    stats.strictBlocked = true;
    stats.reason = "strict-related";
    stats.strictFrom = "related";
  }
  if (explain) stats.explain = buildExplain(rawTokens, df, weightOf, docs, out, enoughTokens, strict);
  return { out, docs, stats };
}

// 检索入口。同音容错按需触发（两遍）：
//   第一遍只带「原始 token + 同义词」。回执已是 direct → 原查询命中得好，弱证据只会制造噪声
//   （同音弱候选曾把 top1 翻到无关页），直接返回：
//   不建同音族、不跑第二遍，绝大多数查询因此零额外开销。
//   只有 related / none 才建同音族、带弱候选重跑一遍，返回重跑结果。
//   OC_MEMORY_PY=0 整体关闭（与加同音前逐字一致）；OC_MEMORY_PY_ALWAYS=1 恢复无条件注入。
export function searchBook(bookDir, query, opts = {}) {
  const { limit = 5, tier = "", since = "", connected = 0, linkCtx = null, explain = false, strict = false, synonyms = true } = opts;
  const asOf = /^\d{4}-\d{2}-\d{2}$/.test(String(opts.asOf || "")) ? String(opts.asOf) : "";
  const rawTokens = tokenize(query);
  const syn = synonyms ? expandSynonyms(rawTokens, bookDir, { query }) : rawTokens;
  const baseTokens = [...new Set(syn)];
  const rawKw = new Set(rawTokens);
  const pyOff = pinyinOff();
  const meta = {
    query: String(query || ""),
    tokens: rawTokens,
    expandedTokens: baseTokens,
    expanded: {
      synonyms: baseTokens.filter((t) => !rawKw.has(t)).length,
      homophones: [],
      weak: 0,
    },
    confidence: "none",
    coverage: 0,
    bestScore: 0,
    reason: "",
    strictBlocked: false,
    backend: "",
    asOf,
    notYetPages: 0,
  };
  // OC_MEMORY_PY=0 时连 skipped 字段都不出现，meta 与加同音前逐字一致
  if (!pyOff) meta.expanded.skipped = "";
  if (!baseTokens.length || !bookDir) {
    meta.reason = "empty-query";
    return { hits: [], connected: [], meta };
  }

  const pass1 = runPass(bookDir, baseTokens, rawTokens, { tier, since, asOf, limit, explain, strict, weakTokens: null });
  if (!pass1) {
    meta.reason = "no-index";
    return { hits: [], connected: [], meta };
  }

  let pass = pass1;
  let tokens = baseTokens;
  // 弱扩展只在「原查询命中得不够」时才付建族 + 第二遍打分的成本
  const wantWeak = !pyOff && (pass1.stats.confidence !== "direct" || alwaysHomophones());
  if (wantWeak) {
    // 同音容错只对原始查询词展开（不对同义词结果二次扩散），产出的词是弱候选。
    // 传 query 进去：只有「整段词」才折叠（长句滑窗切出来的 bigram 不折叠，见 pinyin.js 文件头）。
    const py = expandHomophones(rawTokens, bookDir, query);
    tokens = [...new Set([...baseTokens, ...py.extra])];
    meta.expanded.homophones = py.pairs;
    meta.expanded.weak = py.weak.size;
    meta.expanded.skipped = py.extra.length ? "" : "no-oov-token";
    if (py.extra.length) {
      const pass2 = runPass(bookDir, tokens, rawTokens, { tier, since, asOf, limit, explain, strict, weakTokens: py.weak });
      if (pass2) pass = pass2;
    }
  } else if (!pyOff) {
    meta.expanded.skipped = "direct";
  }

  const st = pass.stats;
  meta.expandedTokens = tokens;
  meta.backend = st.backend;
  meta.hits = st.memoryCount;
  meta.notYetPages = st.notYetPages;
  meta.coverage = st.coverage;
  meta.bestScore = st.bestScore;
  meta.confidence = st.confidence;
  meta.reason = st.reason;
  if (st.strictBlocked) {
    meta.strictBlocked = true;
    meta.strictFrom = st.strictFrom;
  }
  if (st.explain) meta.explain = st.explain;

  let conn = [];
  if (connected > 0 && linkCtx && pass.out.length) {
    const seeds = pass.out.slice(0, 3).map((h) => h.file);
    conn = connectedPages(seeds, linkCtx, { max: connected });
  }
  return { hits: pass.out, connected: conn, meta };
}

// ------------------------------------------------------------------ A+B（qexp 扩展 + enrich 富化合并）

// 开关：默认开，显式 0/off/false/no 关。关断时 meta 里连新字段都不出现（I7）
function offFlag(v) {
  return /^(0|off|false|no)$/i.test(String(v ?? "").trim());
}

// 「整词」判据：中文 2~4 字整词、英文/数字 ≥3 字符。
// sidecar 的 ktok 里混着 2-gram 碎片（「孔结」「炭负」），与真整词长度无法区分；
// 但富化匹配恒为「查询原词 ∩ ktok」，碎片只有在查询里本来就是整词时才可能出现，
// 因此这里再按整词口径过一道，把单字 CJK、1~2 字符英文这类碎片挡在打分之外。
function isWholeWord(tok) {
  const t = String(tok || "");
  if (!t) return false;
  if (/^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+$/.test(t)) return t.length >= 2 && t.length <= 4;
  return /[a-z0-9]/.test(t) && t.length >= 3;
}

/**
 * 富化合并（B）：用原始查询词去问 sidecar，把「正文里找不到该词、但富化索引命中」的页捞回来。
 * 这些页 matchedRaw 恒为空 → 覆盖率 0 → 永远造不出 direct，只是候选。
 * @returns {{hits:Array, matched:number, used:boolean}}
 */
function enrichMerge(bookDir, rawTokens, { existing = new Set(), limit = 5 } = {}) {
  let found;
  try {
    found = lookupEnrich(bookDir, rawTokens);
  } catch {
    found = null;
  }
  if (!found || !found.size) return { hits: [], matched: 0, used: true };

  const keys = [...found.keys()];
  const docs = sidx.docsByKeys(bookDir, keys);
  // sqlite 不可用 → 整体不做富化合并（行为等同没有这片）
  if (!docs) return { hits: [], matched: 0, used: false };

  const cand = [];
  for (const [key, e] of found) {
    const doc = docs.get(key) || (e && e.rel ? docs.get(e.rel) : null);
    if (!doc) continue;
    if (existing.has(doc.rel) || existing.has(doc.key)) continue;
    const matched = (Array.isArray(e.matched) ? e.matched : []).filter(isWholeWord);
    if (!matched.length) continue;
    cand.push({ doc, matched });
  }
  if (!cand.length) return { hits: [], matched: 0, used: true };

  // 同一套 BM25 口径，只为富化候选这一小撮算 df / N / avgdl（不掺进主候选的统计）
  const df = new Map();
  let sumdl = 0;
  for (const c of cand) {
    for (const tok of c.matched) df.set(tok, (df.get(tok) || 0) + 1);
    sumdl += Number(c.doc.dl) || 0;
  }
  const N = cand.length;
  const avgdl = N ? sumdl / N || 1 : 1;

  const hits = [];
  let matchedTotal = 0;
  for (const c of cand.slice(0, Math.max(limit * 3, limit))) {
    const enrichSet = new Set(c.matched);
    // sidecar 里每个 ktoken 只存一次 → 该 token 的 tf 记 1
    const tfm = new Map(c.matched.map((t) => [t, 1]));
    const bm25 = bm25Score(tfm, c.matched, df, N, Number(c.doc.dl) || 0, avgdl, null, null, null, enrichSet);
    let page = null;
    try {
      page = showEnrich(bookDir, c.doc.rel);
    } catch {
      page = null;
    }
    const sum = page && typeof page.sum === "string" ? page.sum.trim() : "";
    hits.push({
      file: c.doc.rel,
      abs: c.doc.abs || "",
      // 富化-only 命中：正文里没有该词行，行号必须显式给 0，不能假装第 1 行
      line: 0,
      snippet: sum,
      snippetSource: "enrich",
      title: c.doc.title || "",
      tier: c.doc.tier || tierOf(c.doc.rel),
      date: c.doc.date || "",
      matched: c.matched,
      // 富化命中的词不进「原词命中」——覆盖率恒 0，不参与 direct 判定
      matchedRaw: [],
      coverage: 0,
      score: 0,
      bm25,
      superseded: false,
      supersededBy: "",
      stale: false,
      validFrom: "",
      invalidatedAt: "",
      via: ["enrich"],
    });
    matchedTotal += c.matched.length;
  }
  hits.sort((a, b) => b.bm25 - a.bm25);
  return { hits, matched: matchedTotal, used: true };
}

/** 命中来源标注：raw / syn / py / enrich / qexp（按集合成员关系标，不从顺序反推） */
function viaOf(hit, { rawSet, synSet, weakSet, qexpSet }) {
  const v = [];
  const m = Array.isArray(hit.matched) ? hit.matched : [];
  if (m.some((t) => rawSet.has(t))) v.push("raw");
  if (m.some((t) => synSet.has(t))) v.push("syn");
  if (weakSet && m.some((t) => weakSet.has(t))) v.push("py");
  if (m.some((t) => qexpSet.has(t))) v.push("qexp");
  return v.length ? v : ["raw"];
}

/**
 * 异步检索入口：同步 searchBook 的两遍（原词+同义词、拼音弱候选）之上，再做
 *   B 富化合并（enrich sidecar）→ A 查询扩展（qexp，第三遍超集 token）。
 *
 * 纪律：
 *  - direct 一律原样返回：不读 sidecar、不调 LLM、不跑第三遍；
 *  - meta.confidence / reason / coverage 只认第 1、2 遍的结果，第三遍只贡献候选，绝不用它重算回执（I1 可审计）；
 *  - 富化命中的 matchedRaw 恒为空 → coverage 0 → 不可能把 related 抬成 direct；
 *  - OC_MEMORY_QEXP=0 / OC_MEMORY_ENRICH=0 关断，关断时 meta 不出现对应新字段；
 *  - opts.strict 的 related→none 映射放到最后，先扩召回再判定。
 */
export async function searchBookAsync(bookDir, query, opts = {}) {
  const limit = Number(opts.limit) > 0 ? Number(opts.limit) : 5;
  // strict 先摘掉：子遍都按 non-strict 跑（否则 related 会被提前拦住），最后统一判定
  const wantStrict = !!opts.strict;
  const baseOpts = { ...opts };
  delete baseOpts.strict;

  const qexpOn = !offFlag(process.env.OC_MEMORY_QEXP);
  const enrichOn = !offFlag(process.env.OC_MEMORY_ENRICH);

  const base = searchBook(bookDir, query, baseOpts);
  const meta = base.meta;
  const direct = meta.confidence === "direct";

  // ① direct：原样返回。只补「开关开着」的字段，且明确标 used:false
  if (direct) {
    if (qexpOn) {
      meta.expanded.qexp = { used: false, model: "", cached: false, ms: 0, tokens: [], reason: "direct" };
    }
    if (enrichOn) meta.expanded.enrich = { used: false, matched: 0 };
    return base;
  }

  const rawTokens = Array.isArray(meta.tokens) ? meta.tokens : [];
  const rawSet = new Set(rawTokens);
  const baseTokens = Array.isArray(meta.expandedTokens) ? meta.expandedTokens : [];
  const baseSet = new Set(baseTokens);

  // 拼音闸扩出来的弱候选：searchBook 没把它单独暴露，这里按同一条 deterministic 路径复算一次，
  // 只为「第三遍别把 0.25 的身份丢掉」和 via 标注，不参与任何回执判定
  let weakSet = null;
  if (!(pinyinOff() || (process.env.OC_MEMORY_PY_OFF === "1")) && Number(meta.expanded && meta.expanded.weak) > 0) {
    try {
      const py = expandHomophones(rawTokens, bookDir, query);
      weakSet = py && py.weak && py.weak.size ? py.weak : null;
    } catch {
      weakSet = null;
    }
  }

  let hits = Array.isArray(base.hits) ? base.hits.slice() : [];

  // ② B：富化合并（候选阶段，先补召回）。富化命中不进倒排，单独存，最后并回结果
  let enrichInfo = null;
  let enrichExtra = [];
  if (enrichOn) {
    const existing = new Set(hits.map((h) => h.file));
    let r;
    try {
      r = enrichMerge(bookDir, rawTokens, { existing, limit });
    } catch {
      r = { hits: [], matched: 0, used: false };
    }
    enrichInfo = { used: !!r.used, matched: Number(r.matched) || 0 };
    for (const h of Array.isArray(r.hits) ? r.hits : []) enrichExtra.push(h);
  }

  // ③ A：qexp 查询扩展，第三遍（token 超集 → 候选只增不减）
  const qexpSet = new Set();
  if (qexpOn) {
    let exp = null;
    try {
      exp = await expandQuery(query, { bookDir });
    } catch {
      exp = null;
    }
    const info = {
      used: false,
      model: (exp && exp.model) || "",
      cached: !!(exp && exp.cached),
      ms: Number(exp && exp.ms) || 0,
      tokens: [],
      reason: (exp && exp.reason) || (exp ? "" : "expand-failed"),
    };
    // A 修复：扩词给的是「整词」（灰度发布 / 一致性哈希），索引里存的是二元组（灰度 / 度发 / 发布）。
    // 整词直接进 qexpSet 时 df 恒为 0 → 等于没扩展。先过 tokenize 翻成索引真实 token，
    // 再用 df>0 把 df=0 的碎片挡在 SQL / via 之外（dfOf 返回 null = sqlite 不可用 → 不过滤，全收）。
    const pieces = new Set();
    for (const t of exp && Array.isArray(exp.tokens) ? exp.tokens : []) {
      for (const p of tokenize(String(t || ""))) {
        const tok = String(p || "").toLowerCase();
        if (!tok || rawSet.has(tok) || baseSet.has(tok) || (weakSet && weakSet.has(tok)) || qexpSet.has(tok) || pieces.has(tok)) continue;
        pieces.add(tok);
      }
    }
    let dfMap = null;
    if (pieces.size) {
      try {
        dfMap = sidx.dfOf ? sidx.dfOf(bookDir, [...pieces]) : null;
      } catch {
        dfMap = null;
      }
    }
    const add = [];
    for (const tok of pieces) {
      if (dfMap && !((dfMap.get(tok) || 0) > 0)) continue;
      qexpSet.add(tok);
      add.push(tok);
    }
    if (add.length) {
      const tokens3 = [...new Set([...baseTokens, ...add])];
      const p3 = runPass(bookDir, tokens3, rawTokens, {
        tier: opts.tier || "",
        since: opts.since || "",
        asOf: meta.asOf || "",
        limit,
        explain: false,
        strict: false,
        weakTokens: weakSet,
        qexpTokens: qexpSet,
        // C/D 只在第三遍生效：tier 先验改 display 顺序，qexp-only 负样本闸丢闲聊页
        tierPrior: tierPriorOn(),
        qexpTierGate: qexpTierGate(),
      });
      if (p3) {
        hits = p3.out;
      }
      // 只取候选：confidence / reason / coverage 一律沿用第 1、2 遍（base.meta），这里不写
      info.used = true;
      info.tokens = add;
    } else if (!info.reason && exp && exp.ok) {
      info.reason = "no-new-token";
    }
    meta.expanded.qexp = info;
  }

  // ④ 并回富化命中（第三遍按倒排重跑会丢掉它们）＋ 去重 ＋ via 标注 ＋ 截断
  const synSet = new Set(baseTokens.filter((t) => !rawSet.has(t) && !(weakSet && weakSet.has(t)) && !qexpSet.has(t)));
  const finish = (list, extra) => {
    const seen = new Set(list.map((h) => h.file));
    const merged = list.slice();
    for (const h of extra) {
      if (seen.has(h.file)) continue;
      seen.add(h.file);
      merged.push(h);
    }
    for (const h of merged) if (h.snippetSource !== "enrich") h.via = viaOf(h, { rawSet, synSet, weakSet, qexpSet });
    return merged.slice(0, limit);
  };

  if (enrichInfo) meta.expanded.enrich = enrichInfo;

  // ⑤ strict 最后判：先扩召回，再收紧回执
  if (wantStrict && meta.confidence === "related") {
    meta.confidence = "none";
    meta.strictBlocked = true;
    meta.strictFrom = "related";
    meta.reason = "strict-related";
  }

  return {
    hits: finish(hits, enrichExtra),
    connected: base.connected,
    meta,
  };
}


function buildExplain(tokens, df, weightOf, docs, top, enoughTokens, strict) {
  const r = (n) => Math.round(n * 1000) / 1000;
  return {
    threshold: COVERAGE_DIRECT,
    candidateCount: docs.length,
    enoughTokens,
    strict,
    tokens: tokens.map((t) => ({ tok: t, df: df.get(t) || 0, weight: r(weightOf(t)) })),
    hits: top.map((h) => ({
      file: h.file,
      matched: h.matched,
      matchedRaw: h.matchedRaw,
      coverage: h.coverage,
      bm25: h.bm25,
      occ: h.occ,
      titleHit: h.titleHit,
      penalty: h.penalty,
      score: h.score,
    })),
  };
}

export function search(bookDir, query, opts = {}) {
  return searchBook(bookDir, query, opts).hits;
}
