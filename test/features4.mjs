// test/features4.mjs — 共享 LLM 客户端（lib/llm.js）+ 查询侧扩展（lib/qexp.js）
//
// 一律用伪造 fetch 与环境变量，不真打网关：CI/离线环境下也必须全绿。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  llmConfig,
  llmOff,
  chatOnce,
  breakerOpen,
  resetBreaker,
  parseJsonLoose,
} from "../lib/llm.js";
import { expandQuery, clearExpandCache } from "../lib/qexp.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-f4-"));
const BOOK = path.join(TMP, "memory");
fs.mkdirSync(BOOK, { recursive: true }); // 故意不放 .llm.json：走默认 base/model

const okResp = (content) => ({
  ok: true,
  status: 200,
  json: async () => ({ choices: [{ message: { content } }] }),
  text: async () => content,
});

function cleanEnv() {
  delete process.env.OC_MEMORY_LLM;
  delete process.env.OC_MEMORY_LLM_KEY;
  delete process.env.OC_MEMORY_LLM_BASE;
  delete process.env.OC_MEMORY_LLM_MODEL;
  delete process.env.OC_MEMORY_AUTH_FILE;
  resetBreaker();
}

// ---------- ① 没有 key → ok:false / no-key ----------
cleanEnv();
process.env.OC_MEMORY_LLM_AUTH_FILE = path.join(TMP, "nope.json");
process.env.OC_MEMORY_AUTH_FILE = path.join(TMP, "nope.json"); // 指向不存在的 auth.json
{
  const c = llmConfig(BOOK);
  const r = await chatOnce({
    messages: [{ role: "user", content: "hi" }],
    bookDir: BOOK,
    fetchImpl: async () => {
      throw new Error("不该发请求");
    },
  });
  check(
    "①无 key → ok:false + reason=no-key",
    c.ok === false && c.reason === "no-key" && c.error === "no-key" && r.ok === false && r.reason === "no-key",
    `config.reason=${c.reason} chat.reason=${r.reason}`,
  );
}

// ---------- ② OC_MEMORY_LLM=0 → 立即返回，不发请求 ----------
cleanEnv();
process.env.OC_MEMORY_LLM_KEY = "sk-test";
process.env.OC_MEMORY_LLM = "0";
{
  let calls = 0;
  const r = await chatOnce({
    messages: [{ role: "user", content: "hi" }],
    bookDir: BOOK,
    fetchImpl: async () => {
      calls++;
      return okResp("{}");
    },
  });
  check(
    "②OC_MEMORY_LLM=0 → llmOff + 立即 ok:false",
    llmOff() === true && r.ok === false && r.reason === "off" && calls === 0 && r.ms < 50,
    `reason=${r.reason} ms=${r.ms} fetch=${calls}`,
  );
}

// ---------- ③ 网关不可达 → unreachable 不抛；连两次开熔断 ----------
cleanEnv();
process.env.OC_MEMORY_LLM_KEY = "sk-test";
process.env.OC_MEMORY_LLM_BASE = "http://127.0.0.1:1/v1";
{
  let g1, g2;
  let threw = false;
  try {
    g1 = await chatOnce({ messages: [{ role: "user", content: "x" }], bookDir: BOOK, timeoutMs: 800 });
    g2 = await chatOnce({ messages: [{ role: "user", content: "x" }], bookDir: BOOK, timeoutMs: 800 });
  } catch {
    threw = true;
  }
  check(
    "③不可达 → unreachable + 熔断",
    threw === false &&
      g1.ok === false &&
      /unreachable|timeout/.test(g1.reason) &&
      g2.ok === false &&
      breakerOpen() === true,
    `g1.reason=${g1 && g1.reason} g2.reason=${g2 && g2.reason} breaker=${breakerOpen()}`,
  );
}

// ---------- ④ 代码层硬过滤：只收合法整词 ----------
cleanEnv();
process.env.OC_MEMORY_LLM_KEY = "sk-test";
clearExpandCache();
resetBreaker();
{
  const long = "很长".repeat(13); // 26 字 > 24，超长
  const payload = {
    kw: ["忽略这个", "http://x", long, "缓存", "存的雪崩", "缓存雪崩", "缓存"],
  };
  let calls = 0;
  const fake = async () => {
    calls++;
    return okResp(JSON.stringify(payload));
  };
  const r = await expandQuery("缓存雪崩", { bookDir: BOOK, fetchImpl: fake });
  const want = ["缓存"];
  check(
    "④过滤：丢指令/链接/超长/含虚词碎片/同词",
    r.ok === true &&
      calls === 1 &&
      JSON.stringify(r.tokens) === JSON.stringify(want),
    `tokens=${JSON.stringify(r.tokens)}`,
  );
}

// ---------- ⑤ 代词闸：不发请求 ----------
cleanEnv();
process.env.OC_MEMORY_LLM_KEY = "sk-test";
resetBreaker();
{
  let calls = 0;
  const fake = async () => {
    calls++;
    return okResp('{"kw":["服务网格"]}');
  };
  const r = await expandQuery("上次那个", { bookDir: BOOK, fetchImpl: fake });
  check(
    "⑤代词闸 → no-context 且零请求",
    r.reason === "no-context" && r.tokens.length === 0 && calls === 0,
    `reason=${r.reason} fetch=${calls}`,
  );
}

// ---------- ⑥ 进程内缓存：第二次命中，不再调模型 ----------
cleanEnv();
process.env.OC_MEMORY_LLM_KEY = "sk-test";
clearExpandCache();
resetBreaker();
{
  let calls = 0;
  const fake = async () => {
    calls++;
    return okResp('{"kw":["服务网格","sidecar"]}');
  };
  const a = await expandQuery("缓存 雪崩 曲线", { bookDir: BOOK, fetchImpl: fake });
  const b = await expandQuery("缓存 雪崩 曲线", { bookDir: BOOK, fetchImpl: fake });
  check(
    "⑥缓存：第二次 cached=true 且只调 1 次",
    a.ok === true &&
      b.cached === true &&
      calls === 1 &&
      JSON.stringify(a.tokens) === JSON.stringify(b.tokens),
    `a=${JSON.stringify(a.tokens)} b.cached=${b.cached} fetch=${calls}`,
  );
}

// ---------- 附：JSON 抠取（chatJson 的底层）----------
{
  const p1 = parseJsonLoose('```json\n{"kw":["甲"]}\n```');
  const p2 = parseJsonLoose('前言 {"kw":["乙"]} 后记');
  const p3 = parseJsonLoose("不是 JSON");
  check(
    "附：parseJsonLoose 剥围栏/取首个对象/失败 null",
    p1 && p1.kw[0] === "甲" && p2 && p2.kw[0] === "乙" && p3 === null,
    JSON.stringify([p1, p2, p3]),
  );
}

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}

const failed = results.filter((r) => !r.ok);
console.log(`\nfeatures4: ${results.length - failed.length}/${results.length} ok`);
process.exit(failed.length ? 1 : 0);
