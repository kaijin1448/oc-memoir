// test/commands.mjs — 斜杠命令层（/mem-*）
// 覆盖：参数数组（含空格/引号）、CLI 三级回落、CLI 缺失文案、超时、注册与交付选择。
// 运行：node test/commands.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMMANDS,
  parseQuery,
  resolveCliPath,
  runCli,
  registerCommands,
  deliver,
} from "../lib/commands.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-cmd-"));

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

function mkCli(dir, body) {
  const p = path.join(dir, "cli.js");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body, "utf8");
  return p;
}

// ---------- 1) 参数数组：带空格 / 引号的查询词原样落到 argv ----------
const echoDir = path.join(TMP, "echo");
const echoCli = mkCli(
  echoDir,
  'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n',
);

const why = COMMANDS.find((c) => c.name === "mem-why");
const q1 = parseQuery('  "缓存 预热 程序"  ');
check("parseQuery 剥成对引号", q1 === "缓存 预热 程序", q1);

const whyArgs = why.args('"缓存 预热 程序"');
check("mem-why 参数是两元素数组", JSON.stringify(whyArgs) === JSON.stringify(["why", "缓存 预热 程序"]), JSON.stringify(whyArgs));

const r1 = runCli(echoCli, whyArgs, { timeout: 20000 });
check("带空格参数原样抵达 CLI（无 shell 拆分）", r1.ok && r1.text === '["why","缓存 预热 程序"]', r1.text);

const tricky = 'he said "hi" & rm -rf /';
const r2 = runCli(echoCli, ["why", tricky], { timeout: 20000 });
check(
  "含引号/&/空格的查询词原样传递",
  r2.ok && JSON.parse(r2.text)[1] === tricky,
  r2.text,
);

check("mem-why 空参数 → null（走用法提示）", why.args("   ") === null);
check(
  "mem-doctor 参数",
  JSON.stringify(COMMANDS.find((c) => c.name === "mem-doctor").args("")) === '["doctor"]',
);
check(
  "mem-consolidate 只判定",
  JSON.stringify(COMMANDS.find((c) => c.name === "mem-consolidate").args("")) ===
    '["consolidate","--if-due"]',
);
check("命令共 6 个", COMMANDS.length === 6, String(COMMANDS.length));
check(
  "mem-injected 带 sessionID → 加 --session",
  JSON.stringify(COMMANDS.find((c) => c.name === "mem-injected").args("", "ses_1")) ===
    '["injected","--session","ses_1"]',
  JSON.stringify(COMMANDS.find((c) => c.name === "mem-injected").args("", "ses_1")),
);
check(
  "mem-injected 无 sessionID → 只给子命令",
  JSON.stringify(COMMANDS.find((c) => c.name === "mem-injected").args("", "")) === '["injected"]',
);

// ---------- 2) CLI 路径解析三级回落 ----------
const homeA = path.join(TMP, "home-a");
const level2 = mkCli(path.join(homeA, "bin"), "0;\n");
const homeB = path.join(TMP, "user-b");
const level3 = mkCli(path.join(homeB, ".config", "opencode", "oc-memoir", "bin"), "0;\n");

const savedHome = process.env.OC_MEMOIR_HOME;
const savedUser = process.env.USERPROFILE;

process.env.OC_MEMOIR_HOME = "";
const l1 = resolveCliPath({ cliPath: echoCli });
check("解析 1: options.cliPath 优先", path.resolve(l1) === path.resolve(echoCli), l1);

process.env.OC_MEMOIR_HOME = homeA;
process.env.USERPROFILE = "";
const l2 = resolveCliPath({});
check("解析 2: OC_MEMOIR_HOME/bin/cli.js", path.resolve(l2) === path.resolve(level2), l2);

process.env.OC_MEMOIR_HOME = "";
process.env.USERPROFILE = homeB;
const l3 = resolveCliPath({});
check("解析 3: ~/.config/opencode/oc-memoir/bin/cli.js", path.resolve(l3) === path.resolve(level3), l3);

process.env.OC_MEMOIR_HOME = "";
process.env.USERPROFILE = path.join(TMP, "user-none");
const l4 = resolveCliPath({ pkgDir: path.join(TMP, "nowhere") });
check("都找不到时返回空串", l4 === "", l4);

process.env.OC_MEMOIR_HOME = savedHome ?? "";
process.env.USERPROFILE = savedUser ?? "";

// ---------- 3) CLI 缺失文案 ----------
const missing = runCli("", ["doctor"]);
check(
  "CLI 缺失 → 明确提示设 OC_MEMOIR_HOME，且不抛",
  !missing.ok && /找不到 CLI/.test(missing.text) && /OC_MEMOIR_HOME/.test(missing.text),
  missing.text,
);

// ---------- 4) 超时处理 ----------
const slowDir = path.join(TMP, "slow");
const slowCli = mkCli(slowDir, "setTimeout(() => {}, 30000);\n");
const t0 = Date.now();
const slow = runCli(slowCli, ["doctor"], { timeout: 400 });
const elapsed = Date.now() - t0;
check("超时被终止且不抛", !slow.ok && /超时/.test(slow.text), slow.text);
check("超时在设定时间附近返回（<10s）", elapsed < 10000, `${elapsed}ms`);

// ---------- 5) 非零退出带退出码 ----------
const failDir = path.join(TMP, "fail");
const failCli = mkCli(failDir, 'process.stderr.write("boom"); process.exit(3);\n');
const failed = runCli(failCli, ["audit"], { timeout: 20000 });
check(
  "非零退出保留 stderr 与退出码",
  !failed.ok && failed.code === 3 && /boom/.test(failed.text) && /退出码 3/.test(failed.text),
  failed.text,
);

// ---------- 6) 注册：5 个都上去，execute 能拿到 CLI 输出 ----------
const { initBook: initTestBook } = await import("../lib/init.js");
initTestBook(path.join(TMP, "book")); // scaffoldSection6Book
const realCli = path.join(HERE, "..", "bin", "cli.js");
const added = [];
const ctx = {
  command: {
    transform: async (fn) => {
      fn({ add: (def) => added.push(def) });
    },
  },
};
const logs = [];
const reg = await registerCommands(ctx, {
  bookDir: path.join(TMP, "book"),
  log: (m) => logs.push(m),
  cliPath: realCli,
  timeout: 30000,
});
check("注册 6 个命令", reg.registered.length === 6 && added.length === 6, reg.registered.join(","));
check(
  "回调被执行并留痕",
  logs.some((l) => /command\.transform callback invoked/.test(l)),
  logs.join(" | "),
);

const doctor = added.find((d) => d.name === "mem-doctor");
const out = await doctor.execute({ sessionID: "ses_test", prompt: { text: "" } });
check("mem-doctor 真跑并返回正文", typeof out === "string" && out.length > 0, String(out).slice(0, 80));

// 回归：registerCommands 必须把 bookDir 作为 --book 传给 CLI，不能回落到用户默认册
const echoArgvCli = path.join(TMP, "echo-argv.mjs");
fs.writeFileSync(echoArgvCli, "console.log(JSON.stringify(process.argv.slice(2)));\n", "utf8");
const argvAdded = [];
await registerCommands(
  { command: { transform: async (fn) => fn({ add: (d) => argvAdded.push(d) }) } },
  { bookDir: path.join(TMP, "指定记忆册"), log: () => {}, cliPath: echoArgvCli, timeout: 10000, verify: false },
);
const bodyOf = (s) => String(s).slice(String(s).indexOf("\n") + 1);
const argvDoctor = JSON.parse(bodyOf(await argvAdded.find((d) => d.name === "mem-doctor").execute({ prompt: { text: "" } })));
const argvWhy = JSON.parse(bodyOf(await argvAdded.find((d) => d.name === "mem-why").execute({ prompt: { text: "测试词" } })));
check("斜杠命令透传 --book 到 CLI",
  argvDoctor.includes("--book") && argvDoctor.includes(path.join(TMP, "指定记忆册")) &&
  argvWhy.includes("--book") && argvWhy.includes("测试词"),
  JSON.stringify({ argvDoctor, argvWhy }));


// ---------- 6b) 宿主惰性执行回调：await transform 不跑回调 → 必须回查 command.list ----------
const deferredAdded = [];
const fnRef = [];
const ctxDeferred = {
  command: {
    transform: async (fn) => {
      fnRef.push(fn); // 模拟 2.x：调用被登记，不在 await 期间执行
    },
    list: async () => ({
      location: { directory: TMP },
      data: COMMANDS.map((c) => ({ name: c.name, description: c.description })),
    }),
  },
};
const logsD = [];
const regD = await registerCommands(ctxDeferred, {
  bookDir: TMP,
  log: (m) => logsD.push(m),
  cliPath: realCli,
  timeout: 30000,
});
check(
  "惰性回调：本地数组空但回查到 5 条",
  regD.verified.length === 6 && regD.scheduled.length === 0,
  `verified=${regD.verified.length} scheduled=${regD.scheduled.length}`,
);
check(
  "惰性回调：日志给出 host list 终态（不再是空名单）",
  logsD.some((l) => /commands live \(host list\): .*mem-doctor/.test(l)),
  logsD.join(" | "),
);
fnRef[0]({ add: (d) => deferredAdded.push(d) });
check("惰性回调补跑后 add 6 次", deferredAdded.length === 6, String(deferredAdded.length));

// list 不可用 → 退回本地数组，日志如实标注「未能回查」
const logsN = [];
const regN = await registerCommands(
  { command: { transform: async (fn) => fn({ add: () => {} }) } },
  { bookDir: TMP, log: (m) => logsN.push(m) },
);
check(
  "无 list 时退回本地数组并标注未能回查",
  regN.registered.length === 6 && logsN.some((l) => /未能回查宿主机命令表/.test(l)),
  logsN.join(" | "),
);

// 交付：synthetic 可用 → 选 synthetic，且不带 resume（不触发模型）
const sent = [];
const ctxSyn = {
  session: {
    synthetic: async (p) => {
      sent.push({ kind: "synthetic", p });
    },
    prompt: async () => {
      sent.push({ kind: "prompt" });
    },
  },
};
const mode1 = await deliver(ctxSyn, "ses_test", "hello", () => {});
check(
  "交付选 synthetic 且 resume:false",
  mode1 === "synthetic" && sent[0].p.resume === false && sent[0].p.text === "hello",
  JSON.stringify(sent[0]),
);

// synthetic 抛错 → 回落 prompt 并记日志
const sent2 = [];
const logs2 = [];
const ctxFallback = {
  session: {
    synthetic: async () => {
      throw new Error("nope");
    },
    prompt: async () => {
      sent2.push("prompt");
    },
  },
};
const mode2 = await deliver(ctxFallback, "ses_test", "hi", (m) => logs2.push(m));
check(
  "synthetic 不可用 → 回落 prompt 并记 command delivery: fallback",
  mode2 === "fallback" &&
    sent2.length === 1 &&
    logs2.some((l) => /command delivery: fallback/.test(l)),
  logs2.join(" | "),
);

// ---------- 收尾 ----------
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}

const failedCount = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failedCount}/${results.length} passed`);
if (failedCount) process.exit(1);
