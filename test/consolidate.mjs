// test/consolidate.mjs — daily → weekly 归并：阈值判断 / 多来源合并 / 来源硬约束 / 只追加不改写 / 幂等
// 运行：node test/consolidate.mjs
//
// 全部 fixture 用「相对今天」的日期，避免时间一过测试就失效。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  dueCheck,
  consolidate,
  isoWeek,
  weekStartMs,
  normalizeBullet,
  formatSources,
  appendHeading,
  THRESHOLD,
  DAILY_DIR,
  WEEKLY_DIR,
  ARCHIVE_DIR,
} from "../lib/consolidate.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "bin", "cli.js");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-consol-"));

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const DAY = 86400000;
const NOW = new Date();
const TODAY = NOW.toISOString().slice(0, 10);
const thisWeek = isoWeek(NOW);
const curMonday = weekStartMs(Number(thisWeek.slice(0, 4)), Number(thisWeek.slice(6)));
const prevMonday = curMonday - 7 * DAY;
const prevWeek = isoWeek(new Date(prevMonday));
const d = (offset) => new Date(prevMonday + offset * DAY).toISOString().slice(0, 10);
const daysAgo = (n) => new Date(NOW.getTime() - n * DAY).toISOString().slice(0, 10);

// 一条 weekly 条目的「来源」尾巴：单个或多个（升序，>5 篇写「等 N 篇」）
const SRC_TAIL = /（来源：40-daily\/\d{4}-\d{2}-\d{2}\.md(；40-daily\/\d{4}-\d{2}-\d{2}\.md)*(；等 \d+ 篇)?）$/;

function mkBook(name) {
  const dir = path.join(TMP, name);
  for (const sub of [DAILY_DIR, WEEKLY_DIR, ARCHIVE_DIR]) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  return dir;
}
function writeDaily(book, dateStr, lines) {
  fs.writeFileSync(path.join(book, DAILY_DIR, `${dateStr}.md`), lines.join("\n") + "\n", "utf8");
}
function weeklyLines(book) {
  const dir = path.join(book, WEEKLY_DIR);
  const out = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".md")) continue;
    for (const l of fs.readFileSync(path.join(dir, f), "utf8").split(/\r?\n/)) if (/^\s*- /.test(l)) out.push(l.trim());
  }
  return out;
}
function cliRun(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
}
/** 逐字节断言：新内容以原内容（Buffer）为前缀 */
function bytesPrefix(origBuf, nextText) {
  const next = Buffer.from(nextText, "utf8");
  return next.length >= origBuf.length && Buffer.compare(next.subarray(0, origBuf.length), origBuf) === 0;
}

// ---------- 归一化 / 来源格式 ----------
check(
  "normalizeBullet 去掉来源/日期标记",
  normalizeBullet("- 要点A（来源：40-daily/2026-01-01.md）") === "要点A" &&
    normalizeBullet("-  要点A（2026-01-01）") === "要点A",
);
check(
  "formatSources 单来源 / 多来源升序 / 超过 5 篇折叠",
  formatSources(["2026-01-02"]) === "（来源：40-daily/2026-01-02.md）" &&
    formatSources(["2026-01-02", "2026-01-01"]) ===
      "（来源：40-daily/2026-01-01.md；40-daily/2026-01-02.md）" &&
    formatSources(["2026-01-03", "2026-01-01", "2026-01-02", "2026-01-04", "2026-01-05", "2026-01-06", "2026-01-07"]) ===
      "（来源：40-daily/2026-01-01.md；40-daily/2026-01-02.md；40-daily/2026-01-03.md；40-daily/2026-01-04.md；40-daily/2026-01-05.md；等 7 篇）",
);

// ---------- Book A：6 篇未引用 daily（1 条来源未知 + 1 篇 100 天前），同文不再中止 ----------
{
  const book = mkBook("a-book");
  writeDaily(book, d(0), ["- 要点A", "- 要点B"]);
  writeDaily(book, d(1), ["- 要点B"]); // 与 d(0) 同文 → 多来源，不再算冲突
  writeDaily(book, d(2), ["- 要点C"]);
  writeDaily(book, d(3), ["- 要点D（来源：未知）"]); // 来源标记无法解析 → 中止
  writeDaily(book, d(4), ["- 要点E"]);
  writeDaily(book, d(5), ["- 要点F"]);
  writeDaily(book, daysAgo(100), ["- 老掉牙的一条"]);
  writeDaily(book, daysAgo(0), ["- 今天的记录"]); // 本周内 → 不归并

  // ---- 阈值判断
  const due = dueCheck(book, { now: NOW });
  check("dueCheck：无周报即命中「距上次周报」", due.due === true && due.checks[0].hit === true, due.checks[0].detail);
  check(
    `dueCheck：未引用可归并 daily 6 篇 ≥ ${THRESHOLD.pendingDaily}`,
    due.checks[1].hit === true && due.stats.pending === 6,
    due.checks[1].detail,
  );
  check("dueCheck：100 天前的 daily 命中「未归档」", due.checks[2].hit === true && due.stats.stale === 1, due.checks[2].detail);
  check("dueCheck 不改盘", fs.existsSync(path.join(book, DAILY_DIR, `${d(0)}.md`)));

  // ---- 同文多篇被判成多来源（not 冲突）
  const dry = consolidate(book, { now: NOW });
  const mergedB = dry.plan.merged.find((m) => m.text === "要点B");
  check(
    "同文多篇 → 记入 plan.merged（2 个来源）",
    !!mergedB && mergedB.sources.length === 2 && mergedB.sources[0] === d(0) && mergedB.sources[1] === d(1),
    JSON.stringify(mergedB),
  );
  check(
    "多来源不再进 unattributable",
    !dry.plan.unattributable.some((u) => u.text === "要点B"),
    JSON.stringify(dry.plan.unattributable.map((u) => u.text)),
  );

  // ---- 但来源未知仍整体中止
  const before = fs.readdirSync(path.join(book, DAILY_DIR)).sort().join(",");
  const ab = consolidate(book, { apply: true, now: NOW });
  check("来源未知 → 归并中止（ok=false）", ab.ok === false);
  check("中止时报出 1 条无法归因（只剩来源未知）", ab.aborted.length === 1, ab.aborted.map((x) => x.reason).join(" | "));
  check("中止理由点名「来源标记无法解析」", /来源标记无法解析/.test(ab.aborted[0]?.reason || ""));
  check("中止时不写 weekly", fs.readdirSync(path.join(book, WEEKLY_DIR)).length === 0);
  check("中止时不归档（daily 一篇没少）", fs.readdirSync(path.join(book, DAILY_DIR)).sort().join(",") === before);
  check("中止时 archive 为空", fs.readdirSync(path.join(book, ARCHIVE_DIR)).length === 0);

  // ---- 补上来源标记后重跑：要点B 合并成 1 条带 2 个来源
  writeDaily(book, d(3), ["- 要点D"]);
  const ok1 = consolidate(book, { apply: true, now: NOW });
  check("补齐来源后归并成功", ok1.ok === true && ok1.counts.weekly === 6, JSON.stringify(ok1.counts));
  check("成功时多来源条数 1 条", ok1.counts.merged === 1, JSON.stringify(ok1.counts));
  const lines = weeklyLines(book);
  check("weekly 6 条要点（要点B 合并后）", lines.length === 6, lines.join(" | "));
  check("weekly 每条都带（来源：…）", lines.length === 6 && lines.every((l) => SRC_TAIL.test(l)), lines.join(" | "));
  const lineB = lines.find((l) => l.startsWith("- 要点B"));
  check(
    "要点B 一行列全两个来源（按日期升序）",
    lineB === `- 要点B（来源：40-daily/${d(0)}.md；40-daily/${d(1)}.md）`,
    String(lineB),
  );
  const wtext = fs.readFileSync(path.join(book, WEEKLY_DIR, `${prevWeek}.md`), "utf8");
  check("新建 weekly 顶部保留「待语义压缩」", /^# .*周报[\s\S]*待语义压缩/.test(wtext));
  check("新建 weekly 走「从 daily 归并（机械）」标题", /## 从 daily 归并（机械）/.test(wtext));
  check("weekly 按周分文件命名", fs.readdirSync(path.join(book, WEEKLY_DIR)).includes(`${prevWeek}.md`));
  check("100 天前的 daily 被归档", fs.readdirSync(path.join(book, ARCHIVE_DIR)).length === 1);

  // ---- 幂等
  const ok2 = consolidate(book, { apply: true, now: NOW });
  check("重复 --apply 零新增", ok2.ok === true && ok2.counts.weekly === 0, JSON.stringify(ok2.counts));
  check("重复 --apply 全部走「已引用跳过」", ok2.counts.skippedReferenced === 6, JSON.stringify(ok2.counts));
  check("重复 --apply weekly 内容不变", weeklyLines(book).length === 6, JSON.stringify(weeklyLines(book).length));
  const dueAfter = dueCheck(book, { now: NOW });
  check("归并后未引用 daily 归零", dueAfter.stats.pending === 0, JSON.stringify(dueAfter.stats));
}

// ---------- Book B：不该跑 ----------
{
  const book = mkBook("b-book");
  const header = `# ${thisWeek} 周报\n\n> 待语义压缩：占位。\n`;
  fs.writeFileSync(path.join(book, WEEKLY_DIR, `${thisWeek}.md`), header, "utf8");
  writeDaily(book, d(0), ["- 一条"]);
  writeDaily(book, d(1), ["- 两条"]);

  const due = dueCheck(book, { now: NOW });
  check("本周有周报 → 不命中「距上次周报」", due.checks[0].hit === false, due.checks[0].detail);
  check("未引用 daily 只有 2 篇 → 不 due", due.due === false && due.stats.pending === 2);

  const r = cliRun(["consolidate", "--book", book, "--if-due"]);
  check("CLI --if-due 不该跑 → 退出码 1", r.status === 1, `status=${r.status}`);
  check("CLI --if-due 输出 due: 否", /due: 否/.test(r.stdout), r.stdout.split("\n")[0]);
  check("CLI --if-due 输出逐条理由", (r.stdout.match(/\[未命中\]/g) || []).length === 3, r.stdout.replace(/\n/g, " / "));
  check("CLI --if-due 不写文件", fs.readdirSync(path.join(book, WEEKLY_DIR)).length === 1);

  const rJ = cliRun(["consolidate", "--book", book, "--if-due", "--json"]);
  const jp = JSON.parse(rJ.stdout || "{}");
  check("CLI --if-due --json 出 checks", jp.due === false && jp.checks?.length === 3 && rJ.status === 1);
}

// ---------- Book C：该跑（CLI 端到端 + 并入） ----------
{
  const book = mkBook("c-book");
  for (let i = 0; i < 5; i++) writeDaily(book, d(i), [`- C 要点${i}`]);

  const r = cliRun(["consolidate", "--book", book, "--if-due"]);
  check("CLI --if-due 该跑 → 退出码 0", r.status === 0, `status=${r.status}`);
  check("CLI --if-due 输出 due: 是", /due: 是/.test(r.stdout));
  check("CLI --if-due 命中 2 条（无周报 + 5 篇未引用）", (r.stdout.match(/\[命中\]/g) || []).length === 2, r.stdout.replace(/\n/g, " / "));
  check("CLI --if-due 不落盘", fs.readdirSync(path.join(book, WEEKLY_DIR)).length === 0);

  const rA = cliRun(["consolidate", "--book", book, "--if-due", "--apply", "--json"]);
  const ap = JSON.parse(rA.stdout || "{}");
  check("CLI --if-due --apply 归并成功", rA.status === 0 && ap.counts.weekly === 5, `status=${rA.status} ${JSON.stringify(ap.counts)}`);

  const rAbort = cliRun(["consolidate", "--book", book, "--apply"]);
  check("已全部归并后再 --apply 退出码 0", rAbort.status === 0, `status=${rAbort.status}`);
  check("再 --apply 说明跳过篇数", /已归并跳过（weekly 里已引用）：5/.test(rAbort.stdout), rAbort.stdout.replace(/\n/g, " / "));
}

// ---------- Book D：2 篇同文 → 合并成 1 条 ----------
{
  const book = mkBook("d-book");
  writeDaily(book, d(0), ["- 撞车要点"]);
  writeDaily(book, d(1), ["- 撞车要点"]);
  const r = cliRun(["consolidate", "--book", book, "--apply"]);
  check("2 篇同文 → 退出码 0（不再中止）", r.status === 0, `status=${r.status} ${r.stdout.replace(/\n/g, " / ")}`);
  const lines = weeklyLines(book);
  check(
    "2 篇同文合并成 1 条，两个来源都列上",
    lines.length === 1 && lines[0] === `- 撞车要点（来源：40-daily/${d(0)}.md；40-daily/${d(1)}.md）`,
    lines.join(" | "),
  );
}

// ---------- Book E：旧格式周报引用的 daily 也要跳过 ----------
{
  const book = mkBook("e-book");
  fs.writeFileSync(
    path.join(book, WEEKLY_DIR, `${prevWeek}.md`),
    `# ${prevWeek} 周报\n\n## 2026 手工压缩\n- 上周做了 A（${d(0)}）\n- 更早的会议（${d(0)} 那周之外）其实在别处（${daysAgo(40)}）\n`,
    "utf8",
  );
  writeDaily(book, d(0), ["- 上周做了 A"]);
  writeDaily(book, d(1), ["- 没被引用的一条"]);
  writeDaily(book, daysAgo(40), ["- 另一周的一条"]);
  const res = consolidate(book, { apply: false, now: NOW });
  check("旧格式（日期）引用被认作已归并", res.plan.skippedReferenced.includes(`${d(0)}.md`), JSON.stringify(res.plan.skippedReferenced));
  check("该周之外的日期不算引用", !res.plan.skippedReferenced.includes(`${daysAgo(40)}.md`), JSON.stringify(res.plan.skippedReferenced));
  check("未引用且非本周的 daily 仍待归并", res.plan.weekly.some((w) => w.file === `${d(1)}.md`), JSON.stringify(res.plan.weekly));
}

// ---------- Book F：来源未知 / 来源指向不存在的 daily → 中止 ----------
{
  const book = mkBook("f-book");
  writeDaily(book, d(0), ["- 要点X（来源：未知）"]);
  const r = cliRun(["consolidate", "--book", book, "--apply"]);
  check("来源未知 → 退出码 2", r.status === 2, `status=${r.status}`);
  check("中止说明未写任何文件", /未写任何文件/.test(r.stdout));
  check("中止理由点名「来源标记无法解析」", /来源标记无法解析/.test(r.stdout), r.stdout.replace(/\n/g, " / "));
  check("中止后 weekly 仍为空", fs.readdirSync(path.join(book, WEEKLY_DIR)).length === 0);
}
{
  const book = mkBook("f2-book");
  writeDaily(book, d(0), ["- 要点Y（来源：40-daily/1999-01-01.md）"]);
  const res = consolidate(book, { apply: true, now: NOW });
  check("来源指向不存在的 daily → 中止", res.ok === false && res.aborted.length === 1, JSON.stringify(res.aborted));
  check("中止理由点名「不存在的 daily」", /不存在的 daily/.test(res.aborted[0]?.reason || ""), res.aborted[0]?.reason);
  check("不存在的来源不写盘", fs.readdirSync(path.join(book, WEEKLY_DIR)).length === 0);
}

// ---------- Book G：5 篇同文 → 1 条带 5 个来源；7 篇 → 折叠成「等 7 篇」 ----------
{
  const book = mkBook("g-book");
  for (let i = 0; i < 5; i++) writeDaily(book, d(i), ["- 无（收件箱为空）"]);
  const r = consolidate(book, { apply: true, now: NOW, backupDir: path.join(TMP, "bk-g") });
  const lines = weeklyLines(book);
  check(
    "5 篇同文合并成 1 条，列全 5 个来源",
    r.ok === true && lines.length === 1 && lines[0] === `- 无（收件箱为空）${formatSources([d(0), d(1), d(2), d(3), d(4)])}`,
    lines.join(" | "),
  );
}
{
  const book = mkBook("g2-book");
  const dates = [];
  for (let i = 0; i < 7; i++) {
    dates.push(d(i));
    writeDaily(book, d(i), ["- 七篇都有的要点"]);
  }
  consolidate(book, { apply: true, now: NOW, backupDir: path.join(TMP, "bk-g2") });
  const lines = weeklyLines(book);
  check(
    "7 篇同文合并成 1 条，超出 5 个写「等 7 篇」",
    lines.length === 1 && lines[0] === `- 七篇都有的要点${formatSources(dates)}` && /；等 7 篇）$/.test(lines[0]),
    lines.join(" | "),
  );
}

// ---------- Book H：既有（语义压缩过的）weekly 只追加，不改写 ----------
{
  const book = mkBook("h-book");
  const W = path.join(book, WEEKLY_DIR, `${prevWeek}.md`);
  const compressed =
    `# ${prevWeek} 周报\n\n## 语义压缩版\n\n` +
    `- 上周完成 A 与 B 两件事\n- 遗留：C 未验证\n\n> 压缩完成于 2026-09-27，由人工整理。\n`;
  fs.writeFileSync(W, compressed, "utf8");
  writeDaily(book, d(0), ["- 机械补一条"]);
  writeDaily(book, d(1), ["- 机械补另一条"]);
  const bk = path.join(TMP, "bk-h");
  const origBuf = fs.readFileSync(W);

  const res = consolidate(book, { apply: true, now: NOW, backupDir: bk });
  check("既有 weekly → 归并成功", res.ok === true && res.counts.weekly === 2, JSON.stringify(res.counts));
  const after = fs.readFileSync(W, "utf8");
  check("原内容逐字节仍是新文件前缀", bytesPrefix(origBuf, after) && after.startsWith(compressed));
  check("既有压缩段落未被改写", after.includes("- 上周完成 A 与 B 两件事") && after.includes("> 压缩完成于 2026-09-27，由人工整理。"));
  check("追加内容在新小节「## 自动归并（补充） · 日期」下", after.includes(`\n${appendHeading(TODAY)}\n`), after.split("\n").slice(-8).join(" / "));
  check("没有改动既有「待语义压缩」状态（原文本无标记，新文本也未塞）", !/待语义压缩/.test(after));
  check("改前有备份", res.backups.length === 1 && fs.existsSync(res.backups[0]), JSON.stringify(res.backups));
  check("备份内容与原文件逐字节一致", fs.readFileSync(res.backups[0], "utf8") === compressed);

  // ---- 幂等：再跑一次不重复追加
  const before2 = fs.readFileSync(W, "utf8");
  const res2 = consolidate(book, { apply: true, now: NOW, backupDir: bk });
  check("重复 --apply 不再追加（daily 已引用）", res2.ok === true && res2.counts.weekly === 0, JSON.stringify(res2.counts));
  check("重复 --apply 文件内容一字未变", fs.readFileSync(W, "utf8") === before2);
  check("重复 --apply 不多做备份", res2.backups.length === 0, JSON.stringify(res2.backups));
}

// ---------- Book I：同文本已在既有 weekly 里（未标来源）→ 不重复追加 ----------
{
  const book = mkBook("i-book");
  const W = path.join(book, WEEKLY_DIR, `${prevWeek}.md`);
  const compressed = `# ${prevWeek} 周报\n\n## 语义压缩版\n\n- 无（收件箱为空）\n`;
  fs.writeFileSync(W, compressed, "utf8");
  writeDaily(book, d(0), ["- 无（收件箱为空）"]);
  writeDaily(book, d(1), ["- 真正新的一条"]);
  const res = consolidate(book, { apply: true, now: NOW, backupDir: path.join(TMP, "bk-i") });
  const after = fs.readFileSync(W, "utf8");
  const bullets = after.split(/\r?\n/).filter((l) => /^\s*- /.test(l));
  check("同文本已存在 → 只追加真正新的一条", bullets.length === 2, bullets.join(" | "));
  check("已压缩的那条来源未被补写（不改既有行）", after.includes("- 无（收件箱为空）\n"), JSON.stringify(bullets));
  check("新增条目带来源", SRC_TAIL.test(bullets[1] || ""), String(bullets[1]));
  check("I 书也满足前缀不变", after.startsWith(compressed));
  check("I 书成功", res.ok === true && res.counts.weekly === 2, JSON.stringify(res.counts));
}

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
