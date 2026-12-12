// test/features.mjs — 倒排索引 / 关联召回 / 经验卡长技能
//
// 不依赖真实 OpenCode，只用临时 book 目录与纯函数。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scaffold, write } from "../lib/store.js";
import { searchBook } from "../lib/search.js";
import { loadIndex } from "../lib/index.js";
import { buildCards } from "../lib/cards.js";
import { buildLinkContext, connectedPages } from "../lib/links.js";
import { record, evaluate, promote, listSkills } from "../lib/lessons.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-feat-"));
const BOOK = path.join(TMP, "memory");
scaffold(BOOK);
fs.writeFileSync(
  path.join(BOOK, "recall-rules.json"),
  JSON.stringify({ enabled: true, maxEntries: 2, maxChars: 600, rules: [] }, null, 2),
  "utf8",
);

const W = (rel, text) => {
  const p = path.join(BOOK, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, "utf8");
  return p;
};

// ---------- fixture ----------
W(
  "20-projects/demo-服务迁移.md",
  `---\ntier: project\ntags: [项目/demo, 口径/成本]\naliases: [demo服务迁移]\nupdated: 2026-11-20\n---\n# demo 服务迁移\n\n- 结论：迁移总工时 1200 小时\n`,
);
W(
  "20-projects/demo-二期.md",
  `---\ntier: project\ntags: [项目/demo]\nupdated: 2026-11-21\n---\n# demo 二期\n\n- 结论：二期范围放在 Q1\n`,
);
W(
  "40-daily/2026-01-06.md",
  `# 2026-01-06\n\n今天复看 demo-服务迁移 与 demo-二期 两个页面，口径一致。\n`,
);
W(
  "kb/一致性哈希.md",
  `---\ntitle: 一致性哈希笔记\n---\n# 一致性哈希\n\n一致性哈希是一种 负载均衡 算法，服务扩容可参考。\n`,
);
// 一条踩坑，供经验卡测试
const pit = write({
  bookDir: BOOK,
  tier: "pitfall",
  title: "WPS COM 复制页会带纵向合并",
  text: "- 现象：Duplicate 后逐格写文本，表格内容串行\n- 正确做法：新建表再填值",
  tags: ["wps"],
});
check("fixture pitfall 写入", pit.ok === true, pit.id);

// ---------- 1) 倒排索引 ----------
const idx1 = loadIndex(BOOK);
check("索引建出文档", idx1 && idx1.docs.length >= 4, `docs=${idx1 && idx1.docs.length}`);
const idx2 = loadIndex(BOOK); // 命中缓存
check("索引命中缓存（同对象语义）", idx2 && idx2.docs.length === idx1.docs.length);

const beforeTitle = (idx1.docs.find((d) => d.rel.includes("demo-二期")) || {}).title || "";
W(
  "20-projects/demo-二期.md",
  `---\ntier: project\ntags: [项目/demo]\nupdated: 2026-11-21\n---\n# demo 二期改名\n\n- 结论：二期范围放在 Q2（改动触发重建）\n`,
);
const idx3 = loadIndex(BOOK);
const afterTitle = (idx3.docs.find((d) => d.rel.includes("demo-二期")) || {}).title || "";
check("文件改动后索引重建", beforeTitle !== afterTitle && /改名/.test(afterTitle), `${beforeTitle} → ${afterTitle}`);

// ---------- 2) 单一 hits：不再分「你的事 / 知识库」 ----------
const mem = searchBook(BOOK, "demo 服务迁移 迁移总工时");
check("内存页命中 direct", mem.meta.confidence === "direct", `${mem.meta.confidence} cov=${mem.meta.coverage}`);
check(
  "返回结构只有 hits/connected/meta",
  Object.keys(mem).sort().join(",") === "connected,hits,meta",
  Object.keys(mem).join(","),
);
check(
  "meta 无 kbOnly/kbHits 字段",
  !("kbOnly" in mem.meta) && !("kbHits" in mem.meta),
  Object.keys(mem.meta).join(","),
);

// book 里的普通页（含 kb/ 目录下的页）一律按同一套 hits 返回，没有第二个桶
const kbPage = searchBook(BOOK, "一致性哈希 负载均衡");
check(
  "book 内 kb/ 页照常进 hits",
  kbPage.hits.some((h) => h.file.startsWith("kb/")),
  kbPage.hits.map((h) => h.file).join(","),
);

// ---------- 3) 关联召回 ----------
const cards = buildCards(BOOK);
const idx = loadIndex(BOOK);
const ctx = buildLinkContext(BOOK, { cards, docs: idx.docs });
const seeds = ["20-projects/demo-服务迁移.md"];
const conn = connectedPages(seeds, ctx, { max: 2 });
check("同标签带出关联页", conn.some((c) => c.rel.includes("demo-二期")), conn.map((c) => c.rel).join(","));
check("关联页带 why", conn.every((c) => c.why && c.why.length > 0), conn.map((c) => c.why).join(" | "));

const withConn = searchBook(BOOK, "demo 迁移 总工时", { connected: 2, linkCtx: ctx });
check("检索结果附带关联页", withConn.connected.length >= 1, `conn=${withConn.connected.length}`);
check("关联页不混入 hits", withConn.hits.every((h) => !withConn.connected.some((c) => c.rel === h.file)));

// 替代链关联
const oldD = write({ bookDir: BOOK, tier: "decision", title: "用方案 A", text: "理由：A 改动最小，备选 B 需要重做模板，成本更高。" });
const newD = write({
  bookDir: BOOK,
  tier: "decision",
  title: "改用方案 B",
  text: "理由：A 在压测阶段测不过，B 已验证可行；回到 A 被否。",
  supersedes: path.basename(oldD.file),
});
const cards2 = buildCards(BOOK);
const idxA = loadIndex(BOOK);
const ctx2 = buildLinkContext(BOOK, { cards: cards2, docs: idxA.docs });
const oldRel = cards2.find((c) => c.rel.includes(path.basename(oldD.file, ".md"))).rel;
const perma = connectedPages([oldRel], ctx2, { max: 3 });
check("替代链带出新旧", perma.some((c) => c.rel.includes(path.basename(newD.file, ".md"))), perma.map((c) => c.rel).join(","));

// ---------- 4) 经验卡长技能 ----------
const LID = pit.id;
record(BOOK, [LID], "searched", { date: "2026-11-20" });
record(BOOK, [LID], "searched", { date: "2026-11-20" });
record(BOOK, [LID], "searched", { date: "2026-11-21" });
record(BOOK, [LID], "offered", { date: "2026-11-21" });
const ev = evaluate(BOOK, { minSearched: 3, minDays: 2 });
check("达阈值 → 列入升级", ev.promotions.some((p) => p.id === LID), JSON.stringify(ev.promotions));

const pr = promote(BOOK, LID);
check("升级写出技能页", pr.ok === true && fs.existsSync(pr.file), pr.file || pr.reason);
const skillText = pr.ok ? fs.readFileSync(pr.file, "utf8") : "";
check("技能页标 draft + 含正确做法", /status:\s*draft/.test(skillText) && /正确做法/.test(skillText));
const skills = listSkills(BOOK);
check("listSkills 列出技能", skills.length === 1 && skills[0].draft === true, JSON.stringify(skills));

const pr2 = promote(BOOK, LID);
check("重复升级跳过", pr2.ok === false && pr2.reason === "exists");

const decay = evaluate(BOOK, { decayDays: 30, now: new Date("2027-01-15T00:00:00Z") });
check("久未用 → 列入沉降", decay.decayed.some((d) => d.id === LID), JSON.stringify(decay.decayed));

// ---------- 清理 ----------
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
