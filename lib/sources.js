// lib/sources.js — 统一「页面来源」：book 内部的 .md 页
//
// 只认 book 目录里的 .md（遍历逻辑由 lib/book.js 的 walkMarkdown 负责，自动跳过
// .state / .git / node_modules 这类目录）。外部目录挂载已移除：记忆册是单一来源。
//
// 返回 { sources: [{key, rel, abs}], manifest: Map<abs, {m, s}> }
//   key      = 稳定主键（绝对路径）
//   rel      = 展示用相对路径（book 内相对，正斜杠）
//   abs      = 实际读取的文件绝对路径
//   manifest = 变更检测口径（mtime 毫秒 + 字节数），键与 key 一致

import fs from "node:fs";
import path from "node:path";
import { walkMarkdown } from "./book.js";

/**
 * 收集 book 内的全部 markdown 页。
 * @param {string} bookDir
 * @returns {{sources: Array<{key:string, rel:string, abs:string}>, manifest: Map<string,{m:number,s:number}>}}
 */
export function collectSources(bookDir) {
  const sources = [];
  const manifest = new Map();
  for (const file of walkMarkdown(bookDir)) {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    const rel = path.relative(bookDir, file).replace(/\\/g, "/");
    manifest.set(file, { m: Math.round(st.mtimeMs), s: st.size });
    sources.push({ key: file, rel, abs: file });
  }
  return { sources, manifest };
}
