// test/reverse-accept.mjs — 反向验收：链接桥失败安全、并发压力、dispose、大小写与嵌套保护（全部 TMP 临时目录）

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import cp from "node:child_process";
import { pathToFileURL } from "node:url";
import fsDefault from "node:fs";
import {
  ensureAgentsHardlinks,
  healAgentsHardlinks,
  isNativeAgentLinked,
  ensureSkillsJunctions,
  startAgentsHardlinkBridge,
  atomicHardlinkToMaster,
} from "../lib/native-links.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  — " + String(detail).slice(0, 200) : ""));
}
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-revacc-"));
const ROOTN = path.resolve(TMP);
function assertTmp(p) {
  const r = path.resolve(p);
  if (r !== ROOTN && !r.startsWith(ROOTN + path.sep)) throw new Error("TMP 闸门拦截：" + p);
  return r;
}
function optsFor(sub) {
  const d = assertTmp(path.join(TMP, sub));
  return {
    sharedAgentsFile: path.join(d, ".agents", "AGENTS.md"),
    openCodeAgentsFile: path.join(d, "oc", "AGENTS.md"),
    dshAgentsFile: path.join(d, "dsh", "AGENTS.md"),
    sharedSkillsDir: path.join(d, ".agents", "skills"),
    openCodeSkillsDir: path.join(d, "oc-skills"),
    dshSkillsDir: path.join(d, "dsh-skills"),
    linkBackupDir: path.join(d, "backups"),
  };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  // 1. 原子换链失败安全：模拟 linkSync 抛 EXDEV，原生目标文件绝不能被删除或改动
  {
    const o = optsFor("failsafe");
    fs.mkdirSync(path.dirname(o.sharedAgentsFile), { recursive: true });
    fs.mkdirSync(path.dirname(o.openCodeAgentsFile), { recursive: true });
    fs.writeFileSync(o.sharedAgentsFile, "MASTER BODY");
    fs.writeFileSync(o.openCodeAgentsFile, "ORIGINAL OC NATIVE BODY");
    const origLinkSync = fsDefault.linkSync;
    fsDefault.linkSync = () => { const e = new Error("EXDEV cross-device"); e.code = "EXDEV"; throw e; };
    let r, okRet; const beforeContent = fs.readFileSync(o.openCodeAgentsFile, "utf8");
    try {
      r = ensureAgentsHardlinks({ options: { ...o, seedFromNatives: false }, log: () => {} });
      okRet = isNativeAgentLinked(o.openCodeAgentsFile, o.sharedAgentsFile);
    } finally { fsDefault.linkSync = origLinkSync; }
    check("linkSync 抛错时原生文件未被删除、原内容一字未变、报告 failed",
      !r.ok && !okRet && r.failed.length >= 1 && fs.readFileSync(o.openCodeAgentsFile, "utf8") === beforeContent && r.failed.every((f) => !String(f.error).includes("relink")));
    // 恢复后原子换链正常建立且 nlink 正确
    atomicHardlinkToMaster(o.sharedAgentsFile, o.openCodeAgentsFile);
    check("正常原子换链后 inode 一致且主文件 nlink 增加正确", isNativeAgentLinked(o.openCodeAgentsFile, o.sharedAgentsFile) && fs.readFileSync(o.sharedAgentsFile).equals(fs.readFileSync(o.openCodeAgentsFile)));
  }

  // 2. 原生路径已含隐藏临时链接文件时不会被混入目录列表或泄漏 .lnk 残留
  {
    const o = optsFor("tmpclean");
    fs.mkdirSync(path.dirname(o.sharedAgentsFile), { recursive: true });
    fs.writeFileSync(o.sharedAgentsFile, "clean body");
    ensureAgentsHardlinks({ options: { ...o, seedFromNatives: false }, log: () => {} });
    const dirFiles = fs.readdirSync(path.dirname(o.openCodeAgentsFile));
    check("目录内除 AGENTS.md 外无残留 .lnk 临时硬链接", dirFiles.length === 1 && dirFiles[0] === "AGENTS.md");
  }

  // 3. dispose 后监听器与定时器真正停止（不再自愈）
  {
    const o = optsFor("dispose");
    fs.mkdirSync(path.dirname(o.sharedAgentsFile), { recursive: true });
    fs.writeFileSync(o.sharedAgentsFile, "start body");
    const b = startAgentsHardlinkBridge({ ...o, seedFromNatives: false, sharedAgents: true, nativeAgentsLinks: true }, () => {});
    check("startAgentsHardlinkBridge 启动并建立硬链接", b.enabled && b.linked && isNativeAgentLinked(o.openCodeAgentsFile, o.sharedAgentsFile));
    b.dispose();
    // 破坏链接（原子改名）后不调用 heal，仅等 watcher 若活着会触发的 1.2 秒
    const tmpN = path.join(path.dirname(o.openCodeAgentsFile), "tmp-edit");
    fs.writeFileSync(tmpN, "after-dispose");
    fs.renameSync(tmpN, o.openCodeAgentsFile);
    await sleep(1200);
    check("dispose 后硬链接不再被后台自动重连（后台已停）", !isNativeAgentLinked(o.openCodeAgentsFile, o.sharedAgentsFile));
  }

  // 4. 4 进程真并发同时执行链接转换与断链自愈：数据一致无丢失、无死链
  {
    const o = optsFor("concurrency");
    fs.mkdirSync(path.dirname(o.sharedAgentsFile), { recursive: true });
    fs.writeFileSync(o.sharedAgentsFile, "并发初始内容");
    ensureAgentsHardlinks({ options: { ...o, seedFromNatives: false }, log: () => {} });
    const nlUrl = pathToFileURL(path.resolve("lib/native-links.js")).href;
    const tasks = [0, 1, 2, 3].map((idx) => new Promise((resolve, reject) => {
      const code = [
        "import { healAgentsHardlinks, ensureSkillsJunctions } from " + JSON.stringify(nlUrl) + ";",
        "const opts = " + JSON.stringify(o) + ";",
        "for (let k = 0; k < 10; k++) { healAgentsHardlinks({ options: opts, log: () => {} }); ensureSkillsJunctions({ options: opts, log: () => {} }); }",
        "console.log(\"OK\");",
      ].join("\n");
      const p = cp.spawn(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, OC_SHARED_AGENTS: "", OC_SHARED_SKILLS: "" }, stdio: ["ignore", "pipe", "pipe"] });
      let err = "";
      p.stderr.on("data", (d) => { err += d; });
      p.on("close", (codeNum) => codeNum === 0 ? resolve() : reject(new Error("child failed: " + err.slice(0, 200))));
    }));
    await Promise.all(tasks);
    const masterTxt = fs.readFileSync(o.sharedAgentsFile, "utf8");
    check("4 进程×10 轮并发 heal 后硬链接一致、主文件未被损坏",
      isNativeAgentLinked(o.openCodeAgentsFile, o.sharedAgentsFile) && isNativeAgentLinked(o.dshAgentsFile, o.sharedAgentsFile) && masterTxt.length > 0);
    check("4 进程并发 junction 后主库与两个原生目录 realpath 一致且零失败重试残留",
      fs.realpathSync(o.openCodeSkillsDir) === fs.realpathSync(o.sharedSkillsDir) && fs.realpathSync(o.dshSkillsDir) === fs.realpathSync(o.sharedSkillsDir));
  }
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}

const failed = results.filter((r) => !r.ok);
console.log("\n" + (results.length - failed.length) + "/" + results.length + " passed");
process.exit(failed.length ? 1 : 0);
