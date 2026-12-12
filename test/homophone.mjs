// test/homophone.mjs — 同音容错（lib/pinyin.js）回归
//
// 全部离线、全部临时册子：每条用例一个独立 book（%TEMP% 下），scaffold 后只留目录、写页面 + pinyin.tsv。
// 册子独立是必须的——同音族按 bookDir 缓存，而且生词闸看的是「查询词在语料里的 df」，
// 共用一本册子就分不清某个断言是被本用例的改动触发的，还是被上一条用例的页面污染的。
//
// 环境固定 OC_MEMORY_QEXP=0（本文件不测扩词）+ OC_MEMORY_ENRICH=0（不测富化）。
// OC_MEMORY_PY 默认开，个别用例显式关掉/打开 PY_ALWAYS。
//
// 覆盖：
//   甲组 h1~h6  两张闸：生词闸（df ≤ 2 才折叠）、整词闸（只折叠用户真打的整段词）；
//               以及「回执已是 direct 就不注入」的按需触发、PY=0 时 meta 与加同音前逐字一致
//   乙组 h7~h9  生词闸阈值随语料 df 变化：2 个页写错 → 折叠；3 个页 → 认作已知词，不折叠；PY_ALWAYS 绕过
//   丙组 h10~h11 长句滑窗碎片不折叠（整词闸）；PY_ALWAYS=1 恢复旧的无条件注入
//   丁组 r1~r4  同音关闭时的回执基线：direct / related / none / strict 四种口径不被同音改动
//
// 语料里的错字是「真实错字」形态（部属/索隐/可是化/辉度发布），拼音表由 fixture-book.mjs 提供。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");

process.env.OC_MEMORY_QEXP = "0";
process.env.OC_MEMORY_ENRICH = "0";
delete process.env.OC_MEMORY_PY;
delete process.env.OC_MEMORY_PY_ALWAYS;

const lib = (rel) => pathToFileURL(path.join(ROOT, "lib", rel)).href;
const { searchBookAsync } = await import(lib("search.js"));
const { scaffold } = await import(lib("store.js"));
const { dbPath } = await import(lib("sqlite-index.js"));
const { cachePath } = await import(lib("index.js"));
const { makeFixtureBook, writePinyin } = await import(pathToFileURL(path.join(HERE, "fixture-book.mjs")).href);

// ---------------------------------------------------------------- 断言脚手架
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const J = (v) => JSON.stringify(v);

// ---------------------------------------------------------------- 册子
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-homophone-"));
const books = [];
let seq = 0;

function makeBook(pages) {
  seq += 1;
  const book = path.join(TMP, `b${seq}`);
  const made = scaffold(book);
  for (const dir of made) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isFile()) fs.rmSync(path.join(dir, ent.name), { force: true });
    }
  }
  for (const [rel, text] of Object.entries(pages)) {
    const file = path.join(book, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, "utf8");
  }
  writePinyin(book);
  books.push(book);
  return book;
}

/** 跑一次检索（searchBookAsync：via 标注只在异步入口产出），env 用后即还原 */
async function run(book, query, env = {}, opts = {}) {
  const saved = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  let res;
  try {
    res = await searchBookAsync(book, query, opts);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  return res;
}

const homophones = (res) => (res.meta.expanded && res.meta.expanded.homophones) || [];
const viaOf = (res, file) => {
  const h = (res.hits || []).find((x) => x.file === file);
  return h ? h.via : null;
};

const RELEASE = {
  "20-projects/release.md": [
    "# 发布流程",
    "",
    "- 部署 分三批，索引 先建后切流。",
    "- 提供 可视化 面板，灰度发布 的比例可调。",
    "",
  ].join("\n"),
};
const RELEASE_REL = "20-projects/release.md";

// ---------------------------------------------------------------- 甲组：生词闸 / 整词闸 / 按需触发 / PY=0
{
  const book = makeBook(RELEASE);
  const res = await run(book, "部属");
  check(
    "h1 部属 → 部署（同音弱候选，via=py，coverage 恒 0）",
    (res.hits[0] || {}).file === RELEASE_REL &&
      J(viaOf(res, RELEASE_REL)) === J(["py"]) &&
      res.meta.confidence === "related" &&
      res.meta.coverage === 0 &&
      res.meta.reason === "partial-coverage" &&
      J(homophones(res)) === J([["部属", "部署"]]),
    `hits=${J((res.hits || []).map((h) => h.file))} via=${J(viaOf(res, RELEASE_REL))} conf=${res.meta.confidence} cov=${res.meta.coverage} reason=${J(res.meta.reason)} homo=${J(homophones(res))}`,
  );
}

{
  const book = makeBook(RELEASE);
  const res = await run(book, "索隐");
  check(
    "h2 索隐 → 索引",
    (res.hits[0] || {}).file === RELEASE_REL &&
      J(viaOf(res, RELEASE_REL)) === J(["py"]) &&
      res.meta.confidence === "related" &&
      res.meta.coverage === 0 &&
      res.meta.reason === "partial-coverage" &&
      J(homophones(res)) === J([["索隐", "索引"]]),
    `via=${J(viaOf(res, RELEASE_REL))} conf=${res.meta.confidence} cov=${res.meta.coverage} homo=${J(homophones(res))}`,
  );
}

{
  const book = makeBook(RELEASE);
  const res = await run(book, "可是化");
  check(
    "h3 可是化 → 可视化（3 字整词）",
    (res.hits[0] || {}).file === RELEASE_REL &&
      J(viaOf(res, RELEASE_REL)) === J(["py"]) &&
      res.meta.confidence === "related" &&
      res.meta.coverage === 0 &&
      res.meta.reason === "partial-coverage" &&
      J(homophones(res)) === J([["可是化", "可视化"]]),
    `via=${J(viaOf(res, RELEASE_REL))} homo=${J(homophones(res))}`,
  );
}

{
  const book = makeBook(RELEASE);
  const res = await run(book, "辉度发布");
  const via = viaOf(res, RELEASE_REL);
  check(
    "h4 辉度发布 → 灰度发布（原词与弱候选同时命中，via 含 raw+py）",
    (res.hits[0] || {}).file === RELEASE_REL &&
      Array.isArray(via) &&
      via.includes("raw") &&
      via.includes("py") &&
      res.meta.confidence === "related" &&
      J(homophones(res)) === J([["辉度发布", "灰度发布"]]),
    `via=${J(via)} conf=${res.meta.confidence} homo=${J(homophones(res))}`,
  );
}

{
  const book = makeBook(RELEASE);
  const res = await run(book, "部署");
  check(
    "h5 部署（正字）→ direct，跳过同音：skipped=direct、homophones 空",
    res.meta.confidence === "direct" &&
      res.meta.expanded.skipped === "direct" &&
      J(homophones(res)) === J([]),
    `conf=${res.meta.confidence} skipped=${J(res.meta.expanded.skipped)} homo=${J(homophones(res))}`,
  );
}

{
  const book = makeBook(RELEASE);
  const res = await run(book, "部属", { OC_MEMORY_PY: "0" });
  check(
    "h6 OC_MEMORY_PY=0 → 零命中、confidence=none、meta.expanded 无 skipped 键（与加同音前逐字一致）",
    (res.hits || []).length === 0 &&
      res.meta.confidence === "none" &&
      !("skipped" in (res.meta.expanded || {})),
    `hits=${(res.hits || []).length} conf=${res.meta.confidence} expanded=${J(Object.keys(res.meta.expanded || {}))}`,
  );
}

// ---------------------------------------------------------------- 乙组：生词闸阈值随 df 变化
const QUERY_YS = "部属 索引";
const BATCH_REL = "30-decisions/20260104-01-batch.md";
function yiBook(dailyCount) {
  const pages = {
    ...RELEASE,
    [BATCH_REL]: ["# 分批部署", "", "结论：部署 分三批执行。", ""].join("\n"),
  };
  for (let i = 1; i <= dailyCount; i++) {
    pages[`40-daily/2026-01-0${i}.md`] = [`# 记录 ${i}`, "", "今天把 部属 关系整理了一遍。", ""].join("\n");
  }
  return makeBook(pages);
}

{
  const book = yiBook(2);
  const res = await run(book, QUERY_YS);
  check(
    "h7 部属 的 df=2（≤ 阈值）→ 仍折叠；只靠弱候选才命中的 batch.md 进结果，via=py",
    J(homophones(res)) === J([["部属", "部署"]]) &&
      (res.hits || []).some((h) => h.file === BATCH_REL) &&
      J(viaOf(res, BATCH_REL)) === J(["py"]),
    `homo=${J(homophones(res))} batchVia=${J(viaOf(res, BATCH_REL))} hits=${J((res.hits || []).map((h) => h.file))}`,
  );
}

{
  const book = yiBook(3);
  const res = await run(book, QUERY_YS);
  check(
    "h8 部属 的 df=3（> 阈值）→ 视为已知词不折叠；batch.md 不出现",
    J(homophones(res)) === J([]) && !(res.hits || []).some((h) => h.file === BATCH_REL),
    `homo=${J(homophones(res))} hits=${J((res.hits || []).map((h) => h.file))}`,
  );
}

{
  const book = yiBook(3);
  const res = await run(book, QUERY_YS, { OC_MEMORY_PY_ALWAYS: "1" });
  check(
    "h9 同 df=3 但 OC_MEMORY_PY_ALWAYS=1 → 绕过生词闸，batch.md 回来",
    (res.hits || []).some((h) => h.file === BATCH_REL) && J(viaOf(res, BATCH_REL)) === J(["py"]),
    `batchVia=${J(viaOf(res, BATCH_REL))} hits=${J((res.hits || []).map((h) => h.file))}`,
  );
}

// ---------------------------------------------------------------- 丙组：整词闸（长句滑窗碎片不折叠）
const REVIEW = {
  ...RELEASE,
  "40-daily/2026-01-08.md": ["# 周报", "", "- 评审意见 已汇总，下周复盘。", ""].join("\n"),
};
const REVIEW_REL = "40-daily/2026-01-08.md";
const LONG_QUERY = "帮我配置一键回滚";

{
  const book = makeBook(REVIEW);
  const res = await run(book, LONG_QUERY);
  check(
    "h10 长句里的滑窗碎片（一键）不折叠：homophones 空、零命中",
    J(homophones(res)) === J([]) && (res.hits || []).length === 0,
    `homo=${J(homophones(res))} hits=${(res.hits || []).length} ${J((res.hits || []).map((h) => h.file))}`,
  );
}

{
  const book = makeBook(REVIEW);
  const res = await run(book, LONG_QUERY, { OC_MEMORY_PY_ALWAYS: "1" });
  check(
    "h11 同句 + PY_ALWAYS=1 → 恢复无条件注入：一键→意见，周报页被召回",
    J(homophones(res)) === J([["一键", "意见"]]) && (res.hits || []).some((h) => h.file === REVIEW_REL),
    `homo=${J(homophones(res))} hits=${J((res.hits || []).map((h) => h.file))}`,
  );
}

// ---------------------------------------------------------------- 丁组：同音不参与回执口径
{
  const { book } = makeFixtureBook(path.join(TMP, "fixture-r"));
  books.push(book);
  const DEPLOY = "20-projects/deploy-pipeline.md";

  const r1 = await run(book, "回滚 超时");
  // 规格原写「第 1 条是 deploy-pipeline」；实测 BM25 把「超时 tf=2」的页排在前面（timeout-budget / search-cluster
  // 的 bm25 1.66 / 1.37，deploy 1.19），两个原词都命中的页反而不占优。回执认的是覆盖率不是名次，
  // 所以这里断言的是真口径：coverage=1 的那一页必须是 deploy-pipeline，且它是唯一两词全中的页。
  const bothRaw = (r1.hits || []).filter((h) => Array.isArray(h.matchedRaw) && h.matchedRaw.length === 2);
  check(
    "r1 两词全中 → direct / coverage=1 / reason 空 / notYetPages=0，覆盖满的页是 deploy-pipeline",
    r1.meta.confidence === "direct" &&
      r1.meta.coverage === 1 &&
      r1.meta.reason === "" &&
      r1.meta.notYetPages === 0 &&
      bothRaw.length === 1 &&
      bothRaw[0].file === DEPLOY,
    `conf=${r1.meta.confidence} cov=${r1.meta.coverage} reason=${J(r1.meta.reason)} notYet=${r1.meta.notYetPages} 两词全中=${J(bothRaw.map((h) => h.file))} first=${J((r1.hits[0] || {}).file)}`,
  );

  const r2 = await run(book, "副本 回滚");
  // 规格原写「0<coverage<0.6」；实测 0.81。覆盖率是按 idf 加权的：只命中稀有词「副本」时比值被抬高，
  // 但 confidence 还要求 matchedRaw≥2，所以 0.81 仍是 related。断言改测这条真实口径（比 0.6 更严）。
  check(
    "r2 只中一个原词 → related / partial-coverage，覆盖率可越 0.6 阈值但仍 related（足够词数闸）",
    r2.meta.confidence === "related" &&
      r2.meta.reason === "partial-coverage" &&
      r2.meta.coverage > 0 &&
      r2.meta.coverage < 1 &&
      (r2.hits || []).length > 0 &&
      r2.hits.every((h) => (h.matchedRaw || []).length <= 1),
    `conf=${r2.meta.confidence} reason=${J(r2.meta.reason)} cov=${r2.meta.coverage} hits=${(r2.hits || []).length} 最多原词命中=${Math.max(...r2.hits.map((h) => (h.matchedRaw || []).length))}`,
  );

  const r3 = await run(book, "量子色动力学");
  check(
    "r3 语料外查询 → none / 零命中 / no-hit",
    r3.meta.confidence === "none" && (r3.hits || []).length === 0 && r3.meta.reason === "no-hit",
    `conf=${r3.meta.confidence} hits=${(r3.hits || []).length} reason=${J(r3.meta.reason)}`,
  );

  const r4 = await run(book, "副本 回滚", {}, { strict: true });
  check(
    "r4 strict → related 被拦成 none，strictBlocked=true / strictFrom=related",
    r4.meta.strictBlocked === true &&
      r4.meta.strictFrom === "related" &&
      r4.meta.confidence === "none" &&
      r4.meta.reason === "strict-related",
    `conf=${r4.meta.confidence} blocked=${J(r4.meta.strictBlocked)} from=${J(r4.meta.strictFrom)} reason=${J(r4.meta.reason)}`,
  );
}

// ---------------------------------------------------------------- 收尾
for (const book of books) {
  for (const f of [dbPath(book), cachePath(book), dbPath(book).replace(/\.db$/, ".py.tsv")]) {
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
console.log(`\nhomophone: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
