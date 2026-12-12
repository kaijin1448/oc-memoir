// lib/index.js — JSON 后备倒排索引（SQLite 不可用时使用）
//
// 与 sqlite-index 共用「来源清单」（sources.js）：只索引 book 内部的 .md 页。
// 缓存按来源清单的 mtime+size 校验；记录每页的 token 频次（tf）与长度（dl），供 BM25 排序。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { tokenizeAll } from "./tokenize.js";
import { collectSources } from "./sources.js";

export const INDEX_VERSION = 5;

const TIER_BY_DIR = {
  "10-profile": "preference",
  "20-projects": "project",
  "30-decisions": "decision",
  "40-daily": "note",
  "50-weekly": "weekly",
  ref: "pitfall",
};

export function tierOf(rel) {
  return TIER_BY_DIR[String(rel).split("/")[0]] || "";
}

export function cachePath(bookDir) {
  const h = crypto.createHash("sha1").update(String(bookDir)).digest("hex").slice(0, 16);
  return path.join(os.tmpdir(), "oc-memoir-idx", h + ".json");
}

function dateOf(text) {
  const m = text.match(/(?:updated|更新)[：:]\s*(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : "";
}

/** 取 frontmatter 块（只在文件开头认，避免正文里的同名行被误读） */
export function frontmatterOf(text) {
  const m = String(text || "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  return m ? m[1] : "";
}

/** 取 frontmatter 里某个字段的字符串值；没有则空串（老页兼容：无字段=未知/长期有效） */
export function fmField(text, key) {
  const block = frontmatterOf(text);
  if (!block) return "";
  const m = block.match(new RegExp("^" + key + "\\s*:\\s*(.+)$", "m"));
  return m ? m[1].trim() : "";
}

function headingOf(text) {
  const l = text.split(/\r?\n/).find((x) => x.trim().startsWith("#"));
  return l ? l.replace(/^#+\s*/, "").trim() : "";
}

export function tokenCounts(text) {
  const m = new Map();
  for (const t of tokenizeAll(text)) m.set(t, (m.get(t) || 0) + 1);
  return m;
}

function manifestObj(man) {
  const o = {};
  for (const [k, v] of man) o[k] = { m: v.m, s: v.s };
  return o;
}

function sameManifest(a, b) {
  if (!a || !b) return false;
  const ka = Object.keys(a);
  const keysB = Object.keys(b);
  if (ka.length !== keysB.length) return false;
  for (const k of ka) {
    if (!b[k] || b[k].m !== a[k].m || b[k].s !== a[k].s) return false;
  }
  return true;
}

export function buildIndex(bookDir) {
  const { sources, manifest } = collectSources(bookDir);
  const docs = [];
  for (const s of sources) {
    let text;
    try {
      text = fs.readFileSync(s.abs, "utf8");
    } catch {
      continue;
    }
    const tf = tokenCounts(text);
    let dl = 0;
    for (const n of tf.values()) dl += n;
    docs.push({
      rel: s.rel,
      key: s.key,
      abs: s.abs,
      tier: tierOf(s.rel),
      title: headingOf(text),
      date: dateOf(text),
      // 有效期窗口：老页没有这些字段时为空串 → 视为「无失效日期，一直有效」
      valid_from: fmField(text, "valid_from"),
      invalidated_at: fmField(text, "invalidated_at"),
      superseded_by: fmField(text, "superseded_by"),
      dl,
      tf: [...tf.entries()],
    });
  }
  return { v: INDEX_VERSION, bookDir, files: manifestObj(manifest), docs };
}

export function loadIndex(bookDir, { force = false } = {}) {
  if (!bookDir || !fs.existsSync(bookDir)) return null;
  const cp = cachePath(bookDir);
  let current = null;
  const currentSnap = () => {
    if (!current) {
      const c = collectSources(bookDir);
      current = { man: manifestObj(c.manifest) };
    }
    return current;
  };
  if (!force) {
    try {
      const cached = JSON.parse(fs.readFileSync(cp, "utf8"));
      const snap = currentSnap();
      if (
        cached &&
        cached.v === INDEX_VERSION &&
        cached.bookDir === bookDir &&
        sameManifest(snap.man, cached.files)
      ) {
        return cached;
      }
    } catch {
      /* 重建 */
    }
  }
  let idx;
  try {
    idx = buildIndex(bookDir);
  } catch {
    return null;
  }
  try {
    fs.mkdirSync(path.dirname(cp), { recursive: true });
    fs.writeFileSync(cp, JSON.stringify(idx), "utf8");
  } catch {
    /* 缓存写不进不影响使用 */
  }
  return idx;
}
