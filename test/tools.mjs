// test/tools.mjs — 存储层 / 检索 / 写入门 的纯函数测试（不依赖宿主）

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scaffold, write, today, slugify, TIERS } from "../lib/store.js";
import { search, tokenize } from "../lib/search.js";
import { MEMORY_MD, PROTOCOL_MD, RULES_TEMPLATE } from "../lib/protocol.js";
import { buildTools } from "../lib/tools.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-tools-"));
const BOOK = path.join(TMP, "memory");

// ---------- scaffold ----------
const made = scaffold(BOOK);
check("scaffold 建出六个分档目录", made.length >= 7, `dirs=${made.length}`);
check("scaffold 幂等", scaffold(BOOK).length === made.length);
check("MEMORY.md 模板有索引段", MEMORY_MD.includes("## 最近 5 条"));
check("协议模板有分档表", PROTOCOL_MD.includes("pitfall") && PROTOCOL_MD.includes("遥测"));
check("规则模板可解析", (() => {
  try {
    return JSON.parse(RULES_TEMPLATE).enabled === true;
  } catch {
    return false;
  }
})());

// ---------- 写入门 ----------
const note = write({ bookDir: BOOK, tier: "note", text: "完成了 XX 工具的第一版" });
check("note 写入成功", note.ok === true && /40-daily/.test(note.file || ""), note.file);

const tel = write({ bookDir: BOOK, tier: "note", text: "构建耗时 1234ms，exit code 0" });
check("遥测快照被拒", tel.ok === false && tel.reason === "telemetry", tel.reason);

const badTier = write({ bookDir: BOOK, tier: "whatever", text: "x" });
check("非法 tier 被拒", badTier.ok === false && badTier.reason === "bad-tier");

const shortDecision = write({ bookDir: BOOK, tier: "decision", text: "用方案 A" });
check("决策缺理由被拒", shortDecision.ok === false && shortDecision.reason === "decision-needs-body");

const dec = write({
  bookDir: BOOK,
  tier: "decision",
  title: "选 Markdown 而不是 SQLite 做记忆体",
  text: "理由：可读可 git，零依赖；备选是 SQLite + 向量检索，被否因为单机体量不需要。",
});
check("decision 写入生成 YYYYMMDD-NN 文件名", dec.ok === true && /30-decisions[\\/]\d{8}-01-/.test(dec.file || ""), dec.file);

const dup = write({
  bookDir: BOOK,
  tier: "decision",
  title: "选 Markdown 而不是 SQLite 做记忆体",
  text: "理由：可读可 git，零依赖；备选是 SQLite + 向量检索，被否因为单机体量不需要。",
});
check("高度重复被拒", dup.ok === false && ["duplicate", "duplicate-marker"].includes(dup.reason), dup.reason);

const pit = write({
  bookDir: BOOK,
  tier: "pitfall",
  title: "PowerShell 按默认编码读文件出现乱码",
  text: "- 现象：中文显示成乱码\n- 正确做法：显式指定 UTF-8 读取",
  tags: ["env"],
});
check("pitfall 带编号", pit.ok === true && /^ENV-/.test(pit.id || ""), pit.id);

const pref = write({ bookDir: BOOK, tier: "preference", text: "输出用中文，结论先行" });
check("preference 追加到 preferences.md", pref.ok === true && /preferences\.md$/.test(pref.file || ""));

const again = write({ bookDir: BOOK, tier: "note", text: "完成了 XX 工具的第一版" });
check("同内容再写不重复追加", again.ok === false, again.reason);

// ---------- 索引 ----------
const idx = fs.readFileSync(path.join(BOOK, "MEMORY.md"), "utf8");
const recentLines = idx.split("## 最近 5 条")[1].split(/\r?\n/).filter((l) => l.trim().startsWith("-"));
check("索引最多 5 条", recentLines.length <= 5, `${recentLines.length} 条`);
check("索引含最新一条", recentLines[0].includes("preference"), recentLines[0]);

// 回归：MEMORY.md 里「最近 5 条」之后的「索引」段不能被写入吃掉
fs.writeFileSync(
  path.join(BOOK, "MEMORY.md"),
  "# MEMORY\n\n## 当前未决（≤7）\n\n1. 待定\n\n## 最近 5 条（新→旧）\n\n- 旧条目\n\n## 索引\n\n- 偏好：`10-profile/`\n- 决策：`30-decisions/`\n",
  "utf8",
);
write({ bookDir: BOOK, tier: "note", text: "回归测试：写一条不影响索引段" });
const idx2 = fs.readFileSync(path.join(BOOK, "MEMORY.md"), "utf8");
check("写入后「索引」段仍在", idx2.includes("## 索引") && idx2.includes("- 偏好：`10-profile/`"));
const recent2 = idx2.split("## 最近 5 条（新→旧）")[1].split("## 索引")[0];
check("「索引」段不被当成最近条目", !recent2.includes("10-profile") && recent2.includes("回归测试"));

// ---------- memory_write 工具：工具调用残渣守卫 ----------
const BOOK2 = path.join(TMP, "memory-guard");
scaffold(BOOK2);
const memoryWrite = buildTools({
  getBookDir: () => BOOK2,
  log: () => {},
  getStrict: () => false,
}).find((t) => t.name === "memory_write");
const dailyFile = path.join(BOOK2, "40-daily", today() + ".md");
check("守卫用书册初始为空", !fs.existsSync(dailyFile));

const leak = await memoryWrite.execute({
  tier: "note",
  text: '正文第一行\n</text>\n<parameter name="title">x',
});
check(
  "拒绝：整行 </text> + <parameter name=\"title\"> 残渣，且文件未创建",
  /未写入（tool-residue）/.test(leak.content) && !fs.existsSync(dailyFile),
  leak.content.slice(0, 60),
);

const leak2 = await memoryWrite.execute({ tier: "note", text: "正文\n<function_calls>\nx" });
check(
  "拒绝：整行 <function_calls> 残渣，且文件未创建",
  /未写入（tool-residue）/.test(leak2.content) && !fs.existsSync(dailyFile),
  leak2.content.slice(0, 60),
);

const inline = await memoryWrite.execute({
  tier: "note",
  text: "行内提及不算残渣：遇到 </text> 这种标签要写成同一样本行",
});
check(
  "通过：行内提及 </text> 不只按整行判断时误伤，正常写入",
  inline.content.startsWith("已记入") && fs.existsSync(dailyFile),
  inline.content.slice(0, 40),
);

const plain = await memoryWrite.execute({ tier: "note", text: "普通正文含比较符 a < b，应正常写入" });
check("通过：正文含 a < b 正常写入", plain.content.startsWith("已记入"), plain.content.slice(0, 40));

// ---------- 检索 ----------
check("tokenize 切中文二元组", tokenize("默认编码").includes("默认"));
const hit = search(BOOK, "默认编码 乱码", { limit: 3 });
check("search 命中 pitfall", hit.length > 0 && /ref[\\/]/.test(hit[0].file), hit[0] && hit[0].file);
check("search 返回行号", hit[0] && hit[0].line > 0);
const none = search(BOOK, "完全不相关的量子色动力学");
check("search 无命中返回空", none.length === 0);

check("slugify 去掉非法字符", slugify('a/b:c*d?"e') === "abcde", slugify('a/b:c*d?"e'));
check("today 格式", /^\d{4}-\d{2}-\d{2}$/.test(today()));
check("TIERS 固定五档", TIERS.length === 5 && TIERS.includes("pitfall"));

// 清理
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
