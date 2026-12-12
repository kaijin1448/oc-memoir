// test/enrich.mjs — 文档侧富化 sidecar（lib/enrich.js）
//
// 不真打网关：sidecar 与 book 目录全部手写构造，只走读/增量/prune/回验逻辑。
// 每个用例用独立 book 目录 + 独立 sidecar，避免互相污染。
// 密文特征头由 OC_MEMORY_ENC_MAGIC 指定（readBody 每次调用时读，同进程内可对比开关前后）。
process.env.OC_MEMORY_ENC_MAGIC = "%ENC-HEADER";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  enrichFile,
  lookupEnrich,
  enrichStats,
  plan,
  runEnrich,
  showEnrich,
  buildKtok,
  normalizeLlm,
} from "../lib/enrich.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-enrich-"));
let BOOK = path.join(TMP, "b0");
let SIDE = path.join(TMP, "b0.json");

/** 新开一个干净的 book 目录 + 独立 sidecar（env 覆盖，不碰用户 %LOCALAPPDATA%） */
function useBook(name) {
  BOOK = path.join(TMP, name);
  SIDE = path.join(TMP, name + ".json");
  fs.rmSync(BOOK, { recursive: true, force: true });
  fs.mkdirSync(BOOK, { recursive: true });
  process.env.OC_MEMORY_ENRICH_FILE = SIDE;
}

const LONGTEXT =
  "本文讨论缓存失效引发的重试风暴及其排查方法，采用互斥重建与空值缓存两种手段，" +
  "并对比不同过期策略下的命中率变化，最终给出超时预算与降级阈值之间的取舍结论。" +
  "另外补充了限流器的队列长度窗口与指数退避参数，供后续容量规划参考使用。";

function writeSrc(rel, body) {
  const abs = path.join(BOOK, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, "utf8");
  return abs;
}

const stOf = (p) => {
  const st = fs.statSync(p);
  return { m: Math.round(st.mtimeMs), s: st.size };
};

function fakeSidecar(pages) {
  fs.writeFileSync(
    SIDE,
    JSON.stringify(
      { ver: 1, book: BOOK, model: "example-model", builtAt: new Date().toISOString(), pages },
      null,
      2,
    ),
    "utf8",
  );
}

const page = (abs, { m = 1, s = 1, kw = [], en = [], sum = "", ktok = [] } = {}) => ({
  key: abs,
  m,
  s,
  kw,
  en,
  sum,
  ktok,
  builtAt: new Date().toISOString(),
  model: "example-model",
});

// ---------- ① 没有 sidecar ----------
{
  useBook("b1");
  const lk = lookupEnrich(BOOK, ["cache", "stampede"]);
  const st = enrichStats(BOOK);
  check(
    "①空/无 sidecar：lookupEnrich=null 且 pages=0",
    lk === null && st.pages === 0 && st.exists === false,
    `lookup=${lk === null ? "null" : "Map"} exists=${st.exists} pages=${st.pages}`,
  );
}

// ---------- ② 手写 3 页 sidecar → 交集命中 ----------
{
  useBook("b2");
  const a = path.join(BOOK, "a.md");
  const b = path.join(BOOK, "b.md");
  const c = path.join(BOOK, "c.md");
  fakeSidecar({
    "a.md": page(a, { kw: ["缓存", "cache stampede"], en: ["cache stampede"], ktok: ["缓存", "cache", "stampede"] }),
    "b.md": page(b, { kw: ["分片"], en: ["graphitization"], ktok: ["分片", "graphitization"] }),
    "c.md": page(c, { kw: ["降级"], en: [], ktok: ["降级"] }),
  });
  const lk = lookupEnrich(BOOK, ["cache", "stampede"]);
  const hit = lk && lk.get(a);
  check(
    "②手写 sidecar：命中 1 个 key，tf>=1，matched 含 cache",
    !!lk && lk.size === 1 && !!hit && hit.tf >= 1 && hit.matched.includes("cache") && hit.rel === "a.md",
    lk ? `${lk.size} 命中 / tf=${hit && hit.tf} / matched=${hit && hit.matched.join(",")}` : "null",
  );
  const none = lookupEnrich(BOOK, ["完全不存在词"]);
  check("②无交集时返回空 Map", !!none && none.size === 0, none ? `${none.size}` : "null");
}

// ---------- ③ 密文页（OC_MEMORY_ENC_MAGIC 给出的特征头）：进 skipped.encrypted，不进 items ----------
{
  useBook("b3");
  writeSrc("03-enc/secret.md", "%ENC-HEADER-###% 这是一段密文，node 读不出明文内容");
  writeSrc("mk/plain.md", "# 普通页\n\n" + LONGTEXT);
  writeSrc("skeleton.md", "# 空壳\n\n短");
  const p = plan(BOOK, { prune: true });
  const rels = p.items.map((i) => i.rel);
  check(
    "③密文页进 skipped.encrypted 且不进 items",
    p.skipped.encrypted === 1 && !rels.includes("03-enc/secret.md") && rels.includes("mk/plain.md"),
    `encrypted=${p.skipped.encrypted} items=${JSON.stringify(rels)}`,
  );
  check(
    "③token<20 的空壳页进 skipped.empty",
    p.skipped.empty === 1 && !rels.includes("skeleton.md"),
    `empty=${p.skipped.empty} items=${JSON.stringify(rels)}`,
  );
  check(
    "③plan 的 item 带 state=new 与 m/s",
    p.items.every((i) => i.state === "new" && Number(i.m) > 0 && Number(i.s) > 0),
    JSON.stringify(p.items.map((i) => [i.rel, i.state])),
  );
}

// ---------- ③b 关掉 OC_MEMORY_ENC_MAGIC：同一页不再判密文（对照项）----------
{
  useBook("b3-off");
  writeSrc("03-enc/secret.md", "%ENC-HEADER-###% 这是一段密文，node 读不出明文内容");
  writeSrc("mk/plain.md", "# 普通页\n\n" + LONGTEXT);
  const saved = process.env.OC_MEMORY_ENC_MAGIC;
  delete process.env.OC_MEMORY_ENC_MAGIC;
  const p = plan(BOOK, { prune: true });
  process.env.OC_MEMORY_ENC_MAGIC = saved;
  check(
    "③b 去掉 OC_MEMORY_ENC_MAGIC 后 encrypted=0（判定随环境变量走）",
    p.skipped.encrypted === 0,
    `encrypted=${p.skipped.encrypted} items=${JSON.stringify(p.items.map((i) => i.rel))}`,
  );
}

// ---------- ④ m/s 未变 → 不进 items；变了 → changed ----------
{
  useBook("b4");
  const abs = writeSrc("stable.md", "# 稳定页\n\n" + LONGTEXT);
  const st = stOf(abs);
  fakeSidecar({
    "stable.md": page(abs, { m: st.m, s: st.s, kw: ["稳定"], ktok: ["稳定"] }),
    "gone.md": page(path.join(BOOK, "gone.md"), { m: 1, s: 1, kw: ["旧"], ktok: ["旧"] }),
  });
  const p = plan(BOOK, { prune: true });
  check(
    "④m/s 未变的页不出现在 items",
    p.items.length === 0 && p.unchanged === 1,
    `items=${p.items.length} unchanged=${p.unchanged}`,
  );
  check("④来源已删除的页进 prune 列表", p.prune.includes("gone.md") && p.prune.length === 1, JSON.stringify(p.prune));

  writeSrc("stable.md", "# 稳定页（改过）\n\n" + LONGTEXT + "\n新增一段，长度变了。");
  const st2 = stOf(path.join(BOOK, "stable.md"));
  const p2 = plan(BOOK, { prune: true });
  check(
    "④改过 m/s → state=changed",
    (st2.m !== st.m || st2.s !== st.s) &&
      p2.items.length === 1 &&
      p2.items[0].rel === "stable.md" &&
      p2.items[0].state === "changed",
    JSON.stringify(p2.items.map((i) => [i.rel, i.state])),
  );
}

// ---------- ⑤ prune：apply 后多出来的 rel 消失（planned=0，不调模型）----------
{
  useBook("b5");
  const abs = writeSrc("only.md", "# 唯一页\n\n" + LONGTEXT);
  const st = stOf(abs);
  fakeSidecar({
    "only.md": page(abs, { m: st.m, s: st.s, kw: ["唯一"], ktok: ["唯一"] }),
    "ghost.md": page(path.join(BOOK, "ghost.md"), { m: 3, s: 3, kw: ["幽灵"], ktok: ["幽灵"] }),
  });
  const before = showEnrich(BOOK, "ghost.md");
  const r = await runEnrich(BOOK, { apply: true, limit: 10, concurrency: 2, prune: true });
  const after = showEnrich(BOOK, "ghost.md");
  const keep = showEnrich(BOOK, "only.md");
  check(
    "⑤prune 后 ghost.md 从 sidecar 消失、原有页保留（且没有调模型）",
    !!before && after === undefined && !!keep && r.pruned === 1 && r.planned === 0 && r.built === 0,
    `planned=${r.planned} built=${r.built} pruned=${r.pruned} ghost=${after ? "在" : "没了"}`,
  );
}

// ---------- ⑥ 坏 JSON → 当没有，不抛 ----------
{
  useBook("b6");
  fs.writeFileSync(SIDE, "{ 这不是 JSON ", "utf8");
  let threw = false;
  let st = null;
  let lk = "unset";
  try {
    st = enrichStats(BOOK);
    lk = lookupEnrich(BOOK, ["唯一"]);
  } catch {
    threw = true;
  }
  check(
    "⑥坏 JSON：不抛，pages=0 且 lookup=null（exists 可为 true）",
    !threw && st.pages === 0 && lk === null && st.reason === "bad-json",
    `threw=${threw} pages=${st && st.pages} exists=${st && st.exists} reason=${st && st.reason}`,
  );
  // 版本不认 → 同样当没有
  fs.writeFileSync(SIDE, JSON.stringify({ ver: 99, pages: { "x.md": page("x") } }), "utf8");
  const st2 = enrichStats(BOOK);
  check("⑥ver 不匹配 → 视为不存在", st2.pages === 0 && lookupEnrich(BOOK, ["x"]) === null, `reason=${st2.reason}`);
}

// ---------- ⑦ ktok 口径 + 可疑词回验（纯函数，不调模型）----------
{
  useBook("b7");
  const ktok = buildKtok(["缓存", "缓存雪崩", "cache stampede"], ["stampede window"]);
  check(
    "⑦ktok 只留整词：含 缓存/cache/stampede/window，不含单字与 <3 字符英文",
    ktok.includes("缓存") &&
      ktok.includes("cache") &&
      ktok.includes("stampede") &&
      ktok.includes("window") &&
      !ktok.includes("存") &&
      !ktok.includes("ca"),
    ktok.join(","),
  );

  const body = "# 缓存雪崩\n\n本文讨论缓存结构与 CO2 吸附测试结果。";
  const n = normalizeLlm(
    {
      kw: ["缓存", "雪崩", "完全不存在的编造词"],
      en: ["cache stampede", "cache stampede", "x"],
      sum: "缓存结构与测试".repeat(9),
    },
    body,
  );
  check(
    "⑦回验：原文没有的中文词标 sus 且不计入可信集",
    n.sus.includes("完全不存在的编造词") && !n.sus.includes("缓存") && n.suspicious === 1,
    `sus=${JSON.stringify(n.sus)} suspicious=${n.suspicious}`,
  );
  const trusted = buildKtok(
    n.kw.filter((w) => !n.sus.includes(w)),
    n.en,
  );
  check(
    "⑦sus 词不进 ktok（防编造污染检索）",
    trusted.includes("缓存") && !trusted.includes("完全不存在的编造词") && !trusted.includes("完全"),
    trusted.join(","),
  );
  check(
    "⑦sum 截断到 40 字、en 去重且 ≤6",
    n.sum.length <= 40 && n.en.length === 2 && n.en[0] === "cache stampede",
    `sum=${n.sum.length}字 en=${JSON.stringify(n.en)}`,
  );
}

// ---------- ⑧ enrichFile：env 覆盖 / 默认路径形状 ----------
{
  useBook("b8");
  const envPath = enrichFile(BOOK);
  const saved = process.env.OC_MEMORY_ENRICH_FILE;
  delete process.env.OC_MEMORY_ENRICH_FILE;
  const def = enrichFile(BOOK);
  process.env.OC_MEMORY_ENRICH_FILE = saved;
  check(
    "⑧路径：env 覆盖生效 / 默认落 LOCALAPPDATA\\oc-memoir\\enrich\\<16hex>.json",
    path.resolve(envPath) === path.resolve(SIDE) && /enrich[\\/][0-9a-f]{16}\.json$/.test(def) && def !== envPath,
    `${envPath} | ${def}`,
  );
}

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}

const failed = results.filter((r) => !r.ok);
console.log(`\nenrich: ${results.length - failed.length}/${results.length} ok`);
process.exit(failed.length ? 1 : 0);
