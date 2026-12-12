// test/qexp-fix.mjs — 片2（A+B+C+D 修复）的确定性回归测试
//
// 离线：全局 fetch 被替换成桩，按「用户查询」返回预设 {"kw":[...]}，零网络、零真网关。
// 每个场景一套临时 book（%TEMP% 下），互不干扰；跑完连同索引缓存一起删掉。
//
// 覆盖 8 条（对应片2 修的四件事）：
//   A1  扩词整词 → tokenize 落到索引真实 bigram，df>0 才进 qexpSet（灰度发布 → 灰度/度发/发布）
//   A2  扩词在索引里不存在（服务网格）→ df=0 全被挡，qexp.tokens 空
//   B   QEXP_QUOTA 配额：450 页抢走 MAX_CANDIDATES，rawHits=0 的目标页仍被救回（sqlite + JSON 回退双路）
//   C1  tierPrior 只改 display 顺序：note 长页 bm25 更高，project 短页排前
//   C2  同查询回执（confidence/coverage/reason…）与同步 searchBook 完全一致（tier 不回写回执）
//   D   qexpTierGate：只命中扩词的 40-daily 页被闸掉
//   E   OC_MEMORY_QEXP=0 + OC_MEMORY_ENRICH=0 → meta.expanded 无 qexp / enrich 键
//   F   语料外 none 守门：扩词造不出 direct

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 环境必须在 import lib/ 之前钉死：MAX_CANDIDATES / QEXP_QUOTA 是模块级常量
process.env.OC_MEMORY_QEXP = "1";
process.env.OC_MEMORY_ENRICH = "0"; // 富化不在本片范围，关掉避免 sidecar 噪声
process.env.OC_MEMORY_PY = "0"; // 同音容错与片2无关，关掉保证语料完全确定
process.env.OC_MEMORY_CANDIDATES = "20"; // 截断门槛压低：B 用 450 页即可触发配额分支，不必造 400+
process.env.OC_MEMORY_LLM_BASE = "http://127.0.0.1:9/v1"; // 桩兜底：真发出去也连不上
process.env.OC_MEMORY_LLM_MODEL = "fake-model";
process.env.OC_MEMORY_LLM_KEY = "test-key";
process.env.OC_MEMORY_AUTH_FILE = path.join(os.tmpdir(), "ocmr-qexp-fix-no-auth.json");

const libUrl = (rel) => pathToFileURL(path.join(ROOT, "lib", rel)).href;
const { searchBook, searchBookAsync } = await import(libUrl("search.js"));
const { clearExpandCache } = await import(libUrl("qexp.js"));
const { scaffold } = await import(libUrl("store.js"));
const { dbPath } = await import(libUrl("sqlite-index.js"));
const { cachePath } = await import(libUrl("index.js"));

// ---------------------------------------------------------------- 离线桩
const STUB = new Map(); // 查询原文 → kw 数组
let fetchCalls = 0;
globalThis.fetch = async (_url, init) => {
  fetchCalls += 1;
  let q = "";
  try {
    const body = JSON.parse(String((init && init.body) || "{}"));
    const user = Array.isArray(body.messages) ? body.messages.find((m) => m && m.role === "user") : null;
    q = String((user && user.content) || "").replace(/^查询：/, "");
  } catch {
    q = "";
  }
  const kw = STUB.get(q) || [];
  return {
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content: JSON.stringify({ kw }) } }] }),
  };
};

// ---------------------------------------------------------------- 断言脚手架
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-qexp-fix-"));

function makeBook(name, pages) {
  const book = path.join(TMP, name);
  scaffold(book);
  for (const [rel, text] of Object.entries(pages)) {
    const p = path.join(book, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text, "utf8");
  }
  return book;
}

function setQexp(on) {
  process.env.OC_MEMORY_QEXP = on ? "1" : "0";
  clearExpandCache();
}

const J = (v) => JSON.stringify(v);

// ---------------------------------------------------------------- A1 / A2
// 目标页正文含 4 字整词「灰度发布」，索引里存的是 bigram（灰度/度发/发布）。
// 桩把「灰度发布」当扩词回给模型 → 修复后必须被 tokenize 拆成真实 bigram 且 df>0 才进第三遍。
const BOOKA = makeBook("A", {
  "20-projects/palm-target.md": [
    "---",
    "tier: project",
    "---",
    "",
    "# 灰度发布流程缓存",
    "",
    "灰度发布流程缓存 的分片数与副本数都落在窗口内，下一步测降级。",
    "",
  ].join("\n"),
});

{
  // 前置：QEXP 关时这条查询在本册零命中（才有「扩词把它捞回来」的对比意义）
  setQexp(false);
  STUB.set("price", ["灰度发布"]);
  const off = await searchBookAsync(BOOKA, "price");
  const offHits = off.hits.map((h) => h.file);

  setQexp(true);
  const on = await searchBookAsync(BOOKA, "price");
  const q = on.meta.expanded && on.meta.expanded.qexp;
  const toks = (q && Array.isArray(q.tokens) && q.tokens) || [];
  check(
    "A1 整词扩词被 tokenize 翻译成索引 bigram（df>0）并捞回目标页",
    offHits.length === 0 &&
      on.hits.some((h) => h.file === "20-projects/palm-target.md") &&
      toks.includes("灰度"),
    `offHits=${J(offHits)} onHits=${J(on.hits.map((h) => h.file))} qexp.tokens=${J(toks)}`,
  );
}

{
  // A2：桩回索引里不存在的词 → df=0 全被挡在 SQL / via 之外
  setQexp(false);
  STUB.set("cost", ["服务网格"]);
  const off = await searchBookAsync(BOOKA, "cost");
  setQexp(true);
  const on = await searchBookAsync(BOOKA, "cost");
  const q = on.meta.expanded && on.meta.expanded.qexp;
  const toks = (q && Array.isArray(q.tokens) && q.tokens) || [];
  const leaked = toks.filter((t) => String(t).includes("服务") || String(t).includes("网格"));
  check(
    "A2 扩词 df=0（服务网格 不在索引）→ 一个 token 都不进第三遍",
    off.hits.length === 0 && leaked.length === 0 && toks.length === 0 && q.used === false,
    `qexp.tokens=${J(toks)} used=${q.used} reason=${J(q.reason)}`,
  );
}

// ---------------------------------------------------------------- B（配额救回，sqlite + JSON 双路）
// 450 页都含 release（rawHits=1）→ 把 MAX_CANDIDATES 额度占满；目标页只含「回滚」（rawHits=0），
// 靠 QEXP_QUOTA 单独查扩词补回来。limit 给大（50）才看得到补回的候选。
const B_QUERY = "release window plan";
const B_TARGET = "20-projects/b-target.md";
const bPages = {};
for (let i = 0; i < 450; i++) {
  bPages[`40-daily/b-${String(i).padStart(3, "0")}.md`] = `# 日记 ${i}\n\nrelease 记录第 ${i} 条，发布记录待核。\n`;
}
bPages[B_TARGET] = "# 回滚窗口说明\n\n回滚 窗口 的操作步骤与超时口径。\n";
const BOOKB = makeBook("B", bPages);

{
  setQexp(true);
  STUB.set(B_QUERY, ["回滚"]);
  const r = await searchBookAsync(BOOKB, B_QUERY, { limit: 50 });
  const files = r.hits.map((h) => h.file);
  const idx = files.indexOf(B_TARGET);
  const q = r.meta.expanded.qexp;

  // JSON 回退路：另起子进程（OC_MEMORY_NO_SQLITE 只在首次探测时读一次，同进程内改不掉）
  const childSrc = [
    'const { pathToFileURL } = await import("node:url");',
    "globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: \"{\\\"kw\\\":[\\\"回滚\\\"]}\" } }] }) });",
    "const { searchBookAsync } = await import(pathToFileURL(process.env.QF_LIB).href);",
    'const r = await searchBookAsync(process.env.QF_BOOK, process.env.QF_QUERY, { limit: 50 });',
    'console.log("RESULT:" + JSON.stringify({ files: r.hits.map((h) => h.file), qexp: r.meta.expanded.qexp, backend: r.meta.backend }));',
  ].join("\n");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", childSrc], {
    encoding: "utf8",
    timeout: 120000,
    env: {
      ...process.env,
      OC_MEMORY_NO_SQLITE: "1",
      OC_MEMORY_QEXP: "1",
      OC_MEMORY_ENRICH: "0",
      OC_MEMORY_PY: "0",
      OC_MEMORY_CANDIDATES: "20",
      QF_LIB: path.join(ROOT, "lib", "search.js"),
      QF_BOOK: BOOKB,
      QF_QUERY: B_QUERY,
    },
  });
  let childRes = null;
  try {
    const line = String(child.stdout || "")
      .split(/\r?\n/)
      .find((l) => l.startsWith("RESULT:"));
    childRes = line ? JSON.parse(line.slice("RESULT:".length)) : null;
  } catch {
    childRes = null;
  }
  const cIdx = childRes ? childRes.files.indexOf(B_TARGET) : -1;

  check(
    "B QEXP_QUOTA 配额救回 rawHits=0 的目标页（sqlite + JSON 回退）",
    idx >= 0 && childRes && cIdx >= 0 && childRes.backend === "json",
    `sqlite: 目标页 rank=${idx} hits=${files.length} qexp.tokens=${J(q && q.tokens)} ｜ ` +
      `json: 目标页 rank=${cIdx} hits=${childRes ? childRes.files.length : "?"} backend=${childRes ? childRes.backend : "child-failed"} exit=${child.status}`,
  );
}

// ---------------------------------------------------------------- C1 / C2（tier 先验 vs 回执不变）
// note 长页 bm25 高于 project 短页；tierPrior 开 → project 排前。回执仍按未加 tier 的口径。
const C_QUERY = "release window plan";
const BOOKC = makeBook("C", {
  "40-daily/c-note.md": [
    "# 每日记录",
    "",
    "release release release release release release release release",
    "发布留档。",
    "",
  ].join("\n"),
  "20-projects/c-proj.md": ["# release 计划", "", "release 相关的下一步。", ""].join("\n"),
  "30-decisions/c-d.md": ["# 回滚窗口说明", "", "回滚 窗口 记 beta，别和 stable 搞混。", ""].join("\n"),
});

{
  setQexp(true);
  STUB.set(C_QUERY, ["回滚"]);
  const a = await searchBookAsync(BOOKC, C_QUERY, { limit: 5 });
  const order = a.hits.map((h) => h.file);
  const pIdx = order.indexOf("20-projects/c-proj.md");
  const nIdx = order.indexOf("40-daily/c-note.md");
  const bm = Object.fromEntries(a.hits.map((h) => [h.file, h.bm25]));

  process.env.OC_MEMORY_TIER_PRIOR = "0";
  const noPrior = await searchBookAsync(BOOKC, C_QUERY, { limit: 5 });
  const orderNoPrior = noPrior.hits.map((h) => h.file);
  delete process.env.OC_MEMORY_TIER_PRIOR;

  check(
    "C1 tierPrior 只改 display 顺序：project 短页排到 bm25 更高的 note 长页之前",
    pIdx >= 0 &&
      nIdx >= 0 &&
      pIdx < nIdx &&
      orderNoPrior.indexOf("40-daily/c-note.md") < orderNoPrior.indexOf("20-projects/c-proj.md"),
    `bm25=${J(bm)} tierPrior开=${J(order)} tierPrior关=${J(orderNoPrior)}`,
  );

  // C2：回执与同步 searchBook 逐字段一致（tier 不得回写 confidence/coverage/reason）
  const sync = searchBook(BOOKC, C_QUERY, { limit: 5 });
  const pick = (m) => ({
    confidence: m.confidence,
    coverage: m.coverage,
    reason: m.reason ?? "",
    notYetPages: m.notYetPages,
    hits: m.hits,
    tokens: m.tokens || [],
    expandedTokens: m.expandedTokens || [],
  });
  const A = pick(a.meta);
  const S = pick(sync.meta);
  const diff = Object.keys(S).filter((k) => J(A[k]) !== J(S[k]));
  check(
    "C2 同查询回执与同步 searchBook 完全一致（tier 不回写回执）",
    diff.length === 0 && a.meta.confidence !== "direct",
    `confidence=${a.meta.confidence} coverage=${a.meta.coverage} reason=${J(a.meta.reason)} 差异字段=${J(diff)}`,
  );
}

// ---------------------------------------------------------------- D（qexp-only 闲聊页被 tier 闸掉）
const D_QUERY = "今天天气怎么样";
const BOOKD = makeBook("D", {
  "40-daily/d-weather1.md": "# 周三\n\n气温 22 度，多云。\n",
  "40-daily/d-weather2.md": "# 气象\n\n气象台 发布 多云 预警。\n",
});

{
  setQexp(true);
  STUB.set(D_QUERY, ["气象", "气温"]);
  process.env.OC_MEMORY_QEXP_TIERS = "all"; // 先关闸，证明这两页本可被扩词召回
  const gateOff = await searchBookAsync(BOOKD, D_QUERY);
  delete process.env.OC_MEMORY_QEXP_TIERS;
  const gated = await searchBookAsync(BOOKD, D_QUERY);
  const offDaily = gateOff.hits.filter((h) => h.file.startsWith("40-daily/")).map((h) => h.file);
  const keepDaily = gated.hits.filter((h) => h.file.startsWith("40-daily/")).map((h) => h.file);
  check(
    "D qexpTierGate 丢弃「只命中扩词」的 40-daily 页",
    offDaily.length === 2 && keepDaily.length === 0,
    `闸关时 daily 页=${J(offDaily)} 闸开时 daily 页=${J(keepDaily)} qexp.tokens=${J(gated.meta.expanded.qexp.tokens)}`,
  );
}

// ---------------------------------------------------------------- E（双关 → meta 不新增字段）
{
  process.env.OC_MEMORY_QEXP = "0";
  process.env.OC_MEMORY_ENRICH = "0";
  clearExpandCache();
  const r = await searchBookAsync(BOOKA, "price");
  const keys = Object.keys(r.meta.expanded || {});
  check(
    "E OC_MEMORY_QEXP=0 + OC_MEMORY_ENRICH=0 → meta.expanded 无 qexp / enrich",
    !("qexp" in (r.meta.expanded || {})) && !("enrich" in (r.meta.expanded || {})),
    `expanded keys=${J(keys)}`,
  );
  process.env.OC_MEMORY_QEXP = "1";
}

// ---------------------------------------------------------------- F（语料外 none 守门）
{
  const F_QUERY = "volume"; // 本册无任何页含 volume
  setQexp(false);
  const off = await searchBookAsync(BOOKA, F_QUERY);
  setQexp(true);
  STUB.set(F_QUERY, ["灰度发布", "布流"]);
  const on = await searchBookAsync(BOOKA, F_QUERY);
  check(
    "F 语料外 none：扩词捞回候选也造不出 direct",
    off.meta.confidence === "none" && on.meta.confidence !== "direct",
    `off.confidence=${off.meta.confidence} on.confidence=${on.meta.confidence} ` +
      `on.hits=${J(on.hits.map((h) => h.file))} qexp.tokens=${J(on.meta.expanded.qexp.tokens)}`,
  );
}

// ---------------------------------------------------------------- 收尾
delete process.env.OC_MEMORY_QEXP;
delete process.env.OC_MEMORY_ENRICH;
delete process.env.OC_MEMORY_PY;
delete process.env.OC_MEMORY_CANDIDATES;
delete process.env.OC_MEMORY_LLM_BASE;
delete process.env.OC_MEMORY_LLM_MODEL;
delete process.env.OC_MEMORY_LLM_KEY;
delete process.env.OC_MEMORY_AUTH_FILE;
delete process.env.OC_MEMORY_QEXP_TIERS;
delete process.env.OC_MEMORY_TIER_PRIOR;

for (const book of [BOOKA, BOOKB, BOOKC, BOOKD]) {
  for (const f of [dbPath(book), cachePath(book)]) {
    try {
      fs.rmSync(f, { force: true });
    } catch {
      /* ignore */
    }
  }
}
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}

const failed = results.filter((r) => !r.ok);
console.log(`\nqexp-fix: ${results.length - failed.length}/${results.length} ok`);
process.exit(failed.length ? 1 : 0);
