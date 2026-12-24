// test/inject.mjs — 注入可观测（inject 日志 → oc-memoir injected）
// 覆盖：三键（协议 / 索引 / 召回）各写一条 inject 行；CLI 按会话读回；
//       索引与召回的 items 带真实 rel；无记录时不撒谎（「没有注入记录」exit 1）。
// 运行：node test/inject.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { scaffold } from "../lib/store.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.join(HERE, "..");
const CLI = path.join(PKG, "bin", "cli.js");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-inject-"));
const BOOK = path.join(TMP, "memory");
scaffold(BOOK);
fs.writeFileSync(
  path.join(BOOK, "recall-rules.json"),
  JSON.stringify({ enabled: true, maxEntries: 2, maxChars: 600, rules: [] }, null, 2),
  "utf8",
);
const REL = "30-decisions/20261212-01-inject-test.md";
fs.writeFileSync(
  path.join(BOOK, "30-decisions", "20261212-01-inject-test.md"),
  "# 选 Markdown 而不是 SQLite 做记忆体\n\n- 理由：可读可 git，零依赖。\n",
  "utf8",
);

const LOG = path.join(TMP, "plugin.log");
process.env.OC_SHARED_SKILLS = "0";
process.env.OC_SHARED_AGENTS = "0";
process.env.OC_MEMORY_BOOK = BOOK;
process.env.OC_MEMORY_LOG = LOG;
delete process.env.OC_MEMORY_RECALL;
delete process.env.OC_MEMORY_AUTO_INIT;

const { default: plugin } = await import(pathToFileURL(path.join(PKG, "index.js")).href);

const state = { puts: [], handler: null };
const ctx = {
  location: { directory: TMP },
  options: {},
  session: {
    hook(name, cb) {
      if (name === "prompt") state.handler = cb;
    },
    instructions: { entry: { async put(i) { state.puts.push(i); } } },
  },
  tool: { transform(cb) { cb({ add() {} }); } },
};
await plugin.setup(ctx);
const handler = state.handler;

async function fire(sessionID, text) {
  await handler({ sessionID, prompt: { text } });
}

// 1) 第一次发言：命中决策标题 → 协议 + 索引 + 召回各一条
await fire("test_session_inject_1", "选 Markdown 而不是 SQLite 做记忆体，这事后来怎么定的？");
// 2) 第二次发言：同一段召回内容 → 去重（items=- 的召回行）
await fire("test_session_inject_1", "选 Markdown 而不是 SQLite 做记忆体，再说一次");

const raw = fs.readFileSync(LOG, "utf8");
const injectLines = raw.split(/\r?\n/).filter((l) => /\] inject session=/.test(l));
check("注入全部落成 inject 日志行（协议 1 + 索引 1 + 召回 2）", injectLines.length === 4, `n=${injectLines.length}`);
check(
  "三个键都出现（memory-protocol / oc-memoir-index / oc-memoir）",
  ["memory-protocol", "oc-memoir-index", "oc-memoir"].every((k) => raw.includes(`key=${k} `)),
  injectLines.map((l) => (l.match(/key=(\S+)/) || [])[1]).join(","),
);
check(
  "日志格式含 key / chars / items",
  injectLines.every((l) => /key=\S+ chars=\d+ items=\S+/.test(l)),
  injectLines[0] || "-",
);

// 3) CLI 读回（JSON）
const r = spawnSync(process.execPath, [CLI, "injected", "--session", "test_session_inject_1", "--json", "--log", LOG], {
  encoding: "utf8",
});
let rows = null;
try {
  rows = JSON.parse(r.stdout);
} catch {
  rows = null;
}
check("injected --json 可解析且退出码 0", r.status === 0 && !!rows, `status=${r.status} ${String(r.stdout).slice(0, 120)}`);
check("protocol 记录 1 条", Array.isArray(rows?.protocol) && rows.protocol.length === 1, JSON.stringify(rows?.protocol));
check(
  "index[0].items 带决策页 rel",
  !!rows?.index?.[0]?.items?.length && rows.index[0].items.some((x) => x.includes("30-decisions/")),
  JSON.stringify(rows?.index),
);
check(
  "recall[0].items 带同一页 rel",
  !!rows?.recall?.[0]?.items?.length && rows.recall[0].items.some((x) => x.includes("30-decisions/")),
  JSON.stringify(rows?.recall),
);
check("file / session 字段回填", rows?.file === LOG && rows?.session === "test_session_inject_1", `${rows?.file} / ${rows?.session}`);

// 4) 未给会话 → 取日志最后一条的会话
const rAuto = spawnSync(process.execPath, [CLI, "injected", "--json", "--log", LOG], { encoding: "utf8" });
let auto = null;
try {
  auto = JSON.parse(rAuto.stdout);
} catch {
  auto = null;
}
check("未给会话时取最后一条记录的会话", rAuto.status === 0 && auto?.session === "test_session_inject_1", auto?.session || "-");

// 5) 查不存在的会话 → 明确说没有，exit 1
const rNone = spawnSync(process.execPath, [CLI, "injected", "--session", "ses_nope", "--log", LOG], {
  encoding: "utf8",
});
check(
  "不存在的会话 → 「没有注入记录」且 exit 1",
  rNone.status === 1 && /没有注入记录/.test(rNone.stdout),
  `status=${rNone.status} ${String(rNone.stdout).split("\n").slice(-1)[0]}`,
);

// 6) 日志文件不存在 → 同样 exit 1
const rMissing = spawnSync(
  process.execPath,
  [CLI, "injected", "--log", path.join(TMP, "no-such", "x.log")],
  { encoding: "utf8" },
);
check(
  "日志文件不存在 → 「没有注入记录」且 exit 1",
  rMissing.status === 1 && /没有注入记录/.test(rMissing.stdout),
  `status=${rMissing.status}`,
);

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}

const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
