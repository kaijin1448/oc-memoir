// test/lessons-auto.mjs — 经验卡自动草拟（autoDraft）：阈值 / 上限 / 幂等 / cards 过滤 / 搜索回执
// 只用独立临时 book，不碰真实册。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scaffold } from "../lib/store.js";
import { record, autoDraft, loadLessons, evaluate } from "../lib/lessons.js";
import { buildCards } from "../lib/cards.js";
import { searchBook } from "../lib/search.js";
import { buildTools } from "../lib/tools.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-lessons-auto-"));
const BOOK = path.join(TMP, "memory");
scaffold(BOOK);

const SKILLS_DIR = path.join(BOOK, "50-weekly", "skills");
const skillFiles = () => {
  try {
    return fs.readdirSync(SKILLS_DIR).filter((f) => f.endsWith(".md"));
  } catch {
    return [];
  }
};

function pitfall(id, token, title) {
  fs.mkdirSync(path.join(BOOK, "ref"), { recursive: true });
  fs.writeFileSync(
    path.join(BOOK, "ref", id + ".md"),
    [
      "---",
      "tier: pitfall",
      "tags: [记忆/自动草拟]",
      "updated: 2026-11-01",
      "---",
      "",
      `# ${id} ${title}`,
      "",
      `- 现象：${token} 导出时报错，直读只拿到密文。`,
      `- 正确做法：改用白名单进程取明文，再处理 ${token}。`,
      "",
    ].join("\n"),
    "utf8",
  );
}

// ---------- 1) searched=2（跨 2 天）不草拟 ----------
record(BOOK, ["PT-A"], "searched", { date: "2026-11-01" });
record(BOOK, ["PT-A"], "searched", { date: "2026-11-02" });
const before = autoDraft(BOOK, { ids: ["PT-A"] });
check("searched=2 且跨 2 天 → 不草拟", before.length === 0 && skillFiles().length === 0, JSON.stringify(before));

// ---------- 2) searched=3 且跨 2 天 → 草拟 ----------
pitfall("PT-A", "alphazeroq", "导出模板取明文");
record(BOOK, ["PT-A"], "searched", { date: "2026-11-03" });
const d1 = autoDraft(BOOK, { ids: ["PT-A"] });
check(
  "searched=3 且跨 2 天 → 草拟 1 条",
  d1.length === 1 && d1[0].id === "PT-A" && fs.existsSync(d1[0].file || ""),
  JSON.stringify(d1),
);
const draftText = d1.length ? fs.readFileSync(d1[0].file, "utf8") : "";
check("草拟页带 status: draft", /status:\s*draft/.test(draftText));
check("草拟页正文来自原 pitfall 页", /现象/.test(draftText) && /alphazeroq/.test(draftText));
check("草拟后 lessons 记 promoted", loadLessons(BOOK).lessons["PT-A"].promoted === true);

// ---------- 3) 单天多次（searched=5 但仅 1 天）不草拟 ----------
for (let i = 0; i < 5; i++) record(BOOK, ["PT-C"], "searched", { date: "2026-11-05" });
const dC = autoDraft(BOOK, { ids: ["PT-C"] });
check("单天 searched=5 → 不草拟", dC.length === 0, JSON.stringify(dC));

// ---------- 4) 上限：5 个达标、max=3 → 只草拟 3 ----------
const capIds = ["PT-D1", "PT-D2", "PT-D3", "PT-D4", "PT-D5"];
capIds.forEach((id, i) => {
  pitfall(id, "capzeroq" + i, "上限测试 " + id);
  record(BOOK, [id], "searched", { date: "2026-11-06" });
  record(BOOK, [id], "searched", { date: "2026-11-07" });
  record(BOOK, [id], "searched", { date: "2026-11-07" });
});
const beforeCap = skillFiles().length;
const dCap = autoDraft(BOOK, { ids: capIds, max: 3 });
check("max=3 只草拟 3 条", dCap.length === 3 && skillFiles().length - beforeCap === 3, JSON.stringify(dCap.map((d) => d.id)));
const leftOver = capIds.filter((id) => !dCap.some((d) => d.id === id));
check("其余达标项保留未升级", leftOver.length === 2 && leftOver.every((id) => loadLessons(BOOK).lessons[id].promoted !== true), leftOver.join(","));

// ---------- 5) 幂等：同 id 再跑不重复 ----------
const again = autoDraft(BOOK, { ids: ["PT-A", ...dCap.map((d) => d.id)] });
check("重复草拟不产生新页", again.length === 0, JSON.stringify(again));

// ---------- 6) ids 为空不做全量扫描 ----------
record(BOOK, ["PT-B"], "searched", { date: "2026-11-08" });
record(BOOK, ["PT-B"], "searched", { date: "2026-11-09" });
record(BOOK, ["PT-B"], "searched", { date: "2026-11-10" });
const evB = evaluate(BOOK).promotions.some((p) => p.id === "PT-B");
const empty = autoDraft(BOOK, { ids: [] });
check("ids 为空 → 空数组且不升级其它达标项", evB && empty.length === 0, JSON.stringify(empty));

// ---------- 7) cards 排除 draft，但检索能命中 ----------
const cards = buildCards(BOOK);
check(
  "buildCards 不含 50-weekly/skills/ 的 draft",
  cards.every((c) => !/^50-weekly\/skills\//.test(c.rel)),
  cards.filter((c) => /^50-weekly\/skills\//.test(c.rel)).map((c) => c.rel).join(","),
);
const sRes = await searchBook(BOOK, "alphazeroq", { limit: 8 });
check(
  "searchBook 能命中 draft 页",
  sRes.hits.some((h) => /50-weekly[\\/]skills[\\/]/.test(h.file)),
  sRes.hits.map((h) => h.file).join(","),
);

// ---------- 8) 源页用加粗小标题（无「现象：」行）→ 草拟正文仍非空 ----------
fs.writeFileSync(
  path.join(BOOK, "ref", "PT-BOLD.md"),
  [
    "---",
    "tier: decision",
    "tags: [加粗小标题]",
    "updated: 2026-11-13",
    "---",
    "",
    "# 20261113-01 加粗小标题也能抽出正文",
    "",
    "## 取舍",
    "",
    "**默认导出形态**",
    "- 单文件双形态用 `{ id, server, setup }` 三合一，不是函数上挂属性。",
    "- 纯函数默认导出在 V2 直接失败，schema 校验即报错。",
    "",
    "**hook 名完全不同**",
    "- V1 用 chat.message，V2 用 prompt / context。",
    "",
  ].join("\n"),
  "utf8",
);
record(BOOK, ["PT-BOLD"], "searched", { date: "2026-11-13" });
record(BOOK, ["PT-BOLD"], "searched", { date: "2026-11-14" });
record(BOOK, ["PT-BOLD"], "searched", { date: "2026-11-14" });
const dBold = autoDraft(BOOK, { ids: ["PT-BOLD"] });
const boldText = dBold.length ? fs.readFileSync(dBold[0].file, "utf8") : "";
const boldBody = boldText.split(/^# 技能：.*$/m)[1] || "";
check(
  "加粗小标题源页 → 草拟正文非空且含源页关键句",
  dBold.length === 1 && /三合一，不是函数上挂属性/.test(boldText) && !/^- 来源条目：PT-BOLD$/m.test(boldBody),
  dBold.length ? boldText.split("\n").slice(9, 12).join(" | ") : JSON.stringify(dBold),
);

// ---------- 9) 源页抽不出正文 → 不生成技能页 ----------
fs.writeFileSync(
  path.join(BOOK, "ref", "PT-HOLLOW.md"),
  ["---", "tier: decision", "updated: 2026-11-15", "---", "", "# 20261115-01 只有一个标题", ""].join("\n"),
  "utf8",
);
record(BOOK, ["PT-HOLLOW"], "searched", { date: "2026-11-15" });
record(BOOK, ["PT-HOLLOW"], "searched", { date: "2026-11-16" });
record(BOOK, ["PT-HOLLOW"], "searched", { date: "2026-11-16" });
const beforeHollow = skillFiles().length;
const dHollow = autoDraft(BOOK, { ids: ["PT-HOLLOW"] });
check(
  "抽不出正文 → 不生成技能页",
  dHollow.length === 0 && skillFiles().length === beforeHollow && loadLessons(BOOK).lessons["PT-HOLLOW"].promoted !== true,
  JSON.stringify(dHollow),
);

// ---------- 10) 回执：命中达标页且发生草拟时才追加一行 ----------
pitfall("PT-R", "deltaqueryq", "回执测试达标页");
record(BOOK, ["PT-R"], "searched", { date: "2026-11-11" });
record(BOOK, ["PT-R"], "searched", { date: "2026-11-12" });
pitfall("PT-N", "epsilonqueryq", "回执测试不达标页");

const tools = buildTools({ getBookDir: () => BOOK, log: () => {} });
const searchTool = tools.find((t) => t.name === "memory_search");
const hitReceipt = await searchTool.execute({ query: "deltaqueryq" });
check(
  "达标命中 → 回执含「已草拟技能页」",
  /已草拟技能页 1 条/.test(hitReceipt.content) && /status: draft/.test(hitReceipt.content),
  hitReceipt.content.split("\n").slice(-1)[0],
);
const missReceipt = await searchTool.execute({ query: "epsilonqueryq" });
check(
  "不达标命中 → 回执不含「已草拟技能页」",
  !/已草拟技能页/.test(missReceipt.content),
  missReceipt.content.split("\n")[0],
);

// ---------- 清理 ----------
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
