// test/cli.mjs — 用 fixture 数据库测试 distill / audit 子命令，不依赖真实会话库。
// 运行：node test/cli.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { initSqlite } from "../lib/opencode-db.js";
import { distill, staleEntries } from "../lib/distill.js";
import { audit } from "../lib/audit.js";
import { today } from "../lib/store.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.join(HERE, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-cli-"));
const DB = path.join(TMP, "opencode.db");
const BOOK = path.join(TMP, "book");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

// ---------- fixture: book ----------
fs.mkdirSync(BOOK, { recursive: true });
fs.writeFileSync(
  path.join(BOOK, "a.md"),
  [
    "# fixture",
    "",
    "### AB-1 第一个条目",
    "- 现象：某某现象",
    "- 正确做法：某某做法",
    "",
    "### AB-2 第二个条目",
    "- 现象：另一现象",
    "- 正确做法：另一做法（参见 AB-1）",
    "",
  ].join("\n"),
  "utf8",
);
fs.writeFileSync(
  path.join(BOOK, "b.md"),
  [
    "### AB-3 孤立条目",
    "- 正确做法：没人引用我",
    "",
    "### AB-4 第一个条目", // 与 AB-1 标题近似，测试重复检测
    "- 正确做法：与 AB-1 标题几乎相同",
    "",
    "文中提到 AB-99 但并没有定义它，另见 AB-2。",
    "",
  ].join("\n"),
  "utf8",
);

// ---------- fixture: opencode.db ----------
await initSqlite();
const { DatabaseSync } = await import("node:sqlite");
{
  const db = new DatabaseSync(DB);
  db.exec(`
    create table message (id text primary key, data text, time_created integer);
    create table part (id text primary key, message_id text, data text, time_created integer);
  `);
  const now = Date.now();
  const insMsg = db.prepare("insert into message (id,data,time_created) values (?,?,?)");
  const insPart = db.prepare("insert into part (id,message_id,data,time_created) values (?,?,?,?)");

  insMsg.run("m1", JSON.stringify({ role: "assistant" }), now - 1000);
  // 同工具同类报错 ×3（应成为候选）
  for (let i = 0; i < 3; i++) {
    insPart.run(
      `p-edit-${i}`,
      "m1",
      JSON.stringify({
        type: "tool",
        tool: "edit",
        state: {
          status: "error",
          input: { filePath: "X:\\x\\y.md", oldString: "a" },
          error: "Could not find oldString in the file. It must match exactly.",
        },
      }),
      now - 5000 + i,
    );
  }
  // 只出现 1 次（低于阈值）
  insPart.run(
    "p-uniq",
    "m1",
    JSON.stringify({
      type: "tool",
      tool: "read",
      state: { status: "error", input: { filePath: "X:\\nope.md" }, error: "File not found" },
    }),
    now - 4000,
  );
  // 非 error 的调用（应被忽略）
  insPart.run(
    "p-ok",
    "m1",
    JSON.stringify({ type: "tool", tool: "edit", state: { status: "completed", output: "ok" } }),
    now - 3000,
  );
  // 提到 AB-1 的 assistant 消息（用于沉降判断）
  insPart.run(
    "p-mention",
    "m1",
    JSON.stringify({ type: "text", text: "我们在 AB-1 里说过这件事" }),
    now - 2000,
  );
  db.close();
}

// ---------- distill ----------
const d = distill({ dbFile: DB, minOccur: 2 });
check("distill 找到 error 调用", d.total === 4, `total=${d.total}`);
check("distill 聚合出候选", d.candidates.length === 1, `n=${d.candidates.length}`);
check("候选工具正确", d.candidates[0]?.tool === "edit");
check("候选计数正确", d.candidates[0]?.count === 3, `count=${d.candidates[0]?.count}`);
check("签名按 tool | 报错 组成", /^edit \| /.test(d.candidates[0]?.sig || ""), d.candidates[0]?.sig?.slice(0, 60));
check("入参做了归一化（路径→<path>）", /<path>/.test(d.candidates[0]?.sample?.input || ""), d.candidates[0]?.sample?.input);
check("低于阈值的不进候选", !d.candidates.some((c) => c.tool === "read"));
check(
  "疑似已收录标记",
  distill({ dbFile: DB, minOccur: 2, bookText: "could not find oldstring" }).candidates[0]
    ?.alreadyRecorded === true,
);

// ---------- stale ----------
const s = staleEntries({ dbFile: DB, days: 90, ids: ["AB-1", "AB-2", "AB-3"] });
check("沉降：被提到的条目不算", !s.stale.some((x) => x.id === "AB-1"), JSON.stringify(s.stale));
check("沉降：没提到的条目算", s.stale.some((x) => x.id === "AB-2") && s.stale.some((x) => x.id === "AB-3"));

// ---------- audit ----------
const a = audit(BOOK);
check("audit 条目数", a.defined === 4, `defined=${a.defined}`);
check("audit 抓到悬空引用", a.dangling.some((x) => x.id === "AB-99"), JSON.stringify(a.dangling));
check("audit 不把正文提到当悬空", !a.dangling.some((x) => x.id === "AB-1"));
check("audit 抓到孤立条目", a.orphan.some((x) => x.id === "AB-3"), JSON.stringify(a.orphan));
check("audit 不动被引用的条目", !a.orphan.some((x) => x.id === "AB-2"));
check("audit 抓到近似重复", a.dups.some((x) => x.a === "AB-1" && x.b === "AB-4"), JSON.stringify(a.dups));

// ignore / lostIds：声明为已知缺失后不再报悬空
const a2 = audit(BOOK, { ignore: ["AB-99"] });
check("audit ignore 生效", a2.dangling.length === 0, JSON.stringify(a2.dangling));
const { expandIds } = await import("../lib/audit.js");
const ex = expandIds(["AB-01~AB-03", "X-9"]);
check(
  "区间展开正确",
  ex.has("AB-01") && ex.has("AB-02") && ex.has("AB-03") && ex.has("X-9") && ex.size === 4,
  [...ex].join(","),
);

// ---------- CLI 端到端 ----------
const CLI = path.join(PKG, "bin", "cli.js");
const r1 = spawnSync(process.execPath, [CLI, "distill", "--db", DB, "--book", BOOK, "--json"], {
  encoding: "utf8",
});
let payload = null;
try {
  payload = JSON.parse(r1.stdout);
} catch {
  /* ignore */
}
check("CLI distill 退出码 0", r1.status === 0, `status=${r1.status} ${(r1.stderr || "").slice(0, 120)}`);
check("CLI distill 出 JSON", payload && payload.candidates?.length === 1, JSON.stringify(payload?.candidates?.length));
check("CLI distill 带沉降结果", payload && Array.isArray(payload.stale) && payload.stale.length === 3, JSON.stringify(payload?.stale));

const r2 = spawnSync(process.execPath, [CLI, "audit", "--book", BOOK, "--json"], { encoding: "utf8" });
let ap = null;
try {
  ap = JSON.parse(r2.stdout);
} catch {
  /* ignore */
}
check("CLI audit 退出码 0", r2.status === 0, `status=${r2.status}`);
check("CLI audit 出 JSON", ap && ap.defined === 4);

const r3 = spawnSync(process.execPath, [CLI, "distill", "--db", path.join(TMP, "nope.db"), "--book", BOOK, "--json"], {
  encoding: "utf8",
});
check("CLI 库不存在 → 非 0 退出且给 JSON 错误", r3.status === 1 && /db-not-found/.test(r3.stdout), `status=${r3.status}`);

const r4 = spawnSync(process.execPath, [CLI, "help"], { encoding: "utf8" });
check("CLI help 可用", r4.status === 0 && /distill/.test(r4.stdout));

const r5 = spawnSync(process.execPath, [CLI, "distill", "--db", DB, "--book", BOOK, "--no-stale"], {
  encoding: "utf8",
});
check("CLI --no-stale 生效", r5.status === 0 && /--no-stale/.test(r5.stdout));

// ---------- init / consolidate / distill --apply ----------
{
  const { execFileSync } = await import("node:child_process");
  const initBook = path.join(TMP, "init-book");
  const rInit = spawnSync(process.execPath, [CLI, "init", "--dir", initBook, "--json"], { encoding: "utf8" });
  const ip = JSON.parse(rInit.stdout || "{}");
  check("init 退出码 0", rInit.status === 0, (rInit.stderr || "").slice(0, 100));
  check("init 建出目录", ["10-profile", "30-decisions", "40-daily", "50-weekly", "ref", "archive"].every((d) =>
    fs.existsSync(path.join(initBook, d)),
  ));
  check("init 写出四个文件", ip.created?.length === 4, JSON.stringify(ip.created));

  const rInit2 = spawnSync(process.execPath, [CLI, "init", "--dir", initBook, "--json"], { encoding: "utf8" });
  const ip2 = JSON.parse(rInit2.stdout || "{}");
  check("init 幂等（第二次全部跳过）", ip2.created?.length === 0 && ip2.skipped?.length === 4, JSON.stringify(ip2));

  // consolidate
  fs.writeFileSync(path.join(initBook, "40-daily", "2026-11-10.md"), "- 上周做了什么\n- 还有一件\n", "utf8");
  fs.writeFileSync(path.join(initBook, "40-daily", "2026-01-05.md"), "- 很久以前的一条\n", "utf8");
  const todayFile = path.join(initBook, "40-daily", `${today()}.md`);
  fs.writeFileSync(todayFile, "- 本周内的记录\n", "utf8");

  const rDry = spawnSync(process.execPath, [CLI, "consolidate", "--book", initBook, "--json"], { encoding: "utf8" });
  const dp = JSON.parse(rDry.stdout || "{}");
  check("consolidate 默认 dry-run", dp.dryRun === true && dp.counts.weekly === 1 && dp.counts.archived === 1, JSON.stringify(dp.counts));
  check("dry-run 不落盘", fs.existsSync(path.join(initBook, "40-daily", "2026-11-10.md")));

  const rApply = spawnSync(process.execPath, [CLI, "consolidate", "--book", initBook, "--apply", "--json"], { encoding: "utf8" });
  const ap2 = JSON.parse(rApply.stdout || "{}");
  const weeklyFiles = fs.readdirSync(path.join(initBook, "50-weekly"));
  check("--apply 生成 weekly", weeklyFiles.length === 1, weeklyFiles.join(","));
  check("weekly 里含 daily 的要点", /上周做了什么/.test(fs.readFileSync(path.join(initBook, "50-weekly", weeklyFiles[0]), "utf8")));
  check("--apply 归档 90 天前的 daily", fs.existsSync(path.join(initBook, "archive", "daily-2026-01")));
  check("本周内文件不动", ap2.counts.skipped >= 1, JSON.stringify(ap2.counts));

  // distill --apply
  const rA1 = spawnSync(process.execPath, [CLI, "distill", "--db", DB, "--book", initBook, "--apply", "--json"], {
    encoding: "utf8",
  });
  const a1 = JSON.parse(rA1.stdout || "{}");
  const dailyToday = path.join(initBook, "40-daily", `${today()}.md`);
  check("distill --apply 写草稿", a1.applied?.added >= 1, JSON.stringify(a1.applied));
  check("草稿文件里有 [draft]", fs.existsSync(dailyToday) && /\[draft\]/.test(fs.readFileSync(dailyToday, "utf8")));

  const rA2 = spawnSync(process.execPath, [CLI, "distill", "--db", DB, "--book", initBook, "--apply", "--json"], {
    encoding: "utf8",
  });
  const a2 = JSON.parse(rA2.stdout || "{}");
  check("重复 --apply 不重复写", a2.applied?.added === 0, JSON.stringify(a2.applied));
}

// 清理
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
