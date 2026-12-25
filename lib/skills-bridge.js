// lib/skills-bridge.js — OpenCode 与 DSH 共享技能库（纯宿主接口，零符号链接/零复制）
//
// 工作方式：
//   OpenCode：注册官方 ctx.skill.transform（与 ctx.tool.transform 同一桥接层），把共享目录 ~/.agents/skills 和 DSH 用户技能目录
//             里的技能转成 OpenCode 原生 Skill.Info（id/name/description/path/content）加入编辑器；editor.list() 里已有的
//             id 或 name 一律跳过，绝不覆盖宿主原生技能。源目录文件变化时调用 ctx.skill.reload() 让 OpenCode 重算并通知模型。
//   DSH：     注册 ctx.skills.registerProvider（与 dsh-rea-plus 同一机制），提供共享目录 ~/.agents/skills、OpenCode 用户技能目录和
//             DSH 用户技能目录里的技能；rank 默认 700（高于原生 100~500 和内置 600），同名时宿主原生技能永远胜出。
//
// 共享技能库根目录 S = ~/.agents/skills（默认 %USERPROFILE%\.agents\skills，可用 sharedSkillsDir 或 OC_SHARED_SKILLS_DIR 覆盖）。

import fs from "node:fs";
import path from "node:path";
import { defaultHome, expandHomeDir, openCodeConfigDir } from "./shared-memory.js";

export const SKILLS_PROVIDER_NAME = "oc-memoir-shared-skills";
export const SHARED_SKILL_RANK = 700; // > BUNDLED_SKILL_RANK(600)，宿主原生与内置技能优先
export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

export function sharedSkillsDir(options = {}, home = defaultHome()) {
  const custom = options?.sharedSkillsDir || process.env.OC_SHARED_SKILLS_DIR || "";
  if (custom) return path.resolve(expandHomeDir(custom, home));
  return home ? path.resolve(home, ".agents", "skills") : "";
}

export function openCodeSkillsDir(home = defaultHome()) {
  const cfg = openCodeConfigDir(home);
  return cfg ? path.join(cfg, "skills") : "";
}

export function dshUserSkillsDir(options = {}, home = defaultHome()) {
  if (options?.dshSkillsDir) return path.resolve(expandHomeDir(options.dshSkillsDir, home));
  // 显式 DSH_HOME / options.dshHome 一律优先（即使 skills 子目录尚未创建，也由桥接负责创建 junction，绝不误回落桌面默认目录）
  const fromOpt = options?.dshHome ? path.resolve(expandHomeDir(String(options.dshHome), home)) : "";
  const fromEnv = String(process.env.DSH_HOME || "").trim();
  if (fromOpt) return path.join(fromOpt, "skills");
  if (fromEnv) return path.join(path.resolve(fromEnv), "skills");
  const appData = process.env.APPDATA || (home ? path.join(home, "AppData", "Roaming") : "");
  if (appData) {
    const deskHome = path.join(appData, "dsh-desktop", "harness");
    if (isDir(deskHome) || isDir(path.join(deskHome, "skills"))) return path.join(deskHome, "skills");
  }
  return home ? path.join(home, ".dsh", "skills") : "";
}

function scalar(value) {
  if (value === "true") return true;
  if (value === "false") return false;
  const quoted = /^".*"$/.test(value) || /^'.*'$/.test(value);
  if (quoted) {
    const inner = value.slice(1, -1);
    return value.startsWith('"') ? inner.replace(/\\"/g, '"') : inner.replace(/''/g, "'");
  }
  return value;
}

function stripComment(value) {
  for (const quote of ['"', "'"]) {
    if (value.startsWith(quote)) {
      const end = value.indexOf(quote, 1);
      return end < 0 ? value : value.slice(0, end + 1);
    }
  }
  const marker = value.indexOf(" #");
  return marker < 0 ? value : value.slice(0, marker).trim();
}

function boolVal(v) {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (["true", "yes", "on", "1"].includes(s)) return true;
    if (["false", "no", "off", "0"].includes(s)) return false;
  }
  if (typeof v === "number") return v !== 0;
  return undefined;
}

/** 解析 SKILL.md：返回 { name, description, whenToUse, autoinvoke, invocation, metadata, body } 或 undefined（永不抛） */
export function parseSkillDocument(raw) {
  if (typeof raw !== "string") return undefined;
  const text = raw.replace(/^\uFEFF/, "");
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return undefined;
  const body = text.slice(m[0].length).trim();
  const scalars = new Map();
  const metadata = {};
  const lines = m[1].split("\n");
  let nestedKey;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, "");
    if (!line.trim()) continue;
    const indented = /^[ \t]/.test(line);
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    if (!key) continue;
    let value = line.slice(colon + 1).trim();

    if (!indented && (value === ">" || value === ">-" || value === "|" || value === "|-")) {
      const block = [];
      while (i + 1 < lines.length && /^[ \t]+/.test(lines[i + 1])) {
        block.push(lines[i + 1].trim());
        i++;
      }
      value = block.join(value.startsWith("|") ? "\n" : " ").trim();
      nestedKey = undefined;
      if (value !== "") scalars.set(key, value);
      continue;
    }

    value = stripComment(value);
    if (indented) {
      if (nestedKey === "metadata" && value !== "") metadata[key] = scalar(value);
      continue;
    }
    nestedKey = value === "" ? key : undefined;
    if (value !== "") scalars.set(key, scalar(value));
  }

  const name = typeof scalars.get("name") === "string" ? scalars.get("name") : "";
  const description = typeof scalars.get("description") === "string" ? scalars.get("description") : "";
  if (!name || !description) return undefined;

  const disModel = boolVal(scalars.get("disable-model-invocation"));
  const metaAuto = metadata["opencode/autoinvoke"] !== undefined ? boolVal(metadata["opencode/autoinvoke"]) : undefined;
  const autoinvoke = metaAuto !== undefined ? metaAuto : disModel === true ? false : undefined;

  return {
    name,
    description,
    whenToUse: typeof scalars.get("whenToUse") === "string" ? scalars.get("whenToUse") : undefined,
    autoinvoke,
    invocation: {
      modelInvocable: disModel !== true,
      userInvocable: boolVal(scalars.get("user-invocable")) !== false,
    },
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    body,
  };
}

/** 扫描目录顶层技能（<name>/SKILL.md 或 <name>.md，跟随目录链接；只收含合法 frontmatter 的真技能） */
export function listSkillItems(rootDir) {
  if (!rootDir || !isDir(rootDir)) return [];
  let entries;
  try { entries = fs.readdirSync(rootDir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of entries) {
    if (e.name.startsWith(".") || e.name === "node_modules") continue;
    const p = path.join(rootDir, e.name);
    let isDirEntry = false, filePath = "";
    try {
      const st = fs.statSync(p);
      if (st.isDirectory()) {
        filePath = path.join(p, "SKILL.md");
        if (!isFile(filePath)) continue;
        isDirEntry = true;
      } else if (st.isFile() && e.name.toLowerCase().endsWith(".md")) {
        filePath = p;
      } else continue;
    } catch { continue; }

    let raw, st;
    try { raw = fs.readFileSync(filePath, "utf8"); st = fs.statSync(filePath); } catch { continue; }
    const parsed = parseSkillDocument(raw);
    if (!parsed) continue;
    let realFile = filePath;
    try { realFile = fs.realpathSync(filePath); } catch { /* keep filePath */ }
    out.push({
      id: isDirEntry ? e.name : e.name.slice(0, -3),
      entryName: e.name,
      name: parsed.name,
      description: parsed.description,
      whenToUse: parsed.whenToUse,
      autoinvoke: parsed.autoinvoke,
      invocation: parsed.invocation,
      metadata: parsed.metadata,
      path: realFile,
      realDir: path.dirname(realFile),
      content: parsed.body,
      _mtimeMs: st.mtimeMs,
      _size: st.size,
    });
  }
  return out.sort((a, b) => a.entryName.localeCompare(b.entryName));
}

/** 跨多个源目录汇总候选技能（按 id 去重，先出现的目录优先） */
export function collectSkillCandidates(dirs) {
  const seenIds = new Set();
  const out = [];
  for (const dir of dirs || []) {
    if (!dir) continue;
    for (const item of listSkillItems(dir)) {
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      out.push(item);
    }
  }
  return out;
}

function toOpenCodeSkillInfo(item) {
  const info = {
    id: item.id,
    name: item.name || item.id,
    description: item.description,
    path: item.path,
    content: item.content || "",
  };
  if (item.autoinvoke !== undefined) info.autoinvoke = item.autoinvoke;
  return info;
}

/** 监听源目录变化（防抖）；返回幂等停止函数 */
/** 目录里技能文件的轻量签名（只看文件名与 SKILL.md mtime/size，不读正文） */
export function skillSourceStamp(dirs) {
  const parts = [];
  for (const dir of [...new Set((dirs || []).filter(Boolean))].sort()) {
    parts.push("D:" + dir + (isDir(dir) ? "=1;" : "=0;"));
    if (!isDir(dir)) continue;
    let entries = [];
    try { entries = fs.readdirSync(dir).sort(); } catch { continue; }
    for (const name of entries) {
      if (name.startsWith(".") || name === "node_modules") continue;
      const p = path.join(dir, name);
      try {
        const st = fs.statSync(p);
        if (st.isDirectory()) {
          const f = path.join(p, "SKILL.md");
          try { const fs2 = fs.statSync(f); parts.push(name + "/" + Math.round(fs2.mtimeMs) + ":" + fs2.size + ";"); } catch {}
        } else if (name.toLowerCase().endsWith(".md")) {
          parts.push(name + ":" + Math.round(st.mtimeMs) + ":" + st.size + ";");
        }
      } catch {}
    }
  }
  return parts.join("|");
}

export function watchSkillSourceDirs(dirs, onChange, { debounceMs = 900, intervalMs = 60_000, log = () => {} } = {}) {
  let stopped = false;
  let timer = null;
  const watchers = [];
  const watchedPaths = new Set();

  const attachWatches = () => {
    for (const dir of new Set((dirs || []).filter(Boolean))) {
      if (watchedPaths.has(dir) || !isDir(dir)) continue;
      try {
        const w = fs.watch(dir, { recursive: true }, () => schedule());
        w.on?.("error", () => {});
        w.unref?.();
        watchers.push(w);
        watchedPaths.add(dir);
      } catch (e) {
        log("skills watch unavailable on " + dir + ": " + (e?.message || e));
      }
    }
  };

  let lastStamp = skillSourceStamp(dirs);
  const checkChanged = () => {
    if (stopped) return;
    attachWatches();
    const cur = skillSourceStamp(dirs);
    if (cur !== lastStamp) {
      lastStamp = cur;
      try { onChange(); } catch (e) { log("skills onChange failed: " + (e?.message || e)); }
    }
  };

  function schedule() {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(checkChanged, debounceMs);
    timer.unref?.();
  }

  attachWatches();
  const interval = setInterval(checkChanged, Math.max(100, Number(intervalMs) || 60_000));
  interval.unref?.();

  return () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    clearInterval(interval);
    for (const w of watchers) { try { w.close(); } catch { /* ignore */ } }
    watchers.length = 0;
  };
}

/** OpenCode 侧：官方 ctx.skill.transform 注入共享/DSH 技能（不覆盖原生 id/name），带源目录监听 */
export async function registerOpenCodeSkillsBridge(ctx, { options = {}, log = () => {} } = {}) {
  const sharedDir = sharedSkillsDir(options);
  const dshDir = dshUserSkillsDir(options);
  // 原生 <configDir>/skills 已是指向共享主库的 junction 时，宿主原生加载器已直接读主库，跳过 transform 防重复注入
  try {
    const ocDir = options.openCodeSkillsDir ? path.resolve(expandHomeDir(options.openCodeSkillsDir)) : openCodeSkillsDir();
    if ((process.platform === "win32" ? fs.realpathSync(ocDir).toLowerCase() === fs.realpathSync(sharedDir).toLowerCase() : fs.realpathSync(ocDir) === fs.realpathSync(sharedDir))) {
      log("shared skills served natively via junction to master (OpenCode transform skipped): " + sharedDir);
      return { enabled: true, nativeJunction: true, added: 0, dispose: () => {} };
    }
  } catch { /* fall through to transform mode */ }

  const extraDirs = [sharedDir, dshDir];
  const result = { enabled: false, added: 0, dispose: () => {} };

  if (typeof ctx?.skill?.transform !== "function") {
    log("ctx.skill.transform 不可用 → OpenCode 共享技能注入跳过");
    return result;
  }

  let addedLast = 0;
  await ctx.skill.transform((editor) => {
    const existing = typeof editor.list === "function" ? editor.list() : [];
    const ids = new Set(existing.map((s) => String(s.id)));
    const names = new Set(existing.map((s) => String(s.name ?? "")));
    let n = 0;
    for (const item of collectSkillCandidates(extraDirs)) {
      const info = toOpenCodeSkillInfo(item);
      if (ids.has(String(info.id)) || names.has(String(info.name))) continue;
      editor.add(info);
      ids.add(String(info.id));
      names.add(String(info.name));
      n++;
    }
    addedLast = n;
    queueMicrotask(() => {
      try {
        const afterAll = typeof editor.list === "function" ? editor.list() : [];
        log("shared skills transform applied: added=" + n + " before=" + existing.length + " totalAfterAllTransforms=" + afterAll.length + " dirs=" + extraDirs.join(", "));
      } catch { /* ignore */ }
    });
  });

  const stopWatch = watchSkillSourceDirs(extraDirs, () => {
    try {
      const r = ctx.skill.reload?.();
      if (r && typeof r.catch === "function") r.catch(() => {});
    } catch { /* ignore */ }
  }, { log });

  result.enabled = true;
  result.added = addedLast;
  result.dispose = () => { stopWatch(); };
  return result;
}

/** DSH 侧原生技能 provider：汇总共享库、OpenCode 原生技能目录与 DSH 用户技能目录（rank 低优先级，不覆盖宿主原生） */
export function createSharedSkillsProvider({ getDirs, getSharedDir, openCodeDir, dshDir, log = () => {}, providerName = SKILLS_PROVIDER_NAME, rank = SHARED_SKILL_RANK }) {
  const dirsFn = typeof getDirs === "function"
    ? getDirs
    : () => [getSharedDir ? getSharedDir() : sharedSkillsDir(), openCodeDir || openCodeSkillsDir(), dshDir || dshUserSkillsDir()];
  const cache = new Map(); // filePath -> { mtimeMs, size, parsed }

  const cachedDoc = (item) => {
    const hit = cache.get(item.path);
    if (hit && hit.mtimeMs === item._mtimeMs && hit.size === item._size) return hit.parsed;
    const parsed = parseSkillDocument(fs.readFileSync(item.path, "utf8"));
    cache.set(item.path, { mtimeMs: item._mtimeMs, size: item._size, parsed });
    return parsed;
  };

  return {
    name: providerName,
    async list(options = {}) {
      options?.signal?.throwIfAborted?.();
      const out = [];
      const seenNames = new Set();
      for (const item of collectSkillCandidates(dirsFn())) {
        options?.signal?.throwIfAborted?.();
        if (seenNames.has(item.name) || !SKILL_NAME_RE.test(item.name)) continue;
        seenNames.add(item.name);
        let parsed;
        try { parsed = cachedDoc(item); } catch { continue; }
        if (!parsed) continue;
        const candidate = {
          name: parsed.name,
          description: parsed.description,
          invocation: parsed.invocation,
          provider: providerName,
          source: "custom",
          rank: Number.isFinite(Number(rank)) ? Number(rank) : SHARED_SKILL_RANK,
          locator: item.path,
          resourceBase: { kind: "directory", path: item.realDir },
          path: item.path,
        };
        if (parsed.whenToUse !== undefined) candidate.whenToUse = parsed.whenToUse;
        if (parsed.metadata !== undefined) candidate.metadata = parsed.metadata;
        out.push(candidate);
      }
      return out;
    },
    async get(candidate, options = {}) {
      options?.signal?.throwIfAborted?.();
      const file = typeof candidate?.locator === "string" ? candidate.locator : candidate?.path;
      if (typeof file !== "string" || !file) return undefined;
      let raw;
      try { raw = fs.readFileSync(file, "utf8"); } catch { return undefined; }
      const parsed = parseSkillDocument(raw);
      if (!parsed || parsed.name !== candidate.name) return undefined;
      const def = {
        name: parsed.name,
        description: parsed.description,
        invocation: parsed.invocation,
        provider: providerName,
        source: "custom",
        resourceBase: { kind: "directory", path: path.dirname(file) },
        path: candidate.path || file,
        content: parsed.body,
      };
      if (parsed.whenToUse !== undefined) def.whenToUse = parsed.whenToUse;
      if (parsed.metadata !== undefined) def.metadata = parsed.metadata;
      return def;
    },
  };
}

/** 清理旧版 manifest 里残留的符号链接（仅符号链接/junction，绝不动真实目录文件） */
export function pruneLegacySkillLinks(manifestPath) {
  const removed = [];
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    for (const rec of raw.links || []) {
      try {
        const st = fs.lstatSync(rec.link);
        if (st.isSymbolicLink()) { fs.unlinkSync(rec.link); removed.push(rec.link); }
      } catch { /* already gone */ }
    }
    fs.unlinkSync(manifestPath);
  } catch { /* no manifest */ }
  return { removed };
}
