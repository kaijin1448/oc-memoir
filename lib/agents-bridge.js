// lib/agents-bridge.js — OpenCode 与 DSH 共用一份共享 AGENTS.md（非破坏注入版）
//
// 纠错背景（对照 PIT-26111801）：绝不能把一端的全局 AGENTS.md 覆盖写到另一端的原生 AGENTS.md 上。
// 默认配合 native-links 硬链接模式（原生 AGENTS.md 硬链接到主体 ~/.agents/AGENTS.md，插件不重复注入）；仅在硬链接不可用（如跨卷）时回退注入，默认主体 ~/.agents/AGENTS.md，
// 通过宿主官方接口把同一份正文分别注入两端：
//   OpenCode：ctx.session.instructions.entry.put / remove（durable entry，下一 step 边界通知更新）
//   DSH：     ctx.systemPrompt.section（text 函数每次渲染动态读取）
// HTML 注释（<!-- ... -->）只给人看，注入前剥离，不占模型上下文。

import fs from "node:fs";
import path from "node:path";
import { defaultHome, expandHomeDir, openCodeConfigDir } from "./shared-memory.js";

export const SHARED_AGENTS_KEY = "shared-agents";
export const SHARED_AGENTS_SECTION = "oc-memoir:shared-agents";

export const SHARED_AGENTS_TEMPLATE = [
  "<!-- 共享全局 AGENTS.md（oc-memoir） -->",
  "<!-- 写在注释外的正文会同时注入 OpenCode 和 DSH；两边的原生全局 AGENTS.md 不会被插件改动。 -->",
  "<!-- 不想共享某条规则就不要写在这里；编辑本文件后下一回合两端自动生效。 -->",
  "",
  "",
].join("\n");

export function openCodeAgentsFile(options = {}) {
  if (options.openCodeAgentsFile) return path.resolve(expandHomeDir(options.openCodeAgentsFile));
  return path.join(openCodeConfigDir(), "AGENTS.md");
}

export function dshGlobalAgentsFile(options = {}) {
  if (options.dshAgentsFile) return path.resolve(expandHomeDir(options.dshAgentsFile));
  const home = defaultHome();
  const appData = process.env.APPDATA || (home ? path.join(home, "AppData", "Roaming") : "");
  const desk = appData ? path.join(appData, "dsh-desktop", "harness") : "";
  const fromOpt = options.dshHome ? path.resolve(expandHomeDir(options.dshHome)) : "";
  const fromEnv = String(process.env.DSH_HOME || "").trim();
  for (const base of [fromOpt, fromEnv ? path.resolve(fromEnv) : "", desk]) {
    if (base && fs.existsSync(base) && fs.statSync(base).isDirectory()) return path.join(base, "AGENTS.md");
  }
  if (fromOpt) return path.join(fromOpt, "AGENTS.md");
  if (fromEnv) return path.join(path.resolve(fromEnv), "AGENTS.md");
  return home ? path.join(home, ".dsh", "AGENTS.md") : "";
}

export function agentsStateDir(options = {}) {
  if (options.agentsStateDir) return path.resolve(expandHomeDir(options.agentsStateDir));
  const home = defaultHome();
  return home ? path.join(home, ".config", "oc-memoir") : path.join(process.cwd(), ".oc-memoir-state");
}

export function sharedAgentsFilePath(options = {}) {
  const custom = options.sharedAgentsFile || process.env.OC_SHARED_AGENTS_FILE || "";
  if (custom) return path.resolve(expandHomeDir(custom));
  const home = defaultHome();
  return home ? path.join(home, ".agents", "AGENTS.md") : path.join(process.cwd(), ".agents", "AGENTS.md");
}

export function dshAgentsHomeDir(options = {}, home = defaultHome()) {
  const custom = options.dshAgentsHome || process.env.DSH_AGENTS_HOME || "";
  if (custom) return path.resolve(expandHomeDir(custom, home));
  return home ? path.join(home, ".agents") : "";
}

/** DSH 原生 user-global AGENTS.md 路径（~/.agents/AGENTS.md 或 $DSH_HOME/AGENTS.md）则跳过插件 section 防重复 */
export function isNativeDshGlobalAgents(options = {}) {
  const file = path.resolve(sharedAgentsFilePath(options));
  const roots = [];
  const ah = dshAgentsHomeDir(options);
  if (ah) roots.push(ah);
  const dh = options.dshHome || process.env.DSH_HOME || "";
  if (dh) roots.push(path.resolve(expandHomeDir(String(dh))));
  return roots.some((r) => path.resolve(path.join(r, "AGENTS.md")) === file);
}

function isOff(value) {
  return ["0", "off", "false"].includes(String(value ?? "").trim().toLowerCase());
}

export function sharedAgentsEnabled(options = {}) {
  return options.sharedAgents !== false && !isOff(process.env.OC_SHARED_AGENTS);
}

/** 文件不存在时用独占创建（wx）写入模板，绝不覆盖已存在的共享文件 */
export function ensureSharedAgentsFile(options = {}) {
  const file = sharedAgentsFilePath(options);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, SHARED_AGENTS_TEMPLATE, { encoding: "utf8", flag: "wx" });
  } catch (e) {
    if (!e || e.code !== "EEXIST") throw e;
  }
  return file;
}

/** 读取共享文件正文（剥离 HTML 注释并去首尾空白）；无内容返回空串 */
export function readSharedAgentsBody(options = {}) {
  const file = sharedAgentsFilePath(options);
  let raw = "";
  try { raw = fs.readFileSync(file, "utf8"); } catch { return ""; }
  return raw.replace(/<!--[\s\S]*?-->/g, "").trim();
}

/** OpenCode 注入：每会话一条 durable instruction entry，文件变动时自动 put 更新、清空时 remove */
export function attachOpenCodeSharedAgents(ctx, { options = {}, log = () => {} } = {}) {
  if (!sharedAgentsEnabled(options)) return { enabled: false, dispose() {} };
  const hookFn = ctx?.session?.hook;
  const entryObj = ctx?.session?.instructions?.entry;
  const putFn = entryObj?.put;
  const removeFn = entryObj?.remove;
  if (typeof hookFn !== "function" || typeof putFn !== "function") {
    log("shared-agents skip: instructions.entry.put or session.hook unavailable");
    return { enabled: false, dispose() {} };
  }

  try { ensureSharedAgentsFile(options); } catch (e) { log("shared-agents template create failed: " + (e?.message || e)); }
  const state = new Map();
  let disposed = false;

  hookFn.call(ctx.session, "prompt", async (event) => {
    if (disposed || !sharedAgentsEnabled(options)) return;
    const sessionID = event?.sessionID;
    if (!sessionID) return;
    try {
      const body = readSharedAgentsBody(options);
      const prev = state.get(sessionID) || "";
      if (body === prev) return;
      if (body) {
        await putFn.call(entryObj, { sessionID, key: SHARED_AGENTS_KEY, value: body });
        state.set(sessionID, body);
        log("shared agents entry put: session=" + sessionID + " key=" + SHARED_AGENTS_KEY + " chars=" + body.length);
      } else if (prev) {
        if (typeof removeFn === "function") {
          await removeFn.call(entryObj, { sessionID, key: SHARED_AGENTS_KEY });
          log("shared agents entry removed: session=" + sessionID + " key=" + SHARED_AGENTS_KEY);
        }
        state.delete(sessionID);
      }
      if (state.size > 2000) state.delete(state.keys().next().value);
    } catch (e) {
      log("shared-agents-put-failed: " + (e?.message || e));
    }
  });

  return {
    enabled: true,
    dispose() { disposed = true; state.clear(); },
  };
}

/** DSH 注入正文函数：供 systemPrompt.section 的 text 字段每次渲染调用 */
export function sharedAgentsSectionText(config = {}) {
  return () => (sharedAgentsEnabled(config) ? readSharedAgentsBody(config) : "");
}
