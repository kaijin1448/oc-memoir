// lib/path-migration.js — 旧机路径迁移（非覆盖、幂等、可预览）到 ~/.agents
//
// 覆盖旧版（含 GitHub 已发的 1.11.1）默认路径：
//   记忆：~/memory、~/.config/opencode/memory（或旧 OPENCODE_CONFIG_DIR/memory）
//   共享技能：~/skills（只搬含合法 frontmatter 的真技能目录/文件，非技能文档原地不动）
//   共享 AGENTS.md：~/.config/oc-memoir/AGENTS.md（绝不碰 ~/.config/opencode/AGENTS.md 或 $DSH_HOME/AGENTS.md）
//
// 纪律：
//   - 目标不存在：整目录/整文件移动（记忆库走 migrateLegacyMemory 原子改名优先，保留 .git）。
//   - 目标已存在：非覆盖逐项合并。目标已有同名且内容不同的 .md/文件，源文件复制到目标 archive/migrated-... 留全量原文后删源；
//     recall-rules.json 按规则 ids 去重合并；绝不覆盖目标已有页面或规则。重跑幂等，不堆重复 archive 文件。
//   - dryRun=true 完全只读（不建目录、不改文件、不删源）；只有源目录被搬空后才删空目录，绝不强删非空源目录。
//   - 支持 skipMemory（显式自定义 bookDir / --no-init 时不动记忆）与 migrate:false（OC_MEMORY_MIGRATE=0）总开关。

import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync, withBookLock, withFileLock } from "./file-lock.js";
import { defaultHome, expandHomeDir, legacyOpenCodeMemoryDir, migrateLegacyMemory, previousSharedMemoryDir, sharedMemoryDir, openCodeConfigDir } from "./shared-memory.js";
import { parseSkillDocument, sharedSkillsDir } from "./skills-bridge.js";
import { ensureSharedAgentsFile, readSharedAgentsBody, sharedAgentsFilePath } from "./agents-bridge.js";

function offFlag(v) {
  return ["0", "off", "false"].includes(String(v ?? "").trim().toLowerCase());
}

export function previousSharedSkillsDir(home = defaultHome()) {
  return home ? path.resolve(home, "skills") : "";
}

export function legacySharedAgentsFile(home = defaultHome()) {
  return home ? path.join(home, ".config", "oc-memoir", "AGENTS.md") : "";
}

function isDirSafe(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function isFileSafe(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function readText(p) {
  try { return fs.readFileSync(p, "utf8"); } catch { return ""; }
}

function isPathInside(child, parent) {
  if (!child || !parent) return false;
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** 删除空目录（非空自动跳过，绝不递归强删） */
function removeIfEmptyDir(dir) {
  try {
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch { /* not empty or locked */ }
}

/** 文件移动（rename 优先，退化复制+字节大小核对后才删源） */
function moveFileSafe(src, dst, dryRun) {
  if (dryRun) return true;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    fs.renameSync(src, dst);
    return true;
  } catch {
    try {
      const size = fs.statSync(src).size;
      fs.copyFileSync(src, dst);
      if (fs.statSync(dst).size !== size) throw new Error("copy size mismatch");
      fs.unlinkSync(src);
      return true;
    } catch {
      return false;
    }
  }
}

function uniqueArchivePath(targetDir, srcTag, rel) {
  const baseName = "migrated-" + srcTag + "-" + rel.replace(/[\\/]/g, "__");
  const dir = path.join(targetDir, "archive");
  let p = path.join(dir, baseName);
  let n = 1;
  while (fs.existsSync(p)) {
    const bump = "migrated-" + srcTag + "-" + rel.replace(/[\\/]/g, "__") + "-" + (++n);
    p = path.join(dir, bump);
  }
  return p;
}

/** 把已存在的旧记忆册非覆盖合并进目标记忆册 */
export function mergeMemoryIntoExisting(sourceDir, targetDir, { dryRun = false, log = () => {} } = {}) {
  const srcRoot = path.resolve(sourceDir);
  const dstRoot = path.resolve(targetDir);
  if (srcRoot === dstRoot || isPathInside(dstRoot, srcRoot) || isPathInside(srcRoot, dstRoot)) {
    return { source: srcRoot, target: dstRoot, changed: false, skipped: "overlap-or-same" };
  }
  try { if (fs.lstatSync(srcRoot).isSymbolicLink()) return { source: srcRoot, target: dstRoot, changed: false, skipped: "source-is-symlink-junction" }; } catch {}
  if (!isDirSafe(srcRoot)) return { source: srcRoot, target: dstRoot, changed: false, skipped: "source-missing" };

  const run = () => {
    const stats = { source: srcRoot, target: dstRoot, movedFiles: 0, dedupSkipped: 0, archivedConflicts: 0, rulesMerged: 0, leftoverDir: false };
    const srcTag = (path.basename(srcRoot) || "legacy").replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]/g, "_").slice(0, 24);

    // 1) recall-rules.json 按规则 ID 非覆盖合并
    const srcRulesFile = path.join(srcRoot, "recall-rules.json");
    const dstRulesFile = path.join(dstRoot, "recall-rules.json");
    if (isFileSafe(srcRulesFile)) {
      let srcObj = null, dstObj = null;
      try { srcObj = JSON.parse(fs.readFileSync(srcRulesFile, "utf8")); } catch { srcObj = null; }
      try { dstObj = isFileSafe(dstRulesFile) ? JSON.parse(fs.readFileSync(dstRulesFile, "utf8")) : null; } catch { dstObj = null; }
      if (srcObj && Array.isArray(srcObj.rules)) {
        const baseRules = dstObj && Array.isArray(dstObj.rules) ? [...dstObj.rules] : [];
        const idsSet = new Set();
        for (const r of baseRules) for (const id of (r && r.ids) || []) idsSet.add(id);
        const addedRules = [];
        for (const r of srcObj.rules) {
          if (!r || !Array.isArray(r.ids)) continue;
          const freshIds = r.ids.filter((id) => !idsSet.has(id));
          for (const id of freshIds) idsSet.add(id);
          if (freshIds.length) addedRules.push({ ...r, ids: freshIds });
        }
        if (addedRules.length) {
          stats.rulesMerged = addedRules.length;
          if (!dryRun) {
            const mergedObj = { ...(dstObj || { enabled: true, maxEntries: 2, maxChars: 600 }), rules: [...baseRules, ...addedRules] };
            atomicWriteFileSync(dstRulesFile, JSON.stringify(mergedObj, null, 2) + "\n");
          }
        }
        // 源规则文件只有在可解析且目标已包含其全部规则时才清理
        if (!dryRun) {
          try {
            const verifyObj = JSON.parse(fs.readFileSync(dstRulesFile, "utf8"));
            const verifyIds = new Set((verifyObj.rules || []).flatMap((r) => (r && r.ids) || []));
            const allSrcIds = srcObj.rules.flatMap((r) => (r && r.ids) || []);
            if (allSrcIds.every((id) => verifyIds.has(id))) fs.unlinkSync(srcRulesFile);
          } catch { /* keep source rules file */ }
        }
      }
    }

    // 2) 其余文件逐项非覆盖（跳过 .git/.state/.cache/recall-rules.json）
    const allFiles = [];
    (function walk(d, relBase) {
      let entries = [];
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.name.startsWith(".") || e.name === "node_modules" || e.name === "recall-rules.json") continue;
        const full = path.join(d, e.name);
        const rel = relBase ? relBase + "/" + e.name : e.name;
        if (e.isDirectory()) walk(full, rel);
        else if (e.isFile()) allFiles.push({ full, rel });
      }
    })(srcRoot, "");

    for (const item of allFiles) {
      const dstFile = path.join(dstRoot, item.rel);
      if (!isFileSafe(dstFile)) {
        if (moveFileSafe(item.full, dstFile, dryRun)) stats.movedFiles++;
      } else {
        const srcBytes = fs.readFileSync(item.full);
        const dstBytes = fs.readFileSync(dstFile);
        if (srcBytes.equals(dstBytes)) {
          if (!dryRun) { try { fs.unlinkSync(item.full); } catch {} }
          stats.dedupSkipped++;
        } else {
          // 目标已有同名不同内容：若此前已归档过完全相同内容则直接删源，否则存 archive
          const archDir = path.join(dstRoot, "archive");
          let alreadyArchived = false;
          try {
            for (const f of fs.readdirSync(archDir)) {
              if (!f.startsWith("migrated-")) continue;
              if (fs.readFileSync(path.join(archDir, f)).equals(srcBytes)) { alreadyArchived = true; break; }
            }
          } catch {}
          if (alreadyArchived) {
            if (!dryRun) { try { fs.unlinkSync(item.full); } catch {} }
            stats.dedupSkipped++;
          } else {
            const archFile = uniqueArchivePath(dstRoot, srcTag, item.rel);
            if (moveFileSafe(item.full, archFile, dryRun)) stats.archivedConflicts++;
          }
        }
      }
    }

    // 3) 清理搬空的子目录；源根目录只在完全空（含 .git 都不剩）时才删
    (function cleanEmpty(d, dep) {
      if (dep > 6) return;
      for (const e of lsDirsSafe(d)) cleanEmpty(path.join(d, e), dep + 1);
      if (path.resolve(d) !== srcRoot) removeIfEmptyDir(d);
    })(srcRoot, 0);
    if (!dryRun) removeIfEmptyDir(srcRoot);
    stats.leftoverDir = fs.existsSync(srcRoot);
    stats.changed = stats.movedFiles + stats.archivedConflicts + stats.rulesMerged + stats.dedupSkipped > 0;
    if (stats.changed) {
      log("memory merged (non-overwrite): " + srcRoot + " -> " + dstRoot + " moved=" + stats.movedFiles + " archivedConflicts=" + stats.archivedConflicts + " rulesMerged=" + stats.rulesMerged + " dedup=" + stats.dedupSkipped);
    }
    return stats;
  };

  if (dryRun) return run();
  return withBookLock(dstRoot, run);
}

function lsDirsSafe(d) {
  try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; }
}

/** 只判断是否为真技能条目（含合法 name+description frontmatter 的 SKILL.md 或 .md） */
function isRealSkillEntry(full, name) {
  let st;
  try { st = fs.statSync(full); } catch { return false; }
  let file = "";
  if (st.isDirectory()) {
    file = path.join(full, "SKILL.md");
  } else if (st.isFile() && name.toLowerCase().endsWith(".md")) {
    file = full;
  } else return false;
  if (!isFileSafe(file)) return false;
  const doc = parseSkillDocument(readText(file));
  return !!(doc && doc.name && doc.description);
}

export function migrateLegacySkills({ source, target, dryRun = false, log = () => {} }) {
  const src = path.resolve(source);
  const dst = path.resolve(target);
  const targetExistedBefore = isDirSafe(dst);
  const result = { source: src, target: dst, targetCreated: false, moved: 0, movedNames: [], skippedExisting: 0, skippedExistingNames: [], leftoverDir: false };

  if (src === dst || isPathInside(dst, src) || isPathInside(src, dst)) {
    result.skipped = "overlap-or-same";
    return result;
  }
  try {
    if (fs.lstatSync(src).isSymbolicLink()) {
      result.skipped = "source-is-symlink-junction";
      return result;
    }
  } catch {}
  if (!dryRun) fs.mkdirSync(dst, { recursive: true });
  result.targetCreated = !targetExistedBefore && !dryRun;

  if (!isDirSafe(src)) {
    result.skipped = "source-missing";
    return result;
  }

  let entries = [];
  try { entries = fs.readdirSync(src); } catch { result.skipped = "unreadable"; return result; }
  for (const name of entries) {
    if (name.startsWith(".") || name === "node_modules") continue;
    const from = path.join(src, name);
    if (!isRealSkillEntry(from, name)) continue;
    const to = path.join(dst, name);
    if (fs.existsSync(to)) {
      result.skippedExisting++;
      result.skippedExistingNames.push(name);
      continue;
    }
    if (!dryRun) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      try {
        fs.renameSync(from, to);
      } catch {
        // 跨设备或句柄占用：整目录/文件复制后删源（不覆盖目标，前面已确认不存在）
        fs.cpSync(from, to, { recursive: true, errorOnExist: true, force: false });
        if (isDirSafe(to)) fs.rmSync(from, { recursive: true, force: true });
        else fs.unlinkSync(from);
      }
    }
    result.moved++;
    result.movedNames.push(name);
  }

  if (!dryRun) removeIfEmptyDir(src);
  result.leftoverDir = fs.existsSync(src);
  result.changed = result.moved > 0 || (result.targetCreated && !dryRun);
  if (result.moved) log("skills migrated (non-overwrite): " + src + " -> " + dst + " moved=" + result.moved + " skippedExisting=" + result.skippedExisting);
  return result;
}

export function migrateLegacySharedAgentsFile({ source, target, dryRun = false, log = () => {} }) {
  const src = path.resolve(source);
  const dst = path.resolve(target);
  const result = { source: src, target: dst, migrated: false, reason: "" };
  if (src === dst) { result.reason = "same-file"; return result; }
  if (!isFileSafe(src)) { result.reason = "source-missing"; return result; }

  // 硬保险：绝不把任何原生 AGENTS.md 当成旧共享文件移走
  if (src === path.resolve(path.join(process.env.OPENCODE_CONFIG_DIR || path.join(defaultHome(), ".config", "opencode"), "AGENTS.md"))) {
    result.reason = "refuse-native-opencode-file";
    return result;
  }

  if (!isFileSafe(dst)) {
    result.migrated = moveFileSafe(src, dst, dryRun);
    result.reason = result.migrated ? "moved" : "move-failed";
    if (result.migrated) log("shared AGENTS.md migrated: " + src + " -> " + dst);
    return result;
  }

  // 目标已存在：把源文件非注释正文附加到目标（目标已包含则去重），核对目标包含后删源文件
  const srcBody = readSharedAgentsBody({ sharedAgentsFile: src });
  const dstText = readText(dst);
  if (!srcBody) {
    if (!dryRun) fs.unlinkSync(src);
    result.migrated = true;
    result.reason = "empty-source-removed";
    return result;
  }
  if (dstText.includes(srcBody)) {
    if (!dryRun) fs.unlinkSync(src);
    result.migrated = true;
    result.reason = "already-contained-source-removed";
    return result;
  }
  if (!dryRun) {
    atomicWriteFileSync(dst, dstText.replace(/\s+$/, "") + "\n\n" + srcBody + "\n");
  }
  const verifyOk = dryRun || readSharedAgentsBody({ sharedAgentsFile: dst }).includes(srcBody);
  if (verifyOk) {
    if (!dryRun) fs.unlinkSync(src);
    result.migrated = true;
    result.reason = "appended-non-overwrite";
    log("shared AGENTS.md merged into existing target (non-overwrite): " + src + " -> " + dst);
  } else {
    result.reason = "verify-failed-source-kept";
  }
  return result;
}

export function runLegacyPathMigration(options = {}, { dryRun = false, log = () => {} } = {}) {
  options = options || {};
  const home = options.home || defaultHome();
  const migrateEnabled = options.migrate !== false && !offFlag(process.env.OC_MEMORY_MIGRATE);

  const targetBook = sharedMemoryDir(home);
  const targetSkills = sharedSkillsDir(options, home);
  const targetAgents = sharedAgentsFilePath(options);

  // 报告汇总
  const report = { dryRun, changed: false, wouldChange: false, memory: null, skills: null, agentsFile: null };

  // ---- 记忆 ----
  if (!options.skipMemory) {
    const candidatesRaw = options.legacyMemoryDirs
      ? options.legacyMemoryDirs
      : [previousSharedMemoryDir(home), legacyOpenCodeMemoryDir(home), ...(Array.isArray(options.extraLegacyMemoryDirs) ? options.extraLegacyMemoryDirs : [])];
    const candidates = candidatesRaw.filter(Boolean).map((p) => path.resolve(expandHomeDir(String(p), home)));

    if (migrateEnabled) {
      const existingSources = candidates.filter((c) => {
        try { return fs.lstatSync(c).isDirectory() && !fs.lstatSync(c).isSymbolicLink(); } catch { return false; }
      }).filter((c) => c !== targetBook && !isPathInside(c, targetBook) && !isPathInside(targetBook, c));

      if (!fs.existsSync(targetBook) && existingSources.length) {
        if (dryRun) {
          report.memory = { migrated: false, wouldChange: true, changed: false, action: "would-move-dir", reason: "would-move-dir", target: targetBook, legacy: existingSources[0] };
        } else {
          const m = migrateLegacyMemory({ home, target: targetBook, legacy: existingSources, log });
          report.memory = { ...m, action: m.migrated ? "moved-dir" : m.reason, changed: !!m.migrated, wouldChange: !!m.migrated };
        }
      } else if (fs.existsSync(targetBook) && existingSources.length) {
        const merges = existingSources.map((src) => mergeMemoryIntoExisting(src, targetBook, { dryRun, log }));
        const changed = merges.some((m) => m.changed);
        report.memory = { reason: "merged-existing-target", target: targetBook, changed: changed && !dryRun, wouldChange: changed, merges };
      } else {
        report.memory = { reason: "no-legacy-source", target: targetBook, changed: false, wouldChange: false };
      }
    } else {
      report.memory = { reason: "migrate-disabled", target: targetBook, changed: false, wouldChange: false };
    }
  } else {
    report.memory = { reason: "memory-skipped", target: targetBook, changed: false, wouldChange: false };
  }

  // ---- 技能 ----
  if (migrateEnabled) {
    const legacySkills = options.legacySkillsDir ? path.resolve(expandHomeDir(options.legacySkillsDir, home)) : previousSharedSkillsDir(home);
    report.skills = migrateLegacySkills({ source: legacySkills, target: targetSkills, dryRun, log });
  } else {
    // 即使关闭旧数据迁移，新机也保证 ~/.agents/skills 目录本身存在
    if (!dryRun) fs.mkdirSync(targetSkills, { recursive: true });
    report.skills = { target: targetSkills, moved: 0, skippedExisting: 0, targetCreated: !dryRun, reason: "migrate-disabled" };
  }

  // ---- 共享 AGENTS.md（只从旧的插件共享文件迁，绝不碰原生 AGENTS.md） ----
  if (migrateEnabled) {
    const legacyAgents = options.legacyAgentsFile ? path.resolve(expandHomeDir(options.legacyAgentsFile, home)) : legacySharedAgentsFile(home);
    const nativeOcFile = path.resolve(path.join(openCodeConfigDir(home), "AGENTS.md"));
    if (legacyAgents !== nativeOcFile) {
      report.agentsFile = migrateLegacySharedAgentsFile({ source: legacyAgents, target: targetAgents, dryRun, log });
    } else {
      report.agentsFile = { source: legacyAgents, target: targetAgents, migrated: false, reason: "refuse-native-opencode-file" };
    }
  } else {
    report.agentsFile = { target: targetAgents, migrated: false, reason: "migrate-disabled" };
  }

  // 迁移结束后确保共享文件模板存在（独占 wx 创建，绝不覆盖已有内容；dry-run 不创建）
  if (!dryRun && !fs.existsSync(targetAgents)) {
    try { ensureSharedAgentsFile({ sharedAgentsFile: targetAgents }); } catch (e) { log("shared AGENTS.md template create skipped: " + (e?.message || e)); }
  }

  const memoryChanged = report.memory && (report.memory.changed || report.memory.wouldChange);
  const skillsChanged = report.skills && (report.skills.moved > 0 || report.skills.changed || report.skills.targetCreated);
  const agentsChanged = report.agentsFile && report.agentsFile.migrated;
  report.wouldChange = !!(memoryChanged || skillsChanged || agentsChanged);
  report.changed = dryRun ? false : report.wouldChange;
  return report;
}

/** 显式配置的 bookDir 若恰好指向已被迁移走的旧默认目录，且新库已存在，自动重定向避免去旧路径另建空库 */
export function resolveMigratedBookOverride(explicitPath, { home = defaultHome() } = {}) {
  if (!explicitPath) return { dir: "", redirected: false };
  const ex = path.resolve(expandHomeDir(String(explicitPath), home));
  if (fs.existsSync(ex)) return { dir: ex, redirected: false };
  const oldDefaults = [previousSharedMemoryDir(home), legacyOpenCodeMemoryDir(home)].map((p) => path.resolve(p));
  const target = sharedMemoryDir(home);
  if (oldDefaults.includes(ex) && target && isDirSafe(target)) {
    return { dir: target, redirected: true };
  }
  return { dir: ex, redirected: false };
}

export { withFileLock };
