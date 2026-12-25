#!/usr/bin/env node
// bin/cli.js — oc-memoir 的命令行入口
//
//   init         从零生成记忆册（新机第一步）
//   distill      从 opencode 会话库蒸馏候选；--apply 写成 daily 草稿
//   consolidate  daily → weekly 归并 + 90 天归档（默认 dry-run）
//   audit        记忆册一致性检查（悬空 / 孤立 / 近似重复）
//   help

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadBook } from "../lib/book.js";
import { buildCards, standingIndex } from "../lib/cards.js";
import { initSqlite, resolveDb } from "../lib/opencode-db.js";
import { distill, staleEntries } from "../lib/distill.js";
import { audit } from "../lib/audit.js";
import { backfillRules } from "../lib/rules.js";
import { today, write, indexHealth } from "../lib/store.js";
import { initBook } from "../lib/init.js";
import { SYNONYMS_TEMPLATE, synonymStats, loadSynonyms } from "../lib/synonyms.js";
import { evaluate as evaluateLessons, promote as promoteLesson, listSkills, loadLessons, record as recordLesson, autoDraft } from "../lib/lessons.js";
import { searchBook } from "../lib/search.js";
import { buildLinkContext } from "../lib/links.js";
import { loadIndex } from "../lib/index.js";
import { backup as doBackup, verify as verifyBackup, restore as restoreBackup, defaultOutDir } from "../lib/backup.js";
import { dueCheck, consolidate as runConsolidate, THRESHOLD } from "../lib/consolidate.js";
import { enrichFile, enrichStats, plan as planEnrich, runEnrich, showEnrich } from "../lib/enrich.js";
import { defaultHome, legacyOpenCodeMemoryDir, migrateLegacyMemory, previousSharedMemoryDir, sharedMemoryDir, openCodeConfigDir } from "../lib/shared-memory.js";
import { listSkillItems, pruneLegacySkillLinks, sharedSkillsDir, openCodeSkillsDir, dshUserSkillsDir } from "../lib/skills-bridge.js";
import { runLegacyPathMigration } from "../lib/path-migration.js";
import { sharedAgentsFilePath, readSharedAgentsBody, ensureSharedAgentsFile, isNativeDshGlobalAgents } from "../lib/agents-bridge.js";

const VERSION = "1.11.4";

function parseArgs(argv) {
  const out = { _: [], json: false, stale: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("-")) {
      out._.push(a);
      continue;
    }
    const key = a.replace(/^--?/, "");
    if (["json", "apply", "project", "help", "version", "dry-run", "if-due", "all", "prune"].includes(key))
      out[key === "dry-run" ? "dryRun" : key === "if-due" ? "ifDue" : key] = true;
    else if (key === "no-stale") out.stale = false;
    else {
      const val = argv[i + 1];
      if (val === undefined || val.startsWith("-")) out[key] = true;
      else {
        out[key] = val;
        i++;
      }
    }
  }
  return out;
}

function homeDir() {
  return defaultHome();
}

function resolveBook(args) {
  // 显式 --book / --dir 一律照用（哪怕不存在），否则 doctor/audit 会误判到默认目录
  const explicit = args.book || args.dir;
  if (explicit) return path.resolve(String(explicit));
  const cands = [
    process.env.OC_MEMORY_BOOK,
    path.join(process.cwd(), ".opencode", "memory"),
    sharedMemoryDir(homeDir()),
    previousSharedMemoryDir(homeDir()), // 过渡只读兜底：上一版默认 ~/memory
    legacyOpenCodeMemoryDir(homeDir()), // 只读兜底：迁移尚未发生时也能查到旧册，绝不在 resolveBook 里搬目录
  ];
  for (const c of cands) {
    if (!c) continue;
    try {
      if (fs.statSync(c).isDirectory()) return c;
    } catch {
      /* ignore */
    }
  }
  return "";
}

function emit(args, text, obj) {
  if (args.out) {
    fs.mkdirSync(path.dirname(args.out), { recursive: true });
    fs.writeFileSync(args.out, args.json ? JSON.stringify(obj, null, 2) : text, "utf8");
    console.log(`written: ${args.out}`);
  } else {
    console.log(args.json ? JSON.stringify(obj, null, 2) : text);
  }
}

function fmtDate(ms) {
  if (!ms) return "?";
  try {
    return new Date(Number(ms)).toISOString().slice(0, 10);
  } catch {
    return "?";
  }
}

// ---------------------------------------------------------------- init

function cmdInit(args) {
  const target =
    args.dir ||
    args.book ||
    (args.project
      ? path.join(process.cwd(), ".opencode", "memory")
      : sharedMemoryDir(homeDir()));

  if (!args.dir && !args.book && !args.project) migrateLegacyMemory({ home: homeDir(), target });
  // 骨架写入统一走 lib/init.js（插件自动建库用的是同一份）
  const { created, skipped } = initBook(target, { force: !!args.force });

  if (args.json) {
    return emit(args, "", { ok: true, bookDir: target, created, skipped }), 0;
  }
  console.log(`记忆册已生成：${target}`);
  if (created.length) console.log(`  新建：${created.join(", ")}`);
  if (skipped.length) console.log(`  已存在跳过：${skipped.join(", ")}（要覆盖加 --force）`);
  console.log("");
  console.log("下一步：");
  console.log("  1. 重启 OpenCode（或已装插件的话改个文件触发重载）");
  console.log("  2. 正常干活——模型会用 memory_write 记，memory_search 查");
  console.log("  3. 想让它自己积累：oc-memoir distill --apply（把会话里的重复报错写成草稿）");
  return 0;
}

// ---------------------------------------------------------------- distill

async function cmdDistill(args) {
  const bookDir = resolveBook(args);
  const entries = bookDir ? loadBook(bookDir) : new Map();
  let bookText = "";
  for (const [, e] of entries) bookText += "\n" + e.title + "\n" + e.body;

  const dbFile = resolveDb(args.db);
  if (!dbFile) {
    console.error("找不到 opencode 会话库。用 --db <path> 指定，或设置 OC_DB。");
    if (args.json) emit(args, "", { error: "db-not-found" });
    return 1;
  }

  await initSqlite();
  const res = distill({
    dbFile,
    minOccur: Number(args.min) || 2,
    top: Number(args.top) || 20,
    bookText,
  });

  let stale = [];
  if (args.stale && entries.size && !res.error) {
    stale = staleEntries({ dbFile, days: Number(args.days) || 90, ids: [...entries.keys()] }).stale || [];
  }

  const payload = {
    version: VERSION,
    dbFile,
    bookDir: bookDir || null,
    bookEntries: entries.size,
    totalFailures: res.total || 0,
    signatures: res.signatures || 0,
    candidates: res.candidates || [],
    stale,
    applied: null,
    generatedAt: new Date().toISOString(),
  };

  // --apply：把候选写成 daily 草稿（不直接进 ref/，避免噪音自动入册）
  if (args.apply && bookDir && payload.candidates.length) {
    const md = path.join(bookDir, "40-daily", `${today()}.md`);
    const marker = "## 蒸馏候选（待确认）";
    let existing = "";
    try {
      existing = fs.readFileSync(md, "utf8");
    } catch {
      /* 新文件 */
    }
    const seen = new Set(
      existing
        .split(/\r?\n/)
        .filter((l) => l.trim().startsWith("- [draft]"))
        .map((l) => l.trim()),
    );
    const fresh = payload.candidates
      .map((c) => `- [draft] ${c.tool} ×${c.count} ${(c.sig.split(" | ")[1] || "").slice(0, 90)}`)
      .filter((l) => !seen.has(l));
    if (fresh.length) {
      const head = existing.includes(marker)
        ? existing.replace(marker, marker)
        : (existing.endsWith("\n") || !existing ? existing : existing + "\n") + `\n${marker}\n\n`;
      const merged = head.includes(marker)
        ? head.replace(marker, marker + "\n\n" + fresh.join("\n"))
        : head + fresh.join("\n");
      fs.mkdirSync(path.dirname(md), { recursive: true });
      fs.writeFileSync(md, merged.endsWith("\n") ? merged : merged + "\n", "utf8");
      payload.applied = { file: md, added: fresh.length };
    } else {
      payload.applied = { file: md, added: 0 };
    }
  }

  if (args.json) return emit(args, "", payload), 0;

  const L = [];
  L.push(`# 蒸馏报告 ${payload.generatedAt.slice(0, 16).replace("T", " ")}`);
  L.push("");
  L.push(`- 会话库：\`${dbFile}\``);
  L.push(`- 记忆册：${bookDir ? "`" + bookDir + "`（含编号条目 " + entries.size + "）" : "(未找到)"}`);
  L.push(`- 失败调用：**${payload.totalFailures}** → 签名 **${payload.signatures}** → 候选 **${payload.candidates.length}**`);
  L.push("");
  L.push("## 一、待入册候选");
  L.push("");
  if (!payload.candidates.length) L.push("无。");
  for (const c of payload.candidates) {
    L.push(`### \`${c.tool}\` × ${c.count}${c.alreadyRecorded ? "（疑似已收录）" : ""}`);
    L.push("");
    L.push(`- 报错签名：\`${(c.sig.split(" | ")[1] || "").slice(0, 160)}\``);
    L.push(`- 首次 / 末次：${fmtDate(c.first)} / ${fmtDate(c.last)}`);
    L.push("");
  }
  L.push("## 二、沉降候选（近期没人提）");
  L.push("");
  if (!args.stale) L.push("（--no-stale 跳过）");
  else if (!stale.length) L.push("无。");
  else for (const s of stale) L.push(`- \`${s.id}\``);
  L.push("");
  if (payload.applied) {
    L.push(`> 已写入草稿：\`${payload.applied.file}\`（新增 ${payload.applied.added} 条）。`);
    L.push("> 草稿标了 `[draft]`，确认后手动上提到 `ref/<ID>.md` 并加进 recall-rules.json 才会参与召回。");
  } else {
    L.push("> 只读报告。加 `--apply` 会把候选写成 daily 草稿。");
  }

  emit(args, L.join("\n"), payload);
  return 0;
}

// ---------------------------------------------------------- consolidate

function fmtCheck(c) {
  return `- [${c.hit ? "命中" : "未命中"}] ${c.label}：${c.detail}`;
}

function cmdConsolidate(args) {
  const bookDir = resolveBook(args);
  if (!bookDir) {
    console.error("找不到记忆册。用 --book <dir> 指定。");
    return 1;
  }
  const now = new Date();
  const dry = !args.apply;

  // --if-due：先判断该不该跑（退出码 0=该跑，1=不该跑），单独用时不写任何东西
  let due = null;
  if (args.ifDue) {
    due = dueCheck(bookDir, { now });
    if (!args.apply) {
      const payload = { bookDir, ifDue: true, ...due };
      if (args.json) return emit(args, "", payload), due.due ? 0 : 1;
      const L = [`due: ${due.due ? "是" : "否"}`, ...due.checks.map(fmtCheck)];
      emit(args, L.join("\n"), payload);
      return due.due ? 0 : 1;
    }
    if (!due.due) {
      const payload = { bookDir, ifDue: true, skippedApply: true, ...due };
      if (args.json) return emit(args, "", payload), 1;
      emit(args, [`due: 否（未归并）`, ...due.checks.map(fmtCheck)].join("\n"), payload);
      return 1;
    }
  }

  const res = runConsolidate(bookDir, { apply: !dry, now });

  const payload = {
    bookDir,
    dryRun: dry,
    ...(due ? { due: due.due, dueChecks: due.checks } : {}),
    ok: res.ok,
    ...res.plan,
    counts: res.counts,
    written: res.written,
    ...(res.backups?.length ? { backups: res.backups } : {}),
    ...(res.ok ? {} : { error: "unattributable", aborted: res.aborted }),
  };

  if (!res.ok) {
    if (args.json) return emit(args, "", payload), 2;
    const L = [
      `# 归并中止（未写任何文件）`,
      "",
      `- 记忆册：\`${bookDir}\``,
      `- 无法归因的条目：${res.aborted.length} 条`,
    ];
    for (const a of res.aborted) L.push(`    - ${a.file}：\`${a.text}\` — ${a.reason}`);
    L.push("");
    L.push("> 硬约束：weekly 每条都必须能追溯到具体 daily，宁可不动也不产生无出处的汇总。");
    emit(args, L.join("\n"), payload);
    return 2;
  }

  if (args.json) return emit(args, "", payload), 0;

  const L = [];
  L.push(`# 归并${dry ? "（dry-run，加 --apply 才真写）" : ""}`);
  L.push("");
  L.push(`- 记忆册：\`${bookDir}\``);
  L.push(`- 待归并到 weekly：${res.counts.weekly} 个 daily`);
  for (const w of res.plan.weekly) L.push(`    - ${w.file} → ${w.week}.md`);
  L.push(`- 已归并跳过（weekly 里已引用）：${res.counts.skippedReferenced} 个`);
  if (res.plan.merged.length) {
    L.push(`- 多来源合并：${res.plan.merged.length} 条（同一要点出现在多篇 daily，合并为一条并列出全部来源）`);
    for (const m of res.plan.merged.slice(0, 10)) L.push(`    - ${m.text} ← ${m.sources.join("、")}`);
  }
  L.push(`- 待归档（>${THRESHOLD.staleDays} 天）：${res.counts.archived} 个`);
  for (const a of res.plan.archived.slice(0, 10)) L.push(`    - ${a}`);
  L.push(`- 本周内跳过：${res.counts.skipped} 个`);
  if (!dry && res.written.length) L.push(`- 已写：${res.written.join(", ")}`);
  if (!dry && res.backups?.length) L.push(`- 原 weekly 备份：${res.backups.join(", ")}`);
  emit(args, L.join("\n"), payload);
  return 0;
}

// ---------------------------------------------------------------- audit

function cmdRules(args) {
  const bookDir = resolveBook(args);
  if (!bookDir) {
    console.error("找不到记忆册。用 --book <dir> 指定。");
    return 1;
  }
  const entries = loadBook(bookDir);
  if (!args.backfill) {
    console.log(`记忆册：${bookDir}`);
    console.log(`带编号的条目：${entries.size} 条`);
    console.log("加 --backfill 给缺规则的条目补召回规则。");
    return 0;
  }
  const res = backfillRules(bookDir, entries, { refreshAuto: !!args.refresh });
  if (args.json) return emit(args, "", res), 0;
  const L = [`# 召回规则补全`, "", `记忆册：\`${bookDir}\``, `新增：${res.added.length} 条，刷新自动规则：${res.updated.length} 条`];
  for (const a of res.added.slice(0, 30)) L.push(`- ${a.id}：${a.tokens.join(", ")}`);
  const exists = res.skipped.filter((s) => s.reason === "exists").length;
  L.push(`已有规则跳过：${exists} 条`);
  const other = res.skipped.filter((s) => s.reason !== "exists");
  if (other.length) {
    L.push(`未能生成：${other.length} 条（无可用特征词等）`);
    for (const o of other.slice(0, 10)) L.push(`    - ${o.id}：${o.reason}`);
  }
  emit(args, L.join("\n"), res);
  return 0;
}

// ---------------------------------------------------------------- doctor

function gitInfo(bookDir) {
  try {
    execFileSync("git", ["-C", bookDir, "rev-parse", "--is-inside-work-tree"], { stdio: "ignore" });
  } catch {
    return { repo: false };
  }
  let dirty = 0;
  try {
    const out = execFileSync("git", ["-C", bookDir, "status", "--porcelain"], { encoding: "utf8" });
    dirty = out.split(/\r?\n/).filter(Boolean).length;
  } catch {
    /* ignore */
  }
  return { repo: true, dirty };
}

function cmdDoctor(args) {
  const bookDir = resolveBook(args);
  const checks = [];
  const add = (name, ok, detail = "", hard = false) => checks.push({ name, ok, detail, hard });

  add("记忆册目录", !!bookDir && fs.existsSync(bookDir), bookDir || "找不到（用 --book 指定）", true);
  if (!bookDir || !fs.existsSync(bookDir)) {
    if (args.json) return emit(args, "", { ok: false, checks }), 1;
    console.log("FAIL  记忆册目录：找不到（用 --book 指定）");
    return 1;
  }

  for (const d of ["10-profile", "20-projects", "30-decisions", "40-daily", "ref"]) {
    add(`目录 ${d}`, fs.existsSync(path.join(bookDir, d)), "");
  }

  let rules = null;
  try {
    rules = JSON.parse(fs.readFileSync(path.join(bookDir, "recall-rules.json"), "utf8"));
  } catch {
    /* handled below */
  }
  add(
    "召回规则可解析",
    !!rules,
    rules ? `${rules.rules.length} 条（自动 ${rules.rules.filter((r) => r.auto).length}）` : "recall-rules.json 缺失或非法",
    true,
  );

  const entries = loadBook(bookDir);
  const ids = new Set(entries.keys());
  const badRules = rules ? rules.rules.filter((r) => (r.ids || []).some((id) => !ids.has(id))) : [];
  add("规则指向的条目都存在", !badRules.length, badRules.length ? `${badRules.length} 条规则指向不存在的编号（跑 audit）` : "");

  let cards = [];
  try {
    cards = buildCards(bookDir);
  } catch (e) {
    add("页面可解析", false, (e && e.message) || String(e), true);
  }
  add(
    "页面可解析",
    cards.length > 0,
    `${cards.length} 页（决策 ${cards.filter((c) => c.tier === "decision").length} / 项目 ${cards.filter((c) => c.tier === "project").length}）`,
  );

  const si = standingIndex(cards, { maxChars: Number(args.chars) || 1100 });
  add("会话索引非空", !!si.block, `${si.count} 条 / ${si.block.length} 字`);
  add("会话索引不超预算", si.block.length <= 1100 || si.count === 0, `${si.block.length} 字`);

  // 索引本身的硬闸：MEMORY.md 是索引不是内容，超限只提示（不自动删人写的东西）
  let idx = null;
  try {
    idx = indexHealth(fs.readFileSync(path.join(bookDir, "MEMORY.md"), "utf8"));
  } catch {
    idx = null;
  }
  add(
    "MEMORY.md 未超限",
    !!idx && !idx.over,
    idx ? `${idx.lines} 行 / ${idx.bytes} 字节 / 空白 ${idx.blankLines} 行` : "MEMORY.md 读不到",
  );

  // 陈旧页：project/decision 的最新日期早于今天 180 天 → 该合并或作废
  const cutoff = today(new Date(Date.now() - 180 * 24 * 3600 * 1000));
  const stalePages = cards.filter(
    (c) =>
      !c.superseded &&
      !c.stale &&
      (c.tier === "project" || c.tier === "decision") &&
      c.date &&
      c.date < cutoff,
  );
  add(
    "无陈旧页",
    !stalePages.length,
    stalePages.length
      ? `${stalePages.length} 页 180 天未更新：${stalePages.slice(0, 5).map((c) => c.rel).join(", ")}`
      : "",
  );

  const sup = cards.filter((c) => c.superseded);
  add("已作废页不进索引", true, `${sup.length} 页已作废（原文保留）`);

  const dailyToday = fs.existsSync(path.join(bookDir, "40-daily", today() + ".md"));
  add("今天有 daily 记录", dailyToday || !args.strict, args.strict ? "（--strict 下算失败）" : "只提示，不算失败");

  const a = audit(bookDir);
  add("无近似重复的条目", !a.dups.length, a.dups.length ? `${a.dups.length} 对（audit 看）` : "");

  const git = gitInfo(bookDir);
  add("git 版本保护", git.repo, git.repo ? (git.dirty ? `有 ${git.dirty} 个未提交改动` : "干净") : "未初始化（建议 git init）");

  const hardFail = checks.some((c) => c.hard && !c.ok);
  const enrichState = (() => {
    try {
      return enrichStats(bookDir);
    } catch {
      return null;
    }
  })();
  if (args.json) {
    emit(args, "", { ok: !hardFail, bookDir, checks, index: { count: si.count, chars: si.block.length }, enrich: enrichState });
    return hardFail ? 1 : 0;
  }
  const L = [`# 记忆册体检`, "", `目录：\`${bookDir}\``, ""];
  for (const c of checks) L.push(`${c.ok ? "OK  " : c.hard ? "FAIL" : "WARN"}  ${c.name}${c.detail ? "　— " + c.detail : ""}`);
  L.push(
    enrichState
      ? `富化 sidecar：${enrichState.path}　（${enrichState.pages > 0 ? "OK " + enrichState.pages + " 页" : "缺失，跑 oc-memoir enrich --apply"}）`
      : "富化 sidecar：读取失败（跑 oc-memoir enrich --apply 重建）",
  );
  L.push("", hardFail ? "结论：有硬性错误，先修。" : "结论：可以用。");
  emit(args, L.join("\n"), { ok: !hardFail, checks });
  return hardFail ? 1 : 0;
}

// ---------------------------------------------------------------- view

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderView(bookDir, cards, si, auditRes, rules) {
  const byTier = (t) => cards.filter((c) => c.tier === t);
  const stat = (k, v) => `<div class="stat"><b>${v}</b><span>${k}</span></div>`;
  const tierBadge = (t) =>
    `<span class="badge ${esc(t)}">${esc({ preference: "偏好", project: "项目", decision: "决策", note: "情景", pitfall: "踩坑" }[t] || t)}</span>`;

  const rows = cards
    .map(
      (c) => `<tr data-text="${esc((c.title + " " + c.rel + " " + c.tags.join(" ")).toLowerCase())}">
  <td>${tierBadge(c.tier)}</td>
  <td>${esc(c.date || "")}</td>
  <td>${esc(c.title)}${c.superseded ? ` <span class="dead">已作废 → ${esc(c.supersededBy)}</span>` : c.stale ? ' <span class="dead">已过时</span>' : ""}</td>
  <td class="path">${esc(c.rel)}</td>
  <td class="tags">${esc(c.tags.join(" "))}</td>
  <td class="aliases">${esc(c.aliases.map((a) => a.text).join(" / "))}</td>
</tr>`,
    )
    .join("\n");

  const ruleRows = ((rules && rules.rules) || [])
    .map(
      (r) =>
        `<tr><td class="mono">${esc((r.ids || []).join(", "))}</td><td>${esc((r.match || []).join("、"))}</td><td>${
          r.auto ? '<span class="badge auto">自动</span>' : '<span class="badge manual">手写</span>'
        }</td></tr>`,
    )
    .join("\n");

  const superseded = (auditRes.superseded || [])
    .map((s) => `<li><code>${esc(s.file)}</code> → 替代 <code>${esc(s.by)}</code></li>`)
    .join("");
  const dups = (auditRes.dups || [])
    .slice(0, 30)
    .map((d) => `<li>${d.score}　<code>${esc(d.a)}</code> ⇄ <code>${esc(d.b)}</code></li>`)
    .join("");
  const dangling = (auditRes.dangling || [])
    .slice(0, 30)
    .map((d) => `<li><code>${esc(d.id)}</code>（出现 ${d.refs} 次）</li>`)
    .join("");

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>记忆册 · ${esc(bookDir)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
:root{--bg:#f7f6f3;--card:#fff;--ink:#1f2328;--muted:#6b7280;--line:#e5e3dd;--accent:#0e2841}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.55 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
header{background:var(--accent);color:#fff;padding:26px 32px}
header h1{margin:0 0 6px;font-size:20px;font-weight:600}
header .sub{opacity:.72;font-size:12px;word-break:break-all}
.stats{display:flex;gap:14px;flex-wrap:wrap;margin-top:18px}
.stat{background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.18);border-radius:10px;padding:10px 16px;min-width:96px}
.stat b{display:block;font-size:20px}
.stat span{font-size:12px;opacity:.75}
main{padding:24px 32px 60px;max-width:1400px;margin:0 auto}
section{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px 20px;margin-bottom:20px}
h2{margin:0 0 12px;font-size:15px;font-weight:600}
pre{background:#fbfaf8;border:1px solid var(--line);border-radius:8px;padding:12px;overflow:auto;font:12px/1.5 Consolas,monospace;white-space:pre-wrap}
input[type=search]{width:100%;padding:9px 12px;border:1px solid var(--line);border-radius:8px;margin-bottom:12px;font:inherit}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:12px;color:var(--muted);font-weight:600}
tr:hover td{background:#fbfaf8}
.badge{display:inline-block;padding:1px 7px;border-radius:6px;font-size:11px;white-space:nowrap}
.badge.preference{background:#e8f0fe;color:#1a56b0}
.badge.project{background:#e6f4ea;color:#1e6b3a}
.badge.decision{background:#f3e8fd;color:#6b21a8}
.badge.pitfall{background:#fdecec;color:#a83232}
.badge.auto{background:#eef2f7;color:#475569}
.badge.manual{background:#fdf3e3;color:#8a5a12}
.dead{color:#a83232;font-size:12px}
.path,.mono,.aliases{font-family:Consolas,monospace;font-size:12px;color:var(--muted)}
.tags{font-size:12px;color:var(--muted)}
ul{margin:6px 0 0 18px;padding:0}
li{margin:3px 0}
.muted{color:var(--muted);font-size:12px}
</style></head>
<body>
<header>
  <h1>记忆册视图</h1>
  <div class="sub">${esc(bookDir)} · 生成于 ${esc(new Date().toLocaleString("zh-CN"))}</div>
  <div class="stats">
    ${stat("页面", cards.length)}
    ${stat("决策", byTier("decision").length)}
    ${stat("项目", byTier("project").length)}
    ${stat("规则", ((rules && rules.rules) || []).length)}
    ${stat("已作废", (auditRes.superseded || []).length)}
    ${stat("近似重复", (auditRes.dups || []).length)}
  </div>
</header>
<main>
  <section>
    <h2>会话开头会看到什么（定过的事索引 · ${si.count} 条 / ${si.block.length} 字）</h2>
    <pre>${esc(si.block || "（空）")}</pre>
    <p class="muted">索引只给标题与路径；具体数字必须 memory_search 取原文（它会回 direct / related / none）。</p>
  </section>

  <section>
    <h2>页面（${cards.length}）</h2>
    <input id="q" type="search" placeholder="按标题 / 路径 / 标签过滤…">
    <table id="pages">
      <thead><tr><th>档位</th><th>日期</th><th>标题</th><th>路径</th><th>标签</th><th>别名（提到就召回）</th></tr></thead>
      <tbody>
${rows}
      </tbody>
    </table>
  </section>

  <section>
    <h2>召回规则（${((rules && rules.rules) || []).length}）</h2>
    <table>
      <thead><tr><th>条目</th><th>特征词</th><th>来源</th></tr></thead>
      <tbody>${ruleRows || '<tr><td colspan="3" class="muted">（无）</td></tr>'}</tbody>
    </table>
    <p class="muted">自动规则由 memory_write 写入 pitfall 时生成；存量用 <code>oc-memoir rules --backfill --refresh</code> 刷新。</p>
  </section>

  <section>
    <h2>取代链（${(auditRes.superseded || []).length}）</h2>
    <ul>${superseded || '<li class="muted">无</li>'}</ul>
  </section>

  <section>
    <h2>体检：近似重复 ${(auditRes.dups || []).length} · 悬空引用 ${(auditRes.dangling || []).length}</h2>
    <h2 style="font-size:13px;margin-top:14px">近似重复</h2>
    <ul>${dups || '<li class="muted">无</li>'}</ul>
    <h2 style="font-size:13px;margin-top:14px">悬空引用</h2>
    <ul>${dangling || '<li class="muted">无</li>'}</ul>
  </section>
</main>
<script>
const q = document.getElementById("q");
q.addEventListener("input", () => {
  const v = q.value.trim().toLowerCase();
  for (const tr of document.querySelectorAll("#pages tbody tr")) {
    tr.style.display = !v || tr.dataset.text.includes(v) ? "" : "none";
  }
});
</script>
</body></html>`;
}

function cmdView(args) {
  const bookDir = resolveBook(args);
  if (!bookDir) {
    console.error("找不到记忆册。用 --book <dir> 指定。");
    return 1;
  }
  const cards = buildCards(bookDir);
  const si = standingIndex(cards, { maxChars: Number(args.chars) || 1100 });
  const rules = (() => {
    try {
      return JSON.parse(fs.readFileSync(path.join(bookDir, "recall-rules.json"), "utf8"));
    } catch {
      return { rules: [] };
    }
  })();
  const auditRes = audit(bookDir);
  const html = renderView(bookDir, cards, si, auditRes, rules);
  const home = process.env.LOCALAPPDATA || process.env.USERPROFILE || os.homedir();
  const out = args.out || path.join(home, "oc-memoir", "view.html");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, html, "utf8");
  console.log(`已生成：${out}`);
  if (args.open) {
    try {
      if (process.platform === "win32") {
        spawn("explorer.exe", [out], { detached: true, stdio: "ignore", windowsHide: true }).unref();
      } else if (process.platform === "darwin") {
        spawn("open", [out], { detached: true, stdio: "ignore" }).unref();
      } else {
        spawn("xdg-open", [out], { detached: true, stdio: "ignore" }).unref();
      }
      console.log("已在默认浏览器打开。");
    } catch (e) {
      console.log(`自动打开失败（${(e && e.message) || e}），请手动打开上面的路径。`);
    }
  }
  return 0;
}

function cmdAudit(args) {
  const bookDir = resolveBook(args);
  let ignore = [];
  const rulesFile = args.rules || (bookDir ? path.join(bookDir, "recall-rules.json") : "");
  if (rulesFile && fs.existsSync(rulesFile)) {
    try {
      const r = JSON.parse(fs.readFileSync(rulesFile, "utf8"));
      if (Array.isArray(r.lostIds)) ignore = ignore.concat(r.lostIds);
      if (Array.isArray(r.ignoreIds)) ignore = ignore.concat(r.ignoreIds);
    } catch {
      /* ignore */
    }
  }
  if (args.ignore) ignore = ignore.concat(String(args.ignore).split(","));

  const res = audit(bookDir, { dupThreshold: Number(args.dup) || 0.34, ignore });
  res.ignored = ignore.length;
  if (res.error) {
    if (args.json) emit(args, "", res);
    else console.error("找不到记忆册目录。用 --book <dir> 指定。");
    return 1;
  }
  if (args.json) return emit(args, "", res), 0;

  const L = [];
  L.push(`# 记忆册一致性检查`);
  L.push("");
  L.push(`- 目录：\`${res.bookDir}\``);
  L.push(`- 文件 ${res.files} 个 / 编号条目 ${res.defined} 条`);
  if (res.ignored) L.push(`- 已知缺失（lostIds）：${res.ignored} 条声明`);
  L.push("");
  L.push(`## 一、悬空引用：${res.dangling.length}`);
  L.push("");
  if (!res.dangling.length) L.push("无。");
  for (const d of res.dangling.slice(0, 40)) L.push(`- \`${d.id}\`（出现 ${d.refs} 次）`);
  L.push("");
  L.push(`## 二、孤立编号条目：${res.orphan.length}`);
  L.push("");
  if (!res.orphan.length) L.push("无。");
  for (const o of res.orphan.slice(0, 40)) L.push(`- \`${o.id}\` ${o.title.slice(0, 70)}`);
  L.push("");
  L.push(`## 三、近似重复：${res.dups.length}`);
  L.push("");
  if (!res.dups.length) L.push("无。");
  for (const d of res.dups.slice(0, 20)) L.push(`- ${d.score}　\`${d.a}\` ⇄ \`${d.b}\``);
  L.push("");
  L.push(`## 四、已作废：${(res.superseded || []).length}`);
  L.push("");
  if (!(res.superseded || []).length) L.push("无。");
  for (const s of (res.superseded || []).slice(0, 20)) L.push(`- \`${s.file}\` → 替代 \`${s.by}\``);

  emit(args, L.join("\n"), res);
  return 0;
}

function cmdSynonyms(args) {
  const bookDir = resolveBook(args);
  if (!bookDir) {
    console.error("没有记忆册目录。先 oc-memoir init，或 --book <dir>");
    return 1;
  }
  const sub = args._[1] || "show";
  const file = path.join(bookDir, "synonyms.json");
  if (sub === "init") {
    if (fs.existsSync(file) && !args.force) {
      emit(args, `已存在：${file}（要覆盖加 --force）`, { ok: false, reason: "exists", file });
      return 0;
    }
    fs.writeFileSync(file, SYNONYMS_TEMPLATE, "utf8");
    emit(args, `已写入同义词模板：${file}`, { ok: true, file });
    return 0;
  }
  const st = synonymStats(bookDir);
  const data = loadSynonyms(bookDir);
  const groups = [];
  const seen = new Set();
  for (const [word, syns] of data.map) {
    const key = [word, ...syns].sort().join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    groups.push([word, ...syns]);
  }
  const L = [];
  L.push(`同义词配置：${st.file}`);
  L.push(`存在：${st.exists ? "是" : "否（只有内置组）"}　启用：${st.enabled ? "是" : "否"}　每组最多扩：${st.maxPerToken}`);
  L.push(`内置组：${st.builtin}　自定义组：${st.custom}　词条：${st.words}`);
  if (st.error) L.push(`⚠️ 解析错误：${st.error}`);
  L.push("");
  L.push("当前同义组：");
  for (const g of groups.slice(0, 40)) L.push("- " + g.join(" / "));
  if (!groups.length) L.push("（无）");
  L.push("");
  L.push("编辑：" + st.file + "（保存即生效）；或 oc-memoir synonyms init 生成模板");
  emit(args, L.join("\n"), { ...st, groups });
  return 0;
}

function cmdWhy(args) {
  const bookDir = resolveBook(args);
  if (!bookDir) {
    console.error("没有记忆册目录。先 oc-memoir init，或 --book <dir>");
    return 1;
  }
  const q = args._[1] || args.q || args.query;
  if (!q) {
    console.error('用法：oc-memoir why "你的问题" [--book <dir>]');
    return 1;
  }
  const strict = !!(args.strict || /^(1|on|true|yes)$/i.test(String(process.env.OC_MEMORY_STRICT || "")));
  let linkCtx = null;
  try {
    const idx = loadIndex(bookDir);
    linkCtx = buildLinkContext(bookDir, { cards: buildCards(bookDir), docs: idx ? idx.docs : [] });
  } catch {
    linkCtx = null;
  }
  const r = searchBook(bookDir, q, { limit: Number(args.limit) || 5, tier: args.tier || "", connected: 2, linkCtx, explain: true, strict });
  const m = r.meta;
  const ex = m.explain || {};
  const L = [];
  L.push(`# why：${q}`);
  L.push("");
  L.push(`后端：${m.backend || "?"}　候选页：${ex.candidateCount || 0}　严格模式：${strict ? "开" : "关"}`);
  L.push("");
  L.push("## 分词与权重（df=出现在多少候选页；weight=稀有度权重）");
  for (const t of ex.tokens || []) L.push(`- \`${t.tok}\`　df=${t.df}　weight=${t.weight}`);
  const exd = m.expanded || {};
  const homo = (exd.homophones || []).map(([a, b]) => `${a}→${b}`).join(", ");
  L.push(`扩展：同义词 ${exd.synonyms || 0} / 同音 ${homo || 0}`);
  L.push("");
  L.push("## 回执判定");
  L.push(`- 结果：**memory: ${m.strictBlocked ? "none（严格模式）" : m.confidence}**`);
  if (m.confidence === "direct" || m.strictBlocked) {
    const cov = m.coverage;
    L.push(`- 最优覆盖 ${Math.round(cov * 100)}%，阈值 ${Math.round((ex.threshold || 0.6) * 100)}% → ${cov >= (ex.threshold || 0.6) ? "过线" : "未过线"}`);
    L.push(`- 命中词数：${(ex.hits && ex.hits[0] && ex.hits[0].matched.length) || 0}（够不够按词数规则判定）`);
  }
  if (m.strictBlocked) L.push("- 严格模式把 related 当作 none：能回答，但不作为结论");
  L.push("");
  L.push("## 命中打分（coverage×10 + 出现次数×0.5 + 标题命中1.5 − 惩罚）");
  for (const h of ex.hits || []) {
    L.push(`- ${h.file}　bm25=${h.bm25}　score=${h.score}　coverage=${h.coverage}　occ=${h.occ}　titleHit=${h.titleHit}　penalty=${h.penalty}`);
    L.push(`  命中：${h.matched.join("/")}`);
  }
  if (r.connected.length) {
    L.push("");
    L.push("## 关联页（从命中页连过去，带 why）");
    for (const c of r.connected) L.push(`- ${c.rel}　— ${c.why}`);
  }
  emit(args, L.join("\n"), { query: q, meta: m, hits: r.hits, connected: r.connected });
  return 0;
}

// ---------------------------------------------------------------- injected
//
// 读插件诊断日志，把这个会话实际注入过什么列出来：
// 协议（memory-protocol）/ 索引（oc-memoir-index）/ 召回（其它键）。
// 日志格式由 index.js 统一产出：inject session=<id> key=<key> chars=<n> items=<a|b|->
const INJECT_RE = /^\[([^\]]+)\]\s+inject\s+session=(\S+)\s+key=(\S+)\s+chars=(\d+)\s+items=(.*)$/;

function parseInjectLog(file) {
  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return { ok: false, records: [], reason: "unreadable" };
  }
  const records = [];
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(INJECT_RE);
    if (!m) continue;
    const items = String(m[5] || "").trim();
    records.push({
      at: m[1],
      session: m[2],
      key: m[3],
      chars: Number(m[4]) || 0,
      items: items && items !== "-" ? items.split("|").filter(Boolean) : [],
      rawItems: items || "-",
    });
  }
  return { ok: true, records, reason: "" };
}

function cmdInjected(args) {
  const file = path.resolve(
    String(args.log || process.env.OC_MEMORY_LOG || path.join(os.tmpdir(), "oc-memoir.log")),
  );
  const parsed = parseInjectLog(file);
  const all = parsed.records;
  const wanted = String(args._[1] || args.session || "").trim();
  // 没给会话：取日志里最后一条注入记录的会话
  const session = wanted || (all.length ? all[all.length - 1].session : "");
  const mine = session ? all.filter((r) => r.session === session) : [];
  const pick = (pred) => mine.filter(pred);
  const isProtocol = (r) => r.key === "memory-protocol";
  const isIndex = (r) => r.key === "oc-memoir-index";
  const isRecall = (r) => !isProtocol(r) && !isIndex(r);
  const protocol = pick(isProtocol);
  const index = pick(isIndex);
  const recall = pick(isRecall);

  if (!mine.length) {
    if (args.json) {
      emit(args, "", { file, session: session || "", protocol: [], index: [], recall: [] });
    } else {
      console.log(`日志：${file}`);
      console.log(session ? `会话：${session}` : "会话：（未指定）");
      console.log("没有注入记录");
    }
    return 1;
  }

  const slim = (arr) => arr.map((r) => ({ at: r.at, chars: r.chars, items: r.items }));
  const payload = { file, session, protocol: slim(protocol), index: slim(index), recall: slim(recall) };

  if (args.json) return emit(args, "", payload), 0;

  const lastIndex = index.length ? index[index.length - 1] : null;
  const lastRecall = recall.length ? recall[recall.length - 1] : null;
  const L = [];
  L.push("# 本会话注入记录");
  L.push("");
  L.push(`- 日志：\`${file}\``);
  L.push(`- 会话：\`${session}\``);
  L.push(
    `- 协议（memory-protocol）：${protocol.length} 次${
      protocol.length ? "　" + protocol[protocol.length - 1].chars + " 字" : ""
    }`,
  );
  L.push(
    `- 索引（oc-memoir-index）：${lastIndex ? lastIndex.items.length + " 条　" + lastIndex.chars + " 字" : "0 条"}`,
  );
  if (lastIndex) {
    if (lastIndex.items.length) for (const rel of lastIndex.items) L.push(`    - ${rel}`);
    else L.push("    （本次索引注入无条目）");
  }
  L.push(`- 召回：${recall.length} 次`);
  if (lastRecall) {
    L.push(`    最近一次（${lastRecall.at}）：${lastRecall.items.length ? lastRecall.items.join("　") : "无命中（items=-）"}`);
  }
  console.log(L.join("\n"));
  return 0;
}

function readPass(args) {  const pf = args["pass-file"] || args.passFile;
  if (pf) {
    try {
      return fs.readFileSync(path.resolve(String(pf)), "utf8").trim();
    } catch {
      return "";
    }
  }
  const pe = args["pass-env"] || args.passEnv;
  if (pe) return String(process.env[String(pe)] || "");
  return "";
}

async function cmdBackup(args) {
  const bookDir = resolveBook(args);
  if (!bookDir) {
    console.error("没有记忆册目录。先 oc-memoir init，或 --book <dir>");
    return 1;
  }
  const sub = args._[1];

  if (sub === "verify") {
    const file = args._[2] || args.file;
    if (!file) {
      console.error("用法：oc-memoir backup verify <备份文件>");
      return 1;
    }
    const v = verifyBackup(path.resolve(String(file)));
    emit(args, v.ok ? `校验通过：${v.sha256}` : `校验失败（${v.reason || "sha 不符"}）`, v);
    return v.ok ? 0 : 1;
  }

  if (sub === "hint") {
    const file = args._[2] || args.file;
    if (!file) {
      console.error("用法：oc-memoir backup hint <备份文件>");
      return 1;
    }
    const { getHint } = await import("../lib/backup.js");
    const h = getHint(path.resolve(String(file)));
    if (!h.ok) {
      emit(args, "文件不存在或无法读取", h);
      return 1;
    }
    if (!h.encrypted) {
      emit(args, "该文件未加密", h);
      return 0;
    }
    if (h.hint) {
      emit(args, `口令提示：${h.hint}`, h);
    } else {
      emit(args, h.version === "V1" ? "该文件使用旧格式（V1），无口令提示" : "未设置口令提示", h);
    }
    return 0;
  }

  if (sub === "restore") {
    const file = args._[2] || args.file;
    if (!file) {
      console.error("用法：oc-memoir backup restore <备份文件> [--to <目录>] [--pass-file <f>]");
      return 1;
    }
    const passphrase = readPass(args);
    const outDir = args.to || args.dir || args.out || "";
    const r = restoreBackup(bookDir, path.resolve(String(file)), { outDir: outDir || undefined, passphrase });
    if (!r.ok) {
      const hints = { "need-passphrase": "加密备份需要口令：--pass-file <文件> 或 --pass-env <变量>" };
      console.error(`还原失败（${r.reason}）${hints[r.reason] ? "：" + hints[r.reason] : r.hint ? "：" + r.hint : ""}`);
      return 1;
    }
    emit({ ...args, out: null }, `已还原 ${r.files} 个文件 → ${r.outDir}\n确认无误后可手动替换记忆册。`, r);
    return 0;
  }

  if (sub === "schedule") {
    const time = args.time || "03:00";
    const outDir = args.out || defaultOutDir(bookDir);
    const passFile = args["pass-file"] || args.passFile || "";
    const cliSelf = fileURLToPath(import.meta.url);
    const taskName = args.task || "oc-memoir-backup";
    const tr = [
      `"${process.execPath}"`,
      `"${cliSelf}"`,
      "backup",
      "--book",
      `"${bookDir}"`,
      "--out",
      `"${outDir}"`,
      "--keep",
      String(Number(args.keep) || 14),
      passFile ? `--pass-file "${path.resolve(String(passFile))}"` : "",
    ]
      .filter(Boolean)
      .join(" ");
    
    // Windows: schtasks
    if (process.platform === "win32") {
      try {
        execFileSync("schtasks", ["/Create", "/F", "/SC", "DAILY", "/ST", time, "/TN", taskName, "/TR", tr], { encoding: "utf8" });
        emit({ ...args, out: null }, `已创建每日计划任务「${taskName}」：${time}\n${tr}`, { ok: true, task: taskName, time, command: tr });
        return 0;
      } catch (e) {
        console.error("创建计划任务失败：" + String((e && e.message) || e).slice(0, 200));
        return 1;
      }
    }
    
    // Linux/Mac: crontab 自动写入
    try {
      const [hour, minute] = time.split(":").map(Number);
      const cronTime = `${minute || 0} ${hour || 3} * * *`;
      const cronLine = `${cronTime} ${tr}`;
      
      let existing = "";
      try {
        existing = execSync("crontab -l 2>/dev/null || true", { encoding: "utf8" });
      } catch {
        existing = "";
      }
      
      // 检查是否已存在相同任务（避免重复）
      if (existing.includes(cliSelf) && existing.includes(bookDir)) {
        emit({ ...args, out: null }, `crontab 中已存在该备份任务，跳过添加。\n当前任务：\n${cronLine}`, { ok: true, cron: cronLine, skipped: true });
        return 0;
      }
      
      const tmpFile = path.join(os.tmpdir(), `oc-memoir-cron-${Date.now()}`);
      const newCrontab = existing.trim() ? `${existing.trim()}\n${cronLine}\n` : `${cronLine}\n`;
      fs.writeFileSync(tmpFile, newCrontab, "utf8");
      execSync(`crontab "${tmpFile}"`, { encoding: "utf8" });
      fs.rmSync(tmpFile, { force: true });
      
      emit({ ...args, out: null }, `已添加到 crontab（每天 ${time}）：\n${cronLine}`, { ok: true, cron: cronLine, time });
      return 0;
    } catch (e) {
      console.error("添加 crontab 失败：" + String((e && e.message) || e).slice(0, 200));
      console.error(`\n请手动执行：\ncrontab -e\n添加以下行：\n${cronTime} ${tr}`);
      return 1;
    }
  }

  if (sub === "unschedule") {
    const taskName = args.task || "oc-memoir-backup";
    
    // Windows: schtasks
    if (process.platform === "win32") {
      try {
        execFileSync("schtasks", ["/Delete", "/F", "/TN", taskName], { encoding: "utf8" });
        emit({ ...args, out: null }, `已删除计划任务「${taskName}」`, { ok: true, task: taskName });
        return 0;
      } catch (e) {
        console.error("删除失败：" + String((e && e.message) || e).slice(0, 200));
        return 1;
      }
    }
    
    // Linux/Mac: 从 crontab 移除
    try {
      const cliSelf = fileURLToPath(import.meta.url);
      let existing = "";
      try {
        existing = execSync("crontab -l 2>/dev/null || true", { encoding: "utf8" });
      } catch {
        console.error("读取 crontab 失败");
        return 1;
      }
      
      const lines = existing.split("\n").filter(line => {
        return !line.includes(cliSelf) || !line.includes("backup");
      });
      
      if (lines.length === existing.split("\n").length - 1) {
        console.error("crontab 中未找到相关备份任务");
        return 1;
      }
      
      const tmpFile = path.join(os.tmpdir(), `oc-memoir-cron-${Date.now()}`);
      fs.writeFileSync(tmpFile, lines.join("\n") + "\n", "utf8");
      execSync(`crontab "${tmpFile}"`, { encoding: "utf8" });
      fs.rmSync(tmpFile, { force: true });
      
      emit({ ...args, out: null }, `已从 crontab 移除备份任务`, { ok: true });
      return 0;
    } catch (e) {
      console.error("移除 crontab 任务失败：" + String((e && e.message) || e).slice(0, 200));
      console.error("请手动执行：crontab -e 并删除相关行");
      return 1;
    }
  }

  // 默认：立即备份
  const outDir = args.out || args.dir || defaultOutDir(bookDir);
  const passphrase = readPass(args);
  const hint = args.hint ? String(args.hint) : "";
  
  // 口令强度检查
  if (passphrase) {
    const { checkPasswordStrength } = await import("../lib/backup.js");
    const strength = checkPasswordStrength(passphrase);
    if (!strength.ok) {
      console.error(`⚠️  口令强度不足（${strength.score}/4）：${strength.advice}`);
      console.error("建议：≥12字符，包含大小写+数字+特殊符号至少3类");
      if (!args.force) {
        console.error("如仍要使用该口令，加 --force 跳过检查。");
        return 1;
      }
      console.error("已使用 --force，跳过强度检查。");
    } else {
      console.log(`✓ 口令强度检查通过（${strength.score}/4）`);
    }
  }
  
  if ((args["pass-env"] || args.passEnv || args["pass-file"] || args.passFile) && !passphrase) {
    console.error("口令为空，已中止（要明文备份就别传 --pass-env/--pass-file）。");
    return 1;
  }
  const gzip = args["no-gzip"] ? false : true;
  const keep = Number(args.keep) || 0;
  const r = doBackup(bookDir, { outDir, passphrase, hint, gzip, keep });
  if (!r.ok) {
    console.error("备份失败：" + (r.reason || "unknown"));
    return 1;
  }
  const prunedTxt = r.pruned && r.pruned.length ? `\n已清理旧备份：${r.pruned.join(", ")}` : "";
  const hintTxt = r.hint ? `\n口令提示：${r.hint}` : "";
  emit(
    { ...args, out: null },
    `备份完成：${r.file}\n文件数：${r.files}　大小：${r.bytes} 字节　加密：${r.encrypted ? "是" : "否"}${hintTxt}${prunedTxt}\nsha256：${r.sha256}\n校验：oc-memoir backup verify "${r.file}"`,
    r,
  );
  return 0;
}


function cmdSkills(args) {
  const bookDir = resolveBook(args);
  if (!bookDir) {
    console.error("没有记忆册目录。先 oc-memoir init，或 --book <dir>");
    return 1;
  }
  const sub = args._[1] || "list";
  if (sub === "list") {
    const skills = listSkills(bookDir);
    const ev = evaluateLessons(bookDir);
    const out = { skills, promotions: ev.promotions, decayed: ev.decayed };
    const L = [`技能页：${skills.length}`];
    for (const s of skills) L.push(`- ${s.draft ? "[draft] " : ""}${s.title}（${s.file}）`);
    L.push(`\n待升级的教训：${ev.promotions.length}`);
    for (const p of ev.promotions) L.push(`- ${p.id}（searched=${p.searched} days=${p.days}）`);
    if (ev.decayed.length) {
      L.push(`\n可沉降（>60 天未用）：${ev.decayed.length}`);
      for (const d of ev.decayed) L.push(`- ${d.id}（last=${d.last}）`);
    }
    emit(args, L.join("\n"), out);
    return 0;
  }
  if (sub === "promote") {
    const apply = !!args.apply;
    const id = args._[2] || args.id;
    const ev = evaluateLessons(bookDir, {
      minSearched: Number(args.min) || 3,
      minDays: Number(args.days) || 2,
    });
    // --all：不限条数（上限设为记录总数）；--limit <n>：只草拟前 n 条；都不给沿用旧行为（全部达标项）
    const recordTotal = Object.keys(loadLessons(bookDir).lessons || {}).length;
    const limitArg = Number(args.limit);
    const max = args.all
      ? Math.max(recordTotal, ev.promotions.length)
      : Number.isFinite(limitArg) && limitArg > 0
        ? limitArg
        : ev.promotions.length;
    const targets = id ? [{ id }] : ev.promotions.slice(0, max || ev.promotions.length);
    if (!targets.length) {
      emit(args, "没有达到升级条件的教训（默认 searched≥3 且跨≥2 天）。", { promoted: [], dryRun: !apply });
      return 0;
    }
    const done = [];
    if (!apply) {
      for (const t of targets) done.push({ id: t.id, dryRun: true });
      emit(
        args,
        `将草拟 ${done.length} 条（dry-run，加 --apply 才写）：\n` +
          done.map((d) => `- ${d.id}${d.searched != null ? `（searched=${d.searched} days=${d.days}）` : ""}`).join("\n"),
        { promoted: done, dryRun: true },
      );
      return 0;
    }
    if (id) {
      const r = promoteLesson(bookDir, id);
      done.push({ id, ...r });
    } else {
      const drafted = autoDraft(bookDir, { ids: targets.map((t) => t.id), max });
      const byId = new Map(drafted.map((d) => [d.id, d]));
      for (const t of targets) {
        const d = byId.get(t.id);
        done.push(d ? { id: t.id, ok: true, file: d.file } : { id: t.id, ok: false, reason: "skipped" });
      }
    }
    const wrote = done.filter((d) => d.ok).length;
    emit(
      args,
      `已草拟 ${wrote} 条：\n` +
        done
          .map((d) => `- ${d.id}${d.file ? " → " + d.file : ""}${d.reason ? " (" + d.reason + ")" : ""}`)
          .join("\n"),
      { promoted: done, dryRun: false },
    );
    return 0;
  }
  if (sub === "decay") {
    const apply = !!args.apply;
    const ev = evaluateLessons(bookDir, { decayDays: Number(args.olderThan) || 60 });
    emit(
      args,
      (apply ? "可沉降：" : "dry-run：") + (ev.decayed.length ? "" : "无。") + (ev.decayed.length ? "\n" + ev.decayed.map((d) => `- ${d.id}（last=${d.last}）`).join("\n") : ""),
      { decayed: ev.decayed, dryRun: !apply },
    );
    return 0;
  }
  console.error(`未知 skills 子命令：${sub}（可用：list / promote / decay）`);
  return 1;
}

function cmdEnrich(args) {
  const bookDir = resolveBook(args);
  if (!bookDir) {
    console.error("没有记忆册目录。先 oc-memoir init，或 --book <dir>");
    return 1;
  }
  if (args.path) {
    const p = enrichFile(bookDir);
    if (args.json) return emit(args, "", { path: p }), 0;
    console.log(p);
    return 0;
  }
  if (args.stats) {
    const st = enrichStats(bookDir);
    const text = [
      `富化 sidecar：${st.path}`,
      `状态：${st.exists ? "存在" : "缺失"}${st.reason ? "（" + st.reason + "）" : ""}`,
      `页数：${st.pages}　model：${st.model || "-"}　构建：${st.builtAt || "-"}`,
      `跳过：密文 ${st.skipped.encrypted} / 空壳 ${st.skipped.empty}`,
    ].join("\n");
    emit(args, text, st);
    return 0;
  }
  if (args.show) {
    const rel = String(args.show);
    const page = showEnrich(bookDir, rel);
    if (!page) {
      if (args.json) return emit(args, "", { rel, found: false }), 1;
      console.error(`sidecar 里没有这一段：${rel}`);
      return 1;
    }
    const text = [
      `${rel}`,
      `摘要：${page.sum || "-"}`,
      `关键词（${(page.kw || []).length}）：${(page.kw || []).join("、")}`,
      `英文（${(page.en || []).length}）：${(page.en || []).join("、")}`,
      `ktok（${(page.ktok || []).length}）：${(page.ktok || []).join(" ")}`,
      `model：${page.model || "-"}　构建：${page.builtAt || "-"}`,
      ...((page.sus || []).length ? [`可疑词（原文未见）：${page.sus.join("、")}`] : []),
    ].join("\n");
    emit(args, text, { rel, found: true, page });
    return 0;
  }

  const limit = Number(args.limit) || 50;
  const concurrency = Number(args.concurrency) || 3;
  const model = typeof args.model === "string" ? args.model : "";
  const apply = !!args.apply;
  const run = () =>
    runEnrich(bookDir, { apply, limit, concurrency, prune: args.prune !== false, model });

  if (!apply) {
    // dry-run 也不需要网关：只出计划
    return run().then((r) => {
      const text = [
        `富化 sidecar：${r.path}`,
        `计划：${r.planned} 页（本次最多 ${limit}）　其余未变 ${r.unchanged} 页`,
        `跳过：密文 ${r.skipped.encrypted} / 空壳 ${r.skipped.empty}`,
        ...(r.prune.length ? [`待清理（来源已不存在）：${r.prune.length} 条`] : []),
        ...r.items.map((i) => `- ${i.rel}　${i.state === "new" ? "新增" : "变更"}`),
        "",
        "（dry-run：加 --apply 才真正调模型写入）",
      ].join("\n");
      emit(args, text, { ...r, dryRun: true });
      return 0;
    });
  }

  return run().then(async (r) => {
    const text = [
      `富化 sidecar：${r.path}`,
      `已写：${r.built}/${r.planned} 页（失败 ${r.failed}）　清理 ${r.pruned} 条　可疑词 ${r.suspicious} 个`,
      `跳过：密文 ${r.skipped.encrypted} / 空壳 ${r.skipped.empty}　sidecar 现有 ${r.written} 页`,
      `model：${r.model}`,
      ...r.items
        .filter((i) => i.state)
        .slice(0, 20)
        .map((i) => `- ${i.rel}　${i.state === "new" ? "新增" : "变更"}`),
    ].join("\n");
    emit(args, text, r);
    // 刚调完网关：留一点时间给 undici 关闭 socket，否则 Windows + Node 24 下
    // main 末尾的 process.exit 会撞上 libuv 的 UV_HANDLE_CLOSING 断言（rc=127）。
    if (r.built > 0) await new Promise((res) => setTimeout(res, 500));
    return 0;
  });
}

// ---------------------------------------------------------------- shared-skills

function cmdSharedSkills(args) {
  const sharedDir = path.resolve(String(args.dir || sharedSkillsDir()));
  const opencodeDir = openCodeSkillsDir();
  const dshDir = dshUserSkillsDir();
  if (args.prune) {
    const legacyManifest = path.join(openCodeConfigDir(), "oc-memoir-skills.json");
    if (!args.apply) {
      emit(args, "清理旧版链接桥的残留链接（dry-run，加 --apply 执行）", { ok: true, dryRun: true, action: "prune" });
      return 0;
    }
    const r = pruneLegacySkillLinks(legacyManifest);
    emit(args, "已清理旧版残留链接 " + r.removed.length + " 条（仅删链接，不动真实技能）", { ok: true, ...r });
    return 0;
  }

  const s = listSkillItems(sharedDir);
  const o = listSkillItems(opencodeDir);
  const d = listSkillItems(dshDir);
  const oKeys = new Set(o.map((x) => x.name));
  const dKeys = new Set(d.map((x) => x.name));
  emit(args, [
    "共享技能库（接口联邦模式，不建符号链接、不改配置文件）：",
    "  共享目录 S：" + sharedDir + "（技能 " + s.length + " 项）→ OpenCode 经 ctx.skill.transform 读取，DSH 经 provider 读取",
    "  OpenCode 原生目录：" + opencodeDir + "（技能 " + o.length + " 项）→ 自动共享给 DSH provider",
    "  DSH 用户技能目录：" + dshDir + "（技能 " + d.length + " 项）→ 自动共享给 OpenCode ctx.skill.transform",
    "  预估合并后 OpenCode 可见技能（按名称粗算）：" + new Set([...s.map(x=>x.name), ...o.map(x=>x.name), ...d.map(x=>x.name)]).size + " 个",
    "  同名保护：宿主原生 id/name 优先，共享注入永不覆盖。",
  ].join("\n"), { ok: true, sharedDir, opencodeDir, dshDir, shared: s.length, openCode: o.length, dsh: d.length });
  return 0;
}

// ---------------------------------------------------------------- shared-agents

function cmdSharedAgents(args) {
  const file = sharedAgentsFilePath();
  if (args.create) {
    const p = ensureSharedAgentsFile();
    emit(args, "共享文件已就绪（如已存在保持原样）：" + p, { ok: true, file: p });
    return 0;
  }
  const body = readSharedAgentsBody();
  let exists = false, bytes = 0;
  try { const st = fs.statSync(file); exists = st.isFile(); bytes = st.size; } catch { /* missing */ }
  const lines = [
    "共享全局 AGENTS.md（不改动 OpenCode/DSH 原有独立全局文件）：",
    "  DSH 加载方式： " + (isNativeDshGlobalAgents() ? "DSH 原生 user-global 直接读取（无需插件 section）" : "插件 systemPrompt.section 注入"),
    "  共享文件： " + file + (exists ? "（" + bytes + " 字节）" : "（尚未创建，运行插件或加 --create 自动创建模板）"),
    "  当前有效注入正文字数： " + body.length + "（HTML 注释不注入）",
    "  开关：sharedAgents=false 或环境变量 OC_SHARED_AGENTS=0 关闭；自定义路径用 sharedAgentsFile / OC_SHARED_AGENTS_FILE。",
    "  提示：请直接编辑上面的共享文件，把想让 OpenCode 和 DSH 共同遵守的规则写在注释外面。"
  ];
  emit(args, lines.join("\n"), { ok: true, file, exists, bytes, bodyChars: body.length });
  return 0;
}

// ---------------------------------------------------------------- migrate-home

function cmdMigrateHome(args) {
  const dryRun = !args.apply;
  const r = runLegacyPathMigration({}, { dryRun, log: () => {} });
  const mem = r.memory || {};
  const sk = r.skills || {};
  const ag = r.agentsFile || {};
  const lines = [
    dryRun ? "旧机路径迁移预览（只读，未改动任何文件；加 --apply 执行）：" : "旧机路径迁移执行结果（非覆盖）：",
    "  记忆库 → " + (mem.target || "（默认路径）") + "：" + (mem.reason || mem.action || (mem.changed ? "已迁移/合并" : "无旧库需迁移")) + (Array.isArray(mem.merges) ? "（合并明细 " + mem.merges.length + " 项）" : ""),
    "  共享技能 → " + (sk.target || "") + "：拟/已移入 " + (sk.moved || 0) + " 个真技能，跳过同名已有 " + (sk.skippedExisting || 0) + " 个" + (sk.leftoverDir && sk.source ? "（源目录保留于 " + sk.source + "，未强删）" : ""),
    "  共享 AGENTS.md → " + (ag.target || "") + "：" + (ag.migrated ? "已迁移/合并（" + ag.reason + "）" : (ag.reason || "无需迁移")),
    dryRun ? "确认后执行：双击包根目录 migrate-to-dot-agents.bat，或运行 oc-memoir migrate-home --apply。" : "迁移完成。请重启一次 OpenCode 与 DSH 使宿主全部加载新路径。",
  ];
  emit(args, lines.join("\n"), r);
  return 0;
}

function help() {
  return `oc-memoir v${VERSION}

用法：
  oc-memoir init [--project] [--dir <path>] [--force]   从零生成记忆册
  oc-memoir migrate-home [--apply]                        旧机路径迁移到 ~/.agents（默认只读预览，非覆盖）
  oc-memoir distill [--apply] [--json]                  蒸馏候选；--apply 写成 daily 草稿
  oc-memoir consolidate [--if-due] [--apply] [--json]   daily → weekly 归并 + 90 天归档
                                                         --if-due 只判断该不该跑（退出码 0=该跑）
  oc-memoir rules [--backfill] [--refresh] [--json]     补 / 刷新自动召回规则
  oc-memoir doctor [--json] [--strict]                  体检（目录 / 规则 / 索引 / git）
  oc-memoir view [--open] [--out <file>] [--chars <n>]  生成本地 HTML 视图
  oc-memoir audit [--json] [--ignore A-1,A-2]           一致性检查
  oc-memoir skills [list|promote|decay] [--apply]       经验卡长技能：草拟技能页 / 沉降
  oc-memoir shared-skills                               查看共享技能库（~/.agents/skills）三源状态
  oc-memoir shared-agents [--create]                         共享全局 AGENTS.md 状态与创建模板（不改原生文件）
        promote 追加 --all（不限条数）/ --limit <n>（只草拟前 n 条）
  oc-memoir why "<问题>" [--strict] [--limit <n>]       逐词解释一次检索：权重/回执/BM25/关联
  oc-memoir injected [<会话>] [--session <id>] [--log <file>]  看本会话注入过哪些索引条目与召回页
  oc-memoir synonyms [show|init] [--force]              查看 / 生成自定义同义词配置
  oc-memoir backup [--out <dir>] [--keep <n>] [--pass-file <f>|--pass-env VAR] [--hint <提示>]  备份
  oc-memoir backup verify <file>                        校验备份 sha256
  oc-memoir backup restore <file> [--to <dir>]          一键还原
  oc-memoir backup hint <file>                          显示加密文件的口令提示
  oc-memoir backup schedule [--time 03:00]              创建每日计划任务（跨平台：Windows schtasks / Linux/Mac crontab）
  oc-memoir backup unschedule                           删除计划任务
  oc-memoir help | --version

通用选项：
  --book <dir>   记忆册目录（默认 .opencode/memory → ~/.agents/memory）
  --db <file>    opencode 会话库（默认 ~/.local/share/opencode/opencode.db）
  --out <file>   报告写到文件        --json  输出 JSON

distill 专用：--min <n> --top <n> --days <n> --no-stale
audit 专用：  --dup <n>
backup 专用： --hint <提示问题>  设置口令提示（如"第一只宠物名字"）

环境变量：OC_MEMORY_BOOK / OC_DB / OC_MEMORY_RULES
`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.version) return console.log(VERSION), 0;
  const cmd = args._[0];
  if (!cmd || cmd === "help" || args.help) return console.log(help()), 0;
  if (cmd === "init") return cmdInit(args);
  if (cmd === "distill") return cmdDistill(args);
  if (cmd === "consolidate") return cmdConsolidate(args);
  if (cmd === "rules") return cmdRules(args);
  if (cmd === "doctor") return cmdDoctor(args);
  if (cmd === "view") return cmdView(args);
  if (cmd === "audit") return cmdAudit(args);
  if (cmd === "skills") return cmdSkills(args);
  if (cmd === "migrate-home") return cmdMigrateHome(args);
  if (cmd === "shared-skills") return cmdSharedSkills(args);
  if (cmd === "shared-agents") return cmdSharedAgents(args);
  if (cmd === "why") return cmdWhy(args);
  if (cmd === "injected") return cmdInjected(args);
  if (cmd === "synonyms") return cmdSynonyms(args);
  if (cmd === "enrich") return cmdEnrich(args);
  if (cmd === "backup") return cmdBackup(args);
  console.error(`未知子命令：${cmd}\n\n` + help());
  return 1;
}

main()
  .then((c) => process.exit(c || 0))
  .catch((e) => {
    console.error("ERROR:", (e && e.message) || e);
    process.exit(1);
  });
