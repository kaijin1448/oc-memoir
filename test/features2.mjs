// test/features2.mjs — 第二轮进阶：SQLite 索引 / 带来源行的页 / why / 严格模式 / 技能进卡片 / 备份
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { scaffold, write } from "../lib/store.js";
import { searchBook } from "../lib/search.js";
import { buildCards, standingIndex, matchMentions } from "../lib/cards.js";
import { backup, verify, decrypt } from "../lib/backup.js";
import { evaluate, promote, record } from "../lib/lessons.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "bin", "cli.js");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-f2-"));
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

W(
  "20-projects/demo-服务迁移.md",
  `---\ntier: project\ntags: [项目/demo]\nupdated: 2026-11-20\n---\n# demo 服务迁移\n\n- 结论：迁移总工时 1200 小时\n`,
);

// ---------- 1) SQLite 后端 ----------
const r1 = searchBook(BOOK, "demo 服务迁移 迁移总工时");
check("检索后端用 sqlite", r1.meta.backend === "sqlite", r1.meta.backend);
check("sqlite 命中 direct", r1.meta.confidence === "direct", `${r1.meta.confidence} cov=${r1.meta.coverage}`);

// ---------- 2) 带来源行的页按普通页处理 ----------
// 一页看起来像剪藏（来源 URL），放在 20-projects 下——不再特殊判定，照常进 hits/卡片
W(
  "20-projects/随手剪藏.md",
  `# 某篇文章

来源：https://example.com/post

一致性哈希 负载均衡 扩容 的论述。
`,
);
const clip = searchBook(BOOK, "一致性哈希 负载均衡 扩容");
check(
  "带来源行的页照常进 hits",
  clip.hits.length >= 1 && clip.hits.some((h) => h.file.includes("随手剪藏")),
  `hits=${clip.hits.length}`,
);
check("返回结构只有 hits/connected/meta", Object.keys(clip).sort().join(",") === "connected,hits,meta", Object.keys(clip).join(","));
const cardsClip = buildCards(BOOK);
check("带来源行的页进卡片索引", cardsClip.some((c) => c.rel.includes("随手剪藏")));

// ---------- 3) 严格模式 ----------
const rel = searchBook(BOOK, "demo 的量子色动力学与超弦理论");
check("相近查询为 related", rel.meta.confidence === "related", rel.meta.confidence);
const strict = searchBook(BOOK, "demo 的量子色动力学与超弦理论", { strict: true });
check("严格模式把 related 标 none", strict.meta.confidence === "related" && strict.meta.strictBlocked === true);

// ---------- 4) explain（why 的数据面） ----------
const ex = searchBook(BOOK, "demo 服务迁移", { explain: true });
check("explain 给出 token 权重", ex.meta.explain && ex.meta.explain.tokens.length > 0);
check("explain 给出命中打分", ex.meta.explain.hits[0] && typeof ex.meta.explain.hits[0].score === "number");

// ---------- 4) 技能进卡片 + 提及召回 ----------
const pit = write({
  bookDir: BOOK,
  tier: "pitfall",
  title: "WPS COM 复制页会带纵向合并",
  text: "- 现象：Duplicate 后逐格写文本，表格内容串行\n- 正确做法：新建表再填值",
  tags: ["wps", "表格串行"],
});
const LID = pit.id;
["2026-11-20", "2026-11-20", "2026-11-21"].forEach((d) => {
  record(BOOK, [LID], "searched", { date: d });
});
const ev = evaluate(BOOK, { minSearched: 3, minDays: 2 });
promote(BOOK, LID);
// 新规矩：status: draft 的技能页不进卡片 / 会话索引。下面先验 draft 被排除，再模拟「人确认过」去掉标记
const sdir = path.join(BOOK, "50-weekly", "skills");
const sfile = path.join(sdir, fs.readdirSync(sdir)[0]);
check("draft 技能页不进卡片", !buildCards(BOOK).some((c) => c.tier === "skill"), "");
fs.writeFileSync(sfile, fs.readFileSync(sfile, "utf8").replace(/^status:\s*draft\s*$/m, ""), "utf8");
const cards3 = buildCards(BOOK);
const skillCard = cards3.find((c) => c.tier === "skill");
check("技能页进卡片（tier=skill）", !!skillCard, skillCard && skillCard.rel);
const si = standingIndex(cards3, { maxChars: 2000 });
check("技能页进会话索引", /skill/.test(si.block) && /WPS|表格/.test(si.block), "");
const men = matchMentions(cards3, "又遇到 WPS 表格串行 了", { max: 3 });
check("提到症状能带出技能页", men.some((h) => h.card.tier === "skill"), men.map((h) => h.card.tier).join(","));

// ---------- 5) 备份 + 加密 + 校验 ----------
const outDir = path.join(TMP, "bk");
const bk = backup(BOOK, { outDir, passphrase: "secret", gzip: true });
check("备份生成加密文件", bk.ok && bk.encrypted && fs.existsSync(bk.file) && bk.file.endsWith(".enc"), bk.file || bk.reason);
const v = verify(bk.file);
check("备份 sha256 校验通过", v.ok === true);
try {
  const enc = fs.readFileSync(bk.file);
  const plain = decrypt(enc, "secret");
  const gz = plain; // 解密后是 gzip 缓冲
  const tar = zlib.gunzipSync(gz);
  check("解密 → gzip → tar 可还原", tar.length > 0 && tar.includes(Buffer.from("MEMORY.md")));
} catch (e) {
  check("解密 → gzip → tar 可还原", false, String(e.message).slice(0, 80));
}
const bkPlain = backup(BOOK, { outDir, gzip: true });
check("无口令则明文 tar.gz", bkPlain.ok && !bkPlain.encrypted && bkPlain.file.endsWith(".tar.gz"));

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
