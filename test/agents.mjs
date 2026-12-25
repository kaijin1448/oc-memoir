// test/agents.mjs — 共享 AGENTS.md 非破坏注入版测试（带 TMP 硬闸门，原生文件零改动断言）

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  sharedAgentsFilePath,
  ensureSharedAgentsFile,
  readSharedAgentsBody,
  sharedAgentsSectionText,
  attachOpenCodeSharedAgents,
  SHARED_AGENTS_KEY,
  isNativeDshGlobalAgents,
  dshAgentsHomeDir,
} from "../lib/agents-bridge.js";
import { initBook } from "../lib/init.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  — " + String(detail).slice(0, 200) : ""));
}
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-agents-safe-"));
const oldEnv = process.env.OC_SHARED_AGENTS;
delete process.env.OC_SHARED_AGENTS;

function makeOpts(sub, body) {
  const dir = path.join(TMP, sub);
  fs.mkdirSync(dir, { recursive: true });
  const sharedFile = path.join(dir, "shared", "AGENTS.md");
  const decoyOc = path.join(dir, "native-oc", "AGENTS.md");
  const decoyDsh = path.join(dir, "native-dsh", "AGENTS.md");
  fs.mkdirSync(path.dirname(decoyOc), { recursive: true });
  fs.mkdirSync(path.dirname(decoyDsh), { recursive: true });
  fs.writeFileSync(decoyOc, "NATIVE_OC_KEEP_ME");
  fs.writeFileSync(decoyDsh, "NATIVE_DSH_KEEP_ME");
  const opts = { sharedAgents: true, nativeAgentsLinks: false, skillsNativeLinks: false, sharedAgentsFile: sharedFile, openCodeAgentsFile: decoyOc, dshAgentsFile: decoyDsh };
  // 硬闸门：只允许落在 TMP 内
  if (!sharedAgentsFilePath(opts).startsWith(TMP)) throw new Error("TMP 闸门拦截");
  if (body !== undefined) {
    ensureSharedAgentsFile(opts);
    fs.writeFileSync(sharedFile, body, "utf8");
  }
  return { opts, sharedFile, decoyOc, decoyDsh };
}

const decoyIntact = (p) => fs.readFileSync(p.decoyOc, "utf8") === "NATIVE_OC_KEEP_ME" && fs.readFileSync(p.decoyDsh, "utf8") === "NATIVE_DSH_KEEP_ME";

try {
  // 1. 模板默认无注入正文、独占创建不覆盖已有文件
  {
    const p = makeOpts("p1");
    ensureSharedAgentsFile(p.opts);
    check("模板默认正文为空（注释不注入）", readSharedAgentsBody(p.opts) === "");
    fs.writeFileSync(p.sharedFile, "<!-- 注释 -->\n共享规则A\n");
    ensureSharedAgentsFile(p.opts);
    check("ensureSharedAgentsFile 不覆盖已存在共享文件且剥离 HTML 注释", readSharedAgentsBody(p.opts) === "共享规则A");
  }

  // 2. OpenCode 注入 put / 去重 / 更新 / 清空 remove，且绝不改原生文件
  {
    const p = makeOpts("p2", "共享规则甲");
    const puts = [], removes = [];
    let hookCb = null;
    const fakeEntry = { put: async (x) => { puts.push(x); }, remove: async (x) => { removes.push(x); } };
    const fakeSession = { hook: (n, cb) => { if (n === "prompt") hookCb = cb; }, instructions: { entry: fakeEntry } };
    const b = attachOpenCodeSharedAgents({ session: fakeSession }, { options: p.opts, log: () => {} });
    await hookCb({ sessionID: "s1" });
    await hookCb({ sessionID: "s1" });
    check("OpenCode 首回合注入 shared-agents entry 且重复内容去重", b.enabled && puts.length === 1 && puts[0].key === SHARED_AGENTS_KEY && puts[0].value === "共享规则甲" && decoyIntact(p));
    fs.writeFileSync(p.sharedFile, "共享规则乙（已更新）");
    await hookCb({ sessionID: "s1" });
    check("共享文件修改后下一回合 put 更新正文", puts.length === 2 && puts[1].value === "共享规则乙（已更新）");
    fs.writeFileSync(p.sharedFile, "<!-- 只剩注释 -->");
    await hookCb({ sessionID: "s1" });
    await hookCb({ sessionID: "s1" });
    check("共享正文清空时 remove 移除 entry 且不重复 remove", removes.length === 1 && removes[0].key === SHARED_AGENTS_KEY && decoyIntact(p));
    b.dispose();
    fs.writeFileSync(p.sharedFile, "dispose后内容");
    await hookCb({ sessionID: "s1" });
    check("dispose 后不再注入", puts.length === 2);
  }

  // 3. 开关关闭不注入
  {
    const p = makeOpts("p3", "应该被关掉");
    process.env.OC_SHARED_AGENTS = "0";
    let called = false;
    const fakeSession = { hook: () => { called = true; }, instructions: { entry: { put: async () => {} } } };
    const b = attachOpenCodeSharedAgents({ session: fakeSession }, { options: p.opts, log: () => {} });
    check("OC_SHARED_AGENTS=0 不注册钩子不注入", !b.enabled && !called);
    delete process.env.OC_SHARED_AGENTS;
  }

  // 4. DSH systemPrompt.section 动态读取共享正文且不改原生文件
  {
    const p = makeOpts("p4", "DSH共享内容v1");
    const bookDir = path.join(TMP, "p4book"); initBook(bookDir);
    const sections = [];
    const registeredTools = [];
    const mockCtx = {
      get(key) {
        if (key === "systemPrompt") return { section: (s) => { sections.push(s); return () => {}; } };
        if (key === "tools") return { register: (d) => { registeredTools.push(d.name); return () => {}; } };
        return undefined;
      },
      effect(fn) { fn(); },
      on() {},
      logger: { info() {}, warn() {} },
    };
    const { apply } = await import(pathToFileURL(path.resolve("lib/dsh.js")).href + "?sa=" + Date.now());
    // 上面表达式兼容 ESM 动态 import 路径
    apply(mockCtx, { bookDir, projectMemory: "off", autoInit: false, nativeAgentsLinks: false, skillsNativeLinks: false, sharedSkills: false, ...p.opts });
    const sec = sections.find((s) => s.name === "oc-memoir:shared-agents");
    check("DSH 注册 oc-memoir:shared-agents section 且动态读取正文", !!sec && sec.order === 8700 && sec.text({}) === "DSH共享内容v1");
    fs.writeFileSync(p.sharedFile, "DSH共享内容v2");
    check("DSH section.text 每次现读共享文件（无需重启）", sec.text({}) === "DSH共享内容v2" && decoyIntact(p));
  }

  // 4b. 默认共享文件在 ~/.agents/AGENTS.md（原生路径时 DSH 跳过重复 section）
  {
    const homeTmp = path.join(TMP, "fake-home");
    fs.mkdirSync(homeTmp, { recursive: true });
    const savedHome = process.env.USERPROFILE, savedHomePosix = process.env.HOME;
    process.env.USERPROFILE = homeTmp; process.env.HOME = homeTmp;
    try {
      const defFile = sharedAgentsFilePath({});
      const expectNative = defFile === path.join(homeTmp, ".agents", "AGENTS.md") && isNativeDshGlobalAgents({ dshAgentsHome: path.join(homeTmp, ".agents") });
      const customFile = path.join(homeTmp, "custom-shared.md");
      const notNative = !isNativeDshGlobalAgents({ sharedAgentsFile: customFile, dshAgentsHome: path.join(homeTmp, ".agents") });
      check("默认共享文件 = ~/.agents/AGENTS.md，原生路径识别准确且自定义路径走注入", expectNative && notNative, defFile);

      // DSH apply with default native path (override via HOME) -> section not duplicated
      const sections = [];
      const mockCtx = {
        get(key) {
          if (key === "systemPrompt") return { section: (s) => { sections.push(s); return () => {}; } };
          if (key === "tools") return { register: () => () => {} };
          return undefined;
        },
        effect(fn) { fn(); }, on() {}, logger: { info() {}, warn() {} },
      };
      const { apply } = await import(pathToFileURL(path.resolve("lib/dsh.js")).href + "?native=" + Date.now());
      const bookDir = path.join(homeTmp, ".agents", "memory");
      apply(mockCtx, { bookDir, projectMemory: "off", autoInit: false, nativeAgentsLinks: false, skillsNativeLinks: false, sharedSkills: false, dshAgentsHome: path.join(homeTmp, ".agents") });
      check("共享文件位于 DSH 原生 ~/.agents/AGENTS.md 时 DSH 不再重复挂 section",
        !sections.some((s) => s.name === "oc-memoir:shared-agents") && fs.existsSync(path.join(homeTmp, ".agents", "AGENTS.md")));
    } finally {
      if (savedHome === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedHome;
      if (savedHomePosix === undefined) delete process.env.HOME; else process.env.HOME = savedHomePosix;
    }
  }

  // 5. 完整 OpenCode setup 端到端接线（独立于 bookDir/disabled）
  {
    const p = makeOpts("p5", "端到端共享规则");
    const puts = [];
    const hooks = [];
    const mod = await import(pathToFileURL(path.resolve("index.js")).href + "?sa=" + Date.now());
    const dispose = await mod.default.setup({
      location: { directory: TMP },
      options: { projectMemory: "off", autoInit: false, sharedSkills: false, bookDir: path.join(TMP, "nonexistent-book"), ...p.opts },
      tool: { transform() {} },
      command: { transform: async () => {}, list: async () => [] },
      session: { hook: (n, cb) => { if (n === "prompt") hooks.push(cb); }, instructions: { entry: { put: async (x) => { puts.push(x); }, remove: async () => {} } } },
    });
    for (const h of hooks) await h({ sessionID: "e2e-s" });
    const saPuts = puts.filter((x) => x.key === SHARED_AGENTS_KEY);
    check("完整 OpenCode setup 在 bookDir 不存在时仍注入共享 AGENTS.md 且不碰原生文件",
      saPuts.length === 1 && saPuts[0].value === "端到端共享规则" && decoyIntact(p), "hooks=" + hooks.length + " saPuts=" + saPuts.length);
    dispose?.();
  }
} finally {
  if (oldEnv === undefined) delete process.env.OC_SHARED_AGENTS; else process.env.OC_SHARED_AGENTS = oldEnv;
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}

const failed = results.filter((r) => !r.ok);
console.log("\n" + (results.length - failed.length) + "/" + results.length + " passed");
process.exit(failed.length ? 1 : 0);
