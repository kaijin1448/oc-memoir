// lib/opencode-db.js — 只读打开 opencode 的会话库（node:sqlite）
//
// node:sqlite 需要 Node >= 22.5 或 Bun >= 1.2；缺失时给可读提示，不直接崩。

import fs from "node:fs";
import path from "node:path";

let DatabaseSync = null;

export function dbCandidates() {
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const out = [];
  if (process.env.OC_DB) out.push(process.env.OC_DB);
  if (home) {
    out.push(path.join(home, ".local", "share", "opencode", "opencode.db"));
    out.push(path.join(home, ".opencode", "opencode.db"));
  }
  return out;
}

export function resolveDb(explicit) {
  if (explicit) return fs.existsSync(explicit) ? explicit : "";
  for (const c of dbCandidates()) if (c && fs.existsSync(c)) return c;
  return "";
}

/** CLI / 测试入口调用一次；失败抛可读错误 */
export async function initSqlite() {
  if (DatabaseSync) return;
  let mod;
  try {
    mod = await import("node:sqlite");
  } catch {
    throw new Error(
      "当前运行时没有 node:sqlite（需要 Node >= 22.5 或 Bun >= 1.2）。distill/audit 的数据库部分需要它。",
    );
  }
  DatabaseSync = mod.DatabaseSync;
}

export function openRo(file) {
  if (!DatabaseSync) throw new Error("initSqlite() 未被调用");
  const url = "file:" + file.replace(/\\/g, "/") + "?mode=ro";
  const db = new DatabaseSync(url, { readOnly: true });
  return {
    db,
    close() {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    },
  };
}

export function hasTable(db, name) {
  try {
    const row = db
      .prepare("select count(*) as n from sqlite_master where type='table' and name=?")
      .get(name);
    return !!(row && Number(row.n) > 0);
  } catch {
    return false;
  }
}
