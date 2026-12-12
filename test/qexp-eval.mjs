// test/qexp-eval.mjs — 查询扩展（qexp）离线评测（带断言）
//
// 做一件事：把 test/qexp-set.json 的 12 条正例跑两遍（扩词关 / 扩词开），断言
//   ① 扩词关：目标页不在前 5（否则这条正例没有对比意义，说明查询原词自己就能召回）
//   ② 扩词开：目标页是第 1、via 含 qexp、confidence 与关时相同且不是 direct
// 再跑 4 条负例，断言闲聊查询不被扩词造出「纯扩词命中」的页；关掉 tier 闸（QEXP_TIERS=all）
// 后同一指标必须 >0——证明这个 0 是闸门挡出来的，不是扩词根本没生效。
//
// 为什么扩词关必须 miss：扩词的价值只在「原词召回不到」时体现。两条都命中目标时，
// 「扩词开时排第 1」既可能是扩词的功劳，也可能是原本就第 1，测不出东西。
//
// 覆盖缺口（重要）：这里用全局 fetch 桩按查询原文返回固定 {"kw":[...]}，所以断言的是
// 「给定扩词之后的召回能力」——扩词能翻成索引真实 bigram、df 过滤、第三遍排序、闸门、
// via 标注、回执不被第三遍改写。扩词质量本身（模型会不会给出对的词）离线验不了，
// 只能在私有集上用真网关评测，私有集不入库。
//
// 跑法：
//   node test/qexp-eval.mjs                    → 默认在系统临时目录里现建中性 fixture 跑断言
//   node test/qexp-eval.mjs --book <dir>       → 对指定记忆册跑（私有评测，断言口径不变）
//   node test/qexp-eval.mjs --set <file>       → 换评测集
//   node test/qexp-eval.mjs --report           → 只打印明细，不做判定，永远 exit 0
//
// 语料是 test/fixture-book.mjs 的固定 8 页 + 6 干扰页；判分只看断言，不看人眼。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");

// ---------------------------------------------------------------- 参数
const argv = process.argv.slice(2);
function argOf(name) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : "";
}
const REPORT = argv.includes("--report");
const SET = path.resolve(argOf("--set") || path.join(HERE, "qexp-set.json"));
const BOOK_ARG = argOf("--book");

// ---------------------------------------------------------------- 环境（必须在 import lib/ 之前钉死）
// 富化 / 同音都会往 meta 里加东西，本片只测扩词：两个都关。
process.env.OC_MEMORY_ENRICH = "0";
process.env.OC_MEMORY_PY = "0";
process.env.OC_MEMORY_QEXP = "0";
process.env.OC_MEMORY_LLM_KEY = "test-key";
// 指向一个不存在的 auth.json：防止本机真实凭据被打桩漏出去
process.env.OC_MEMORY_AUTH_FILE = path.join(os.tmpdir(), "ocmr-qexp-eval-no-auth.json");
process.env.OC_MEMORY_LLM_BASE = "http://127.0.0.1:9/v1"; // 桩失效时的兜底：真发也连不上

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

const { searchBookAsync } = await import(pathToFileURL(path.join(ROOT, "lib", "search.js")).href);
const { clearExpandCache } = await import(pathToFileURL(path.join(ROOT, "lib", "qexp.js")).href);
const { dbPath } = await import(pathToFileURL(path.join(ROOT, "lib", "sqlite-index.js")).href);
const { cachePath } = await import(pathToFileURL(path.join(ROOT, "lib", "index.js")).href);
const { makeFixtureBook } = await import(pathToFileURL(path.join(HERE, "fixture-book.mjs")).href);

// ---------------------------------------------------------------- 语料
const TOP = 5;
let BOOK = BOOK_ARG;
let TMP = "";
if (!BOOK) {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-qexp-eval-"));
  BOOK = makeFixtureBook(TMP).book;
}
const MODE = BOOK_ARG ? "book" : "fixture";

const set = JSON.parse(fs.readFileSync(SET, "utf8"));
const positives = Array.isArray(set.positives) ? set.positives : [];
const negatives = Array.isArray(set.negatives) ? set.negatives : [];

const topRels = (res) => (Array.isArray(res && res.hits) ? res.hits : []).slice(0, TOP).map((h) => String(h.file || ""));
/** 纯扩词命中：这一页没有任何原词命中，只靠扩词才出现——这才是扩词自己捞出来的噪声 */
const qexpOnly = (res) =>
  (Array.isArray(res && res.hits) ? res.hits : []).filter(
    (h) => Array.isArray(h.via) && h.via.length === 1 && h.via[0] === "qexp",
  );

function setQexp(on) {
  process.env.OC_MEMORY_QEXP = on ? "1" : "0";
  clearExpandCache();
}

// ---------------------------------------------------------------- 正例：两遍 + 四条断言
const rows = [];
let scored = 0;
let baselineMiss = 0;
let onHit = 0;
let rank1 = 0;
let receiptSame = 0;

for (const p of positives) {
  const kw = Array.isArray(p.kw) ? p.kw : [];
  STUB.set(p.query, kw);

  setQexp(false);
  const off = await searchBookAsync(BOOK, p.query, {});
  const offTop = topRels(off);
  setQexp(true);
  const on = await searchBookAsync(BOOK, p.query, {});
  const onTop = topRels(on);
  const hit = on.hits.find((h) => h.file === p.targetRel) || null;

  const missOk = !offTop.includes(p.targetRel);
  const hitOk = !!(hit && Array.isArray(hit.via) && hit.via.includes("qexp"));
  const firstOk = onTop[0] === p.targetRel;
  const receiptOk = on.meta.confidence === off.meta.confidence && on.meta.confidence !== "direct";

  if (missOk) baselineMiss += 1;
  if (hitOk) onHit += 1;
  if (firstOk) rank1 += 1;
  if (receiptOk) receiptSame += 1;
  if (missOk && hitOk && firstOk && receiptOk) scored += 1;

  const q = on.meta.expanded && on.meta.expanded.qexp;
  rows.push({
    query: p.query,
    targetRel: p.targetRel,
    category: p.category || "",
    kw,
    missOk,
    hitOk,
    firstOk,
    receiptOk,
    offRank: offTop.indexOf(p.targetRel),
    onRank: onTop.indexOf(p.targetRel),
    conf: `${on.meta.confidence}/${off.meta.confidence}`,
    via: hit ? hit.via : [],
    tokens: (q && q.tokens) || [],
    onTop,
  });
}

// 桩调用次数：每条正例只该发一次请求（扩词关不发请求，缓存同在进程内）
const positiveCalls = fetchCalls;
const callsOk = positiveCalls === positives.length;

// ---------------------------------------------------------------- 负例：闸开 0 / 闸关 >0
const negRows = [];
for (const n of negatives) {
  STUB.set(n.query, Array.isArray(n.kw) ? n.kw : []);
  setQexp(true);
  delete process.env.OC_MEMORY_QEXP_TIERS;
  const gated = await searchBookAsync(BOOK, n.query, {});
  process.env.OC_MEMORY_QEXP_TIERS = "all";
  const open = await searchBookAsync(BOOK, n.query, {});
  delete process.env.OC_MEMORY_QEXP_TIERS;
  negRows.push({
    query: n.query,
    kw: Array.isArray(n.kw) ? n.kw : [],
    gatedOnly: qexpOnly(gated).map((h) => h.file),
    openOnly: qexpOnly(open).map((h) => h.file),
  });
}
const negativesNoise = negRows.reduce((n, r) => n + r.gatedOnly.length, 0);
const gateOffNoise = negRows.reduce((n, r) => n + r.openOnly.length, 0);

// ---------------------------------------------------------------- 明细
console.log(`# qexp-eval  mode=${MODE}  book=${BOOK}`);
for (const [i, r] of rows.entries()) {
  const mark = r.missOk && r.hitOk && r.firstOk && r.receiptOk ? "ok  " : "FAIL";
  console.log(
    `  ${mark} #${i + 1} [${r.category}] ${r.query}\n` +
      `        target=${r.targetRel} offRank=${r.offRank} onRank=${r.onRank} conf=${r.conf} via=${JSON.stringify(r.via)}\n` +
      `        kw=${JSON.stringify(r.kw)} qexp.tokens=${JSON.stringify(r.tokens)}\n` +
      `        onTop=${JSON.stringify(r.onTop)}`,
  );
}
for (const r of negRows) {
  console.log(
    `  负例 ${r.query} kw=${JSON.stringify(r.kw)} 闸开时纯扩词页=${JSON.stringify(r.gatedOnly)} 闸关时=${JSON.stringify(r.openOnly)}`,
  );
}

// ---------------------------------------------------------------- 判定
const fails = [];
if (!callsOk) fails.push(`桩调用次数 ${positiveCalls} != 正例条数 ${positives.length}（扩词缓存/请求次数不对）`);
if (baselineMiss !== positives.length) fails.push(`有 ${positives.length - baselineMiss} 条正例在扩词关时已经命中目标（该条没有对比意义）`);
if (onHit !== positives.length) fails.push(`有 ${positives.length - onHit} 条正例的命中 via 不含 qexp`);
if (rank1 !== positives.length) fails.push(`有 ${positives.length - rank1} 条正例扩词后没排到第 1`);
if (receiptSame !== positives.length) fails.push(`有 ${positives.length - receiptSame} 条正例扩词前后的 confidence 不一致或成了 direct`);
if (negativesNoise !== 0) fails.push(`负例默认闸门下仍有 ${negativesNoise} 个纯扩词命中页`);
if (!(gateOffNoise > 0)) fails.push("关掉 tier 闸后负例还是 0 个纯扩词命中页（0 是空转出来的，不是闸门挡的）");

const summary =
  `mode=${MODE} scored=${scored}/${positives.length} baseline_miss=${baselineMiss}/${positives.length} ` +
  `on_hit=${onHit}/${positives.length} rank1=${rank1}/${positives.length} ` +
  `receipt_unchanged=${receiptSame}/${positives.length} negatives_noise=${negativesNoise} gate_off_noise=${gateOffNoise}`;

// ---------------------------------------------------------------- 收尾
for (const f of [dbPath(BOOK), cachePath(BOOK), dbPath(BOOK).replace(/\.db$/, ".py.tsv")]) {
  try {
    fs.rmSync(f, { force: true });
  } catch {
    /* ignore */
  }
}
if (TMP) {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

if (REPORT) {
  console.log(summary);
  process.exit(0);
}
if (fails.length) {
  for (const f of fails) console.log(`FAIL  ${f}`);
  console.log(summary);
  process.exit(1);
}
console.log(summary);
process.exit(0);
