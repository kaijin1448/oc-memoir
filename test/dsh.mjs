// test/dsh.mjs — DSH 适配层与共享目录端到端（假 Cordis ctx，不依赖运行中的 DSH）

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
import { apply, inject, name } from "../lib/dsh.js";
import {
  legacyOpenCodeMemoryDir,
  migrateLegacyMemory,
  openCodeConfigDir,
  sharedMemoryDir,
} from "../lib/shared-memory.js";

const results = [];
function check(label, ok, detail = "") {
  results.push({ label, ok });
  console.log((ok ? "PASS  " : "FAIL  ") + label + (detail ? "  — " + detail : ""));
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-dsh-test-"));
const envKeys = [
  "USERPROFILE",
  "HOME",
  "OPENCODE_CONFIG_DIR",
  "OC_MEMORY_SHARED_DIR",
  "OC_MEMORY_BOOK",
  "OC_MEMORY_RULES",
  "OC_MEMORY_LOG",
  "OC_MEMORY_AUTO_INIT",
  "OC_MEMORY_RECALL",
  "OC_MEMORY_PROJECT_MEMORY",
  "OC_SHARED_SKILLS",
  "OC_SHARED_AGENTS",
];
const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

function restoreEnv() {
  for (const k of envKeys) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
}

function fakeDshCtx() {
  const state = { tools: new Map(), sections: [], hooks: [], logs: [] };
  const ctx = {
    tools: { register(tool) { state.tools.set(tool.name, tool); return () => state.tools.delete(tool.name); } },
    systemPrompt: { section(section) { state.sections.push(section); return () => {}; } },
    on(event, handler) { if (event === "agent/pre-step") state.hooks.push(handler); return () => {}; },
    logger: { warn: (m) => state.logs.push(String(m)) },
  };
  return { ctx, state };
}

function fakeAgent(cwd, id = "s1") {
  return { id, session: { id, header: { cwd } } };
}

function userMessage(text, id = "m-" + Math.random().toString(36).slice(2)) {
  return { id, role: "user", content: [{ type: "text", text }], source: { kind: "user" } };
}

// Simulate Cordis waterfall with the real default decision shape from dsh-agent-loop.
async function runWaterfall(hooks, payload) {
  let index = -1;
  const dispatch = async (i, p) => {
    if (i <= index) throw new Error("next() called twice");
    index = i;
    if (i < hooks.length) return hooks[i](p, (nextPayload) => dispatch(i + 1, nextPayload || p));
    const context = { id: "ctx-snapshot", role: "user", content: [{ type: "text", text: "<context/>" }], source: { kind: "context", form: "snapshot", sections: [] } };
    return { kind: "enter", messages: context ? [...p.messages, context] : p.messages };
  };
  return dispatch(0, payload);
}

try {
  process.env.USERPROFILE = TMP;
  process.env.HOME = TMP;
  for (const k of ["OPENCODE_CONFIG_DIR", "OC_MEMORY_SHARED_DIR", "OC_MEMORY_BOOK", "OC_MEMORY_RULES", "OC_MEMORY_AUTO_INIT", "OC_MEMORY_RECALL", "OC_MEMORY_PROJECT_MEMORY"]) {
    delete process.env[k];
  }
  process.env.OC_SHARED_SKILLS = "0";
  process.env.OC_SHARED_AGENTS = "0";
  process.env.OC_MEMORY_LOG = path.join(TMP, "dsh.log");

  // ---- 1) 共享路径规则：与插件安装位置无关，在 OpenCode 配置目录上一层 ----
  const expectedShared = path.join(TMP, ".agents", "memory");
  check("插件默认导出含 apply 以兼容 Cordis unwrapExports", (await import("../index.js")).default.apply === apply && (await import("../index.js")).default.id === "oc-memoir");
  check("name/inject 导出正确", name === "oc-memoir" && inject.includes("tools"));
  check("默认共享目录 = ~/.agents/memory", sharedMemoryDir() === expectedShared, sharedMemoryDir());
  check("openCodeConfigDir 默认 = ~/.config/opencode", openCodeConfigDir() === path.join(TMP, ".config", "opencode"));
  process.env.OPENCODE_CONFIG_DIR = path.join(TMP, "custom-oc", "cfg");
  check("OPENCODE_CONFIG_DIR 只改旧库位置，不改默认 ~/.agents/memory",
    legacyOpenCodeMemoryDir() === path.join(TMP, "custom-oc", "cfg", "memory") && sharedMemoryDir() === expectedShared);
  delete process.env.OPENCODE_CONFIG_DIR;
  process.env.OC_MEMORY_SHARED_DIR = path.join(TMP, "forced-shared");
  check("OC_MEMORY_SHARED_DIR 可覆盖共享目录", sharedMemoryDir() === path.join(TMP, "forced-shared"));
  delete process.env.OC_MEMORY_SHARED_DIR;

  // ---- 2) 迁移与冲突保护 ----
  const legacy = legacyOpenCodeMemoryDir(TMP);
  fs.mkdirSync(path.join(legacy, ".git"), { recursive: true });
  fs.mkdirSync(path.join(legacy, "ref"), { recursive: true });
  fs.writeFileSync(path.join(legacy, "MEMORY.md"), "real-index", "utf8");
  fs.writeFileSync(path.join(legacy, ".git", "HEAD"), "ref: refs/heads/main", "utf8");
  fs.writeFileSync(path.join(legacy, "ref", "A-1.md"), "keep me", "utf8");
  const mig = migrateLegacyMemory({ home: TMP });
  check("旧 ~/.config/opencode/memory 迁移到上一层共享目录（含 .git 与正文）",
    mig.migrated && fs.existsSync(path.join(expectedShared, ".git", "HEAD")) &&
      fs.readFileSync(path.join(expectedShared, "ref", "A-1.md"), "utf8") === "keep me" &&
      !fs.existsSync(legacy));

  const conflictTmp = path.join(TMP, "conflict-home");
  const conflictLegacy = legacyOpenCodeMemoryDir(conflictTmp);
  const conflictTarget = sharedMemoryDir(conflictTmp);
  fs.mkdirSync(conflictLegacy, { recursive: true });
  fs.mkdirSync(conflictTarget, { recursive: true });
  fs.writeFileSync(path.join(conflictLegacy, "MEMORY.md"), "legacy-copy", "utf8");
  fs.writeFileSync(path.join(conflictTarget, "MEMORY.md"), "shared-copy", "utf8");
  const c = migrateLegacyMemory({ home: conflictTmp });
  check("目标已存在时不迁移也不覆盖两边", c.reason === "target-exists" &&
    fs.readFileSync(path.join(conflictLegacy, "MEMORY.md"), "utf8") === "legacy-copy" &&
    fs.readFileSync(path.join(conflictTarget, "MEMORY.md"), "utf8") === "shared-copy");

  // ---- 3) DSH 工具注册、写入、检索、召回注入 ----
  const projectDir = path.join(TMP, "workspace-a");
  fs.mkdirSync(projectDir, { recursive: true });
  const { ctx, state } = fakeDshCtx();
  apply(ctx, { projectMemory: "off" }); // off: 强制只用共享册，避免其它测试项目册干扰

  check("DSH 注册三个同名工具", ["memory_write", "memory_search", "memory_status"].every((n) => state.tools.has(n)));
  check("DSH 注册 agent/pre-step hook 与 system prompt section", state.hooks.length === 1 && state.sections.length === 1);
  const sectionText = state.sections[0].text({ agent: fakeAgent(projectDir) });
  check("system prompt section 包含记忆协议", sectionText.includes("memory_write") && sectionText.includes("memory_search"));

  const w = await state.tools.get("memory_write").execute({
    tier: "decision",
    title: "共享记忆库统一放配置上一层",
    text: "理由：OpenCode 与 DSH 两个 Harness 必须读写同一本 Markdown 记忆册，避免双库分裂。来源：自动化验收。",
    aliases: ["共享库探针"],
  }, { agent: fakeAgent(projectDir) });
  check("DSH memory_write 返回 string 且写入共享目录", typeof w === "string" && w.includes("已记入") && fs.readdirSync(path.join(expectedShared, "30-decisions")).some((f) => f.endsWith(".md")), w);

  const s = await state.tools.get("memory_search").execute({ query: "共享记忆库 上一层" }, { agent: fakeAgent(projectDir) });
  check("DSH memory_search 能查到刚写入的内容", typeof s === "string" && /memory: (direct|related)/.test(s) && s.includes("30-decisions/"), s.split("\n")[0]);

  const st = await state.tools.get("memory_status").execute({}, { agent: fakeAgent(projectDir) });
  check("DSH memory_status 报告共享记忆册路径与计数", st.includes(expectedShared) && /decision=1/.test(st), st.split("\n")[0]);

  const originalPrompt = userMessage("共享库探针 现在怎么处理？", "prompt-1");
  const promptSnapshot = JSON.stringify(originalPrompt);
  const payload = { agent: fakeAgent(projectDir), messages: [originalPrompt], turn: 1, step: 1, signal: new AbortController().signal };
  const decision = await runWaterfall(state.hooks, payload);
  const appended = decision.messages.slice(2); // [originalPrompt, ctx-snapshot, ...recall]
  check("pre-step 保留 next() 默认上下文并在末尾追加召回消息", decision.kind === "enter" && decision.messages[0] === originalPrompt && appended.length === 1, "len=" + decision.messages.length);
  check("召回消息结构符合 DSH UserMessage 契约",
    appended[0]?.role === "user" && typeof appended[0]?.id === "string" && appended[0]?.source?.kind === "oc-memoir" &&
      appended[0]?.source?.form === "snapshot" && appended[0]?.content?.[0]?.type === "text" && appended[0].content[0].text.includes("共享记忆库统一放配置上一层"));
  check("原始用户消息未被就地修改（deepFreeze 安全）", JSON.stringify(originalPrompt) === promptSnapshot);

  const continuation = await runWaterfall(state.hooks, { ...payload, messages: [], turn: 1, step: 2 });
  check("工具续步（claimed 为空）不重复注入召回", continuation.messages.length === 1);
  const repeat = await runWaterfall(state.hooks, payload);
  check("同一用户消息不重复注入召回", repeat.messages.length === 2);

  // ---- 4) 会话 cwd 项目册优先级与 auto 回落 ----
  const projB = path.join(TMP, "workspace-b");
  fs.mkdirSync(path.join(projB, ".opencode", "memory"), { recursive: true });
  fs.writeFileSync(path.join(projB, ".opencode", "memory", "MEMORY.md"), "# project b book", "utf8");
  const ctxAuto = fakeDshCtx();
  apply(ctxAuto.ctx, { projectMemory: "auto" });
  const stB = await ctxAuto.state.tools.get("memory_status").execute({}, { agent: fakeAgent(projB) });
  check("auto 模式下 DSH 按会话 cwd 命中项目册", stB.includes(path.join(projB, ".opencode", "memory")));
  const stA = await ctxAuto.state.tools.get("memory_status").execute({}, { agent: fakeAgent(projectDir) });
  check("auto 模式下无项目册时回落到共享册", stA.includes(expectedShared));

  // ---- 5) 单文件 bundle 也可被 Cordis unwrapExports 识别 ----
  const distPath = path.join(PKG_ROOT, "dist", "oc-memoir.js");
  if (fs.existsSync(distPath)) {
    const mod = await import(pathToFileURL(distPath).href);
    check("dist bundle 的 default 同时含 OpenCode setup 与 DSH apply", typeof mod.default?.setup === "function" && typeof mod.default?.apply === "function");
  }
} finally {
  restoreEnv();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}

const failed = results.filter((r) => !r.ok);
console.log("\n" + (results.length - failed.length) + "/" + results.length + " passed");
process.exit(failed.length ? 1 : 0);
