// test/migrate-home.mjs — 新机开箱齐全与旧机路径迁移（全部临时目录 + TMP 硬闸门）

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import cp from "node:child_process";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  runLegacyPathMigration,
  mergeMemoryIntoExisting,
  resolveMigratedBookOverride,
} from "../lib/path-migration.js";
import { readSharedAgentsBody } from "../lib/agents-bridge.js";
import { initBook } from "../lib/init.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  — " + String(detail).slice(0, 200) : ""));
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-migratehome-"));
const ROOTN = path.resolve(TMP);
function assertTmp(p) {
  const r = path.resolve(p);
  if (r !== ROOTN && !r.startsWith(ROOTN + path.sep)) throw new Error("TMP 硬闸门拦截越界路径：" + p);
  return r;
}
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

function treeSnapshot(dir) {
  const map = new Map();
  function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) map.set(path.relative(dir, p).replace(/\\/g, "/"), sha(fs.readFileSync(p)));
    }
  }
  if (fs.existsSync(dir)) walk(dir);
  return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => k + "=" + v.slice(0, 12)).join("|");
}

function mkSkillDir(rootDir, name, desc = "测试技能描述") {
  const d = path.join(rootDir, name);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "SKILL.md"), "---\nname: " + name + "\ndescription: " + desc + "\n---\n\n# " + name + " 正文\n", "utf8");
  return d;
}

const savedEnv = {};
for (const k of ["USERPROFILE", "HOME", "OC_MEMORY_BOOK", "OC_MEMORY_SHARED_DIR", "OC_SHARED_AGENTS_FILE", "OC_SHARED_SKILLS_DIR", "OPENCODE_CONFIG_DIR", "OC_SHARED_SKILLS", "OC_SHARED_AGENTS"]) savedEnv[k] = process.env[k];
process.env.OC_SHARED_SKILLS = "0";
process.env.OC_SHARED_AGENTS = "0";
delete process.env.OC_MEMORY_BOOK; delete process.env.OC_MEMORY_SHARED_DIR;

function makeOldMachineHome(sub) {
  const h = assertTmp(path.join(TMP, sub));
  process.env.USERPROFILE = h; process.env.HOME = h;
  fs.mkdirSync(h, { recursive: true });
  return h;
}

try {
  // 1. 旧机三件套迁移到目标不存在的 ~/.agents（含真技能过滤与非技能原地保留、原生 AGENTS.md 绝不被碰）
  {
    const home = makeOldMachineHome("m1");
    const oldMem = path.join(home, "memory");
    initBook(oldMem);
    fs.mkdirSync(path.join(oldMem, ".git"), { recursive: true });
    fs.writeFileSync(path.join(oldMem, ".git", "HEAD"), "ref: refs/heads/main", "utf8");
    fs.writeFileSync(path.join(oldMem, "ref", "OLD-1.md"), "旧机重要踩坑记忆内容", "utf8");
    const oldSkills = path.join(home, "skills");
    mkSkillDir(oldSkills, "old-skill-a");
    mkSkillDir(oldSkills, "old-skill-b");
    fs.writeFileSync(path.join(oldSkills, "RESOLVER.md"), "# 纯说明文档没有 frontmatter\n", "utf8");
    fs.mkdirSync(path.join(oldSkills, "conventions"), { recursive: true });
    fs.writeFileSync(path.join(oldSkills, "conventions", "rule.md"), "gbrain 规则文件不是技能", "utf8");
    const legacyAg = path.join(home, ".config", "oc-memoir", "AGENTS.md");
    fs.mkdirSync(path.dirname(legacyAg), { recursive: true });
    fs.writeFileSync(legacyAg, "<!-- 注释 -->\n旧机共享准则XYZ\n", "utf8");
    // 原生 decoy 文件
    const nativeOc = path.join(home, ".config", "opencode", "AGENTS.md");
    fs.mkdirSync(path.dirname(nativeOc), { recursive: true });
    fs.writeFileSync(nativeOc, "OC原生文件绝不可动");
    const harnessDir = path.join(home, ".dsh");
    fs.mkdirSync(harnessDir, { recursive: true });
    const nativeDsh = path.join(harnessDir, "AGENTS.md");
    fs.writeFileSync(nativeDsh, "DSH原生文件绝不可动");

    const r = runLegacyPathMigration({ home });
    const newBook = path.join(home, ".agents", "memory");
    const newSkills = path.join(home, ".agents", "skills");
    const newAg = path.join(home, ".agents", "AGENTS.md");
    check("目标不存在时旧记忆整库迁移（.git 与正文保留）且旧目录移除",
      r.memory.migrated && fs.existsSync(path.join(newBook, ".git")) && fs.readFileSync(path.join(newBook, "ref", "OLD-1.md"), "utf8") === "旧机重要踩坑记忆内容" && !fs.existsSync(oldMem));
    check("只迁移真技能到 ~/.agents/skills，非技能文档与 conventions 原地保留",
      r.skills.moved === 2 && fs.existsSync(path.join(newSkills, "old-skill-a", "SKILL.md")) && fs.existsSync(path.join(oldSkills, "RESOLVER.md")) && fs.existsSync(path.join(oldSkills, "conventions", "rule.md")) && !fs.existsSync(path.join(newSkills, "RESOLVER.md")),
      JSON.stringify({ moved: r.skills.moved, leftoverDir: r.skills.leftoverDir }));
    check("旧共享 AGENTS.md 迁移至 ~/.agents/AGENTS.md 且原生 AGENTS.md 完全未动",
      readSharedAgentsBody({ sharedAgentsFile: newAg }).includes("旧机共享准则XYZ") && fs.readFileSync(nativeOc, "utf8") === "OC原生文件绝不可动" && fs.readFileSync(nativeDsh, "utf8") === "DSH原生文件绝不可动");
  }

  // 2. 目标已存在：非覆盖合并（冲突页进 archive、规则按 ID 去重合并、二次重跑幂等不堆 archive）
  {
    const home = makeOldMachineHome("m2");
    const target = path.join(home, ".agents", "memory");
    initBook(target);
    fs.writeFileSync(path.join(target, "ref", "SAME.md"), "目标已有内容绝不覆盖", "utf8");
    const src = path.join(home, "memory");
    initBook(src);
    fs.writeFileSync(path.join(src, "ref", "SAME.md"), "源侧同名不同内容需留档", "utf8");
    fs.writeFileSync(path.join(src, "ref", "NEW-2.md"), "源侧全新页应直接搬入", "utf8");
    fs.writeFileSync(path.join(target, "recall-rules.json"), JSON.stringify({ enabled: true, rules: [{ match: ["aa"], ids: ["ID-1"] }] }));
    fs.writeFileSync(path.join(src, "recall-rules.json"), JSON.stringify({ enabled: true, rules: [{ match: ["bb"], ids: ["ID-1", "ID-2"] }, { match: ["cc"], ids: ["ID-3"] }] }));
    const m1 = mergeMemoryIntoExisting(src, target);
    const archFilesAfter1 = fs.readdirSync(path.join(target, "archive")).filter((f) => f.startsWith("migrated-"));
    const m2 = mergeMemoryIntoExisting(src, target);
    const archFilesAfter2 = fs.readdirSync(path.join(target, "archive")).filter((f) => f.startsWith("migrated-"));
    const rules = JSON.parse(fs.readFileSync(path.join(target, "recall-rules.json"), "utf8")).rules;
    const allRuleIds = rules.flatMap((x) => x.ids);
    check("冲突同名页目标不被覆盖、源冲突进 archive、新页搬入、规则去重合并",
      fs.readFileSync(path.join(target, "ref", "SAME.md"), "utf8") === "目标已有内容绝不覆盖" &&
      fs.existsSync(path.join(target, "ref", "NEW-2.md")) &&
      archFilesAfter1.length === 1 &&
      new Set(allRuleIds).size === allRuleIds.length && allRuleIds.includes("ID-1") && allRuleIds.includes("ID-2") && allRuleIds.includes("ID-3"),
      JSON.stringify({ arch: archFilesAfter1, ruleIds: allRuleIds }));
    check("重复执行合并幂等（不堆重复 archive 文件、源目录清空后移除）",
      m2.changed === false && archFilesAfter2.length === archFilesAfter1.length && !fs.existsSync(src));
  }

  // 3. 技能冲突不覆盖 + dryRun 完全只读（目录树哈希前后一致）
  {
    const home = makeOldMachineHome("m3");
    const srcS = path.join(home, "skills");
    const dstS = path.join(home, ".agents", "skills");
    mkSkillDir(srcS, "same-skill").toString();
    fs.writeFileSync(path.join(srcS, "same-skill", "SKILL.md"), "---\nname: same-skill\ndescription: 源版本\n---\nSRC_BODY", "utf8");
    mkSkillDir(dstS, "same-skill");
    fs.writeFileSync(path.join(dstS, "same-skill", "SKILL.md"), "---\nname: same-skill\ndescription: 目标版本\n---\nDST_BODY", "utf8");
    mkSkillDir(srcS, "fresh-skill");
    const beforeSnap = treeSnapshot(home);
    const rDry = runLegacyPathMigration({ home }, { dryRun: true });
    const afterDrySnap = treeSnapshot(home);
    const rReal = runLegacyPathMigration({ home });
    check("dryRun 预览完全只读（目录与文件哈希前后 100% 不变）", rDry.dryRun && !rDry.changed && beforeSnap === afterDrySnap);
    check("技能同名目标不被覆盖、新技能搬入",
      fs.readFileSync(path.join(dstS, "same-skill", "SKILL.md"), "utf8").includes("DST_BODY") &&
      rReal.skills.moved === 1 && rReal.skills.skippedExisting === 1 && fs.existsSync(path.join(dstS, "fresh-skill", "SKILL.md")));
  }

  // 3b. dryRun 且目标不存在时也绝不搬动源目录
  {
    const home = makeOldMachineHome("m3b");
    const oldMem = path.join(home, "memory");
    initBook(oldMem);
    fs.writeFileSync(path.join(oldMem, "ref", "DRY-1.md"), "预览不能搬我", "utf8");
    const before = treeSnapshot(home);
    const rd = runLegacyPathMigration({ home }, { dryRun: true });
    const after = treeSnapshot(home);
    check("dryRun 目标不存在时零迁移零创建目录（回归测试）",
      before === after && !fs.existsSync(path.join(home, ".agents", "memory")) && rd.memory.wouldChange === true);
  }

  // 3c. 旧机 ~/skills 为 junction/symlink 时绝不搬走链接目标内的文件
  {
    const d = assertTmp(path.join(TMP, "symlink-legacy-src"));
    const extDir = path.join(d, "external-real-skills");
    mkSkillDir(extDir, "ext-skill");
    const home = path.join(d, "home");
    fs.mkdirSync(home, { recursive: true });
    fs.symlinkSync(extDir, path.join(home, "skills"), "junction");
    const before = treeSnapshot(extDir);
    const r = runLegacyPathMigration({ home, sharedAgentsFile: path.join(home, ".agents", "AGENTS.md") });
    check("链接型旧技能源目录跳过迁移，链接目标内技能一个不少",
      r.skills.skipped === "source-is-symlink-junction" && r.skills.moved === 0 && before === treeSnapshot(extDir) && fs.existsSync(path.join(home, "skills")));
  }

  // 4. 显式 bookDir 重定向逻辑
  {
    const home = makeOldMachineHome("m4");
    const oldDefault = path.join(home, "memory");
    const newDefault = path.join(home, ".agents", "memory");
    fs.mkdirSync(newDefault, { recursive: true });
    fs.writeFileSync(path.join(newDefault, "MEMORY.md"), "idx");
    const red1 = resolveMigratedBookOverride(oldDefault, { home });
    const customP = path.join(home, "my-custom-book");
    const red2 = resolveMigratedBookOverride(customP, { home });
    check("显式配置指向已消失旧默认路径时自动重定向到新库，自定义路径不动", red1.redirected && red1.dir === newDefault && !red2.redirected && red2.dir === customP);
  }

  // 5. 真实安装器在新机与旧机默认路径实测
  {
    // 新机：HOME 全空，直接跑 bin/install.mjs
    const freshHome = assertTmp(path.join(TMP, "fresh-pc"));
    const freshCfg = path.join(freshHome, ".config", "opencode");
    fs.mkdirSync(freshCfg, { recursive: true });
    const env1 = { ...process.env, USERPROFILE: freshHome, HOME: freshHome, OPENCODE_CONFIG_DIR: freshCfg, OC_MEMORY_SHARED_DIR: "", OC_MEMORY_BOOK: "" };
    cp.execFileSync(process.execPath, ["bin/install.mjs"], { cwd: path.resolve("."), env: env1, stdio: ["ignore", "pipe", "pipe"], timeout: 120000 });
    check("新机安装器默认建齐 ~/.agents/memory/MEMORY.md、~/.agents/AGENTS.md 与 ~/.agents/skills 目录",
      fs.existsSync(path.join(freshHome, ".agents", "memory", "MEMORY.md")) &&
      fs.existsSync(path.join(freshHome, ".agents", "AGENTS.md")) &&
      fs.existsSync(path.join(freshHome, ".agents", "skills")));

    // 旧机：预置旧版 ~/memory、~/skills、~/.config/oc-memoir/AGENTS.md 后跑安装器
    const oldHomeDir = assertTmp(path.join(TMP, "legacy-pc"));
    const oldCfg = path.join(oldHomeDir, ".config", "opencode");
    fs.mkdirSync(oldCfg, { recursive: true });
    initBook(path.join(oldHomeDir, "memory"));
    fs.writeFileSync(path.join(oldHomeDir, "memory", "ref", "LEGACY-9.md"), "旧机正文", "utf8");
    mkSkillDir(path.join(oldHomeDir, "skills"), "legacy-shared-skill");
    const lag = path.join(oldHomeDir, ".config", "oc-memoir", "AGENTS.md");
    fs.mkdirSync(path.dirname(lag), { recursive: true });
    fs.writeFileSync(lag, "安装器迁移的共享准则内容", "utf8");
    const env2 = { ...env1, USERPROFILE: oldHomeDir, HOME: oldHomeDir, OPENCODE_CONFIG_DIR: oldCfg };
    cp.execFileSync(process.execPath, ["bin/install.mjs"], { cwd: path.resolve("."), env: env2, stdio: ["ignore", "pipe", "pipe"], timeout: 120000 });
    check("旧机跑安装器自动迁移旧 ~/memory、~/skills 真技能与旧共享 AGENTS.md 到 ~/.agents",
      fs.existsSync(path.join(oldHomeDir, ".agents", "memory", "ref", "LEGACY-9.md")) && !fs.existsSync(path.join(oldHomeDir, "memory")) &&
      fs.existsSync(path.join(oldHomeDir, ".agents", "skills", "legacy-shared-skill", "SKILL.md")) &&
      readSharedAgentsBody({ sharedAgentsFile: path.join(oldHomeDir, ".agents", "AGENTS.md") }).includes("安装器迁移的共享准则内容"));
  }

  // 6. 双击 bat 取消分支（N 输入）：中文可读、退出码 0、真实记忆文件不变
  {
    const bat = path.resolve("migrate-to-dot-agents.bat");
    const realMemBefore = sha(fs.readFileSync(path.join(os.homedir(), ".agents", "memory", "MEMORY.md"), "utf8"));
    const r = cp.spawnSync("cmd.exe", ["/d", "/s", "/c", bat], { input: "N\r\n", encoding: "utf8", timeout: 30000 });
    const memAfterOk = sha(fs.readFileSync(path.join(os.homedir(), ".agents", "memory", "MEMORY.md"), "utf8")) === realMemBefore;
    check("bat 双击脚本取消分支正常（中文输出、退出码 0、不改真实记忆）",
      r.status === 0 && r.stdout.includes("已取消") && r.stdout.includes("只读迁移预览") && memAfterOk,
      "status=" + r.status + " err=" + (r.stderr || "").slice(0, 120));
  }
} finally {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}

const failed = results.filter((r) => !r.ok);
console.log("\n" + (results.length - failed.length) + "/" + results.length + " passed");
process.exit(failed.length ? 1 : 0);
