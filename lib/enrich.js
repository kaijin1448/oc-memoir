// lib/enrich.js — 文档侧富化 sidecar（B 方案）
//
// 定位：给「词面检索」补一层离线富化索引（关键词 / 英文术语 / 一句话摘要），
// 单独存一个 JSON sidecar，不塞进 docs.d、不动 toks 表，坏掉就当没有。
//
// 位置：%LOCALAPPDATA%\oc-memoir\enrich\<sha1(bookDir)[0:16]>.json
//       OC_MEMORY_ENRICH_FILE 可覆盖整条路径（测试用）
//
// 纪律：零第三方依赖；不写 stdout；全程不抛（坏文件 / 无网关 / 读不出都只降级）。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { tokenize } from "./tokenize.js";
import { collectSources } from "./sources.js";
import { chatJson, llmConfig, resolvedModelName } from "./llm.js";

const VER = 1;
const DEFAULT_MODEL = "example-model";
const MAX_KTOKEN = 40;
const MAX_BODY = 4000;
const WRITE_EVERY = 5;

const SYS_PROMPT = `你在为「词面检索」做索引富化，不是改写内容。只依据给定原文：
1) kw：8-12 个检索关键词，同义说法、业务别名、中英术语对照；每个词必须能在原文或其同义改写里找到依据；
2) en：不超过 6 个英文术语；
3) sum：一句话不超过 40 字，只概括原文，不得添加原文没有的数字、结论、因果；
4) 不得编造、不得推测、不得输出原文之外的人名/机构/日期；
5) 只输出 JSON：{"kw":[...],"en":[...],"sum":"..."}`;

function nowIso() {
  try {
    return new Date().toISOString();
  } catch {
    return "";
  }
}

function localBase() {
  const env = String(process.env.LOCALAPPDATA || "").trim();
  if (env) return env;
  try {
    return path.join(os.homedir(), "AppData", "Local");
  } catch {
    return os.tmpdir();
  }
}

/** sidecar 绝对路径（bookDir 绝对路径的 sha1 前 16 位） */
export function enrichFile(bookDir) {
  const override = String(process.env.OC_MEMORY_ENRICH_FILE || "").trim();
  if (override) return path.resolve(override);
  const abs = path.resolve(String(bookDir || ""));
  const hash = crypto.createHash("sha1").update(abs).digest("hex").slice(0, 16);
  return path.join(localBase(), "oc-memoir", "enrich", `${hash}.json`);
}

function statSig(file) {
  try {
    const st = fs.statSync(file);
    return `${Math.round(st.mtimeMs)}:${st.size}`;
  } catch {
    return "none";
  }
}

function skeleton(bookDir, model) {
  return {
    ver: VER,
    book: path.resolve(String(bookDir || "")),
    model: model || DEFAULT_MODEL,
    builtAt: nowIso(),
    pages: {},
    skipped: { encrypted: 0, empty: 0 },
  };
}

/** 读 sidecar；坏文件 / 版本不符 / 结构不对 → data 为 null，reason 说明原因。不抛。 */
function readSidecar(bookDir) {
  const file = enrichFile(bookDir);
  const sig = statSig(file);
  if (sig === "none") return { path: file, exists: false, sig, data: null, reason: "missing" };
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return { path: file, exists: true, sig, data: null, reason: "unreadable" };
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return { path: file, exists: true, sig, data: null, reason: "bad-json" };
  }
  if (!data || typeof data !== "object" || Array.isArray(data))
    return { path: file, exists: true, sig, data: null, reason: "bad-shape" };
  if (Number(data.ver) !== VER)
    return { path: file, exists: true, sig, data: null, reason: "ver-mismatch" };
  if (!data.pages || typeof data.pages !== "object" || Array.isArray(data.pages))
    return { path: file, exists: true, sig, data: null, reason: "bad-pages" };
  return { path: file, exists: true, sig, data, reason: "" };
}

const cache = new Map(); // bookDir → { sig, idx, data }
const EMPTY_INDEX = () => new Map();

function indexOf(data) {
  const idx = new Map();
  for (const [rel, page] of Object.entries(data.pages || {})) {
    if (!page || typeof page !== "object") continue;
    const key = page.key || rel;
    const toks = Array.isArray(page.ktok) ? page.ktok : [];
    for (const t of toks) {
      const tok = String(t || "").toLowerCase();
      if (!tok) continue;
      const arr = idx.get(tok);
      if (arr) arr.push([key, 1, rel]);
      else idx.set(tok, [[key, 1, rel]]);
    }
  }
  return idx;
}

function loadCached(bookDir) {
  const key = path.resolve(String(bookDir || ""));
  const sc = readSidecar(key);
  const sig = sc.sig;
  const hit = cache.get(key);
  if (hit && hit.sig === sig) return { ...sc, idx: hit.idx };
  if (!sc.data) {
    cache.set(key, { sig, idx: EMPTY_INDEX(), data: null });
    return { ...sc, idx: EMPTY_INDEX() };
  }
  const idx = indexOf(sc.data);
  cache.set(key, { sig, idx, data: sc.data });
  return { ...sc, idx };
}

function dropCache(bookDir) {
  try {
    cache.delete(path.resolve(String(bookDir || "")));
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------- 查询

/**
 * 用调用方已有的 rawTokens 与 sidecar 的 ktok 做集合交集（不重新分词）。
 * @returns {Map<string,{rel:string,tf:number,matched:string[]}>|null}
 */
export function lookupEnrich(bookDir, rawTokens, { limit = 200 } = {}) {
  let sc;
  try {
    sc = loadCached(bookDir);
  } catch {
    return null;
  }
  if (!sc || !sc.data) return null;
  const toks = [
    ...new Set(
      (Array.isArray(rawTokens) ? rawTokens : [])
        .map((t) => String(t || "").toLowerCase())
        .filter(Boolean),
    ),
  ];
  if (!toks.length) return null;
  const acc = new Map(); // key → { rel, tf, matched:Set }
  for (const tok of toks) {
    const hits = sc.idx.get(tok);
    if (!hits) continue;
    for (const [key, tf, rel] of hits) {
      let e = acc.get(key);
      if (!e) {
        e = { rel: rel || "", tf: 0, matched: new Set() };
        acc.set(key, e);
      }
      e.tf += Number(tf) || 1;
      e.matched.add(tok);
    }
  }
  if (!acc.size) return new Map();
  const out = [...acc.entries()]
    .sort((a, b) => b[1].tf - a[1].tf || String(a[0]).localeCompare(String(b[0])))
    .slice(0, Math.max(0, Number(limit) || 200));
  const res = new Map();
  for (const [key, e] of out) res.set(key, { rel: e.rel, tf: e.tf, matched: [...e.matched] });
  return res;
}

export function enrichStats(bookDir) {
  let sc;
  try {
    sc = loadCached(bookDir);
  } catch (e) {
    return {
      path: enrichFile(bookDir),
      exists: false,
      sig: "none",
      pages: 0,
      builtAt: "",
      model: "",
      skipped: { encrypted: 0, empty: 0 },
      reason: (e && e.message) || String(e),
    };
  }
  const data = sc.data;
  return {
    path: sc.path,
    exists: !!sc.exists,
    sig: sc.sig,
    pages: data ? Object.keys(data.pages || {}).length : 0,
    builtAt: (data && data.builtAt) || "",
    model: (data && data.model) || "",
    skipped: {
      encrypted: Number(data && data.skipped && data.skipped.encrypted) || 0,
      empty: Number(data && data.skipped && data.skipped.empty) || 0,
    },
    reason: sc.reason || "",
  };
}

// ---------------------------------------------------------------- 采集 / 计划

function statOf(file) {
  try {
    const st = fs.statSync(file);
    return { m: Math.round(st.mtimeMs), s: st.size };
  } catch {
    return null;
  }
}

function listSources(bookDir) {
  let raw = [];
  let manifest = null;
  try {
    const r = collectSources(bookDir);
    if (Array.isArray(r)) raw = r;
    else if (r && Array.isArray(r.sources)) {
      raw = r.sources;
      manifest = r.manifest instanceof Map ? r.manifest : null;
    }
  } catch {
    raw = [];
    manifest = null;
  }
  const out = [];
  const seen = new Set();
  for (const s of raw) {
    if (!s || !s.abs) continue;
    const known = manifest && manifest.get(s.abs);
    const st = known ? { m: Math.round(known.m), s: known.s } : statOf(s.abs);
    if (!st) continue;
    const rel = String(s.rel || "").replace(/\\/g, "/");
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    out.push({ rel, key: s.key || s.abs, abs: s.abs, m: st.m, s: st.s });
  }
  return out;
}

/** 密文特征前缀列表：OC_MEMORY_ENC_MAGIC，逗号分隔，默认空。
 *  每次调用时读，让同一进程内可以对比开关前后的判定结果。 */
function encMagicPrefixes() {
  const raw = process.env.OC_MEMORY_ENC_MAGIC || "";
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 读正文并分类：ok / encrypted / empty。不抛。 */
function readBody(abs) {
  let text;
  try {
    text = fs.readFileSync(abs, "utf8");
  } catch {
    return { kind: "encrypted", st: null, text: "" };
  }
  if (typeof text !== "string") return { kind: "encrypted", st: null, text: "" };
  const body = text.replace(/^\uFEFF/, "");
  const magics = encMagicPrefixes();
  if ((magics.length > 0 && magics.some((p) => body.startsWith(p))) || body.includes("\u0000")) {
    return { kind: "encrypted", st: null, text: "" };
  }
  if (tokenize(body).length < 20) return { kind: "empty", st: null, text: body };
  return { kind: "ok", st: null, text: body };
}

export function plan(bookDir, { prune = true } = {}) {
  const sc = readSidecar(bookDir);
  const pages = (sc.data && sc.data.pages) || {};
  const srcs = listSources(bookDir);
  const items = [];
  const skipped = { encrypted: 0, empty: 0 };
  let unchanged = 0;
  const seenRel = new Set();

  for (const src of srcs) {
    seenRel.add(src.rel);
    const prev = pages[src.rel];
    let state = "";
    if (!prev) state = "new";
    else if (Number(prev.m) !== src.m || Number(prev.s) !== src.s) state = "changed";
    else {
      unchanged += 1;
      continue;
    }
    const body = readBody(src.abs);
    if (body.kind === "encrypted") {
      skipped.encrypted += 1;
      continue;
    }
    if (body.kind === "empty") {
      skipped.empty += 1;
      continue;
    }
    items.push({ rel: src.rel, key: src.key, m: src.m, s: src.s, state, abs: src.abs });
  }

  const pruneRels = prune ? Object.keys(pages).filter((rel) => !seenRel.has(rel)) : [];
  return { items, prune: pruneRels, skipped, unchanged, path: sc.path, exists: !!sc.data };
}

// ---------------------------------------------------------------- 写盘

function writeSidecar(bookDir, data) {
  const file = enrichFile(bookDir);
  const dir = path.dirname(file);
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, file);
    dropCache(bookDir);
    return true;
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    return false;
  }
}

// ---------------------------------------------------------------- 富化单页

function titleOf(body, rel) {
  for (const line of body.split(/\r?\n/).slice(0, 40)) {
    if (/^\s*#+\s+\S/.test(line)) return line.replace(/^\s*#+\s*/, "").trim().slice(0, 80);
  }
  return path.basename(rel, path.extname(rel));
}

function normForCheck(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

function isZh(s) {
  return /^[\u4e00-\u9fff]+$/.test(s);
}

/** kw+en 走现有 tokenize()，先取整词、再补 2-gram，上限 40（中文 2-4 字、英文 ≥3 字符） */
export function buildKtok(kw, en) {
  const terms = [...(kw || []), ...(en || [])].map((t) => String(t || "").trim().toLowerCase()).filter(Boolean);
  const okTok = (t) => {
    if (!t) return false;
    if (isZh(t)) return t.length >= 2 && t.length <= 4;
    return /[a-z0-9]/.test(t) && t.length >= 3;
  };
  const kept = [];
  const seen = new Set();
  const push = (t) => {
    if (kept.length >= MAX_KTOKEN) return;
    if (!okTok(t) || seen.has(t)) return;
    seen.add(t);
    kept.push(t);
  };

  // 第一轮：整词（中文词本身 2-4 字；英文按词拆开后 ≥3 字符）
  for (const term of terms) {
    if (isZh(term)) {
      if (term.length >= 2 && term.length <= 4) push(term);
    } else {
      for (const tok of tokenize(term)) push(tok);
    }
  }
  // 第二轮：长中文词的 2-gram（查询侧分词只出 ≤4 字单元，补上才有交集）
  if (kept.length < MAX_KTOKEN) {
    for (const term of terms) {
      for (const tok of tokenize(term)) push(tok);
    }
  }
  return kept;
}

export function normalizeLlm(out, body) {
  const kw = Array.isArray(out && out.kw) ? out.kw : [];
  const en = Array.isArray(out && out.en) ? out.en : [];
  const sum = typeof (out && out.sum) === "string" ? out.sum.trim() : "";
  const zhBody = normForCheck(body);
  const cleanKw = [];
  let suspicious = 0;
  for (const raw of kw) {
    const w = String(raw || "").trim();
    if (!w || w.length > 24) continue;
    const item = { w };
    if (isZh(w) && !zhBody.includes(normForCheck(w))) {
      item.sus = true;
      suspicious += 1;
    }
    cleanKw.push(item);
  }
  const cleanEn = [...new Set(en.map((x) => String(x || "").trim()).filter((x) => x && x.length <= 40))].slice(0, 6);
  return {
    kw: cleanKw.map((k) => k.w),
    sus: cleanKw.filter((k) => k.sus).map((k) => k.w),
    en: cleanEn,
    sum: sum.slice(0, 40),
    suspicious,
  };
}

async function enrichOne(bookDir, item, { model, timeoutMs }) {
  const body = readBody(item.abs);
  if (body.kind !== "ok") return { ok: false, reason: body.kind };
  const title = titleOf(body.text, item.rel);
  const user = `标题：${title}\n正文：${body.text.slice(0, MAX_BODY)}`;
  const out = await chatJson({
    bookDir,
    model,
    temperature: 0.2,
    timeoutMs: timeoutMs || 30000,
    messages: [
      { role: "system", content: SYS_PROMPT },
      { role: "user", content: user },
    ],
  });
  if (!out || typeof out !== "object") return { ok: false, reason: "llm" };
  const n = normalizeLlm(out, body.text);
  if (!n.kw.length && !n.sum) return { ok: false, reason: "empty-llm" };
  const ktok = buildKtok(
    n.kw.filter((w) => !n.sus.includes(w)),
    n.en,
  );
  return {
    ok: true,
    page: {
      key: item.key,
      m: item.m,
      s: item.s,
      kw: n.kw,
      sus: n.sus,
      en: n.en,
      sum: n.sum,
      ktok,
      builtAt: nowIso(),
      model,
    },
    suspicious: n.suspicious,
  };
}

// ---------------------------------------------------------------- 跑批

async function mapLimit(list, limit, fn) {
  const results = new Array(list.length);
  let next = 0;
  const workers = Math.max(1, Math.min(limit || 1, list.length || 1));
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (;;) {
        const i = next++;
        if (i >= list.length) return;
        try {
          results[i] = await fn(list[i], i);
        } catch (e) {
          results[i] = { ok: false, reason: (e && e.message) || String(e) };
        }
      }
    }),
  );
  return results;
}

export async function runEnrich(bookDir, opts = {}) {
  const apply = !!opts.apply;
  const limit = Number(opts.limit) > 0 ? Math.floor(Number(opts.limit)) : 50;
  const concurrency = Number(opts.concurrency) > 0 ? Math.floor(Number(opts.concurrency)) : 3;
  const prune = opts.prune !== false;
  const cfg = (() => {
    try {
      return llmConfig(bookDir);
    } catch {
      return { model: DEFAULT_MODEL };
    }
  })();
  const model = String(opts.model || resolvedModelName() || cfg.model || DEFAULT_MODEL).trim() || DEFAULT_MODEL;

  const p = plan(bookDir, { prune });
  const picked = p.items.slice(0, limit);
  const out = {
    planned: picked.length,
    built: 0,
    failed: 0,
    suspicious: 0,
    pruned: 0,
    skipped: { ...p.skipped, failed: 0 },
    written: 0,
    dryRun: !apply,
    model,
    items: picked,
    prune: p.prune,
    path: p.path,
    unchanged: p.unchanged,
  };
  if (!apply) return out;

  const sc = readSidecar(bookDir);
  const data = sc.data || skeleton(bookDir, model);
  data.ver = VER;
  data.book = path.resolve(String(bookDir || ""));
  data.model = model;
  data.pages = data.pages && typeof data.pages === "object" ? data.pages : {};
  data.skipped = data.skipped && typeof data.skipped === "object" ? data.skipped : { encrypted: 0, empty: 0 };
  data.skipped.encrypted = (Number(data.skipped.encrypted) || 0) + (p.skipped.encrypted || 0);
  data.skipped.empty = (Number(data.skipped.empty) || 0) + (p.skipped.empty || 0);

  let sinceWrite = 0;
  const results = await mapLimit(picked, concurrency, async (item) => {
    const r = await enrichOne(bookDir, item, { model, timeoutMs: Number(opts.timeoutMs) || 30000 });
    return r;
  });

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const item = picked[i];
    if (!r || !r.ok) {
      out.failed += 1;
      continue;
    }
    data.pages[item.rel] = r.page;
    out.built += 1;
    out.suspicious += Number(r.suspicious) || 0;
    sinceWrite += 1;
    if (sinceWrite >= WRITE_EVERY) {
      writeSidecar(bookDir, data);
      sinceWrite = 0;
    }
  }

  if (prune) {
    for (const rel of p.prune) {
      if (Object.prototype.hasOwnProperty.call(data.pages, rel)) {
        delete data.pages[rel];
        out.pruned += 1;
      }
    }
  }

  data.builtAt = nowIso();
  out.written = Object.keys(data.pages).length;
  out.skipped.failed = out.failed;
  writeSidecar(bookDir, data);
  return out;
}

export function showEnrich(bookDir, rel) {
  if (!rel) return undefined;
  const want = String(rel).replace(/\\/g, "/");
  const sc = readSidecar(bookDir);
  const pages = (sc.data && sc.data.pages) || {};
  if (pages[want]) return pages[want];
  for (const [k, v] of Object.entries(pages)) {
    if (k.replace(/\\/g, "/") === want) return v;
  }
  return undefined;
}
