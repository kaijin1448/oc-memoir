// lib/init.js — 记忆册骨架生成（CLI 的 init 与插件的自动建库共用这一份）
//
// 为什么抽出来：init 的写文件逻辑原来只在 bin/cli.js 里，插件 bundle 打不进去，
// 于是新机上插件找不到书只能干瞪眼。模板常量留在 lib/protocol.js / lib/synonyms.js，
// 目录骨架留在 lib/store.js，这里只负责「按同一套顺序把骨架落到磁盘」。
//
// 幂等：已存在且非空的文件不覆盖（force 才覆盖），重复调用只是补缺。

import fs from "node:fs";
import path from "node:path";
import { MEMORY_MD, PROTOCOL_MD, RULES_TEMPLATE } from "./protocol.js";
import { SYNONYMS_TEMPLATE } from "./synonyms.js";
import { scaffold } from "./store.js";

export const INIT_FILES = [
  ["MEMORY.md", MEMORY_MD],
  ["MEMORY-PROTOCOL.md", PROTOCOL_MD],
  ["recall-rules.json", RULES_TEMPLATE],
  ["synonyms.json", SYNONYMS_TEMPLATE],
];

/**
 * 生成（或补全）一个记忆册骨架。
 * @param {string} dir 目标目录
 * @param {{force?: boolean}} [opts] force=true 时覆盖已存在的文件
 * @returns {{ok: boolean, bookDir: string, created: string[], skipped: string[], reason?: string}}
 */
export function initBook(dir, { force = false } = {}) {
  const created = [];
  const skipped = [];
  if (!dir) return { ok: false, reason: "no-dir", bookDir: "", created, skipped };

  const bookDir = path.resolve(String(dir));
  scaffold(bookDir);

  for (const [name, content] of INIT_FILES) {
    const p = path.join(bookDir, name);
    let nonEmpty = false;
    try {
      nonEmpty = fs.statSync(p).size > 0;
    } catch {
      nonEmpty = false;
    }
    if (nonEmpty && !force) {
      skipped.push(name);
      continue;
    }
    fs.writeFileSync(p, content, "utf8");
    created.push(name);
  }

  return { ok: true, bookDir, created, skipped };
}
