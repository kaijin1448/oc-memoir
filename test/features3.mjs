// test/features3.mjs — 外部目录不再挂载 / 备份还原 / 增量索引 + BM25 排序
process.env.OC_MEMORY_INDEX_TTL = "0"; // 写入后立即生效，便于断言
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scaffold } from "../lib/store.js";
import { searchBook } from "../lib/search.js";
import { loadIndex } from "../lib/index.js";
import { warm } from "../lib/sqlite-index.js";
import { backup, restore, prune, verify } from "../lib/backup.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-f3-"));
const BOOK = path.join(TMP, "memory");
scaffold(BOOK);
fs.writeFileSync(path.join(BOOK, "recall-rules.json"), JSON.stringify({ enabled: true, maxEntries: 2, maxChars: 600, rules: [] }), "utf8");
const W = (dir, rel, text) => {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, "utf8");
  return p;
};

W(BOOK, "20-projects/主项目.md", `---\ntier: project\ntags: [项目/M]\nupdated: 2026-11-20\n---\n# 主项目\n\n- 结论：这是本机的事\n`);

// ---------- 1) 外部目录不再挂载 ----------
const EXT = path.join(TMP, "external-notes");
W(EXT, "guide.md", `# 外部指南\n\n一致性哈希 负载均衡 扩容 的参考材料。\n`);
W(EXT, "sub/deep.md", `# 深层笔记\n\n连接池 队列 长度 参考。\n`);
// 遗留的 kb-dirs.txt 不再被读取：外部目录既不进索引，也不进候选
const kbDirs = path.join(BOOK, "kb-dirs.txt");
fs.writeFileSync(kbDirs, path.resolve(EXT) + "\n", "utf8");
const w1 = warm(BOOK, { force: true });
check(
  "强制重建跑通（node:sqlite 不可用时跳过）",
  w1.ok === true || /sqlite/.test(String(w1.reason || "")),
  JSON.stringify(w1),
);

const extHit = searchBook(BOOK, "一致性哈希 负载均衡");
check("外部页不进索引（hits=0）", extHit.hits.length === 0, `hits=${extHit.hits.length} files=${extHit.hits.map((h) => h.file).join(",")}`);
check("外部页走 memory: none 回执", extHit.meta.confidence === "none", extHit.meta.confidence);

const idxAll = loadIndex(BOOK, { force: true });
const outside = idxAll.docs.filter((d) => !fs.existsSync(path.join(BOOK, d.rel)));
check(
  "索引只含 book 内页",
  outside.length === 0 && idxAll.docs.some((d) => d.rel === "20-projects/主项目.md"),
  `docs=${idxAll.docs.length} outside=${outside.map((d) => d.rel).join(",")}`,
);
fs.rmSync(kbDirs, { force: true });

// ---------- 2) 增量索引 + BM25 ----------
const BOOK2 = path.join(TMP, "bm");
scaffold(BOOK2);
fs.writeFileSync(path.join(BOOK2, "recall-rules.json"), JSON.stringify({ enabled: true, maxEntries: 2, maxChars: 600, rules: [] }), "utf8");
const rep = (n) => Array.from({ length: n }, () => "重复 关键词 测试").join("\n");
W(BOOK2, "10-profile/a-高频.md", `# 高频\n\n${rep(12)}\n`);
W(BOOK2, "10-profile/b-低频.md", `# 低频\n\n重复 关键词 测试\n`);
warm(BOOK2, { force: true });
const bm = searchBook(BOOK2, "重复 关键词");
check("BM25 高频词页排在前面", bm.hits.length >= 2 && bm.hits[0].file.includes("高频"), bm.hits.map((h) => h.file).join(","));
check("命中带 BM25 分值", typeof bm.hits[0].bm25 === "number" && bm.hits[0].bm25 > 0, String(bm.hits[0].bm25));

// 改一个文件后增量同步能看到新内容
const before = searchBook(BOOK2, "新增 独有 词条");
check("改前查不到新词", before.hits.length === 0, `hits=${before.hits.length}`);
W(BOOK2, "10-profile/c-added.md", `# 新增页\n\n新增 独有 词条 只在这里出现。\n`);
const after = searchBook(BOOK2, "新增 独有 词条");
check("新增文件被增量收录", after.hits.length >= 1 && after.hits[0].file.includes("c-added"), `hits=${after.hits.length}`);

// 删除文件后不再命中
fs.rmSync(path.join(BOOK2, "10-profile/c-added.md"));
const afterDel = searchBook(BOOK2, "新增 独有 词条");
check("删除文件后不再命中", afterDel.hits.length === 0, `hits=${afterDel.hits.length} files=${afterDel.hits.map((h)=>h.file).join(",")} backend=${afterDel.meta.backend}`);

// ---------- 3) 备份 + 还原 + 保留 ----------
const bkDir = path.join(TMP, "bk");
const b1 = backup(BOOK, { outDir: bkDir, passphrase: "pw", gzip: true });
check("加密备份生成", b1.ok && b1.encrypted && verify(b1.file).ok === true);
const restoreDir = path.join(TMP, "restored");
const r1 = restore(BOOK, b1.file, { outDir: restoreDir, passphrase: "pw" });
check("一键还原成功", r1.ok && r1.files >= 2, JSON.stringify(r1));
check("还原内容完整", fs.existsSync(path.join(restoreDir, "recall-rules.json")) && fs.existsSync(path.join(restoreDir, "20-projects", "主项目.md")));
const rBad = restore(BOOK, b1.file, { outDir: path.join(TMP, "bad"), passphrase: "wrong" });
check("错口令还原失败", rBad.ok === false);

// 保留份数：造几个符合命名的时间戳文件，prune 只留最新 2 个
const keepDir = path.join(TMP, "keep");
fs.mkdirSync(keepDir, { recursive: true });
for (const s of ["20260101-000001", "20260102-000001", "20260103-000001"]) {
  fs.writeFileSync(path.join(keepDir, `oc-memoir-${s}.tar.gz`), "x");
  fs.writeFileSync(path.join(keepDir, `oc-memoir-${s}.tar.gz.sha256`), "y");
}
const dropped = prune(keepDir, 2);
check("保留策略只删旧份", dropped.length === 1 && fs.readdirSync(keepDir).filter((f) => f.endsWith(".tar.gz")).length === 2, dropped.join(","));

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
