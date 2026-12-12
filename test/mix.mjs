// test/mix.mjs — A（qexp 查询扩展）+ B（enrich 富化）接进检索链
//
// 不真打网关：伪造全局 fetch 计数 + 临时 book + 手写假 sidecar。
// 覆盖：
//   ① 权重单调：raw 1 > syn 0.3 == qexp 0.3 > py 0.25 > enrich 0.2
//   ② 富化-only 命中：coverage 0、snippetSource="enrich"、snippet 非空、绝不 direct
//   ③ 关断不新增字段：OC_MEMORY_QEXP=0 OC_MEMORY_ENRICH=0 → meta 无 expanded.qexp / enrich
//   ④ direct 不跑扩展：开关全开时 hits 与同步 searchBook 一致，qexp.used=false，零请求

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { searchBook, searchBookAsync } from "../lib/search.js";
import { weightOf } from "../lib/sqlite-index.js";
import { scaffold } from "../lib/store.js";
import { tokenize } from "../lib/tokenize.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-mix-"));
const BOOK = path.join(TMP, "memory");
const SIDECAR = path.join(TMP, "sidecar.json");
scaffold(BOOK);

// 任何意外的网络调用都要能被抓到：指向必然连不上的地址 + 计数
process.env.OC_MEMORY_LLM_BASE = "http://127.0.0.1:9/v1";
process.env.OC_MEMORY_LLM_KEY = "test-key";
process.env.OC_MEMORY_LLM_MODEL = "fake-model";
process.env.OC_MEMORY_ENRICH_FILE = SIDECAR;

let fetchCalls = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async () => {
  fetchCalls += 1;
  throw new Error("mix: 不该发请求");
};

const W = (rel, text) => {
  const p = path.join(BOOK, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, "utf8");
  return p;
};

// direct 页：查询词含量足够，pass1 就判 direct
W(
  "20-projects/quantum.md",
  [
    "---",
    "tier: project",
    "---",
    "",
    "# 一致性哈希扩容实验",
    "",
    "一致性哈希 在负载均衡上做了两轮对照：一致性哈希 的虚拟节点数与一致性哈希 的副本数都要扫。",
    "结论：一致性哈希 目前只在测试环境跑通，线上扩容仍用人工。",
    "",
  ].join("\n"),
);

// 富化-only 页：正文完全不含「熔断降级」，只有 sidecar 的 ktok 命中
W(
  "20-projects/enrich-only.md",
  [
    "---",
    "tier: project",
    "---",
    "",
    "# 限流器压测记录",
    "",
    "本轮只压测令牌桶的限流梯度与预热时长，记录三个节点的失败率。",
    "压测在预发环境完成，压力按每段 5 并发递增，持续 2 小时后自然冷却。",
    "后续再补超时参数与队列长度对照，本页不涉及其他模块细节。",
    "",
  ].join("\n"),
);

// 手写假 sidecar：只给 enrich-only 页一条富化记录（key 缺省 → 用 rel 当 key）
const ENRICH_REL = "20-projects/enrich-only.md";
const ENRICH_Q = "熔断降级";
fs.writeFileSync(
  SIDECAR,
  JSON.stringify(
    {
      ver: 1,
      bookDir: BOOK,
      model: "fake",
      pages: {
        [ENRICH_REL]: {
          m: 1,
          s: 1,
          ktok: [...tokenize(ENRICH_Q), "熔断", "降级"],
          sum: "限流器压测记录：三个节点的失败率与预热时长记录。",
        },
      },
    },
    null,
    2,
  ),
  "utf8",
);

function setSwitches(qexp, enrich) {
  if (qexp === null) delete process.env.OC_MEMORY_QEXP;
  else process.env.OC_MEMORY_QEXP = String(qexp);
  if (enrich === null) delete process.env.OC_MEMORY_ENRICH;
  else process.env.OC_MEMORY_ENRICH = String(enrich);
}

// ---------- ① 权重单调 ----------
{
  const wRaw = weightOf("t", { rawSet: new Set(["t"]) });
  const wSyn = weightOf("t", { synTokens: new Set(["t"]) });
  const wQexp = weightOf("t", { qexpTokens: new Set(["t"]) });
  const wPy = weightOf("t", { weakTokens: new Set(["t"]) });
  const wEnrich = weightOf("t", { enrichTokens: new Set(["t"]) });
  // 同一 token 同时出现在多个集合里时，强证据先赢（顺序 raw→qexp→py→syn→enrich）
  const wRawVsEnrich = weightOf("t", { rawSet: new Set(["t"]), enrichTokens: new Set(["t"]) });
  const wQexpVsSyn = weightOf("t", { qexpTokens: new Set(["t"]), synTokens: new Set(["t"]) });
  const wQexpVsPy = weightOf("t", { qexpTokens: new Set(["t"]), weakTokens: new Set(["t"]) });
  check(
    "①权重单调 raw 1 > syn 0.3 == qexp 0.3 > py 0.25 > enrich 0.2",
    wRaw === 1 &&
      wSyn === 0.3 &&
      wQexp === 0.3 &&
      wPy === 0.25 &&
      wEnrich === 0.2 &&
      wRaw > wQexp &&
      wQexp === wSyn &&
      wSyn > wPy &&
      wPy > wEnrich,
    JSON.stringify({ wRaw, wSyn, wQexp, wPy, wEnrich }),
  );
  check(
    "①同 token 多身份时强证据优先（raw>enrich、qexp>syn、qexp>py）",
    wRawVsEnrich === 1 && wQexpVsSyn === 0.3 && wQexpVsPy === 0.3,
    JSON.stringify({ wRawVsEnrich, wQexpVsSyn, wQexpVsPy }),
  );
}

// ---------- ② 富化-only 命中 ----------
{
  setSwitches(0, 1); // qexp 关（不打网），enrich 开
  fetchCalls = 0;
  const r = await searchBookAsync(BOOK, ENRICH_Q);
  const h = r.hits.find((x) => x.file === ENRICH_REL);
  check(
    "②富化-only 页被捞回（正文无该词，line=0，snippetSource=enrich）",
    !!h && h.line === 0 && h.snippetSource === "enrich",
    h ? JSON.stringify({ line: h.line, src: h.snippetSource, via: h.via }) : "未命中",
  );
  check(
    "②富化-only：coverage 0、snippet 非空、matchedRaw 为空",
    !!h &&
      h.coverage === 0 &&
      typeof h.snippet === "string" &&
      h.snippet.length > 0 &&
      Array.isArray(h.matchedRaw) &&
      h.matchedRaw.length === 0,
    h ? JSON.stringify({ cov: h.coverage, snip: h.snippet.slice(0, 24), raw: h.matchedRaw }) : "未命中",
  );
  check(
    "②富化绝不造出 direct（回执仍为 none/related）",
    r.meta.confidence !== "direct" && (r.meta.confidence === "none" || r.meta.confidence === "related"),
    `confidence=${r.meta.confidence}`,
  );
  check(
    "②meta.expanded.enrich 记录 used/matched",
    !!r.meta.expanded.enrich && r.meta.expanded.enrich.used === true && r.meta.expanded.enrich.matched > 0,
    JSON.stringify(r.meta.expanded.enrich),
  );
  check("②qexp 关断时不出现 expanded.qexp", r.meta.expanded.qexp === undefined, "");
  check("②全程零请求", fetchCalls === 0, `fetchCalls=${fetchCalls}`);
}

// ---------- ③ 关断不新增字段 ----------
{
  setSwitches(0, 0);
  fetchCalls = 0;
  const r = await searchBookAsync(BOOK, ENRICH_Q);
  check(
    "③两开关都关 → meta 无 expanded.qexp / expanded.enrich（I7）",
    !("qexp" in r.meta.expanded) && !("enrich" in r.meta.expanded),
    JSON.stringify(Object.keys(r.meta.expanded)),
  );
  check("③关断时富化页不出现", !r.hits.some((x) => x.file === ENRICH_REL), `hits=${r.hits.length}`);
  check("③全程零请求", fetchCalls === 0, `fetchCalls=${fetchCalls}`);
}

// ---------- ④ direct 不跑扩展 ----------
{
  setSwitches(1, 1); // 开关都开着，direct 必须一次请求都不发
  fetchCalls = 0;
  const sync = searchBook(BOOK, "一致性哈希");
  const async_ = await searchBookAsync(BOOK, "一致性哈希");
  const pick = (list) => list.map((h) => ({ file: h.file, line: h.line, snippet: h.snippet, bm25: h.bm25, score: h.score }));
  check("④前置：同步检索判 direct", sync.meta.confidence === "direct", `confidence=${sync.meta.confidence}`);
  check(
    "④direct 时 hits 与同步 searchBook 完全一致（同名同序）",
    JSON.stringify(pick(sync.hits)) === JSON.stringify(pick(async_.hits)),
    `sync=${sync.hits.length} async=${async_.hits.length}`,
  );
  check(
    "④direct 时 qexp.used=false、enrich.used=false、零请求（未读 sidecar / 未调 LLM）",
    async_.meta.expanded.qexp &&
      async_.meta.expanded.qexp.used === false &&
      async_.meta.expanded.enrich &&
      async_.meta.expanded.enrich.used === false &&
      async_.meta.expanded.qexp.tokens.length === 0 &&
      fetchCalls === 0,
    JSON.stringify({ qexp: async_.meta.expanded.qexp, enrich: async_.meta.expanded.enrich, fetchCalls }),
  );
  check(
    "④direct 时回执仍 direct（不被扩展改写）",
    async_.meta.confidence === "direct" && async_.meta.coverage === sync.meta.coverage,
    `confidence=${async_.meta.confidence} cov=${async_.meta.coverage}`,
  );
}

globalThis.fetch = realFetch;
delete process.env.OC_MEMORY_QEXP;
delete process.env.OC_MEMORY_ENRICH;
delete process.env.OC_MEMORY_ENRICH_FILE;
delete process.env.OC_MEMORY_LLM_BASE;
delete process.env.OC_MEMORY_LLM_KEY;
delete process.env.OC_MEMORY_LLM_MODEL;

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}

const failed = results.filter((r) => !r.ok);
console.log(`\nmix: ${results.length - failed.length}/${results.length} ok`);
process.exit(failed.length ? 1 : 0);
