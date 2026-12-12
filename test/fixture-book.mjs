// test/fixture-book.mjs — 中性记忆册 fixture（评测与同音回归共用）
//
// 为什么要有它：qexp-eval / homophone 的断言必须能变红，语料就不能是「本机活记忆册」——
// 活册随人写随人改，今天 12/12 明天 8/12，红的绿的都说明不了代码对错。这里给一份固定语料：
// 12 条正例的「扩词关时目标不在前 5、扩词开时目标第 1」在这份册子上是确定的。
//
// 两层用法：
//   makeFixtureBook(root)  完整 8 页 + 6 个干扰页 + pinyin.tsv + recall-rules.json（丁组 / qexp-eval 用）
//   writePinyin(book)      只补拼音表：pinyin.js 靠 <book>/pinyin.tsv 建同音族，缺了它 PY 全静默
//
// 拼音表故意只收最少的字：每个音节行只放「本 fixture 用到 + 需要互为正字/错字」的字。
// 表越大，同音族成员越多，越容易撞上 OC_MEMORY_PY_FAMILY_MAX（默认 12）被整族丢弃——
// 那时功能看着「不生效」，其实是被泛词保护挡了，测不出我们想测的东西。

import fs from "node:fs";
import path from "node:path";
import { scaffold } from "../lib/store.js";

/** 音节<TAB>字符。末行不用 ?（那是多音字名单），这里全是单音字。 */
export const PINYIN_TSV = [
  "bu\t部布",
  "shu\t署属",
  "suo\t索",
  "yin\t引隐",
  "hui\t灰辉",
  "du\t度",
  "fa\t发",
  "hua\t化",
  "ke\t可",
  "shi\t是视",
  "yi\t一意",
  "jian\t键见",
].join("\n") + "\n";

/** 把拼音表写进册子根目录 */
export function writePinyin(book) {
  fs.writeFileSync(path.join(book, "pinyin.tsv"), PINYIN_TSV, "utf8");
  return path.join(book, "pinyin.tsv");
}

const PAGES = {
  "20-projects/deploy-pipeline.md": [
    "---",
    "tier: project",
    "tags: [项目/demo]",
    "updated: 2026-01-02",
    "---",
    "# 部署流水线",
    "",
    "- 结论：每次发布先做 灰度发布 ，观察 10 分钟再全量。",
    "- 回滚 窗口为 30 分钟，超时未完成就自动重试。",
    "",
  ].join("\n"),

  "30-decisions/20260103-01-canary-first.md": [
    "---",
    "tier: decision",
    "---",
    "# 发布先走金丝雀",
    "",
    "结论：发布先走金丝雀，观察 10 分钟；指标异常立即回滚。",
    "理由：全量直接发布后故障恢复很慢，先小范围验证更稳。",
    "",
  ].join("\n"),

  "30-decisions/20260104-01-timeout-budget.md": [
    "---",
    "tier: decision",
    "---",
    "# 下游调用统一超时预算",
    "",
    "结论：下游调用统一设 2 秒超时预算，超时后走降级路径。",
    // 原稿这句写的是「等待没有上限时…」；「等待」与正例 11「等待时间能不能再砍一半」的原词重合，
    // 会让该条在扩词关时就已经命中目标页（baseline_miss 恒少 1，断言空转）。同义改写，去掉重合词。
    "理由：调用方不设上限时，线程会被慢依赖占满。",
    "",
  ].join("\n"),

  "ref/OPS-0001.md": [
    "### OPS-0001 缓存失效引发重试风暴",
    "",
    "- 现象：缓存集中失效时大量请求直达存储层，重试又放大请求",
    "- 正确做法：缓存空值加互斥重建，重试采用指数退避",
    "",
  ].join("\n"),

  "ref/OPS-0002.md": [
    "### OPS-0002 安装脚本重复执行产生多份副本",
    "",
    "- 现象：安装脚本不做幂等检查，重复执行后目录里出现多份插件副本",
    "- 正确做法：安装前先保留旧文件，用临时文件加原子替换，重复执行结果一致",
    "",
  ].join("\n"),

  "20-projects/search-cluster.md": [
    "---",
    "tier: project",
    "tags: [项目/demo]",
    "updated: 2026-01-05",
    "---",
    "# 搜索集群",
    "",
    "- 结论：倒排索引按分片存放，每个分片两个副本。",
    "- 查询超时预算 500 毫秒，超时后把请求转到副本重试。",
    "",
  ].join("\n"),

  "40-daily/2026-01-06.md": [
    "# 2026-01-06",
    "",
    "- 今天天气不错，午饭吃了面，下午继续看分片副本的同步问题。",
    "- 晚上想看个笑话放松一下。",
    "",
  ].join("\n"),

  "50-weekly/2026-W02.md": [
    "# 2026-W02",
    "",
    "- 本周要点：部署流水线的回滚窗口从 30 分钟缩短到 15 分钟；索引分片扩容完成。",
    "",
  ].join("\n"),
};

/** 干扰页：只有「回滚」，没有任何一个正例目标独有的词——它们的作用是给「回滚」制造 df 噪声 */
function distractorPages() {
  const out = {};
  for (let i = 1; i <= 6; i++) {
    out[`20-projects/gen-${i}.md`] = `# 备用记录 ${i}\n\n- 回滚 相关的补充说明 ${i}。\n`;
  }
  return out;
}

/**
 * 在 root 下建一本固定语料册。
 * @returns {{book:string}}
 */
export function makeFixtureBook(root) {
  const book = path.join(root, "book");
  const made = scaffold(book);
  // scaffold 只建目录；这里仍按「只留目录」的口径扫一遍，防将来 scaffold 开始写样板文件
  for (const dir of made) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isFile()) fs.rmSync(path.join(dir, ent.name), { force: true });
    }
  }
  fs.writeFileSync(
    path.join(book, "recall-rules.json"),
    JSON.stringify({ enabled: true, maxEntries: 2, maxChars: 600, rules: [] }, null, 2),
    "utf8",
  );
  for (const [rel, text] of Object.entries({ ...PAGES, ...distractorPages() })) {
    const file = path.join(book, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, "utf8");
  }
  writePinyin(book);
  return { book };
}
