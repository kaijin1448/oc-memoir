// test/validity.mjs — 取代链的「有效期窗口」与 as_of 时点检索
//
// 覆盖：
//   1. write(supersedes) 给旧页写结构化三字段（status/valid_from/invalidated_at/superseded_by），⚠️ 标记保留
//   2. valid_from 回落：旧页 frontmatter 的 updated → 文件 mtime
//   3. as_of 早于失效日：旧页不加作废惩罚；as_of 晚于失效日：加惩罚并被排到后面
//   4. 不传 as_of：与旧行为一致（已作废页扣 2 分，仍可查）
//   5. 老页无结构化字段：降级为「一直有效」，不报错
//   6. index.js 解析三字段 + frontmatter 改动能触发索引重建
//   7. memory_search 工具面：as_of 透传、回执写明时点

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scaffold, write, today, markSuperseded } from "../lib/store.js";
import { buildIndex, loadIndex } from "../lib/index.js";
import { searchBook } from "../lib/search.js";
import { buildTools } from "../lib/tools.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-validity-"));

// ---------- 1. 写入侧：write(supersedes) ----------
const BOOK = path.join(TMP, "book1");
scaffold(BOOK);

const oldDec = write({
  bookDir: BOOK,
  tier: "decision",
  title: "缓存层原来用进程内 Map",
  text: "理由：进程内 Map 够快，单机场景不需要额外进程，过期靠 TTL 清理即可。",
});
const newDec = write({
  bookDir: BOOK,
  tier: "decision",
  title: "缓存层改用 JSON 索引文件",
  text: "理由：要能 git diff、能跨进程复用，Map 换掉；代价是多一次文件读，可接受。",
  supersedes: oldDec.file,
});
check("write 旧页成功", oldDec.ok === true, oldDec.file);
check("write 新页 + supersedes 成功", newDec.ok === true && newDec.superseded && newDec.superseded.ok === true);

const oldText = fs.readFileSync(oldDec.file, "utf8");
const oldRel = path.relative(BOOK, oldDec.file).replace(/\\/g, "/");
const newRel = path.relative(BOOK, newDec.file).replace(/\\/g, "/");
const fmOf = (t) => (t.match(/^---\r?\n([\s\S]*?)\r?\n---/) || [])[1] || "";
const ofm = fmOf(oldText);
const field = (k, src = ofm) => (src.match(new RegExp("^" + k + "\\s*:\\s*(.+)$", "m")) || [])[1] || "";

check("旧页 status: superseded", field("status") === "superseded", field("status"));
check("旧页 valid_from = 原 updated（当日）", field("valid_from") === today(), field("valid_from"));
check("旧页 invalidated_at = 当日", field("invalidated_at") === today(), field("invalidated_at"));
check("旧页 superseded_by = 新页相对路径", field("superseded_by") === newRel, `${field("superseded_by")} vs ${newRel}`);
check("旧页保留人眼用的 ⚠️ 标记", /^> ⚠️ \d{4}-\d{2}-\d{2} 作废，替代 → /m.test(oldText));
check("旧页标记只出现一次", (oldText.match(/作废[，,]\s*替代/g) || []).length === 1);
const nfm = fmOf(fs.readFileSync(newDec.file, "utf8"));
check("新页 frontmatter 带 valid_from", field("valid_from", nfm) === today(), field("valid_from", nfm));

// valid_from 回落：旧页 updated 是更早日期且没有 valid_from
const legacy = path.join(BOOK, "30-decisions", "20250101-01-更早的旧页.md");
fs.writeFileSync(
  legacy,
  ["---", "tier: decision", "updated: 2025-05-05", "---", "", "# 20250101-01 更早的旧页", "", "正文。"].join("\n"),
  "utf8",
);
markSuperseded(BOOK, legacy, newRel, "2026-06-01");
const lfm = fmOf(fs.readFileSync(legacy, "utf8"));
check("valid_from 取旧页 updated（无则 mtime）", field("valid_from", lfm) === "2025-05-05", field("valid_from", lfm));
check("invalidated_at 用传入 stamp", field("invalidated_at", lfm) === "2026-06-01", field("invalidated_at", lfm));

// 已在正文标过作废、但缺结构化字段的页：补字段、不重复插标记
const marked = path.join(BOOK, "30-decisions", "20250202-01-只标了文字.md");
fs.writeFileSync(
  marked,
  ["# 20250202-01 只标了文字", "", "> ⚠️ 2026-02-02 作废，替代 → " + newRel, "", "正文。"].join("\n"),
  "utf8",
);
markSuperseded(BOOK, marked, newRel, "2026-02-02");
const mtext = fs.readFileSync(marked, "utf8");
check("缺 frontmatter 的旧页补出三字段", /^invalidated_at:\s*2026-02-02/m.test(mtext) && /^status:\s*superseded/m.test(mtext));
check("不重复插 ⚠️ 标记", (mtext.match(/作废[，,]\s*替代/g) || []).length === 1);

// ---------- 2~5. 检索侧：as_of ----------
const BOOK2 = path.join(TMP, "book2");
scaffold(BOOK2);
const OLD_REL = "30-decisions/20260101-01-烧结温度定1150.md";
const NEW_REL = "30-decisions/20260401-01-烧结温度定1200.md";
const OLD_ABS = path.join(BOOK2, OLD_REL);
const NEW_ABS = path.join(BOOK2, NEW_REL);
fs.writeFileSync(
  OLD_ABS,
  [
    "---",
    "tier: decision",
    "status: superseded",
    "valid_from: 2026-01-01",
    "invalidated_at: 2026-03-01",
    "superseded_by: " + NEW_REL,
    "updated: 2026-03-01",
    "---",
    "> ⚠️ 2026-03-01 作废，替代 → " + NEW_REL,
    "",
    "# 20260101-01 烧结温度定 1150",
    "",
    "烧结温度 1150 度，保温两小时。",
    "",
  ].join("\n"),
  "utf8",
);
fs.writeFileSync(
  NEW_ABS,
  [
    "---",
    "tier: decision",
    "valid_from: 2026-04-01",
    "updated: 2026-04-01",
    "---",
    "",
    "# 20260401-01 烧结温度定 1200",
    "",
    "烧结温度 1200 度，保温两小时。",
    "",
  ].join("\n"),
  "utf8",
);
// 老格式：只有正文 ⚠️ 标记，没有结构化字段
const LEGACY_REL = "30-decisions/20260101-02-老格式作废页.md";
fs.writeFileSync(
  path.join(BOOK2, LEGACY_REL),
  [
    "# 20260101-02 老格式作废页",
    "",
    "> ⚠️ 2026-03-01 作废，替代 → " + NEW_REL,
    "",
    "烧结温度 1100 度，保温两小时。",
    "",
  ].join("\n"),
  "utf8",
);

const pick = (hits, name) => hits.find((h) => String(h.file).includes(name));
const q = "烧结温度";

// 不传 as_of：旧行为（作废页扣 2 分、仍可查）
const noAsOf = searchBook(BOOK2, q, { limit: 5 });
const hOld0 = pick(noAsOf.hits, "烧结温度定1150");
const hNew0 = pick(noAsOf.hits, "烧结温度定1200");
check("无 as_of：已作废页仍返回", !!hOld0 && !!hNew0);
check("无 as_of：已作废页标 ⚠️", !!hOld0 && hOld0.superseded === true);
check("无 as_of：作废惩罚 = 2", !!hOld0 && hOld0.penalty === 2, hOld0 && `penalty=${hOld0.penalty}`);
check("无 as_of：meta.asOf 为空", noAsOf.meta.asOf === "");

// as_of 早于失效日：旧页当时有效，不加惩罚
const before = searchBook(BOOK2, q, { limit: 5, asOf: "2026-02-01" });
const hOldB = pick(before.hits, "烧结温度定1150");
check("as_of 早于失效日：旧页 normal 返回", !!hOldB);
check("as_of 早于失效日：旧页无作废惩罚", !!hOldB && hOldB.penalty === 0, hOldB && `penalty=${hOldB.penalty}`);
check("as_of 早于失效日：validAtAsOf=true", !!hOldB && hOldB.validAtAsOf === true);
check("as_of 早于失效日：meta.asOf 记录时点", before.meta.asOf === "2026-02-01");

// as_of 晚于失效日：旧页按已失效处理，加惩罚且排到新页后面
const after = searchBook(BOOK2, q, { limit: 5, asOf: "2026-05-01" });
const hOldA = pick(after.hits, "烧结温度定1150");
const hNewA = pick(after.hits, "烧结温度定1200");
check("as_of 晚于失效日：旧页仍返回", !!hOldA);
check("as_of 晚于失效日：旧页加作废惩罚", !!hOldA && hOldA.penalty === 2, hOldA && `penalty=${hOldA.penalty}`);
check("as_of 晚于失效日：validAtAsOf=false", !!hOldA && hOldA.validAtAsOf === false);
check(
  "as_of 晚于失效日：有效的新页排在前",
  !!hNewA && after.hits.indexOf(hNewA) < after.hits.indexOf(hOldA),
  after.hits.map((h) => h.file).join(" > "),
);

// 老页无字段：invalidated_at 缺失 → 视为一直有效
const hLegacy = pick(before.hits.concat(after.hits), "老格式作废页");
check("老页无 invalidated_at：解析不报错", !!hLegacy);
check("老页无 invalidated_at：视为一直有效（无惩罚）", !!hLegacy && hLegacy.penalty === 0, hLegacy && `penalty=${hLegacy.penalty}`);

// ---------- 6. 索引解析 + 重建 ----------
const idx = buildIndex(BOOK2);
const recOld = idx.docs.find((d) => d.rel === OLD_REL);
check("index 解析 valid_from", !!recOld && recOld.valid_from === "2026-01-01", recOld && recOld.valid_from);
check("index 解析 invalidated_at", !!recOld && recOld.invalidated_at === "2026-03-01", recOld && recOld.invalidated_at);
check("index 解析 superseded_by", !!recOld && recOld.superseded_by === NEW_REL, recOld && recOld.superseded_by);
const recLegacy = idx.docs.find((d) => d.rel === LEGACY_REL);
check("index 老页字段为空串（降级）", !!recLegacy && recLegacy.valid_from === "" && recLegacy.invalidated_at === "");

loadIndex(BOOK2, { force: true });
fs.writeFileSync(
  OLD_ABS,
  fs.readFileSync(OLD_ABS, "utf8").replace("invalidated_at: 2026-03-01", "invalidated_at: 2026-03-09") + "\n",
  "utf8",
);
const idx2 = loadIndex(BOOK2);
const recOld2 = idx2.docs.find((d) => d.rel === OLD_REL);
check("frontmatter 改动触发索引重建", !!recOld2 && recOld2.invalidated_at === "2026-03-09", recOld2 && recOld2.invalidated_at);

// ---------- 7. 工具面 ----------
const tools = buildTools({ getBookDir: () => BOOK2, log: () => {}, getStrict: () => false });
const searchTool = tools.find((t) => t.name === "memory_search");
check("memory_search 暴露 as_of 参数", !!searchTool && !!searchTool.input.properties.as_of);
const res = await searchTool.execute({ query: q, as_of: "2026-05-01", limit: 5 });
const content = String(res.content || "");
check("工具回执写明时点", content.includes("按 2026-05-01 时点检索"), content.split("\n")[0]);
check("工具命中里失效页标 ⚠️", /2026-03-09 起已作废|2026-03-01 起已作废/.test(content));
const res2 = await searchTool.execute({ query: q, as_of: "2026-02-01", limit: 5 });
check("工具命中里当时有效页标 ✓", /按 2026-02-01 时点仍有效/.test(String(res2.content || "")));
const res3 = await searchTool.execute({ query: q, limit: 5 });
check("不传 as_of 时无时点字样", !String(res3.content || "").includes("时点检索"));

// 清理
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
