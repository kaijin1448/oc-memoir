// lib/distill.js — 从 opencode 会话库蒸馏「待入册候选」与「沉降候选」
//
// 输入：part 表里 type=tool 且 state.status=error 的调用（tool / 入参 / 报错）
// 输出：按「同工具同类报错」聚合的候选 + book 里长期没被引用的条目
//
// 只读，不写台账。候选是线索，不是结论。

import { openRo, hasTable } from "./opencode-db.js";

const NOISE = [
  [/[A-Za-z]:\\[^\s"')\]]+/g, "<path>"],
  [/\/tmp\/[^\s"')\]]+|\/Users\/[^\s"')\]]+/g, "<path>"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>"],
  [/\b[0-9a-f]{16,}\b/gi, "<hex>"],
  [/\b\d{2,}\b/g, "<n>"],
  [/ses_[A-Za-z0-9]+|call_[A-Za-z0-9]+/g, "<id>"],
];

export function normalize(text, max = 180) {
  let s = String(text ?? "").replace(/\r/g, " ").trim();
  for (const [re, rep] of NOISE) s = s.replace(re, rep);
  return s.replace(/\s+/g, " ").slice(0, max);
}

function asText(v) {
  if (v == null) return "";
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function parsePart(data) {
  if (typeof data === "string") {
    try {
      return JSON.parse(data);
    } catch {
      return null;
    }
  }
  return data && typeof data === "object" ? data : null;
}

/**
 * @param {{dbFile:string, minOccur?:number, top?:number, bookText?:string}} opts
 */
export function distill(opts) {
  const { dbFile, minOccur = 2, top = 20, bookText = "" } = opts;
  const h = openRo(dbFile);
  try {
    if (!hasTable(h.db, "part")) {
      return { error: "no-part-table", total: 0, signatures: 0, candidates: [], stale: [] };
    }
    let rows;
    try {
      rows = h.db
        .prepare(
          "select data as d, time_created as ts from part " +
            "where json_extract(data,'$.type')='tool' " +
            "and json_extract(data,'$.state.status')='error'",
        )
        .all();
    } catch {
      // 没有 JSON1 扩展时退回全表扫描，在 JS 侧过滤
      rows = h.db.prepare("select data as d, time_created as ts from part").all();
    }

    const groups = new Map();
    for (const row of rows) {
      const o = parsePart(row.d);
      if (!o) continue;
      if (o.type !== "tool" || !o.state || o.state.status !== "error") continue;
      const st = o.state || {};
      const tool = o.tool || "?";
      const err = normalize(asText(st.error ?? st.output), 120);
      const inp = normalize(asText(st.input), 120);
      const sig = tool + " | " + (err || inp);
      let g = groups.get(sig);
      if (!g) {
        g = { tool, sig, count: 0, first: 0, last: 0, sample: {} };
        groups.set(sig, g);
      }
      g.count++;
      const ts = Number(row.ts) || 0;
      if (!g.first || ts < g.first) g.first = ts;
      if (ts > g.last) {
        g.last = ts;
        g.sample = { input: inp, error: err };
      }
    }

    const lower = String(bookText || "").toLowerCase();
    const candidates = [...groups.values()]
      .filter((g) => g.count >= minOccur)
      .sort((a, b) => b.count - a.count)
      .slice(0, top)
      .map((g) => {
        const needle = String(g.sig.split(" | ")[1] || "").slice(0, 24).toLowerCase();
        return { ...g, alreadyRecorded: !!lower && needle.length > 3 && lower.includes(needle) };
      });

    return { total: rows.length, signatures: groups.size, candidates };
  } finally {
    h.close();
  }
}

/**
 * 沉降候选：book 里定义、但最近 N 天的 assistant 消息里从未出现过 ID 的条目。
 * @param {{dbFile:string, days?:number, ids:string[]}} opts
 */
export function staleEntries(opts) {
  const { dbFile, days = 90, ids = [] } = opts;
  if (!ids.length) return { stale: [], scanned: 0 };
  const h = openRo(dbFile);
  try {
    if (!hasTable(h.db, "part") || !hasTable(h.db, "message")) {
      return { stale: [], scanned: 0, error: "no-part-or-message-table" };
    }
    const cutoff = Date.now() - days * 86400000;
    const rows = h.db
      .prepare(
        "select p.data as d, p.time_created as ts from part p " +
          "join message m on m.id=p.message_id " +
          "where m.data like '%\"assistant\"%' and p.time_created > ?",
      )
      .all(cutoff);

    const want = new Set(ids);
    const lastSeen = new Map();
    const tokenRe = /\b([A-Za-z][A-Za-z0-9_.-]*-\d+)\b/g;
    for (const r of rows) {
      const s = typeof r.d === "string" ? r.d : JSON.stringify(r.d);
      if (s.indexOf("-") === -1) continue;
      const found = s.match(tokenRe);
      if (!found) continue;
      for (const tk of new Set(found)) {
        if (!want.has(tk)) continue;
        const ts = Number(r.ts) || 0;
        if (!lastSeen.has(tk) || ts > lastSeen.get(tk)) lastSeen.set(tk, ts);
      }
    }
    const stale = ids.filter((id) => !lastSeen.has(id)).map((id) => ({ id, lastSeen: null }));
    return { stale, scanned: rows.length };
  } finally {
    h.close();
  }
}
