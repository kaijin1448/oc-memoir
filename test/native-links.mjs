// test/native-links.mjs — 主体在 .agents + 原生路径硬链接/junction 测试（全程临时目录硬闸门）

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  ensureAgentsHardlinks,
  healAgentsHardlinks,
  isNativeAgentLinked,
  ensureSkillsJunctions,
  isOpenCodeSkillsJunctionedToMaster,
  startSkillsJunctionBridge,
} from "../lib/native-links.js";
import { createSharedSkillsProvider } from "../lib/skills-bridge.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  — " + String(detail).slice(0, 220) : ""));
}
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-natlinks-"));
const ROOTN = path.resolve(TMP);
function assertTmp(p) {
  const r = path.resolve(p);
  if (r !== ROOTN && !r.startsWith(ROOTN + path.sep)) throw new Error("TMP 闸门拦截：" + p);
  return r;
}

function makeOpts(sub) {
  const d = assertTmp(path.join(TMP, sub));
  return {
    sharedAgentsFile: path.join(d, ".agents", "AGENTS.md"),
    openCodeAgentsFile: path.join(d, "oc-config", "AGENTS.md"),
    dshAgentsFile: path.join(d, "harness", "AGENTS.md"),
    sharedSkillsDir: path.join(d, ".agents", "skills"),
    openCodeSkillsDir: path.join(d, "oc-config", "skills"),
    dshSkillsDir: path.join(d, "harness", "skills"),
    linkBackupDir: path.join(d, "link-backups"),
    migrate: false, // 禁止旧路径迁移干扰链接测试
    sharedSkills: true,
    sharedAgents: true,
    autoInit: false,
    projectMemory: "off",
    bookDir: path.join(d, ".agents", "memory"),
  };
}

function mkSkill(root, name, bodyTag) {
  const p = path.join(root, name);
  fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(path.join(p, "SKILL.md"), "---\nname: " + name + "\ndescription: " + bodyTag + " 描述\n---\n\nBODY_" + bodyTag + "\n");
  return p;
}

function countBakInDir(d) {
  return fs.readdirSync(d).filter((n) => /\.bak/i.test(n)).length;
}

try {
  // 1. AGENTS.md 主体合并与硬链接建立，原生目录无 .bak 垃圾
  {
    const o = makeOpts("a1");
    fs.mkdirSync(path.dirname(o.openCodeAgentsFile), { recursive: true });
    fs.mkdirSync(path.dirname(o.dshAgentsFile), { recursive: true });
    fs.writeFileSync(o.openCodeAgentsFile, "OC原有准则A");
    fs.writeFileSync(o.dshAgentsFile, "DSH原有准则B");
    const r = ensureAgentsHardlinks({ options: o, log: () => {} });
    const masterTxt = fs.readFileSync(o.sharedAgentsFile, "utf8");
    check("主体默认取 OC 原文不拼接 DSH，且两个原生路径硬链接到同一主体",
      r.ok && isNativeAgentLinked(o.openCodeAgentsFile, o.sharedAgentsFile) && isNativeAgentLinked(o.dshAgentsFile, o.sharedAgentsFile) &&
      masterTxt === "OC原有准则A" && !masterTxt.includes("DSH原有准则B") && fs.readFileSync(o.dshAgentsFile, "utf8") === masterTxt);
    // seedFrom="dsh" 时默认取 DSH 原文
    {
      const oD = makeOpts("a1d");
      fs.mkdirSync(path.dirname(oD.openCodeAgentsFile), { recursive: true });
      fs.mkdirSync(path.dirname(oD.dshAgentsFile), { recursive: true });
      fs.writeFileSync(oD.openCodeAgentsFile, "OC文本");
      fs.writeFileSync(oD.dshAgentsFile, "DSH文本");
      ensureAgentsHardlinks({ options: { ...oD, agentsSeedFrom: "dsh" }, log: () => {} });
      check("agentsSeedFrom=dsh 时主体取 DSH 原文不拼接 OC", fs.readFileSync(oD.sharedAgentsFile, "utf8") === "DSH文本");
    }
    check("原生目录零 .bak 残留且差异原文有外部备份",
      countBakInDir(path.dirname(o.openCodeAgentsFile)) === 0 && countBakInDir(path.dirname(o.dshAgentsFile)) === 0 && fs.existsSync(path.join(o.linkBackupDir, "files")));

    // 原地写主文件立即同步到原生
    fs.writeFileSync(o.sharedAgentsFile, "主文件原地更新规则");
    const inplaceOk = fs.readFileSync(o.openCodeAgentsFile, "utf8") === "主文件原地更新规则" && fs.readFileSync(o.dshAgentsFile, "utf8") === "主文件原地更新规则";
    // 模拟编辑器原子改名断开 OC 原生硬链接并写入新规则
    const tmpW = path.join(path.dirname(o.openCodeAgentsFile), "edit.tmp");
    fs.writeFileSync(tmpW, "OC原子改名写入的新规则");
    fs.renameSync(tmpW, o.openCodeAgentsFile);
    const brokeBefore = !isNativeAgentLinked(o.openCodeAgentsFile, o.sharedAgentsFile);
    healAgentsHardlinks({ options: o, log: () => {} });
    check("硬链接原地写入即时同步；原子改名断链后自愈重链且新内容回到主体",
      inplaceOk && brokeBefore && isNativeAgentLinked(o.openCodeAgentsFile, o.sharedAgentsFile) && fs.readFileSync(o.sharedAgentsFile, "utf8") === "OC原子改名写入的新规则");
  }

  // 2. skills junction 合并非覆盖、原目录移至外部备份、幂等与插件跳过重复注入
  {
    const o = makeOpts("s1");
    mkSkill(o.sharedSkillsDir, "m-skill", "主库版");
    mkSkill(o.openCodeSkillsDir, "oc-skill", "OC独有");
    mkSkill(o.openCodeSkillsDir, "m-skill", "OC冲突版");
    mkSkill(o.dshSkillsDir, "dsh-skill", "DSH独有");
    fs.writeFileSync(path.join(o.dshSkillsDir, "README-NOTES.md"), "非技能说明文档");

    const r1 = ensureSkillsJunctions({ options: o, log: () => {} });
    const r2 = ensureSkillsJunctions({ options: o, log: () => {} });
    const ocEntries = fs.readdirSync(o.openCodeSkillsDir);
    const masterEntries = fs.readdirSync(o.sharedSkillsDir);
    const mBody = fs.readFileSync(path.join(o.sharedSkillsDir, "m-skill", "SKILL.md"), "utf8");
    const junctionsOk = fs.lstatSync(o.openCodeSkillsDir).isSymbolicLink() && fs.lstatSync(o.dshSkillsDir).isSymbolicLink() &&
      fs.realpathSync(o.openCodeSkillsDir) === fs.realpathSync(o.sharedSkillsDir) && fs.realpathSync(o.dshSkillsDir) === fs.realpathSync(o.sharedSkillsDir);

    check("两个原生 skills 目录均建 junction 指向主库，原生目录列出主库全部技能",
      r1.ok && junctionsOk && ocEntries.includes("oc-skill") && ocEntries.includes("dsh-skill") && ocEntries.includes("m-skill") && masterEntries.includes("oc-skill") && masterEntries.includes("dsh-skill"));
    check("同名冲突保留主库版本且冲突/非技能原件完整在外部备份、原生目录零 .bak",
      mBody.includes("BODY_主库版") && r1.backedUp.length === 2 && countBakInDir(o.openCodeSkillsDir) === 0 && countBakInDir(o.dshSkillsDir) === 0 &&
      r1.backedUp.some((b) => fs.existsSync(path.join(b, "m-skill"))) && r1.backedUp.some((b) => fs.existsSync(path.join(b, "README-NOTES.md"))));
    check("重复执行幂等（已链接直接通过，不再重复备份）", r2.ok && r2.backedUp.length === 0 && isOpenCodeSkillsJunctionedToMaster(o));

    // DSH provider 经 junction 读取主库技能
    const prov = createSharedSkillsProvider({ getDirs: () => [o.sharedSkillsDir, o.dshSkillsDir] });
    const plist = await prov.list({});
    check("DSH provider 经 junction 读取主库技能且内部无重名", plist.some((x) => x.name === "oc-skill") && plist.some((x) => x.name === "dsh-skill") && new Set(plist.map((x) => x.name)).size === plist.length);

    // 完整 OpenCode setup：原生硬链接/junction 生效时跳过 entry.put 和 ctx.skill.transform
    const puts = [];
    let transformCalls = 0;
    const mod = await import(pathToFileURL(path.resolve("index.js")).href + "?nl=" + Date.now());
    const dispose = await mod.default.setup({
      location: { directory: TMP },
      options: { ...o },
      tool: { transform() {} },
      command: { transform: async () => {}, list: async () => [] },
      session: { hook() {}, instructions: { entry: { put: async (x) => { puts.push(x); }, remove: async () => {} } } },
    });
    // 覆盖 tool.transform 触发 skill.transform 计数需重新测 bridge：单独测 registerOpenCodeSkillsBridge
    const { registerOpenCodeSkillsBridge } = await import(pathToFileURL(path.resolve("lib/skills-bridge.js")).href);
    const sb = await registerOpenCodeSkillsBridge({ skill: { transform: async () => { transformCalls++; } } }, { options: o, log: () => {} });
    const agPuts = puts.filter((p) => p.key === "shared-agents");
    check("OpenCode 完整 setup 检测到硬链接与 junction 后自动关闭重复注入（零 transform、零 entry.put）",
      sb.nativeJunction === true && transformCalls === 0 && agPuts.length === 0 && isNativeAgentLinked(o.openCodeAgentsFile, o.sharedAgentsFile));
    dispose?.();
  }
  // 3. 反向验收：主库嵌套在原生目录内时拒绝转换（绝不搬走主库、不留死链/ELOOP）
  {
    const d = assertTmp(path.join(TMP, "nested-master"));
    const nativeS = path.join(d, "oc-skills");
    const masterS = path.join(nativeS, "master-sub"); // 嵌套在原生目录内
    mkSkill(masterS, "m-skill", "嵌套主库");
    mkSkill(nativeS, "other-skill", "外层技能");
    const opts = {
      ...makeOpts("nested-base"),
      sharedSkillsDir: masterS,
      openCodeSkillsDir: nativeS,
      dshSkillsDir: path.join(d, "dsh-skills"),
    };
    const r = ensureSkillsJunctions({ options: opts, log: () => {} });
    check("嵌套主库拒绝转换：主库原位保留、不建死链、被保护目录列入 skipped",
      r.ok && r.skipped.some((x) => x.reason === "overlap-or-nested-with-master") &&
      fs.existsSync(path.join(masterS, "m-skill", "SKILL.md")) &&
      !fs.lstatSync(nativeS).isSymbolicLink() && fs.existsSync(path.join(nativeS, "other-skill", "SKILL.md")));
  }
  // 4. DSH_HOME 已设但 skills 子目录尚未创建 -> dshUserSkillsDir 采用 DSH_HOME 并自动建 junction
  {
    const d = assertTmp(path.join(TMP, "dsh-no-skills-subdir"));
    const dh = path.join(d, "custom-dsh-home");
    fs.mkdirSync(dh, { recursive: true }); // skills 子目录刻意不存在
    const o = { ...makeOpts("dsh-nosk"), dshSkillsDir: undefined, dshHome: dh };
    const { dshUserSkillsDir } = await import(pathToFileURL(path.resolve("lib/skills-bridge.js")).href);
    const resolved = dshUserSkillsDir(o);
    const r = ensureSkillsJunctions({ options: o, log: () => {} });
    // 环境变量 DSH_HOME 方式同样验证
    const oldEnvDsh = process.env.DSH_HOME;
    process.env.DSH_HOME = dh;
    let envResolved = "";
    try { envResolved = dshUserSkillsDir({}); } finally { if (oldEnvDsh === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldEnvDsh; }
    check("DSH_HOME 未建 skills 子目录时仍采用 <DSH_HOME>/skills 并自动建 junction",
      resolved === path.join(dh, "skills") && envResolved === path.join(dh, "skills") && r.ok && fs.lstatSync(resolved).isSymbolicLink() && fs.realpathSync(resolved) === fs.realpathSync(o.sharedSkillsDir));
  }

  // 5. 运行中主体 AGENTS.md 文件被删 -> heal 从幸存原生硬链接恢复主体并重新硬链接
  {
    const o = makeOpts("master-deleted-runtime");
    fs.mkdirSync(path.dirname(o.sharedAgentsFile), { recursive: true });
    fs.writeFileSync(o.sharedAgentsFile, "重要主体内容");
    ensureAgentsHardlinks({ options: { ...o, seedFromNatives: false }, log: () => {} });
    fs.unlinkSync(o.sharedAgentsFile); // 只删主体文件名，原生硬链接仍有 inode 内容
    const okH = healAgentsHardlinks({ options: o, log: () => {} });
    check("运行中主体 AGENTS.md 被删后 heal 自动恢复主文件并重新硬链接全部原生路径",
      okH === true && fs.readFileSync(o.sharedAgentsFile, "utf8") === "重要主体内容" &&
      isNativeAgentLinked(o.openCodeAgentsFile, o.sharedAgentsFile) && isNativeAgentLinked(o.dshAgentsFile, o.sharedAgentsFile));
  }
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}

const failed = results.filter((r) => !r.ok);
console.log("\n" + (results.length - failed.length) + "/" + results.length + " passed");
process.exit(failed.length ? 1 : 0);
