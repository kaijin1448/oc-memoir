// lib/consolidate.js — daily → weekly 归并（bin/cli.js 的 consolidate 与测试共用）
//
// 三条硬规则（改之前先看清楚）：
//   1. 该不该跑可以按阈值判断（dueCheck），但写盘只认显式 --apply。
//   2. weekly 里每一条都必须带 `（来源：40-daily/YYYY-MM-DD.md）`。只要有一条归不出来源，
//      整次归并中止、一个文件都不写——宁可不动，也不产生无法追溯的汇总。
//   3. 已被任何 weekly 引用过的 daily 视为已归并，重复 --apply 不重复合并。
//
// 同一条要点出现在多篇 daily 里 = 多来源，不是冲突：合并成一条，来源列全
// （`（来源：A；B）`，超过 5 个写「；等 N 篇」）。只有下面两种情形才中止：
//   a. 条目自带 `（来源：…）`，内容无法解析成 `40-daily/YYYY-MM-DD.md`（例如「来源：未知」）；
//   b. 条目自带的来源指向的 daily 在册里根本不存在。
//
// 写盘策略（既有 weekly 是语义压缩产物，不许被机械归并冲掉）：
//   - 目标 weekly 不存在 → 按模板新建（带「待语义压缩」标记）；
//   - 已存在 → 只在末尾追加 `## 自动归并（补充） · YYYY-MM-DD` 小节；
//     改之前先备份到 %TEMP%\ocmemoir-consol2\，改之后校验原内容逐字节作为前缀保留。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DAILY_DIR = "40-daily";
export const WEEKLY_DIR = "50-weekly";
export const ARCHIVE_DIR = "archive";

export const THRESHOLD = {
  weeklyGapDays: 7, // 距上次周报 ≥ 7 天
  pendingDaily: 5, // 未被周报引用的可归并 daily ≥ 5 篇
  staleDays: 90, // 超过 90 天未归档
};

const DAY_MS = 86400000;
const DAILY_FILE_RE = /^\d{4}-\d{2}-\d{2}\.md$/;
const WEEK_FILE_RE = /^(\d{4})-W(\d{2})\.md$/;
const SOURCE_INNER_RE = /（来源：([^）]*)）/;
const TRAILING_SOURCE_RE = /（来源：[^）]*）\s*$/;
const TRAILING_DATE_RE = /（\d{4}-\d{2}-\d{2}）\s*$/;

export function sourceMark(dateStr) {
  return `（来源：${DAILY_DIR}/${dateStr}.md）`;
}

export function fmtDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- 时间

export function isoWeek(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y = t.getUTCFullYear();
  const w = Math.ceil(((t - Date.UTC(y, 0, 1)) / DAY_MS + 1) / 7);
  return `${y}-W${String(w).padStart(2, "0")}`;
}

/** 某个 ISO 周的周一 00:00 UTC 毫秒 */
export function weekStartMs(year, week) {
  const jan4 = Date.UTC(year, 0, 4);
  const jan4Dow = new Date(jan4).getUTCDay() || 7;
  const week1Monday = jan4 - (jan4Dow - 1) * DAY_MS;
  return week1Monday + (week - 1) * 7 * DAY_MS;
}

export function parseWeekName(file) {
  const m = WEEK_FILE_RE.exec(file);
  if (!m) return null;
  const year = Number(m[1]);
  const week = Number(m[2]);
  if (!year || !week) return null;
  return { file, week: `${m[1]}-W${m[2]}`, startMs: weekStartMs(year, week) };
}

// ---------------------------------------------------------------- 读盘

function readDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function listDailies(bookDir) {
  const dir = path.join(bookDir, DAILY_DIR);
  const out = [];
  for (const e of readDir(dir)) {
    if (!e.isFile() || !DAILY_FILE_RE.test(e.name)) continue;
    const dateStr = e.name.slice(0, 10);
    const ms = Date.parse(dateStr + "T00:00:00");
    if (Number.isNaN(ms)) continue;
    let text = "";
    try {
      text = fs.readFileSync(path.join(dir, e.name), "utf8");
    } catch {
      continue;
    }
    out.push({ file: e.name, dateStr, ms, week: isoWeek(new Date(ms)), text });
  }
  return out.sort((a, b) => (a.dateStr < b.dateStr ? -1 : a.dateStr > b.dateStr ? 1 : 0));
}

export function listWeeklies(bookDir) {
  const dir = path.join(bookDir, WEEKLY_DIR);
  const out = [];
  for (const e of readDir(dir)) {
    if (!e.isFile()) continue; // 50-weekly/skills/ 之类不算周报
    const parsed = parseWeekName(e.name);
    if (!parsed) continue;
    let text = "";
    try {
      text = fs.readFileSync(path.join(dir, e.name), "utf8");
    } catch {
      continue;
    }
    out.push({ ...parsed, text });
  }
  return out.sort((a, b) => a.startMs - b.startMs);
}

/** weekly 里被引用过的 daily 日期
 *  - 新格式 `（来源：40-daily/YYYY-MM-DD.md）`：显式引用，无条件认；
 *  - 旧格式行内 `（YYYY-MM-DD）`：只认落在该周报自己那一周里的日期（避免把「会议（某日）」误当引用）。 */
export function referencedDates(bookDir) {
  const dates = new Set();
  for (const w of listWeeklies(bookDir)) {
    for (const line of w.text.split(/\r?\n/)) {
      for (const m of line.matchAll(new RegExp(`${DAILY_DIR}\\/(\\d{4}-\\d{2}-\\d{2})\\.md`, "g"))) dates.add(m[1]);
      for (const m of line.matchAll(/（(\d{4}-\d{2}-\d{2})）/g)) {
        const ds = m[1];
        const ms = Date.parse(ds + "T00:00:00");
        if (!Number.isNaN(ms) && isoWeek(new Date(ms)) === w.week) dates.add(ds);
      }
    }
  }
  return dates;
}

// ---------------------------------------------------------------- 阈值判断

/**
 * 只判断「现在该不该归并」，不碰任何文件。
 * @returns {{due: boolean, checks: Array<{key:string,label:string,hit:boolean,detail:string}>, stats: object}}
 */
export function dueCheck(bookDir, { now = new Date() } = {}) {
  const nowMs = now.getTime();
  const thisWeek = isoWeek(now);
  const curMonday = weekStartMs(Number(thisWeek.slice(0, 4)), Number(thisWeek.slice(6)));
  const weeklies = listWeeklies(bookDir);
  const latest = weeklies.length ? weeklies[weeklies.length - 1] : null;
  const gapDays = latest ? Math.round((curMonday - latest.startMs) / DAY_MS) : null;

  const refs = referencedDates(bookDir);
  const dailies = listDailies(bookDir);
  const staleCut = nowMs - THRESHOLD.staleDays * DAY_MS;
  const stale = dailies.filter((d) => d.ms < staleCut);
  const pending = dailies.filter((d) => d.ms >= staleCut && d.week < thisWeek && !refs.has(d.dateStr));

  const checks = [
    {
      key: "weekly-gap",
      label: `距上次周报 ≥ ${THRESHOLD.weeklyGapDays} 天`,
      hit: !latest || gapDays >= THRESHOLD.weeklyGapDays,
      detail: latest
        ? `最新一期 ${latest.file}（${fmtDate(latest.startMs)} 起），距今 ${gapDays} 天`
        : `${WEEKLY_DIR} 里没有周报`,
    },
    {
      key: "pending-daily",
      label: `未被周报引用的可归并 daily ≥ ${THRESHOLD.pendingDaily} 篇`,
      hit: pending.length >= THRESHOLD.pendingDaily,
      detail:
        `实际 ${pending.length} 篇` +
        (pending.length ? `：${pending.slice(0, 10).map((d) => d.dateStr).join(", ")}` : ""),
    },
    {
      key: "stale-daily",
      label: `有 daily 超过 ${THRESHOLD.staleDays} 天未归档`,
      hit: stale.length > 0,
      detail:
        `实际 ${stale.length} 篇` + (stale.length ? `：${stale.slice(0, 10).map((d) => d.dateStr).join(", ")}` : ""),
    },
  ];

  return {
    due: checks.some((c) => c.hit),
    checks,
    stats: {
      weeklies: weeklies.length,
      latestWeekly: latest ? latest.file : null,
      weekGapDays: gapDays,
      dailies: dailies.length,
      referenced: dailies.filter((d) => refs.has(d.dateStr)).length,
      pending: pending.length,
      stale: stale.length,
      thresholds: { ...THRESHOLD },
    },
  };
}

// ---------------------------------------------------------------- 归并

/** 去掉 `- `、末尾来源/日期标记后的正文，用于去重与同文判定 */
export function normalizeBullet(line) {
  return String(line)
    .replace(/^\s*[-*]\s+/, "")
    .replace(TRAILING_SOURCE_RE, "")
    .replace(TRAILING_DATE_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

function bulletsOf(text) {
  return text
    .split(/\r?\n/)
    .filter((l) => /^\s*-\s+/.test(l))
    .map((l) => l.trim());
}

/** `（来源：40-daily/A.md；40-daily/B.md）`，按日期升序，最多列 5 个，超出写「；等 N 篇」 */
export function formatSources(dates) {
  const list = [...new Set(dates)].sort();
  const shown = list.slice(0, 5).map((d) => `${DAILY_DIR}/${d}.md`).join("；");
  return list.length > 5 ? `（来源：${shown}；等 ${list.length} 篇）` : `（来源：${shown}）`;
}

/** 追加小节标题（同一追加日期共用一个标题） */
export function appendHeading(today) {
  return `## 自动归并（补充） · ${today}`;
}

function defaultBackupDir() {
  return path.join(process.env.TEMP || os.tmpdir(), "ocmemoir-consol2");
}

function backupWeekly(week, content, backupDir) {
  const dir = backupDir || defaultBackupDir();
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(dir, `${week}.md.bak-${stamp}`);
  fs.writeFileSync(file, content, "utf8");
  return file;
}

/**
 * 写一期 weekly。既有文件只追加，不改既有段落。
 * @param {string} bookDir
 * @param {string} week
 * @param {Array<{text: string, sources: string[]}>} items
 * @param {{today?: string, backupDir?: string}} opts
 */
function upsertWeekly(bookDir, week, items, opts = {}) {
  const dir = path.join(bookDir, WEEKLY_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const wf = path.join(dir, `${week}.md`);
  const today = opts.today || fmtDate(Date.now());

  let orig = null;
  try {
    orig = fs.readFileSync(wf, "utf8");
  } catch {
    orig = null;
  }
  const isNew = orig === null || !orig.trim();
  const base = isNew
    ? `# ${week} 周报\n\n> 待语义压缩：把下列条目压成 5~8 条，再删掉这行提示。\n`
    : orig;

  const seen = new Set(bulletsOf(base).map(normalizeBullet));
  const fresh = [];
  for (const it of items) {
    const body = normalizeBullet(it.text);
    if (!body || seen.has(body)) continue;
    seen.add(body);
    fresh.push(`- ${body}${formatSources(it.sources)}`);
  }
  const out = { file: `${week}.md`, added: fresh.length, created: isNew, backup: null };
  if (!fresh.length) return out; // 幂等：同一条目（同文本）不重复追加

  const eol = /\r\n/.test(base) ? "\r\n" : "\n";
  const heading = appendHeading(today);
  let block;
  if (isNew) {
    block = `${eol}## 从 daily 归并（机械）${eol}${eol}${fresh.join(eol)}${eol}`;
  } else if (base.split(/\r?\n/).some((l) => l.trim() === heading)) {
    // 同一天已经建过小节：只在文末接条目（保持「原内容是前缀」）
    block = `${base.endsWith("\n") ? "" : eol}${fresh.join(eol)}${eol}`;
  } else {
    block = `${base.endsWith("\n") ? "" : eol}${eol}${heading}${eol}${eol}${fresh.join(eol)}${eol}`;
  }
  const next = base + block;
  if (!isNew) {
    if (!next.startsWith(base)) throw new Error(`追写后原有内容被改动，已放弃写入：${wf}`);
    out.backup = backupWeekly(week, orig, opts.backupDir);
  }
  fs.writeFileSync(wf, next, "utf8");
  return out;
}

/**
 * 执行（或演练）归并。
 * @param {string} bookDir
 * @param {{apply?: boolean, now?: Date, backupDir?: string}} opts
 * @returns {{ok: boolean, applied: boolean, aborted: Array<object>, plan: object, written: string[]}}
 */
export function consolidate(bookDir, { apply = false, now = new Date(), backupDir } = {}) {
  const nowMs = now.getTime();
  const thisWeek = isoWeek(now);
  const staleCut = nowMs - THRESHOLD.staleDays * DAY_MS;
  const refs = referencedDates(bookDir);
  const dailies = listDailies(bookDir);
  const existing = new Set(dailies.map((d) => d.dateStr));

  const plan = {
    weekly: [],
    archived: [],
    skipped: [], // 本周内，还不到归并的时候
    skippedReferenced: [], // 已被 weekly 引用过
    merged: [], // 同一要点出现在多篇 daily：合并成一条，来源列全
    unattributable: [],
  };

  const groups = new Map(); // week → Map<body, {text, sources:Set}>
  const allItems = [];

  for (const d of dailies) {
    if (refs.has(d.dateStr)) {
      plan.skippedReferenced.push(d.file);
      continue;
    }
    if (d.ms < staleCut) {
      plan.archived.push(d.file);
      continue;
    }
    if (!(d.week < thisWeek)) {
      plan.skipped.push(d.file);
      continue;
    }
    const items = bulletsOf(d.text).map((text) => {
      const m = SOURCE_INNER_RE.exec(text);
      return { text, dateStr: d.dateStr, week: d.week, claimedSource: m ? m[1].trim() : null };
    });
    if (!items.length) continue;
    plan.weekly.push({ file: d.file, week: d.week });
    for (const it of items) allItems.push(it);
  }

  // ---- 归因校验：只有「来源标记解析不出来」和「指向不存在的 daily」才中止。
  //      同一条要点出现在多篇 daily 里 = 多来源，合并，不算冲突。
  const expected = (dateStr) => `${DAILY_DIR}/${dateStr}.md`;
  const CLAIM_RE = /^40-daily\/(\d{4}-\d{2}-\d{2})\.md$/;
  for (const it of allItems) {
    if (it.claimedSource === null || it.claimedSource === expected(it.dateStr)) continue;
    const m = CLAIM_RE.exec(it.claimedSource);
    if (!m) {
      plan.unattributable.push({
        file: expected(it.dateStr),
        text: normalizeBullet(it.text),
        reason: `来源标记无法解析：「${it.claimedSource}」`,
      });
      continue;
    }
    if (!existing.has(m[1])) {
      plan.unattributable.push({
        file: expected(it.dateStr),
        text: normalizeBullet(it.text),
        reason: `来源标记指向不存在的 daily：「${it.claimedSource}」`,
      });
      continue;
    }
    it.extraSources = [m[1]];
  }

  for (const it of allItems) {
    const body = normalizeBullet(it.text);
    if (!body) continue;
    if (!groups.has(it.week)) groups.set(it.week, new Map());
    const gm = groups.get(it.week);
    if (!gm.has(body)) gm.set(body, { text: body, sources: new Set() });
    const g = gm.get(body);
    g.sources.add(it.dateStr);
    for (const s of it.extraSources || []) g.sources.add(s);
  }

  for (const [week, gm] of [...groups.entries()].sort()) {
    for (const g of gm.values()) {
      if (g.sources.size > 1) {
        plan.merged.push({ week, text: g.text, sources: [...g.sources].sort() });
      }
    }
  }

  const counts = {
    weekly: plan.weekly.length,
    archived: plan.archived.length,
    skipped: plan.skipped.length,
    skippedReferenced: plan.skippedReferenced.length,
    merged: plan.merged.length,
    unattributable: plan.unattributable.length,
  };

  if (plan.unattributable.length) {
    return { ok: false, applied: false, aborted: plan.unattributable, plan, counts, written: [] };
  }

  const written = [];
  const backups = [];
  if (apply) {
    for (const [week, gm] of [...groups.entries()].sort()) {
      const items = [...gm.values()].map((g) => ({ text: g.text, sources: [...g.sources] }));
      const res = upsertWeekly(bookDir, week, items, { today: fmtDate(nowMs), backupDir });
      written.push(`${WEEKLY_DIR}/${res.file}`);
      if (res.backup) backups.push(res.backup);
    }
    for (const f of plan.archived) {
      const dateStr = f.slice(0, 10);
      const dest = path.join(bookDir, ARCHIVE_DIR, "daily-" + dateStr.slice(0, 7));
      fs.mkdirSync(dest, { recursive: true });
      fs.renameSync(path.join(bookDir, DAILY_DIR, f), path.join(dest, f));
      written.push(`${ARCHIVE_DIR}/daily-${dateStr.slice(0, 7)}/${f}`);
    }
  }

  return { ok: true, applied: apply, aborted: [], plan, counts, written, backups };
}
