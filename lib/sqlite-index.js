// lib/sqlite-index.js — SQLite 倒排索引（node:sqlite）：增量同步 + BM25 排序
//
// 为什么用「token 表 + 索引」而不是 FTS5：中文没有词边界，我们的分词是二元组；
// FTS5 的 unicode61 会把 cache_key 拆开、也不适合中英混排。用精确 token 表 + 自己算 BM25 更可控。
//
// 表：
//   files(key,m,s)            来源清单（key = 稳定主键 = 页绝对路径）
//   docs(key,rel,tier,title,d,abs,dl)   dl = 文档 token 总数
//   toks(key,tok,tf)          倒排，tok 上有索引，tf = 词频
//
// 增量：只对「新增 / mtime+size 变化 / 删除」的来源做增删，未变的不重算。
// 排序：BM25（k1=1.2, b=0.75），候选先按命中词数截断再算分。
// 不可用（例如宿主是 Bun 且无 node:sqlite）→ 返回 null，调用方回退 JSON 索引。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { tokenCounts, tierOf } from "./index.js";
import { collectSources } from "./sources.js";

const require = createRequire(import.meta.url);
const SCHEMA_VERSION = "5";
const K1 = 1.2;
const B = 0.75;
// P2：纯同义词（非原始查询词）在 BM25 里的降权系数，默认 0.3，可用 OC_MEMORY_SYN_WEIGHT 覆盖
const SYN_WEIGHT = (() => {
  const v = Number(process.env.OC_MEMORY_SYN_WEIGHT);
  return Number.isFinite(v) && v >= 0 ? v : 0.3;
})();
// 同音弱候选（lib/pinyin.js 扩展出来的词）的降权系数，默认 0.25，可用 OC_MEMORY_PY_WEIGHT 覆盖。
// 这里不 import pinyin.js：pinyin.js 依赖本文件，反向 import 会成环，取值口径与那边保持一致即可。
const PY_WEIGHT = (() => {
  const v = Number(process.env.OC_MEMORY_PY_WEIGHT);
  return Number.isFinite(v) && v >= 0 ? v : 0.25;
})();
// A 方案（lib/qexp.js 查询扩展）产出的词：给召回补面，不该顶掉原词页——与同义词同权 0.3
export const QEXP_WEIGHT = (() => {
  const v = Number(process.env.OC_MEMORY_QEXP_WEIGHT);
  return Number.isFinite(v) && v >= 0 ? v : 0.3;
})();
// B 方案（lib/enrich.js sidecar 富化）命中的词：最轻 0.2，只负责把侧写索引命中的页捞回来
export const ENRICH_WEIGHT = (() => {
  const v = Number(process.env.OC_MEMORY_ENRICH_WEIGHT);
  return Number.isFinite(v) && v >= 0 ? v : 0.2;
})();

/**
 * 权重查表：一个 token 在 BM25 里值多少分，取决于它是「从哪来的」。
 *
 * 判定顺序固定为 raw → qexp → py → syn → enrich，最后兜底 syn：
 * 顺序不能反。同一 token 可能同时出现在多个集合里（词面既是原词又被 LLM 扩展出来），
 * 必须让「更强的证据」先命中——原词永远 1，qexp / py 别落到 enrich 分支去。
 *
 * @param {string} tok
 * @param {{rawSet?:Set|null, qexpTokens?:Set|null, weakTokens?:Set|null,
 *          synTokens?:Set|null, enrichTokens?:Set|null}} sets
 * @returns {number}
 */
export function weightOf(tok, sets = {}) {
  const { rawSet = null, qexpTokens = null, weakTokens = null, synTokens = null, enrichTokens = null } = sets || {};
  if (rawSet && rawSet.has(tok)) return 1;
  if (qexpTokens && qexpTokens.has(tok)) return QEXP_WEIGHT;
  if (weakTokens && weakTokens.has(tok)) return PY_WEIGHT;
  if (synTokens && synTokens.has(tok)) return SYN_WEIGHT;
  if (enrichTokens && enrichTokens.has(tok)) return ENRICH_WEIGHT;
  return SYN_WEIGHT;
}

let sqlite = null;
let sqliteProbed = false;

function loadSqlite() {
  if (sqliteProbed) return sqlite;
  sqliteProbed = true;
  if (process.env.OC_MEMORY_NO_SQLITE) {
    // 强制走 JSON 回退：测试双路一致性，或 node:sqlite 实现异常时的逃生口
    sqlite = null;
    return sqlite;
  }
  try {
    // 临时抑制实验特性警告
    const listeners = process.listeners("warning");
    process.removeAllListeners("warning");
    sqlite = require("node:sqlite");
    // 恢复原有警告监听器
    for (const fn of listeners) process.on("warning", fn);
  } catch {
    sqlite = null;
  }
  return sqlite;
}

export function available() {
  return !!loadSqlite();
}

export function dbPath(bookDir) {
  const h = crypto.createHash("sha1").update(String(bookDir)).digest("hex").slice(0, 16);
  return path.join(os.tmpdir(), "oc-memoir-idx", h + ".db");
}

function openDb(bookDir) {
  const s = loadSqlite();
  if (!s) return null;
  const file = dbPath(bookDir);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new s.DatabaseSync(file);
    db.exec("CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);");
    let v = null;
    try {
      v = db.prepare("SELECT v FROM meta WHERE k='schema'").get();
    } catch {
      v = null;
    }
    if (!v || v.v !== SCHEMA_VERSION) {
      // 旧 schema 可能缺列；直接丢掉重建，避免 ALTER 迁移的复杂度
      db.exec("DROP TABLE IF EXISTS files; DROP TABLE IF EXISTS docs; DROP TABLE IF EXISTS toks;");
      db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('schema',?)").run(SCHEMA_VERSION);
      // 迁移清理：删掉旧版本遗留的 mine 键（该信号已不参与判断，仅清残留）
      db.exec("DELETE FROM meta WHERE k='mine'");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS files(key TEXT PRIMARY KEY, m INTEGER, s INTEGER);
      CREATE TABLE IF NOT EXISTS docs(key TEXT PRIMARY KEY, rel TEXT, tier TEXT, title TEXT, d TEXT, abs TEXT, dl INTEGER);
      CREATE TABLE IF NOT EXISTS toks(key TEXT, tok TEXT, tf INTEGER, PRIMARY KEY(key,tok));
      CREATE INDEX IF NOT EXISTS toks_tok ON toks(tok);
      CREATE INDEX IF NOT EXISTS docs_tier ON docs(tier);
    `);
    return db;
  } catch {
    return null;
  }
}

let ensureCache = new Map(); // bookDir → {at, fp}
function ensureTtl() {
  const n = Number(process.env.OC_MEMORY_INDEX_TTL);
  return Number.isFinite(n) ? n : 5000; // B1 修复：降到 5000，减少延迟窗口
}
const MAX_CANDIDATES = Number(process.env.OC_MEMORY_CANDIDATES) > 0 ? Number(process.env.OC_MEMORY_CANDIDATES) : 400; // I3 性能优化：从 1000 降至 400
// B 修复：qexp 扩词命中的页会被上面的主查询 LIMIT 截断切掉（扩词权重低、按 hits 排在后面）。
// 单独给扩词留一份候选额度，独立查询补齐，不与主查询抢额度。
const QEXP_QUOTA = Number(process.env.OC_MEMORY_QEXP_CANDIDATES) > 0 ? Number(process.env.OC_MEMORY_QEXP_CANDIDATES) : 120;

export function invalidate(bookDir) {
  if (bookDir) ensureCache.delete(bookDir);
}

/** 廉价变更信号：stat book 根、顶层子目录，以及采样最新修改的文件 */
export function quickFingerprint(bookDir) {
  let h = 0;
  const bump = (p) => {
    try {
      const st = fs.statSync(p);
      h = (h * 31 + Math.round(st.mtimeMs) + st.size) % 1e15;
    } catch {
      /* ignore */
    }
  };
  
  // B1 修复：采样目录下最新修改的 .md 文件，捕获原地编辑
  const bumpLatestMd = (dir) => {
    try {
      const items = fs.readdirSync(dir, { withFileTypes: true });
      const mdFiles = items.filter(it => it.isFile() && it.name.endsWith('.md'));
      if (mdFiles.length === 0) return;
      
      // 只检查前 20 个 .md 文件（避免大目录下的性能问题）
      let latest = null;
      let latestMtime = 0;
      for (const it of mdFiles.slice(0, 20)) {
        const fp = path.join(dir, it.name);
        try {
          const st = fs.statSync(fp);
          if (st.mtimeMs > latestMtime) {
            latestMtime = st.mtimeMs;
            latest = fp;
          }
        } catch {
          /* ignore */
        }
      }
      if (latest) bump(latest);
    } catch {
      /* ignore */
    }
  };
  
  bump(bookDir);
  let items = [];
  try {
    items = fs.readdirSync(bookDir, { withFileTypes: true });
  } catch {
    return h;
  }
  for (const it of items) {
    if (it.isDirectory()) {
      const subdir = path.join(bookDir, it.name);
      bump(subdir);
      bumpLatestMd(subdir); // B1 修复：采样文件 mtime
    }
  }
  return h;
}

function headingOf(text) {
  const l = text.split(/\r?\n/).find((x) => x.trim().startsWith("#"));
  return l ? l.replace(/^#+\s*/, "").trim() : "";
}

function dateOf(text) {
  const m = text.match(/(?:updated|更新)[：:]\s*(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : "";
}

/** 增量同步：只处理新增/变化/删除的来源 */
function sync(db, bookDir, sources, manifest) {
  const current = new Map();
  for (const r of db.prepare("SELECT key,m,s FROM files").all()) current.set(r.key, { m: r.m, s: r.s });

  const desired = manifest; // Map<key,{m,s}>
  const removed = [...current.keys()].filter((k) => !desired.has(k));
  const changed = [...desired.keys()].filter((k) => {
    const c = current.get(k);
    const d = desired.get(k);
    return !c || c.m !== d.m || c.s !== d.s;
  });
  if (!removed.length && !changed.length) return 0;

  const srcByKey = new Map(sources.map((s) => [s.key, s]));
  const delTok = db.prepare("DELETE FROM toks WHERE key=?");
  const delDoc = db.prepare("DELETE FROM docs WHERE key=?");
  const delFile = db.prepare("DELETE FROM files WHERE key=?");
  const insFile = db.prepare("INSERT INTO files(key,m,s) VALUES(?,?,?)");
  const insDoc = db.prepare("INSERT INTO docs(key,rel,tier,title,d,abs,dl) VALUES(?,?,?,?,?,?,?)");
  const insTok = db.prepare("INSERT OR IGNORE INTO toks(key,tok,tf) VALUES(?,?,?)");

  db.exec("BEGIN");
  try {
    for (const k of [...removed, ...changed]) {
      delTok.run(k);
      delDoc.run(k);
      delFile.run(k);
    }
    for (const k of changed) {
      const src = srcByKey.get(k);
      if (!src) continue;
      let text;
      try {
        text = fs.readFileSync(src.abs, "utf8");
      } catch {
        continue;
      }
      const tf = tokenCounts(text);
      let dl = 0;
      for (const n of tf.values()) dl += n;
      const tier = tierOf(src.rel);
      const st = desired.get(k);
      insFile.run(k, st.m, st.s);
      insDoc.run(k, src.rel, tier, headingOf(text), dateOf(text), src.abs, dl);
      for (const [tok, n] of tf) insTok.run(k, tok, n);
    }
    db.exec("COMMIT");
  } catch (e) {
    if (process.env.OC_MEMORY_DEBUG) console.error("oc-memoir sync:", (e && e.stack) || e);
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    return -1;
  }
  return changed.length;
}

/** 确保索引与来源一致（增量）。返回 db 或 null。 */
export function ensure(bookDir, { force = false } = {}) {
  if (!bookDir || !fs.existsSync(bookDir)) return null;
  const fp = quickFingerprint(bookDir);
  const c = ensureCache.get(bookDir);
  if (!force && c && c.fp === fp && Date.now() - c.at < ensureTtl()) {
    return openDb(bookDir);
  }
  const db = openDb(bookDir);
  if (!db) return null;
  let ok = true;
  try {
    const { sources, manifest } = collectSources(bookDir);
    const n = sync(db, bookDir, sources, manifest);
    if (n < 0) ok = false;
  } catch (e) {
    if (process.env.OC_MEMORY_DEBUG) console.error("oc-memoir ensure:", (e && e.stack) || e);
    ok = false;
  }
  if (!ok) {
    db.close();
    return null;
  }
  ensureCache.set(bookDir, { at: Date.now(), fp });
  return db;
}

function round(n) {
  return Math.round(n * 1000) / 1000;
}

/**
 * 查候选页并按 BM25 排序。
 * weakTokens：同音扩展出来的弱候选（lib/pinyin.js），权重低于同义词，高于不回传。
 * @returns {{docs:Array, df:Map}|null}
 */
export function candidates(
  bookDir,
  tokens,
  { tier = "", since = "", rawTokens = null, weakTokens = null, qexpTokens = null, enrichTokens = null } = {},
) {
  if (!tokens || !tokens.length) return null;
  let db;
  try {
    db = ensure(bookDir);
  } catch {
    return null;
  }
  if (!db) return null;
  try {
    const ph = tokens.map(() => "?").join(",");
    const rawList = Array.isArray(rawTokens) && rawTokens.length ? rawTokens : null;
    const rawSet = new Set(rawList || tokens);
    // P3：原词命中数单独算（rawHits），作截断初筛主键；同义词命中只当次键，不再虚增命中数。
    // 未下传 rawTokens 时退化为 count(DISTINCT t.tok)，等价旧行为。
    const rawExpr = rawList
      ? `count(DISTINCT CASE WHEN t.tok IN (${rawList.map(() => "?").join(",")}) THEN t.tok END)`
      : `count(DISTINCT t.tok)`;
    const cond = [`t.tok IN (${ph})`];
    // 参数顺序必须与 SQL 文本里 ? 的出现顺序一致：SELECT 的 rawExpr 占位在 WHERE 之前
    const params = [];
    if (rawList) params.push(...rawList);
    params.push(...tokens);
    if (tier) {
      cond.push("d.tier=?");
      params.push(tier);
    }
    if (since) {
      cond.push("(d.d = '' OR d.d >= ?)");
      params.push(since);
    }
    const head0 = db
      .prepare(
        `SELECT d.key AS key, d.rel AS rel, d.tier AS tier, d.title AS title, d.d AS d,
                d.abs AS abs, d.dl AS dl,
                count(DISTINCT t.tok) AS hits, ${rawExpr} AS rawHits
         FROM toks t JOIN docs d ON d.key=t.key
         WHERE ${cond.join(" AND ")}
         GROUP BY d.key
         ORDER BY rawHits DESC, hits DESC, d.dl DESC, d.key ASC
         LIMIT ?`,
      )
      .all(...params, MAX_CANDIDATES);

    // B 修复：扩词页权重低、按 rawHits 排在主查询后面，会被 LIMIT 整批切掉。
    // 用扩词 token 单独查一批，按「扩词命中数」排序取前 QEXP_QUOTA 个，去重后并到 head 尾（原有行保留在前）。
    let head = head0;
    if (qexpTokens && qexpTokens.size > 0) {
      const qlist = [...new Set([...qexpTokens].map((t) => String(t).toLowerCase()).filter(Boolean))].slice(0, 96);
      if (qlist.length) {
        const qph = qlist.map(() => "?").join(",");
        const qcond = [`t.tok IN (${qph})`];
        const qparams = [...qlist];
        if (tier) {
          qcond.push("d.tier=?");
          qparams.push(tier);
        }
        if (since) {
          qcond.push("(d.d = '' OR d.d >= ?)");
          qparams.push(since);
        }
        const qrows = db
          .prepare(
            `SELECT d.key AS key, d.rel AS rel, d.tier AS tier, d.title AS title, d.d AS d,
                    d.abs AS abs, d.dl AS dl,
                    count(DISTINCT t.tok) AS hits
             FROM toks t JOIN docs d ON d.key=t.key
             WHERE ${qcond.join(" AND ")}
             GROUP BY d.key
             ORDER BY count(DISTINCT t.tok) DESC, d.dl DESC, d.key ASC
             LIMIT ?`,
          )
          .all(...qparams, QEXP_QUOTA);
        if (qrows.length) {
          const seenKeys = new Set(head0.map((r) => r.key));
          const extra = [];
          for (const r of qrows) {
            if (seenKeys.has(r.key)) continue;
            seenKeys.add(r.key);
            extra.push(r);
          }
          if (extra.length) head = [...head0, ...extra];
        }
      }
    }

    if (!head.length) return { docs: [], df: new Map() };

    const keys = head.map((r) => r.key);
    const kph = keys.map(() => "?").join(",");
    const tfRows = db
      .prepare(`SELECT key,tok,tf FROM toks WHERE tok IN (${ph}) AND key IN (${kph})`)
      .all(...tokens, ...keys);
    const tfMap = new Map(); // key → Map(tok→tf)
    const df = new Map();
    for (const r of tfRows) {
      if (!tfMap.has(r.key)) tfMap.set(r.key, new Map());
      tfMap.get(r.key).set(r.tok, r.tf);
      df.set(r.tok, (df.get(r.tok) || 0) + 1);
    }

    const N = head.length;
    let sumdl = 0;
    for (const r of head) sumdl += Number(r.dl) || 0;
    const avgdl = N ? sumdl / N || 1 : 1;

    const docs = [];
    for (const r of head) {
      const tfm = tfMap.get(r.key) || new Map();
      const matched = [...tfm.keys()];
      const dl = Number(r.dl) || 0;
      let bm25 = 0;
      for (const tok of matched) {
        const dfi = df.get(tok) || 1;
        const idf = Math.log(1 + (N - dfi + 0.5) / (dfi + 0.5));
        const tf = tfm.get(tok) || 0;
        // P2：非原词降权——同义词 0.3，同音弱候选更轻（0.25），避免把精确原词页挤出 top。
        // qexp / enrich 两类身份同样走这张表，顺序见 weightOf()
        const w = weightOf(tok, { rawSet, weakTokens, qexpTokens, enrichTokens });
        bm25 += w * idf * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * dl) / avgdl)));
      }
      docs.push({
        key: r.key,
        rel: r.rel,
        tier: r.tier,
        title: r.title,
        date: r.d || "",
        abs: r.abs,
        matched,
        bm25: round(bm25),
      });
    }
    docs.sort((a, b) => b.bm25 - a.bm25);
    return { docs, df };
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

/**
 * 查一批 token 的文档频率（df = 含该 token 的页数）。df>0 才算「索引里真实存在」。
 * A 修复配套：qexp 扩词先过 tokenize 落到真实索引 token 上，df=0 的碎片不送 SQL、不进 via。
 * 返回 Map<tok, df>；sqlite 不可用 / 异常 → null（调用方按「不过滤」降级）。
 */
export function dfOf(bookDir, toks) {
  const uniq = [...new Set((toks || []).map((t) => String(t).toLowerCase()).filter(Boolean))].slice(0, 48);
  if (!uniq.length) return new Map();
  let db;
  try {
    db = ensure(bookDir);
  } catch {
    return null;
  }
  if (!db) return null;
  try {
    const ph = uniq.map(() => "?").join(",");
    const rows = db.prepare(`SELECT tok,count(*) AS n FROM toks WHERE tok IN(${ph}) GROUP BY tok`).all(...uniq);
    const m = new Map();
    for (const r of rows) m.set(r.tok, r.n);
    return m;
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

/**
 * 按 key 批量取 docs 行（只读）。富化合并用：sidecar 里只有 key，要补 rel/tier/title/abs/dl 才能参与打分。
 * 参数里同时接受 rel：sidecar 的 page.key 可能是 source key，也可能退化成 rel。
 * 返回 Map<key,{key,rel,tier,title,abs,dl,date}>；sqlite 不可用（node:sqlite 缺失）→ null。
 */
export function docsByKeys(bookDir, keys) {
  const list = [...new Set((keys instanceof Set ? [...keys] : Array.from(keys || [])).map((k) => String(k || "")).filter(Boolean))];
  if (!list.length) return null;
  const capped = list.slice(0, 1000);
  let db;
  try {
    db = ensure(bookDir);
  } catch {
    return null;
  }
  if (!db) return null;
  try {
    const ph = capped.map(() => "?").join(",");
    const rows = db
      .prepare(
        `SELECT key,rel,tier,title,d,abs,dl FROM docs WHERE key IN (${ph}) OR rel IN (${ph})`,
      )
      .all(...capped, ...capped);
    const out = new Map();
    for (const r of rows) {
      const doc = {
        key: r.key,
        rel: r.rel,
        tier: r.tier,
        title: r.title,
        abs: r.abs,
        dl: Number(r.dl) || 0,
        date: r.d || "",
      };
      out.set(r.key, doc);
      // 调用方可能拿 rel 来查（sidecar 的 page.key 退化情形）
      if (!out.has(r.rel)) out.set(r.rel, doc);
    }
    return out;
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

/** 预热 / 强制同步（CLI、bench 用） */export function warm(bookDir, { force = true } = {}) {
  const db = ensure(bookDir, { force });
  if (!db) return { ok: false, reason: "node:sqlite 不可用" };
  try {
    const n = db.prepare("SELECT count(*) AS n FROM docs").get().n;
    return { ok: true, docs: n, db: dbPath(bookDir) };
  } finally {
    db.close();
  }
}
