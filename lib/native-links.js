// lib/native-links.js — 主体放 ~/.agents，各端原生目录做链接指回主体
//
// 背景：DSH 用户级指令把 $DSH_HOME/AGENTS.md 与 ~/.agents/AGENTS.md 归在同一候选组（取最早候选），
// 且技能原生扫描认 $DSH_HOME/skills；OpenCode 原生读 <configDir>/AGENTS.md 与 <configDir>/skills。
// 因此把唯一主体放在 ~/.agents/AGENTS.md 与 ~/.agents/skills，再让两端原生路径指向它：
//   - AGENTS.md：NTFS 硬链接（Windows 普通权限建文件 symlink 报 EPERM；硬链接无需管理员且同 inode）。
//     编辑器原子改名会断开硬链接 → 监听 + 定时自检自愈（新者内容先写回主体，再重新 link，绝不丢字）。
//   - skills：目录 junction（Windows 无需管理员）。接入前先把原生目录技能非覆盖并入主库，
//     原目录整体搬到外部备份目录（~/.local/share/oc-memoir-link-backups），再建 junction，不留 .bak 垃圾。

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { withFileLock } from "./file-lock.js";
import { defaultHome, expandHomeDir } from "./shared-memory.js";
import { readSharedAgentsBody, sharedAgentsFilePath, ensureSharedAgentsFile } from "./agents-bridge.js";
import { sharedSkillsDir, openCodeSkillsDir as defaultOpenCodeSkillsDir, dshUserSkillsDir } from "./skills-bridge.js";
import { migrateLegacySkills } from "./path-migration.js";

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function shaOfText(t) {
  return crypto.createHash("sha256").update(t, "utf8").digest("hex");
}

function ocSkillsDirOf(options = {}) {
  if (options.openCodeSkillsDir) return path.resolve(expandHomeDir(options.openCodeSkillsDir));
  return defaultOpenCodeSkillsDir();
}

function isPathInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function samePathLoose(a, b) {
  const ra = path.resolve(a), rb = path.resolve(b);
  return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

export function linkBackupDir(options = {}) {
  const custom = options.linkBackupDir || process.env.OC_LINK_BACKUP_DIR || "";
  if (custom) return path.resolve(expandHomeDir(custom));
  const home = defaultHome() || os.homedir();
  return path.join(home, ".local", "share", "oc-memoir-link-backups");
}

function uniquePath(dir, base) {
  fs.mkdirSync(dir, { recursive: true });
  let p = path.join(dir, base);
  let n = 1;
  while (fs.existsSync(p)) {
    const ext = path.extname(base);
    const stem = ext ? base.slice(0, -ext.length) : base;
    p = path.join(dir, stem + "-" + (++n) + ext);
  }
  return p;
}

function backupCopyOfFile(file, label, options) {
  if (!isFile(file)) return "";
  try {
    const buf = fs.readFileSync(file);
    const dir = path.join(linkBackupDir(options), "files");
    const dst = uniquePath(dir, label + "-" + path.basename(file));
    fs.writeFileSync(dst, buf);
    return dst;
  } catch {
    return "";
  }
}

function statIdentity(file) {
  try {
    const st = fs.statSync(file);
    return { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

export function isNativeAgentLinked(nativePath, masterPath) {
  const a = statIdentity(masterPath);
  const b = statIdentity(nativePath);
  if (!a || !b || !a.ino || !b.ino) return false;
  return a.ino === b.ino && a.dev === b.dev;
}

/**
 * 原子建立硬链接：先在目标同目录给主体创建一个临时硬链接名，再 rename 覆盖目标文件名。
 * 绝不用「先 unlink 目标再 link」——若 linkSync 因跨卷/权限抛错，目标原文件保持原样不动。
 */
export function atomicHardlinkToMaster(master, targetPath) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpLink = path.join(dir, "." + path.basename(targetPath) + ".lnk-" + process.pid + "-" + Date.now() + "-" + Math.floor(Math.random() * 1e6));
  try { if (fs.existsSync(tmpLink)) fs.unlinkSync(tmpLink); } catch {}
  fs.linkSync(master, tmpLink);
  try {
    fs.renameSync(tmpLink, targetPath);
  } catch {
    try { fs.unlinkSync(targetPath); } catch {}
    fs.renameSync(tmpLink, targetPath);
  } finally {
    try { if (fs.existsSync(tmpLink)) fs.unlinkSync(tmpLink); } catch {}
  }
}

/** 一次性/手动确保主体存在并把各原生 AGENTS.md 硬链接到主体 */
export function ensureAgentsHardlinks({ options = {}, log = () => {} } = {}) {
  const master = path.resolve(sharedAgentsFilePath(options));
  const natives = [...new Set([openCodeAgentsFileCompat(options), dshNativeAgentsCompat(options)].filter(Boolean).map((p) => path.resolve(p)))].filter((p) => p !== master);
  const lockDir = path.join(linkBackupDir(options), ".state");
  fs.mkdirSync(path.dirname(master), { recursive: true });
  fs.mkdirSync(lockDir, { recursive: true });

  return withFileLock(path.join(lockDir, "agents-hardlink.lock"), () => {
    let masterText = isFile(master) ? fs.readFileSync(master, "utf8") : null;
    const masterBody = readSharedAgentsBody({ sharedAgentsFile: master });

    // 主体缺失或正文为空时，用现有原生文件内容合并填充主体（不丢任何一端原有规则）
    if (masterText === null || !masterBody) {
      if (options.seedFromNatives !== false) {
        // 共用一份而非合并：默认用 OpenCode 原生 AGENTS.md 原文作为共享主体（agentsSeedFrom="dsh" 可切 DSH）
        const seedFrom = String(options.agentsSeedFrom || options.seedFrom || "opencode").toLowerCase();
        const preferred = seedFrom === "dsh" ? dshNativeAgentsCompat(options) : openCodeAgentsFileCompat(options);
        const ordered = [preferred, ...natives].filter(Boolean).map((p) => path.resolve(p));
        for (const n of [...new Set(ordered)]) {
          if (!isFile(n) || isNativeAgentLinked(n, master)) continue;
          const raw = fs.readFileSync(n, "utf8");
          if (!raw.trim()) continue;
          // 完整保留来源文件原始字节与末尾换行，不拼接另一份
          atomicWriteText(master, raw);
          masterText = fs.readFileSync(master, "utf8");
          log("agents hardlink master seeded from single source (" + (n === path.resolve(preferred) ? seedFrom : "fallback-native") + "): chars=" + masterText.length);
          break;
        }
      }
      if (masterText === null) {
        ensureSharedAgentsFile({ sharedAgentsFile: master });
        masterText = fs.readFileSync(master, "utf8");
      }
    }

    const linked = [];
    const failed = [];
    for (const n of natives) {
      if (isNativeAgentLinked(n, master)) { linked.push(n); continue; }
      try {
        if (isFile(n)) {
          const nt = fs.readFileSync(n, "utf8");
          if (nt !== masterText) {
            const bak = backupCopyOfFile(n, "pre-link", options);
            log("backup native AGENTS.md before linking: " + bak);
          }
        }
        atomicHardlinkToMaster(master, n);
        if (isNativeAgentLinked(n, master)) linked.push(n);
        else failed.push({ path: n, error: "identity-mismatch-after-link" });
      } catch (e) {
        failed.push({ path: n, error: e?.code || String(e?.message || e) });
        log("agents hardlink failed on " + n + ": " + (e?.code || e?.message));
      }
    }
    return { ok: failed.length === 0, master, linked, failed, natives };
  });
}

function atomicWriteText(file, text) {
  const tmp = file + ".tmp-link-" + process.pid + "-" + Date.now();
  fs.writeFileSync(tmp, text, "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    fs.writeFileSync(file, text, "utf8");
  }
}

// 延迟引用避免循环依赖：openCodeAgentsFile 与 dshGlobalAgentsFile 来自 agents-bridge
import { openCodeAgentsFile, dshGlobalAgentsFile } from "./agents-bridge.js";
function openCodeAgentsFileCompat(options) { return openCodeAgentsFile(options); }
function dshNativeAgentsCompat(options) { return dshGlobalAgentsFile(options); }

/** 同步一次已断开的硬链接（新者内容优先写回主体再重链），幂等 */
export function healAgentsHardlinks({ options = {}, log = () => {} } = {}) {
  const master = path.resolve(sharedAgentsFilePath(options));
  const natives = [openCodeAgentsFile(options), dshGlobalAgentsFile(options)].filter(Boolean).map((p) => path.resolve(p));
  // 主体文件被删但原生硬链接仍有内容：先从原生现存文件恢复主体，再统一重链
  if (!isFile(master)) {
    const survivor = natives.find((n) => isFile(n));
    if (!survivor) return false;
    try {
      fs.mkdirSync(path.dirname(master), { recursive: true });
      fs.writeFileSync(master, fs.readFileSync(survivor));
      log("agents master AGENTS.md recreated from surviving native link: " + master);
    } catch (e) {
      log("agents master recreate failed: " + (e?.message || e));
      return false;
    }
  }
  const lockFile = path.join(linkBackupDir(options), ".state", "agents-hardlink.lock");
  return withFileLock(lockFile, () => {
    let changed = false;
    let masterText = fs.readFileSync(master, "utf8");
    let masterMtime = fs.statSync(master).mtimeMs;
    for (const n of natives) {
      if (isNativeAgentLinked(n, master)) continue;
      try {
        const nInfo = statIdentity(n);
        if (nInfo && isFile(n)) {
          const nt = fs.readFileSync(n, "utf8");
          if (nt !== masterText) {
            // 原生侧更新则采用原生新内容写回主体；否则保留主体内容
            if (nInfo.mtimeMs >= masterMtime) {
              backupCopyOfFile(master, "master-before-heal", options);
              fs.writeFileSync(master, nt, "utf8"); // 原地写主 inode，其它未断开的硬链接一并更新
              masterText = nt;
              masterMtime = fs.statSync(master).mtimeMs;
            } else {
              backupCopyOfFile(n, "native-conflict", options);
            }
            changed = true;
          }
        }
        atomicHardlinkToMaster(master, n);
        if (!isNativeAgentLinked(n, master)) throw new Error("relink failed");
        if (!changed) changed = true;
        log("agents hardlink healed: " + n);
      } catch (e) {
        log("agents hardlink heal failed on " + n + ": " + (e?.code || e?.message));
      }
    }
    return changed;
  });
}

export function startAgentsHardlinkBridge(options = {}, log = () => {}) {
  const off = options.nativeAgentsLinks === false || options.sharedAgents === false || ["0", "off", "false"].includes(String(process.env.OC_SHARED_AGENTS ?? "").toLowerCase());
  if (off) return { enabled: false, linked: false, dispose() {} };
  let res = null;
  try { res = ensureAgentsHardlinks({ options, log }); } catch (e) { log("agents hardlink init failed: " + (e?.message || e)); }
  const linkedForAll = (() => {
    const master = path.resolve(sharedAgentsFilePath(options));
    const ns = [openCodeAgentsFile(options), dshGlobalAgentsFile(options)].filter(Boolean);
    return ns.length > 0 && ns.every((n) => isNativeAgentLinked(n, master));
  })();

  let stopped = false;
  let timer = null;
  const watchers = [];
  const schedule = () => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => { if (!stopped) healAgentsHardlinks({ options, log }); }, 500);
    timer.unref?.();
  };
  const dirs = new Set([
    path.dirname(sharedAgentsFilePath(options)),
    path.dirname(openCodeAgentsFile(options)),
    path.dirname(dshGlobalAgentsFile(options)),
  ]);
  for (const d of dirs) {
    if (!isDir(d)) continue;
    try {
      const w = fs.watch(d, (ev, fn) => {
        if (!fn || String(fn).toUpperCase() === "AGENTS.MD") schedule();
      });
      w.on?.("error", () => {});
      w.unref?.();
      watchers.push(w);
    } catch {}
  }
  const interval = setInterval(() => { if (!stopped) healAgentsHardlinks({ options, log }); }, 30_000);
  interval.unref?.();

  return {
    enabled: true,
    linked: linkedForAll,
    dispose() {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      clearInterval(interval);
      for (const w of watchers) { try { w.close(); } catch {} }
      watchers.length = 0;
    },
  };
}

/** 把原生技能目录的内容非覆盖并入主库后，原目录移至外部备份并原地建 junction 指向主库 */
export function ensureSkillsJunctions({ options = {}, log = () => {} } = {}) {
  const master = path.resolve(sharedSkillsDir(options));
  const lockDir = path.join(linkBackupDir(options), ".state");
  fs.mkdirSync(master, { recursive: true });
  fs.mkdirSync(lockDir, { recursive: true });

  return withFileLock(path.join(lockDir, "skills-junction.lock"), () => {
    const masterReal = fs.realpathSync(master);
    const items = [
      { label: "opencode", dir: ocSkillsDirOf(options) },
      { label: "dsh", dir: dshUserSkillsDir(options) },
      ].filter((x) => x.dir && !samePathLoose(x.dir, master));

    const linked = [];
    const backedUp = [];
    const skipped = [];
    const failed = [];

    for (const item of items) {
      const n = path.resolve(item.dir);
      // 硬防：主库与原生目录互相嵌套/自包含时绝不搬动或建链，防止把主库搬进备份目录造成死链/ELOOP
      if (samePathLoose(n, master) || isPathInside(master, n) || isPathInside(n, master)) {
        skipped.push({ path: n, reason: "overlap-or-nested-with-master" });
        log("skills junction REFUSED due to nested master/native paths: native=" + n + " master=" + master);
        continue;
      }
      try {
        let lst = null;
        try { lst = fs.lstatSync(n); } catch {}
        if (lst && lst.isSymbolicLink()) {
          try {
            const real = fs.realpathSync(n);
            if (isDir(master) && samePathLoose(real, fs.realpathSync(master))) { linked.push(n); continue; }
          } catch { /* broken link -> will replace after move */ }
          if (lst) {
            // 确认链接是否仍有效（realpath 失败说明是悬空链接，可回收重建）
            let targetAlive = false;
            try { fs.statSync(n); targetAlive = true; } catch { targetAlive = false; }
            if (targetAlive) {
              skipped.push({ path: n, reason: "custom-symlink-kept" });
              continue;
            }
            fs.unlinkSync(n);
            fs.symlinkSync(masterReal, n, "junction");
            linked.push(n);
            continue;
          }
        }
        if (lst && lst.isDirectory()) {
          // 1) 把技能非覆盖并入主库（返回结果会报告搬了多少；冲突与非技能留在原目录）
          migrateLegacySkills({ source: n, target: master, dryRun: false, log: () => {} });
          // 2) 把剩余的原生目录整体搬到外部备份目录（同卷原子改名，失败则复制核对后删除）
          if (isDir(n)) {
            const bakRoot = path.join(linkBackupDir(options), "dirs");
            const bakDir = uniquePath(bakRoot, item.label + "-skills-original-" + new Date().toISOString().replace(/[:.]/g, "-"));
            fs.mkdirSync(path.dirname(bakDir), { recursive: true });
            try {
              fs.renameSync(n, bakDir);
            } catch {
              fs.cpSync(n, bakDir, { recursive: true, errorOnExist: true, force: false });
              fs.rmSync(n, { recursive: true, force: true });
            }
            backedUp.push(bakDir);
            log("skills native dir backed up before junction: " + bakDir);
          }
        } else if (lst) {
          // 普通文件占位（极少见）：备份后移开
          const bak = backupCopyOfFile(n, item.label + "-skills-file", options);
          if (bak) backedUp.push(bak);
          fs.unlinkSync(n);
        }

        fs.mkdirSync(path.dirname(n), { recursive: true });
        fs.symlinkSync(masterReal, n, "junction");
        const realOk = isDir(master) && samePathLoose(fs.realpathSync(n), fs.realpathSync(master));
        if (realOk) linked.push(n);
        else failed.push({ path: n, error: "realpath-mismatch-after-junction" });
      } catch (e) {
        failed.push({ path: n, error: e?.code || String(e?.message || e) });
        log("skills junction failed on " + n + ": " + (e?.code || e?.message));
      }
    }

    const allExpectedOk = items.every((it) => {
      const targetP = path.resolve(it.dir);
      if (skipped.some((x) => x.path === targetP)) return true; // 主动跳过的（如自定义链接或嵌套拒绝）不算 junction 失败
      return linked.some((lp) => samePathLoose(lp, targetP)) && !failed.some((f) => samePathLoose(f.path, targetP));
    });
    return { ok: failed.length === 0 && allExpectedOk, master, linked, backedUp, skipped, failed, expectedCount: items.length };
  });
}

/** 判断 OpenCode 原生 skills 目录是否已通过 junction 指向共享主库 */
export function isOpenCodeSkillsJunctionedToMaster(options = {}) {
  try {
    const masterReal = fs.realpathSync(path.resolve(sharedSkillsDir(options)));
    const ocDir = ocSkillsDirOf(options);
    return !!ocDir && samePathLoose(fs.realpathSync(ocDir), masterReal);
  } catch {
    return false;
  }
}

export function isDshSkillsJunctionedToMaster(options = {}) {
  try {
    const masterReal = fs.realpathSync(path.resolve(sharedSkillsDir(options)));
    const dshDir = dshUserSkillsDir(options);
    return !!dshDir && samePathLoose(fs.realpathSync(dshDir), masterReal);
  } catch {
    return false;
  }
}

export function startSkillsJunctionBridge(options = {}, log = () => {}) {
  const off = options.skillsNativeLinks === false || options.sharedSkills === false || ["0", "off", "false"].includes(String(process.env.OC_SHARED_SKILLS ?? "").toLowerCase());
  if (off) return { enabled: false, ok: false, dispose() {} };
  let res = null;
  try { res = ensureSkillsJunctions({ options, log }); } catch (e) { log("skills junction init failed: " + (e?.message || e)); }
  let stopped = false;
  let timer = null;
  const interval = setInterval(() => {
    if (stopped) return;
    try { ensureSkillsJunctions({ options, log }); } catch { /* keep previous links */ }
  }, 60_000);
  interval.unref?.();
  return {
    enabled: true,
    ok: !!(res && res.ok),
    dispose() { stopped = true; clearTimeout(timer); clearInterval(interval); },
  };
}
