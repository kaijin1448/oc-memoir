// lib/dsh.js — DSH / Cordis 适配层：与 OpenCode 共用同一套 Markdown 记忆册与技能桥
//
// 契约（对照本机 DSH 源码核实）：
//   - Cordis loader unwrapExports 取 exports.default，apply 挂在 index.js 默认导出对象上。
//   - ctx.tools.register 用 JSON Schema 子集；同名不同定义会触发 AmbiguousCandidate 拖垮整棵工具目录，
//     因此按 ctx[Symbol.for("cordis.root")] 做根级防重复挂载。
//   - agent/pre-step 是 waterfall：先 await next() 拿 decision，再把召回消息追加到 decision.messages。
//   - 只在 claimed messages 里出现真实用户消息（source.kind === "user"）时召回，工具续步不重复注入。
//   - 跨 Harness 缓存按 bookStamp 指纹即时失效，不写死 60 秒盲等。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { loadBook, loadRules, recall, bookStamp } from "./book.js";
import { buildCards, standingIndex, recallCards } from "./cards.js";
import { buildLinkContext, connectedPages } from "./links.js";
import { loadIndex } from "./index.js";
import { buildTools } from "./tools.js";
import { PROTOCOL_SHORT } from "./protocol.js";
import { initBook } from "./init.js";
import { sharedAgentsSectionText, SHARED_AGENTS_SECTION, sharedAgentsEnabled, ensureSharedAgentsFile, isNativeDshGlobalAgents, sharedAgentsFilePath, dshGlobalAgentsFile } from "./agents-bridge.js";
import { startAgentsHardlinkBridge, startSkillsJunctionBridge, isNativeAgentLinked } from "./native-links.js";
import { record as recordLesson } from "./lessons.js";
import { projectMemoryMode, resolveBookDir } from "./scope.js";
import { defaultHome, expandHomeDir, legacyOpenCodeMemoryDir, previousSharedMemoryDir, sharedMemoryDir, openCodeConfigDir } from "./shared-memory.js";
import { runLegacyPathMigration, resolveMigratedBookOverride } from "./path-migration.js";
import {
  SKILLS_PROVIDER_NAME,
  createSharedSkillsProvider,
  dshUserSkillsDir,
  openCodeSkillsDir,
  sharedSkillsDir,
  watchSkillSourceDirs,
} from "./skills-bridge.js";

export const name = "oc-memoir";
export const inject = ["tools"];

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CACHE_MS = 60_000;
const DIR_CACHE_MS = 20_000;
const SOURCE_KIND = "oc-memoir";
const MOUNTED_KEY = Symbol.for("oc-memoir.dsh-mounted-roots");
const CORDIS_ROOT_KEY = Symbol.for("cordis.root");

function offFlag(value) {
  return ["0", "off", "false"].includes(String(value ?? "").trim().toLowerCase());
}

function isDir(p) {
  if (!p) return false;
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function optionalService(ctx, key) {
  try {
    if (typeof ctx?.get === "function") {
      const got = ctx.get(key);
      if (got) return got;
    }
  } catch { /* fall through */ }
  try { return ctx?.[key]; } catch { return undefined; }
}

function explicitBookTarget(config) {
  for (const candidate of [config?.bookDir, process.env.OC_MEMORY_BOOK]) {
    if (candidate) return path.resolve(expandHomeDir(candidate));
  }
  return "";
}

function textOfMessage(message) {
  if (!message) return "";
  const content = message.content ?? message.text;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
    .join("\n");
}

function isRealUserPrompt(message) {
  if (!message) return false;
  if (message.source) return message.source.kind === "user";
  return message.role === "user" && !message.toolCallId && !message.tool_call_id;
}

function makeRecallMessage(block) {
  const text = "<system-reminder>\n" + block + "\n</system-reminder>";
  return {
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text }],
    source: {
      kind: SOURCE_KIND,
      form: "snapshot",
      sections: [{ name: SOURCE_KIND, text }],
    },
  };
}

function sessionCwd(agent) {
  const cwd = agent?.session?.header?.cwd || agent?.session?.cwd || agent?.header?.cwd;
  return typeof cwd === "string" && cwd.trim() ? cwd : "";
}

export function apply(ctx, config = {}) {
  config = config || {};
  // ---- 0) 根级防重复挂载（避免 dsh-tools AmbiguousCandidate 拖垮整棵工具目录）----
  const mountedSet = globalThis[MOUNTED_KEY] || (globalThis[MOUNTED_KEY] = new Set());
  let rootKey = ctx;
  try { rootKey = ctx[CORDIS_ROOT_KEY] || ctx; } catch { rootKey = ctx; }
  const safeLogger = (() => { try { return ctx?.logger; } catch { return undefined; } })();
  if (mountedSet.has(rootKey)) {
    try { safeLogger?.info?.("oc-memoir: duplicate apply on same root skipped"); } catch { /* ignore */ }
    return () => {};
  }
  mountedSet.add(rootKey);
  let rootReleased = false;
  const releaseRoot = () => {
    if (!rootReleased) {
      rootReleased = true;
      mountedSet.delete(rootKey);
    }
  };

  const toolsRegistry = optionalService(ctx, "tools");
  if (!toolsRegistry || typeof toolsRegistry.register !== "function") {
    try { safeLogger?.warn?.("oc-memoir: DSH tools service is unavailable; plugin skipped"); } catch { /* ignore */ }
    releaseRoot();
    return () => {};
  }

  const home = defaultHome();
  const mode = projectMemoryMode(config);
  let explicit = explicitBookTarget(config);
  const sharedBook = sharedMemoryDir(home);
  const fallbackProjectDir = config.projectDir || process.cwd();
  const autoInitOn = config.autoInit !== false && !offFlag(process.env.OC_MEMORY_AUTO_INIT);
  const migrateOn = config.migrate !== false && !offFlag(process.env.OC_MEMORY_MIGRATE);
  const logFile = path.resolve(expandHomeDir(config.logFile || process.env.OC_MEMORY_LOG || path.join(os.tmpdir(), "oc-memoir.log")));

  function log(message) {
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.appendFileSync(logFile, "[" + new Date().toISOString() + "] " + message + "\n");
    } catch { /* logging never breaks host */ }
  }

  try {
    const stdOld = [previousSharedMemoryDir(home), legacyOpenCodeMemoryDir(home)].map((x) => path.resolve(x));
    const isStdOldExplicit = explicit && stdOld.includes(path.resolve(explicit));
    runLegacyPathMigration(
      { ...config, migrate: migrateOn, skipMemory: (!!explicit && !isStdOldExplicit) || mode === "only" },
      { log },
    );
    const red = resolveMigratedBookOverride(explicit, { home });
    if (red.redirected) {
      log("explicit bookDir redirected from migrated old default to " + red.dir);
      explicit = red.dir;
    }
  } catch (error) {
    log("path-migration-failed (dsh): " + (error?.message || error));
  }

  // ---- 0a) 原生路径链接桥：主体在 ~/.agents，AGENTS.md 硬链接、skills 目录 junction ----
  let skillsJunctionBridge = null;
  let agentsHardlinkBridge = null;
  try {
    skillsJunctionBridge = startSkillsJunctionBridge(config, log);
    agentsHardlinkBridge = startAgentsHardlinkBridge(config, log);
    if (typeof ctx.effect === "function") {
      ctx.effect(() => {
        let done = false;
        return () => { if (!done) { done = true; try { skillsJunctionBridge?.dispose?.(); } catch {} try { agentsHardlinkBridge?.dispose?.(); } catch {} } };
      }, "oc-memoir: native links bridges");
    }
  } catch (error) {
    log("native-links-start-failed (dsh): " + (error?.message || error));
  }

  // ---- 0b) 共享 AGENTS.md：单个共享文件经 systemPrompt.section 注入（绝不改原生 AGENTS.md）----
  if (sharedAgentsEnabled(config)) {
    try { ensureSharedAgentsFile(config); } catch (error) { log("shared-agents template failed: " + (error?.message || error)); }
    const ocHardlink = (() => { try { return isNativeAgentLinked(dshGlobalAgentsFile(config), sharedAgentsFilePath(config)); } catch { return false; } })();
    const spShared = (isNativeDshGlobalAgents(config) || ocHardlink) ? null : optionalService(ctx, "systemPrompt");
    if (ocHardlink) {
      log("dsh shared AGENTS.md uses native $DSH_HOME hardlink to master (no section)");
    } else if (isNativeDshGlobalAgents(config)) {
      log("dsh shared AGENTS.md uses native user-global loader: " + (config.sharedAgentsFile || "~/.agents/AGENTS.md"));
    }
    if (spShared && typeof spShared.section === "function") {
      try {
        spShared.section({
          name: SHARED_AGENTS_SECTION,
          order: 8700,
          interpolate: false,
          text: sharedAgentsSectionText(config),
        });
        log("dsh shared AGENTS.md section registered: " + SHARED_AGENTS_SECTION);
      } catch (error) {
        log("shared-agents section failed: " + (error?.message || error));
      }
    }
  }

  // ---- 1) 共享技能库 provider（零符号链接）----
  const skillsBridgeOff = config.sharedSkills === false || offFlag(process.env.OC_SHARED_SKILLS);
  if (!skillsBridgeOff) {
    let providerControl = null;
    const skillsService = optionalService(ctx, "skills");
    if (skillsService && typeof skillsService.registerProvider === "function") {
      try {
        const providerName = config.skillsProviderName || SKILLS_PROVIDER_NAME;
        const rankCfg = config.skillsRank !== undefined && config.skillsRank !== null ? Number(config.skillsRank) : 700;
        const sourceDirs = () => [sharedSkillsDir(config), openCodeSkillsDir(), dshUserSkillsDir(config)];
        const provider = createSharedSkillsProvider({
          getDirs: sourceDirs,
          log,
          providerName,
          rank: rankCfg,
        });
        const disposeProvider = skillsService.registerProvider((control) => {
          providerControl = control;
          return provider;
        });
        if (typeof ctx.effect === "function" && typeof disposeProvider === "function") {
          ctx.effect(() => {
            let done = false;
            return () => { if (!done) { done = true; disposeProvider(); } };
          }, "oc-memoir: shared skills provider");
        }
        log("dsh shared skills provider registered: " + providerName + " dirs=" + sourceDirs().join(", "));

        const stopWatch = watchSkillSourceDirs(sourceDirs(), () => {
          try { providerControl?.invalidate?.(); } catch { /* ignore */ }
        }, { log });
        if (typeof ctx.effect === "function") {
          ctx.effect(() => {
            let done = false;
            return () => { if (!done) { done = true; stopWatch(); } };
          }, "oc-memoir: shared skills watch");
        }
      } catch (error) {
        log("skills-provider-register-failed: " + (error?.message || error));
      }
    } else {
      log("skills service unavailable → 共享技能 provider 跳过");
    }
  }

  // ---- 2) 记忆册目录解析与读取缓存（跨进程指纹即时失效）----
  const dirCache = new Map();
  const ensuredDirs = new Set();
  function bookDirFor(projectDir) {
    const key = projectDir || fallbackProjectDir || "";
    const hit = dirCache.get(key);
    if (hit && Date.now() - hit.at < DIR_CACHE_MS) return hit.dir;
    let dir = resolveBookDir({ explicit, projectDir: key, homeBook: sharedBook, mode });
    if (!dir && mode !== "only" && autoInitOn) {
      const target = explicit || sharedBook;
      if (target) {
        try {
          initBook(target);
          dir = target;
          log("auto-init: created book at " + target);
        } catch (error) {
          log("auto-init failed: " + (error?.message || error));
        }
      }
    }
    if (dir && isDir(dir) && !ensuredDirs.has(dir)) {
      try { initBook(dir); } catch { /* 幂等补骨架，不覆盖已有文件 */ }
      ensuredDirs.add(dir);
    }
    dirCache.set(key, { at: Date.now(), dir });
    return dir;
  }

  const books = new Map();
  const cardsMap = new Map();
  const links = new Map();
  const dirStamps = new Map();

  function ensureFreshCache(dir) {
    const cur = bookStamp(dir);
    if (dirStamps.get(dir) !== cur) {
      dirStamps.set(dir, cur);
      books.delete(dir);
      cardsMap.delete(dir);
      links.delete(dir);
    }
  }

  function cachedGet(map, key, build) {
    const now = Date.now();
    const hit = map.get(key);
    if (hit && now - hit.at < CACHE_MS) return hit.value;
    const value = build();
    map.set(key, { at: now, value });
    if (map.size > 32) map.delete(map.keys().next().value);
    return value;
  }
  const bookFor = (dir) => { ensureFreshCache(dir); return cachedGet(books, dir, () => loadBook(dir)); };
  const cardsFor = (dir) => { ensureFreshCache(dir); return cachedGet(cardsMap, dir, () => buildCards(dir)); };
  function linkCtxFor(dir) {
    ensureFreshCache(dir);
    return cachedGet(links, dir, () => {
      try {
        const idx = loadIndex(dir);
        return buildLinkContext(dir, { cards: cardsFor(dir), docs: idx ? idx.docs : [] });
      } catch { return null; }
    });
  }

  function rulesFileFor(bookDir) {
    const custom = config.rulesFile || process.env.OC_MEMORY_RULES;
    if (custom) return path.resolve(expandHomeDir(custom));
    return bookDir ? path.join(bookDir, "recall-rules.json") : path.resolve(HERE, "..", "recall-rules.json");
  }

  function disabled(bookDir) {
    if (config.enabled === false) return true;
    if (offFlag(process.env.OC_MEMORY_RECALL)) return true;
    try { if (bookDir && fs.existsSync(path.join(bookDir, ".recall-off"))) return true; } catch { /* ignore */ }
    return false;
  }

  function buildRecallBlock(bookDir, promptText) {
    if (!bookDir || disabled(bookDir)) return { block: "", ids: [], ruleIds: [] };
    ensureFreshCache(bookDir);
    const cfg = loadRules(rulesFileFor(bookDir));
    if (!cfg.enabled) return { block: "", ids: [], ruleIds: [] };
    if (config.maxEntries != null) cfg.maxEntries = Math.max(1, Number(config.maxEntries) || 1);
    if (config.maxChars != null) cfg.maxChars = Math.max(120, Number(config.maxChars) || 600);

    const ruleHit = recall({ entries: bookFor(bookDir), cfg, text: promptText });
    const cardHit = recallCards({
      cards: cardsFor(bookDir),
      text: promptText,
      max: cfg.maxEntries,
      maxChars: cfg.maxChars,
    });

    let connBlock = "";
    const connIds = [];
    if (cardHit.ids.length) {
      try {
        const conn = connectedPages(cardHit.ids, linkCtxFor(bookDir), { max: 1 });
        if (conn.length) {
          for (const item of conn) connIds.push(item.rel);
          connBlock =
            "【记忆关联 · 相连的页】与上面命中相连，供顺着查（不是命中本身）：\n" +
            conn.map((item) => "- [" + (item.tier || "关联") + "] " + item.title + "（" + item.rel + "）—— " + item.why).join("\n");
        }
      } catch { connBlock = ""; }
    }
    return {
      block: [ruleHit.block, cardHit.block, connBlock].filter(Boolean).join("\n"),
      ids: [...ruleHit.ids, ...cardHit.ids, ...connIds],
      ruleIds: ruleHit.ids,
    };
  }

  // ---- 3) 记忆工具 ----
  const tools = buildTools({
    getBookDir: (execInfo) => bookDirFor(execInfo?.projectDir || fallbackProjectDir),
    log,
    getStrict: () => config.strict === true,
  });
  for (const tool of tools) {
    try {
      const def = {
        name: tool.name,
        description: tool.description,
        parameters: structuredClone(tool.input),
        output: {
          schema: { type: "string" },
          render: (_args, value) => [{ type: "text", text: String(value ?? "") }],
        },
        async execute(args, exec) {
          const projectDir = sessionCwd(exec?.agent) || fallbackProjectDir;
          const result = await tool.execute(args || {}, { projectDir });
          if (tool.name === "memory_write") {
            books.clear();
            cardsMap.clear();
            links.clear();
            dirCache.clear();
          }
          return typeof result?.content === "string" ? result.content : JSON.stringify(result ?? "");
        },
      };
      const registerOne = () => {
        const dispose = toolsRegistry.register(def);
        let done = false;
        return () => {
          if (done) return;
          done = true;
          if (typeof dispose === "function") dispose();
        };
      };
      if (typeof ctx.effect === "function") ctx.effect(registerOne, "oc-memoir: tool " + tool.name);
      else registerOne();
      log("dsh tool registered: " + tool.name);
    } catch (error) {
      log("dsh tool-register-failed " + tool.name + ": " + (error?.message || error));
    }
  }

  log("plugin loaded (dsh); sharedBook: " + (sharedBook || "(none)"));
  log("project memory mode=" + mode);

  // ---- 4) 协议 + 长期索引 ----
  const sp = optionalService(ctx, "systemPrompt");
  if (sp && typeof sp.section === "function") {
    try {
      sp.section({
        name: "oc-memoir:shared-memory",
        order: 8800,
        interpolate: false,
        text: (context) => {
          const projectDir = sessionCwd(context?.agent) || fallbackProjectDir;
          const parts = [];
          if (config.injectProtocol !== false) parts.push(PROTOCOL_SHORT);
          if (config.injectIndex !== false) {
            const dir = bookDirFor(projectDir);
            if (dir) {
              const si = standingIndex(cardsFor(dir), { maxChars: Number(config.indexChars) || 1100 });
              if (si.block) parts.push(si.block);
            }
          }
          return parts.join("\n\n");
        },
      });
    } catch (error) {
      log("system-prompt-section-failed: " + (error?.message || error));
    }
  }

  // ---- 5) pre-step 自动召回 ----
  const seenPrompts = new Set();
  const lastBlock = new Map();
  if (typeof ctx.on === "function") {
    try {
      ctx.on(
        "agent/pre-step",
        async (payload, next) => {
          const decision = typeof next === "function" ? await next() : { kind: "enter", messages: payload?.messages || [] };
          try {
            if (!decision || decision.kind !== "enter") return decision;
            if (payload?.signal?.aborted) return decision;
            const claimed = Array.isArray(payload?.messages) ? payload.messages : [];
            const userMessages = claimed.filter(isRealUserPrompt);
            if (!userMessages.length) return decision;

            const agent = payload.agent;
            const sessionId = String(agent?.session?.id || agent?.id || "global");
            const signature = userMessages.map((m) => m.id || textOfMessage(m)).join("\n");
            if (seenPrompts.has(sessionId + "|" + signature)) return decision;
            seenPrompts.add(sessionId + "|" + signature);
            if (seenPrompts.size > 2000) seenPrompts.delete(seenPrompts.values().next().value);

            const projectDir = sessionCwd(agent) || fallbackProjectDir;
            const bookDir = bookDirFor(projectDir);
            if (!bookDir || disabled(bookDir)) return decision;

            const promptText = textOfMessage(userMessages[userMessages.length - 1]);
            if (!promptText.trim()) return decision;
            const { block, ids, ruleIds } = buildRecallBlock(bookDir, promptText);
            if (!block) {
              log("inject session=" + sessionId + " key=oc-memoir chars=0 items=-");
              return decision;
            }
            if (lastBlock.get(sessionId) === block) {
              log("inject session=" + sessionId + " key=oc-memoir chars=0 items=- (dedup)");
              return decision;
            }
            lastBlock.set(sessionId, block);
            if (lastBlock.size > 500) lastBlock.delete(lastBlock.keys().next().value);

            log("inject session=" + sessionId + " key=oc-memoir chars=" + block.length + " items=" + (ids.join("|") || "-"));
            if (ruleIds?.length) {
              try { recordLesson(bookDir, ruleIds, "offered"); } catch { /* ignore */ }
            }
            const recallMessage = makeRecallMessage(block);
            const admitted = Array.isArray(decision.messages) ? decision.messages : [];
            return { ...decision, messages: [...admitted, recallMessage] };
          } catch (error) {
            log("pre-step-recall-failed: " + (error?.message || error));
            return decision;
          }
        },
        { global: true },
      );
      log("hook registered (dsh): agent/pre-step");
    } catch (error) {
      log("hook-register-failed (dsh): " + (error?.message || error));
    }
  }

  if (typeof ctx.effect === "function") {
    ctx.effect(() => releaseRoot, "oc-memoir: root mount guard");
  }
  return () => releaseRoot();
}

export default { name, inject, apply };
