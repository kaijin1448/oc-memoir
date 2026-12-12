// test/bench.mjs — SQLite 索引基准：建库时间 + 热查询延迟
//
// 用法：node test/bench.mjs [sizes...]   默认 1000 5000 10000
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scaffold } from "../lib/store.js";
import { warm } from "../lib/sqlite-index.js";
import { searchBook } from "../lib/search.js";

const sizes = process.argv.slice(2).map(Number).filter(Boolean);
const SIZES = sizes.length ? sizes : [1000, 5000, 10000];

const ZH = ["延迟", "上限", "超时", "缓存", "驱动", "配置", "方案", "成本", "评估", "集群", "模板", "口径", "表格", "合并", "复制", "编码", "乱码", "注入", "插件", "会话", "索引", "召回", "缓存", "加密", "备份"];
const EN = ["gpu", "gateway", "worker", "queue", "plugin", "hook", "schema", "sqlite", "fts", "index", "token", "memory", "recall", "kernel", "driver", "config", "pipeline", "baseline"];

function pageText(i) {
  const lines = [`# 页面 ${i} 关于 ${EN[i % EN.length]} 与 ${ZH[i % ZH.length]}`];
  for (let j = 0; j < 30; j++) {
    const a = ZH[(i + j) % ZH.length];
    const b = ZH[(i * 3 + j * 7) % ZH.length];
    const e = EN[(i + j * 2) % EN.length];
    lines.push(`- ${a}${b} 与 ${e} 的记录 ${i}-${j}：这是第 ${j} 行，用于模拟真实页面的词汇密度。`);
  }
  return lines.join("\n") + "\n";
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-bench-"));
console.log(`临时目录：${TMP}`);
console.log("size\tdocs\tbuild(ms)\tincr1(ms)\tgen(ms)\tquery avg(ms)\tquery p95(ms)");

for (const n of SIZES) {
  const BOOK = path.join(TMP, "b" + n);
  scaffold(BOOK);
  fs.writeFileSync(path.join(BOOK, "recall-rules.json"), JSON.stringify({ enabled: true, maxEntries: 2, maxChars: 600, rules: [] }), "utf8");
  const dir = path.join(BOOK, "20-projects");
  fs.mkdirSync(dir, { recursive: true });
  const t0 = Date.now();
  for (let i = 0; i < n; i++) fs.writeFileSync(path.join(dir, `p${i}.md`), pageText(i), "utf8");
  const writeMs = Date.now() - t0;

  const tb = Date.now();
  const w = warm(BOOK, { force: true });
  const buildMs = Date.now() - tb;

  // 增量：只改一个文件，再同步一次
  const probe = path.join(dir, "p0.md");
  fs.writeFileSync(probe, pageText(0) + "\n- 增量探测行 唯一词 zzqprobe\n", "utf8");
  const ti = Date.now();
  warm(BOOK, { force: true });
  const incrMs = Date.now() - ti;

  const queries = ["延迟 上限 gpu", "超时 缓存 driver", "配置 方案 成本", "索引 召回 cache", "加密 备份 token"];
  // 预热一次
  searchBook(BOOK, queries[0]);
  const times = [];
  for (let k = 0; k < 40; k++) {
    const q = queries[k % queries.length];
    const t = process.hrtime.bigint();
    searchBook(BOOK, q, { limit: 5 });
    times.push(Number(process.hrtime.bigint() - t) / 1e6);
  }
  times.sort((a, b) => a - b);
  const avg = times.reduce((a, b) => a + b, 0) / times.length;
  const p95 = times[Math.floor(times.length * 0.95)];
  console.log(`${n}\t${w.docs}\t${buildMs}\t${incrMs}\t${writeMs}\t${avg.toFixed(1)}\t${p95.toFixed(1)}`);
}

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}
