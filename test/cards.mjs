// test/cards.mjs — 卡片索引 / 提及召回 / 检索回执 / 规则自动生成（纯函数层）
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scaffold, write, today } from "../lib/store.js";
import { buildCards, standingIndex, matchMentions, recallCards, deriveAliases } from "../lib/cards.js";
import { searchBook } from "../lib/search.js";
import { appendAutoRule, backfillRules, deriveTokens } from "../lib/rules.js";
import { loadBook } from "../lib/book.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-cards-"));
const BOOK = path.join(TMP, "memory");
scaffold(BOOK);

// ---------- 造数据 ----------
write({
  bookDir: BOOK,
  tier: "decision",
  title: "选 Markdown 而不是 SQLite 做记忆体",
  text: "理由：可读可 git，零依赖；备选是 SQLite + 向量检索，被否因为单机体量不需要。",
});
write({
  bookDir: BOOK,
  tier: "project",
  title: "demo 服务迁移",
  text: "结论：迁移总工时 1200 小时，含复核 1350 小时。",
});
write({ bookDir: BOOK, tier: "preference", text: "输出用中文，结论先行" });
fs.writeFileSync(
  path.join(BOOK, "20-projects", "QX-Z01服务三方案.md"),
  "# 项目 · QX-Z01 服务三方案容量评估（缓存）\n\n标签：`#项目/QX-Z01` `#口径/成本`\n更新：2026-10-26\n\n## 目标\n三方案对比。\n\n结论：方案 C 最优。\n",
  "utf8",
);

// ---------- 卡片 ----------
const cards = buildCards(BOOK);
check("识别三个档位", ["preference", "project", "decision"].every((t) => cards.some((c) => c.tier === t)), `${cards.length} 张`);
const dec = cards.find((c) => c.tier === "decision");
check("决策标题去掉编号前缀", /^选 Markdown/.test(dec.title), dec.title);
check("决策日期来自文件名", dec.date === today(), dec.date);
check("项目卡读到结论行", cards.find((c) => c.rel.includes("demo")).summary.join("").includes("1200"));
const asz = cards.find((c) => c.rel.includes("QX-Z01"));
check("标签进别名", asz.aliases.some((a) => a.text === "qx-z01"), asz.aliases.map((a) => a.text).join("|"));

// ---------- 会话索引 ----------
const si = standingIndex(cards, { maxChars: 400 });
check("索引不超预算", si.block.length <= 400, `${si.block.length} chars`);
check("索引含偏好与决策", si.block.includes("preference") && si.block.includes("decision"));
check("索引为空时返回空块", standingIndex([], { maxChars: 400 }).block === "");

// ---------- 提及召回 ----------
const m1 = matchMentions(cards, "选 Markdown 而不是 SQLite 做记忆体 这事后来怎么定的？");
check("提到全名 → 命中决策", m1.length === 1 && m1[0].card.tier === "decision");
const m2 = matchMentions(cards, "QX-Z01 那个方案呢");
check("提到短名 → 命中项目", m2.length >= 1 && m2[0].card.rel.includes("QX-Z01"));
const m3 = matchMentions(cards, "成本 项目 状态");
check("通用词不误召回", m3.length === 0, m3.map((x) => x.card.title).join(","));
const rc = recallCards({ cards, text: "demo 服务迁移 现在什么情况", max: 2, maxChars: 600 });
check("召回块带路径与结论", /20-projects/.test(rc.block) && /1200/.test(rc.block));

// ---------- 检索回执 ----------
const direct = searchBook(BOOK, "demo 服务迁移 迁移总工时");
check("检索 direct", direct.meta.confidence === "direct", `${direct.meta.confidence} cov=${direct.meta.coverage}`);
const rel = searchBook(BOOK, "demo 的量子色动力学与超弦理论");
check("检索 related", rel.meta.confidence === "related", `${rel.meta.confidence} cov=${rel.meta.coverage}`);
const none = searchBook(BOOK, "量子色动力学");
check("检索 none", none.meta.confidence === "none" && none.hits.length === 0);
const byTier = searchBook(BOOK, "Markdown SQLite", { tier: "project" });
check("按档位过滤", byTier.hits.every((h) => h.tier === "project"));

// ---------- 规则自动生成 ----------
check("特征词过滤停用词", !deriveTokens({ title: "问题 文件 使用", tags: [] }).includes("问题"));
const pit = write({
  bookDir: BOOK,
  tier: "pitfall",
  title: "WPS COM 复制页复用表格会带纵向合并",
  text: "- 现象：Duplicate 后逐格写文本，表格内容串行\n- 正确做法：新建表再填",
  tags: ["env", "wps"],
});
check("pitfall 写入即生成规则", pit.ok && pit.rule && pit.rule.added === true, JSON.stringify(pit.rule));
const rules = JSON.parse(fs.readFileSync(path.join(BOOK, "recall-rules.json"), "utf8"));
check("规则文件含该条目", rules.rules.some((r) => r.ids.includes(pit.id)));
const again = appendAutoRule(BOOK, { id: pit.id, title: "WPS COM", body: "" });
check("同一条目不重复加规则", again.added === false && again.reason === "exists");

// 存量条目补规则
const extra = "### OLD-12345 存量坑没有规则\n\n- 现象：某个陈旧报错反复出现\n- 正确做法：换个调用方式\n";
fs.writeFileSync(path.join(BOOK, "ref", "OLD-12345.md"), extra, "utf8");
const before = JSON.parse(fs.readFileSync(path.join(BOOK, "recall-rules.json"), "utf8")).rules.length;
const bf = backfillRules(BOOK, loadBook(BOOK));
const after = JSON.parse(fs.readFileSync(path.join(BOOK, "recall-rules.json"), "utf8")).rules.length;
check("backfill 给存量条目补规则", bf.added.some((a) => a.id === "OLD-12345") && after === before + 1, `+${after - before}`);

// ---------- 别名推导 ----------
const al = deriveAliases("项目 · QX-Z01 服务三方案容量评估（缓存）", "QX-Z01服务三方案", ["#项目/QX-Z01"]);
check("别名含 ASCII 短名", al.some((a) => a.text === "qx-z01"));
check("别名不含停用词", !al.some((a) => a.text === "项目"));

// ---------- 取代链 ----------
const oldDec = write({
  bookDir: BOOK,
  tier: "decision",
  title: "用方案 A 做缓存",
  text: "理由：A 改动最小；备选 B 需要重做模板。",
});
const newDec = write({
  bookDir: BOOK,
  tier: "decision",
  title: "改用方案 B 做缓存",
  text: "理由：A 在压测阶段测不过，B 已验证；备选是回到 A，被否。",
  supersedes: path.basename(oldDec.file),
});
check("新决策写入成功", newDec.ok === true && newDec.superseded && newDec.superseded.ok === true, JSON.stringify(newDec.superseded));
const oldText = fs.readFileSync(oldDec.file, "utf8");
check("旧决策被标记作废", /作废[，,]\s*替代\s*→/.test(oldText));
const cards2 = buildCards(BOOK);
const oldCard = cards2.find((c) => c.rel.includes(path.basename(oldDec.file)));
check("旧卡片标记 superseded", oldCard && oldCard.superseded === true);
const si2 = standingIndex(cards2, { maxChars: 1100 });
check("索引不含已作废页", !si2.block.includes("用方案 A 做缓存"));
const mDead = matchMentions(cards2, "用方案 A 做缓存 那事怎么定的");
check("提及召回不返回已作废页", !mDead.some((h) => h.card.superseded));
const sDead = searchBook(BOOK, "用方案 A 做缓存");
check("检索标出已作废", sDead.hits.some((h) => h.superseded === true));

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
