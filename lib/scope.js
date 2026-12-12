// lib/scope.js — 记忆册作用域（项目级 / 用户级）
//
// 三档模式：
//   auto  先看 <project>/.opencode/memory，没有再用用户级 home 那本（默认，与 1.7 行为一致）
//   off   只看用户级 home 那本（跳过项目册）
//   only  只认项目册（项目册不存在就是不配，不建也不回落到 home）
//
// 全部纯函数、不抛异常：判目录用 statSync，失败一律当"不存在"。

import fs from "node:fs";
import path from "node:path";

export const MODES = ["auto", "off", "only"];

/** options.projectMemory > OC_MEMORY_PROJECT_MEMORY > "auto"；非法值回落 auto */
export function projectMemoryMode(options = {}, env = process.env) {
  const raw = options?.projectMemory ?? env?.OC_MEMORY_PROJECT_MEMORY ?? "auto";
  const m = String(raw ?? "").trim().toLowerCase();
  return MODES.includes(m) ? m : "auto";
}

function isDir(p) {
  if (!p) return false;
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 解析实际要用的记忆册目录。
 * explicit 存在（显式配置且目录在）→ 直接用它；显式配置了但目录不在 → 返回 ""，
 * 交给调用方决定要不要按显式路径自动建库，绝不偷换到别的目录。
 */
export function resolveBookDir({ explicit = "", projectDir = "", homeBook = "", mode = "auto" } = {}) {
  if (explicit) return isDir(explicit) ? explicit : "";
  const projectBook = projectDir ? path.join(projectDir, ".opencode", "memory") : "";
  const m = MODES.includes(mode) ? mode : "auto";
  if (m === "only") return isDir(projectBook) ? projectBook : "";
  if (m === "off") return isDir(homeBook) ? homeBook : "";
  if (isDir(projectBook)) return projectBook;
  return isDir(homeBook) ? homeBook : "";
}
