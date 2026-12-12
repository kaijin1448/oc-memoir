// test/health.mjs — 索引硬闸(a) / modified 时间戳(b) / 协议纪律(c/d) / doctor 新提示
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { write, indexHealth, INDEX_MAX_LINES, INDEX_MAX_BYTES } from "../lib/store.js";
import { buildCards, standingIndex } from "../lib/cards.js";
import { searchBook } from "../lib/search.js";
import { initBook } from "../lib/init.js";
import { PROTOCOL_SHORT } from "../lib/protocol.js";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "cli.js");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-health-"));
const BOOK = path.join(TMP, "memory");
initBook(BOOK);

// ---------- a1：MEMORY.md 每写一次不再多一行空白 ----------
for (let i = 1; i <= 3; i++) {
  write({ bookDir: BOOK, tier: "note", text: `第 ${i} 件完成的事，有产出的一行记录` });
}
const mem = fs.readFileSync(path.join(BOOK, "MEMORY.md"), "utf8");
check("MEMORY.md 结尾只有一个换行（不再累积空白行）", !/\n\n$/.test(mem), JSON.stringify(mem.slice(-24)));
check("MEMORY.md 不超限", indexHealth(mem).over === false, `空白 ${indexHealth(mem).blankLines} 行`);

// ---------- a2：indexHealth 上限 ----------
const mk = (n) => Array.from({ length: n }, (_, i) => `line-${i}`).join("\n");
check(
  `indexHealth：${INDEX_MAX_LINES + 1} 行 over=true`,
  indexHealth(mk(INDEX_MAX_LINES + 1)).over === true,
  JSON.stringify(indexHealth(mk(INDEX_MAX_LINES + 1))),
);
check(`indexHealth：${INDEX_MAX_LINES} 行 over=false`, indexHealth(mk(INDEX_MAX_LINES)).over === false);
check(
  `indexHealth：${INDEX_MAX_BYTES + 400} 字节 over=true`,
  indexHealth("x".repeat(INDEX_MAX_BYTES + 400)).over === true,
  String(indexHealth("x".repeat(INDEX_MAX_BYTES + 400)).bytes),
);
check("indexHealth 统计空白行", indexHealth("a\n\n  \nb").blankLines === 2);

// ---------- a3：站立索引条数上限 ----------
const CBOOK = path.join(TMP, "cardsbook");
initBook(CBOOK);
write({ bookDir: CBOOK, tier: "project", title: "甲项目口径", text: "结论：甲项目口径定稿，按月汇总。" });
write({ bookDir: CBOOK, tier: "project", title: "乙项目口径", text: "结论：乙项目口径定稿，按周汇总。" });
write({ bookDir: CBOOK, tier: "project", title: "丙项目口径", text: "结论：丙项目口径定稿，按日汇总。" });
write({ bookDir: CBOOK, tier: "project", title: "丁项目口径", text: "结论：丁项目口径定稿，按季汇总。" });
const cards = buildCards(CBOOK);
const capped = standingIndex(cards, { maxEntries: 3 });
check("4 张有效卡片 maxEntries=3 → count=3", capped.count === 3, `count=${capped.count}`);
check("maxEntries=3 → truncated=true", capped.truncated === true);
check("maxEntries=3 → rels 与行数一致", capped.rels.length === capped.count);
const full = standingIndex(cards, {});
check("默认 maxEntries 下不截断", full.truncated === false && full.count === cards.length, `count=${full.count}/${cards.length}`);

// ---------- b：modified 时间戳 ----------
const DEC = write({
  bookDir: BOOK,
  tier: "decision",
  title: "索引有上限但内容不截断",
  text: "理由：MEMORY.md 是索引不是内容，超限只提示不删；截断会丢人写的段落，合并由人决定。",
});
check("decision 写入成功", DEC.ok === true, DEC.reason || "");
const decText = fs.readFileSync(DEC.file, "utf8");
const decMod = (decText.match(/^modified:\s*(.+)$/m) || [])[1] || "";
check("decision frontmatter 有 ISO modified", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(decMod), decMod);

write({ bookDir: BOOK, tier: "project", title: "健康检查项目", text: "结论：项目页首次写入，验证 modified 落文件头。" });
const projFile = path.join(BOOK, "20-projects", "健康检查项目.md");
const projText = fs.readFileSync(projFile, "utf8");
check("project 无 frontmatter 时插入文件头 modified", /^---\n[\s\S]*?^modified:\s*\d{4}-\d{2}-\d{2}T/m.test(projText), projText.slice(0, 60).replace(/\n/g, "\\n"));
check("project 只插了一个 modified 字段", (projText.match(/^modified:/gm) || []).length === 1);

// 老页（已有 frontmatter、没有 # 标题）追加一段：modified 走覆盖分支
fs.writeFileSync(
  path.join(BOOK, "20-projects", "健康检查项目二.md"),
  "---\ntier: project\nmodified: 2020-01-01T00:00:00.000Z\n---\n",
  "utf8",
);
const w2 = write({ bookDir: BOOK, tier: "project", title: "健康检查项目二", text: "结论：老页追加一段，modified 应刷新成新时间。" });
check("project 老页追加成功", w2.ok === true, w2.reason || "");
const proj2 = fs.readFileSync(path.join(BOOK, "20-projects", "健康检查项目二.md"), "utf8");
check("modified 被覆盖成新时间（不是 2020 旧值）", /^modified:\s*\d{4}-\d{2}-\d{2}T/m.test(proj2) && !/2020-01-01T/.test(proj2));
check("覆盖后仍只有一个 modified 字段", (proj2.match(/^modified:/gm) || []).length === 1, proj2.slice(0, 70).replace(/\n/g, "\\n"));
check("追加的正文落了盘", /老页追加一段/.test(proj2));

const hitRes = searchBook(BOOK, "索引上限 内容不截断 合并由人决定");
const decHit = (hitRes.hits || []).find((h) => String(h.file).includes("30-decisions"));
check("searchBook 命中 decision", !!decHit, `${(hitRes.hits || []).length} 命中`);
check("命中对象带 hit.modified", !!decHit && /^\d{4}-\d{2}-\d{2}T/.test(String(decHit.modified)), decHit && decHit.modified);

const cards2 = buildCards(BOOK);
const projCard = cards2.find((c) => c.rel.includes("20-projects/健康检查项目"));
check("卡片对象带 modified", !!projCard && /^\d{4}-\d{2}-\d{2}T/.test(projCard.modified), projCard && projCard.modified);

// note/preference 是聚合文件，没有文件级 modified（README 已知限制）
write({ bookDir: BOOK, tier: "preference", text: "健康检查：偏好不加文件级时间戳" });
const prefText = fs.readFileSync(path.join(BOOK, "10-profile", "preferences.md"), "utf8");
check("preference 无文件级 modified", !/^modified:/m.test(prefText));

// ---------- c/d：协议纪律 ----------
const len = [...PROTOCOL_SHORT].length;
check("PROTOCOL_SHORT 含「不记」", PROTOCOL_SHORT.includes("不记"));
check("PROTOCOL_SHORT 含「代码库」", PROTOCOL_SHORT.includes("代码库"));
check("PROTOCOL_SHORT 含「提示」", PROTOCOL_SHORT.includes("提示"));
check("PROTOCOL_SHORT 含「hook」", PROTOCOL_SHORT.includes("hook"));
check("PROTOCOL_SHORT 长度 < 800", len < 800, `${len} 字`);

// ---------- doctor：MEMORY.md 超限只 WARN，不当硬错 ----------
const dBook = path.join(TMP, "doctorbook");
initBook(dBook);
write({ bookDir: dBook, tier: "project", title: "体检用项目", text: "结论：这个项目只是为了让 doctor 有卡片可解析。" });
const dMem = path.join(dBook, "MEMORY.md");
const filler = Array.from({ length: 250 }, (_, i) => `- 填充行 ${i}`).join("\n");
fs.writeFileSync(dMem, fs.readFileSync(dMem, "utf8") + filler + "\n", "utf8");

let dj = null;
try {
  dj = JSON.parse(execFileSync(process.execPath, [CLI, "doctor", "--json", "--book", dBook], { encoding: "utf8" }));
} catch (e) {
  dj = JSON.parse((e.stdout || "") + (e.stderr || ""));
}
const overCheck = ((dj && dj.checks) || []).find((c) => c.name === "MEMORY.md 未超限");
check("doctor --json 可解析", !!dj && Array.isArray(dj.checks));
check("doctor 有「MEMORY.md 未超限」检查项", !!overCheck, overCheck ? overCheck.detail : "缺失");
check("250 行 MEMORY.md → 该项 ok=false", !!overCheck && overCheck.ok === false, overCheck && String(overCheck.detail));
check("超限不是硬错（doctor ok=true）", dj.ok === true, ((dj.checks || []).filter((c) => !c.ok).map((c) => c.name).join(",")));
check("doctor 有「无陈旧页」检查项", ((dj && dj.checks) || []).some((c) => c.name === "无陈旧页"));

const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} passed`);
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}
process.exit(passed === results.length ? 0 : 1);
