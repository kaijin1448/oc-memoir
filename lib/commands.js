// lib/commands.js — 斜杠命令（/mem-*）
//
// 把 bin/cli.js 的几个子命令挂成会话内可直接用的 `/mem-xxx`。
// 三条纪律：
//   1) 只用 spawnSync(execPath, [cliPath, ...args])，参数走数组，永不拼 shell 字符串；
//   2) CLI 不抛异常打断会话——找不到、超时、非零退出都变成一段文本；
//   3) 输出优先用 ctx.session.synthetic({ resume:false }) 直接显示、不触发模型；
//      该接口不可用时回落到 ctx.session.prompt，并在日志里记 "command delivery: fallback"。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const DEFAULT_TIMEOUT_MS = 60_000;
export const MAX_OUTPUT_CHARS = 12_000;

const CLI_MISSING =
  "找不到 CLI，请设 OC_MEMOIR_HOME 或写 ~/.config/opencode/oc-memoir-home（指向 oc-memoir 包目录，里面有 bin/cli.js）";

function expandHome(p) {
  const s = String(p || "");
  if (!s) return "";
  const home = process.env.USERPROFILE || process.env.HOME || "";
  if (!home) return s;
  if (s === "~") return home;
  if (s.startsWith("~/") || s.startsWith("~\\")) return path.join(home, s.slice(2));
  return s;
}

function isFile(p) {
  if (!p) return false;
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

// 指针文件：<OPENCODE_CONFIG_DIR 或 ~/.config/opencode>/oc-memoir-home
// 内容一行 = oc-memoir 包目录的绝对路径（允许 ~ 开头，允许首尾空白与成对引号）。
// 读不到 / 为空 / 内容坏掉一律当"没有"，绝不抛异常——一个配置文件坏了不能让插件启动失败。
export function readHomePointer() {
  const home = process.env.USERPROFILE || process.env.HOME || "";
  if (!home) return "";
  const cfgDir = process.env.OPENCODE_CONFIG_DIR ? expandHome(process.env.OPENCODE_CONFIG_DIR) : path.join(home, ".config", "opencode");
  const file = path.join(cfgDir, "oc-memoir-home");
  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
  let s = String(raw || "").replace(/^\uFEFF/, "");
  const firstLine = s.split(/\r?\n/).map((x) => x.trim()).find((x) => x);
  if (!firstLine) return "";
  s = firstLine;
  if (s.length >= 2) {
    const a = s[0];
    const b = s[s.length - 1];
    if ((a === '"' && b === '"') || (a === "'" && b === "'") || (a === "`" && b === "`")) {
      s = s.slice(1, -1).trim();
    }
  }
  if (!s) return "";
  return expandHome(s);
}

// CLI 解析顺序（前四级是约定，后两级是开发和就地部署的兜底）：
//   1) options.cliPath
//   2) $OC_MEMOIR_HOME/bin/cli.js
//   3) ~/.config/opencode/oc-memoir-home 指针文件指向的包目录/bin/cli.js
//   4) ~/.config/opencode/oc-memoir/bin/cli.js
//   5) <插件包目录>/bin/cli.js
//   6) <插件包目录>/../oc-memoir/bin/cli.js
export function resolveCliPath({ cliPath, pkgDir } = {}) {
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const homeBase = process.env.OC_MEMOIR_HOME ? expandHome(process.env.OC_MEMOIR_HOME) : "";
  let pointer = "";
  try {
    pointer = readHomePointer();
  } catch {
    pointer = "";
  }
  const cands = [
    cliPath ? expandHome(String(cliPath)) : "",
    homeBase ? path.join(homeBase, "bin", "cli.js") : "",
    pointer ? path.join(pointer, "bin", "cli.js") : "",
    home ? path.join(home, ".config", "opencode", "oc-memoir", "bin", "cli.js") : "",
    pkgDir ? path.join(pkgDir, "bin", "cli.js") : "",
    pkgDir ? path.join(pkgDir, "..", "oc-memoir", "bin", "cli.js") : "",
  ];
  for (const c of cands) {
    if (c && isFile(c)) return path.resolve(c);
  }
  return "";
}

// /mem-why 的参数：去掉首尾空白与成对引号，原样当成一个 argv 元素传下去
export function parseQuery(promptText) {
  let s = String(promptText ?? "").trim();
  if (s.length >= 2) {
    const a = s[0];
    const b = s[s.length - 1];
    if ((a === '"' && b === '"') || (a === "'" && b === "'")) s = s.slice(1, -1).trim();
  }
  return s;
}

// 命令表：name → CLI 参数（函数形式便于取参数与给用法）
export const COMMANDS = [
  {
    name: "mem-doctor",
    description: "oc-memoir 体检：目录 / 规则 / 索引 / git（等价 `oc-memoir doctor`）",
    args: () => ["doctor"],
  },
  {
    name: "mem-audit",
    description: "oc-memoir 一致性检查：悬空 / 孤立 / 近似重复（等价 `oc-memoir audit`）",
    args: () => ["audit"],
  },
  {
    name: "mem-why",
    description: "逐词解释一次检索：/mem-why <问题>（等价 `oc-memoir why`）",
    args: (promptText) => {
      const q = parseQuery(promptText);
      return q ? ["why", q] : null;
    },
    usage: "用法：/mem-why <问题>",
  },
  {
    name: "mem-injected",
    description: "看本会话实际注入的索引条目与召回页（等价 oc-memoir injected）",
    args: (_promptText, sessionID) =>
      sessionID ? ["injected", "--session", sessionID] : ["injected"],
  },
  {
    name: "mem-consolidate",
    description: "只判断 consolidation 该不该跑（等价 `oc-memoir consolidate --if-due`）",
    args: () => ["consolidate", "--if-due"],
  },
  {
    name: "mem-backup",
    description: "备份记忆册（等价 `oc-memoir backup`）",
    args: () => ["backup"],
  },
];

export function truncate(text, max = MAX_OUTPUT_CHARS) {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n…（输出过长，已截断，共 ${s.length} 字符）`;
}

// 跑 CLI。永不抛：一切异常都折叠成 { ok, text }。
export function runCli(cliPath, args, { timeout = DEFAULT_TIMEOUT_MS, nodePath } = {}) {
  if (!cliPath) return { ok: false, code: null, text: CLI_MISSING };
  const execPath = nodePath || process.execPath;
  const argv = Array.isArray(args) ? args.map((a) => String(a)) : [];
  let res;
  try {
    res = spawnSync(execPath, [cliPath, ...argv], {
      encoding: "utf8",
      timeout: Math.max(1, Number(timeout) || DEFAULT_TIMEOUT_MS),
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, NO_COLOR: "1" },
    });
  } catch (e) {
    return { ok: false, code: null, text: `调用 CLI 失败：${(e && e.message) || e}` };
  }

  const err = res && res.error;
  if (err && (err.code === "ETIMEDOUT" || res.signal)) {
    const ms = Math.max(1, Number(timeout) || DEFAULT_TIMEOUT_MS);
    const label = ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`;
    return {
      ok: false,
      code: null,
      text: `CLI 超时（${label}）已终止：oc-memoir ${argv.join(" ")}`,
    };
  }
  if (err) {
    return { ok: false, code: null, text: `调用 CLI 失败：${err.message || err.code}` };
  }

  const out = String(res.stdout || "").trim();
  const errOut = String(res.stderr || "").trim();
  const merged = [out, errOut && (out ? `\n--- stderr ---\n${errOut}` : errOut)]
    .filter(Boolean)
    .join("");
  const code = typeof res.status === "number" ? res.status : null;
  const body = merged || "(无输出)";
  return {
    ok: code === 0,
    code,
    text: code === 0 ? truncate(body) : truncate(`${body}\n\n（退出码 ${code}）`),
  };
}

// 交付：优先 synthetic（只显示、不触发模型），失败回落 prompt。
export async function deliver(ctx, sessionID, text, log = () => {}) {
  const body = String(text ?? "").trim() || "(无输出)";
  const synth = ctx?.session?.synthetic;
  if (typeof synth === "function") {
    try {
      // resume:false → 只进 inbox 展示，不启动 agent
      await synth({ sessionID, text: body, description: "oc-memoir", resume: false });
      log("command delivery: synthetic");
      return "synthetic";
    } catch (e) {
      log(`command delivery: synthetic failed (${(e && e.message) || e}) → fallback`);
    }
  }
  try {
    await ctx.session.prompt({ sessionID, text: body });
    log("command delivery: fallback");
    return "fallback";
  } catch (e) {
    log(`command delivery: prompt failed (${(e && e.message) || e})`);
    return "none";
  }
}

export async function registerCommands(ctx, options = {}) {
  const { bookDir, log = () => {}, cliPath, timeout, pkgDir, verify = true } = options;
  const transform = ctx?.command?.transform;
  if (typeof transform !== "function") {
    log("command.transform 不可用 → 跳过斜杠命令注册");
    return { registered: [], skipped: true };
  }

  const resolved = resolveCliPath({ cliPath, pkgDir });
  log(`commands cli: ${resolved || "(not found — " + CLI_MISSING + ")"}`);

  // 宿主 2.x 的 transform 是惰性 Effect：await 它并不会同步跑回调，
  // 回调在宿主解析命令表时才被调用。所以「回调里 push 的名字」不能当作注册结果，
  // 注册结果要回查 ctx.command.list()。callbackCalls 用来在日志里区分这两种时序。
  const registered = [];
  let callbackCalls = 0;
  try {
    await transform((editor) => {
      callbackCalls += 1;
      log(`command.transform callback invoked (#${callbackCalls})`);
      for (const spec of COMMANDS) {
        editor.add({
          name: spec.name,
          description: spec.description,
          execute: async (input) => {
            const sessionID = input?.sessionID;
            const promptText = input?.prompt?.text ?? "";
            let args;
            try {
              args = spec.args(promptText, sessionID);
              // 斜杠命令必须指向插件当前记忆册：不传 --book 时 CLI 会回落到默认目录，查错或改错别的册。
              if (bookDir && Array.isArray(args) && spec.name !== "mem-injected" && !args.includes("--book")) {
                args = ["--book", bookDir, ...args];
              }
            } catch (e) {
              args = null;
              log(`command ${spec.name}: args failed (${(e && e.message) || e})`);
            }
            let text;
            if (!args) {
              text = spec.usage || "缺少参数";
            } else {
              const r = runCli(resolved, args, { timeout });
              text = `/${spec.name}\n${r.text}`;
            }
            log(`command ${spec.name} session=${sessionID || "-"} args=${args ? JSON.stringify(args) : "none"}`);
            if (!sessionID) return text;
            await deliver(ctx, sessionID, text, log);
            return text;
          },
        });
        if (!registered.includes(spec.name)) registered.push(spec.name);
      }
    });
  } catch (e) {
    log(`command-register-failed: ${(e && e.message) || e}`);
    return { registered: [], skipped: false, error: String((e && e.message) || e) };
  }

  // 回查宿主实际命令表（只读）。list 不可用、或回调尚未执行时，退回本地数组并如实标注。
  let verified = [];
  if (verify && typeof ctx?.command?.list === "function") {
    try {
      const res = await ctx.command.list();
      const arr = Array.isArray(res) ? res : Array.isArray(res?.data) ? res.data : [];
      const known = new Set(COMMANDS.map((s) => s.name));
      verified = arr.map((c) => c?.name).filter((n) => known.has(n));
    } catch (e) {
      log(`command list failed: ${(e && e.message) || e}`);
    }
  }

  const shown = verified.length ? verified : registered;
  const suffix = bookDir ? ` (book=${bookDir})` : "";
  if (verified.length) {
    log(`commands live (host list): ${verified.join(", ")} n=${verified.length}${suffix}`);
  } else {
    const why = callbackCalls === 0 ? " (transform 回调未同步执行，未能回查)" : " (未能回查宿主机命令表)";
    log(`commands registered: ${shown.join(", ") || "(none)"}${why}${suffix}`);
  }
  return { registered: shown, scheduled: registered, verified, callbackCalls, cliPath: resolved, skipped: false };
}
