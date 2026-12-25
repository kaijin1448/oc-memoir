// oc-memoir — OpenCode 2.x 插件：完整记忆系统（写入 + 检索 + 召回注���）
//
// 三件事：
//   1) 注册工具：memory_write / memory_search / memory_status  ← 模型写记忆的入口
//   2) 每轮发言：命中「踩坑症状」→ 从 book 召回条目并注入
//   3) 每个会话首次发言：注入一段记忆协议（让新会话知道该怎么写）
//
// 配置：options 或环境变量（见 README）。找不到 book 时先在用户级默认路径
//       自动建一份（autoInit，默认开）；建不了才降级为「没有记忆册目录」，
//       工具仍注册、明确回报，不静默失败。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadBook, loadRules, recall, bookStamp } from "./lib/book.js";
import { buildCards, standingIndex, recallCards } from "./lib/cards.js";
import { buildTools } from "./lib/tools.js";
import { PROTOCOL_SHORT } from "./lib/protocol.js";
import { buildLinkContext, connectedPages } from "./lib/links.js";
import { loadIndex } from "./lib/index.js";
import { record as recordLesson, autoDraft, loadLessons } from "./lib/lessons.js";
import { initBook } from "./lib/init.js";
import { registerCommands } from "./lib/commands.js";
import { projectMemoryMode, resolveBookDir } from "./lib/scope.js";
import { defaultHome, legacyOpenCodeMemoryDir, previousSharedMemoryDir, sharedMemoryDir, openCodeConfigDir } from "./lib/shared-memory.js";
import { runLegacyPathMigration, resolveMigratedBookOverride } from "./lib/path-migration.js";
import { registerOpenCodeSkillsBridge } from "./lib/skills-bridge.js";
import { attachOpenCodeSharedAgents, openCodeAgentsFile, sharedAgentsFilePath } from "./lib/agents-bridge.js";
import { startAgentsHardlinkBridge, startSkillsJunctionBridge, isNativeAgentLinked } from "./lib/native-links.js";
import { apply as dshApply, inject as dshInject, name as dshName } from "./lib/dsh.js";

const CACHE_MS = 60_000;

function homeConfigMemory() {
  return sharedMemoryDir();
}

function expandHome(p) {
  const s = String(p || "");
  const home = process.env.USERPROFILE || process.env.HOME || "";
  if (!home) return s;
  if (s === "~") return home;
  if (s.startsWith("~/") || s.startsWith("~\\")) return path.join(home, s.slice(2));
  return s;
}

// 显式配置的目标（options.bookDir / OC_MEMORY_BOOK）：解析时没找到，就意味着
// 用户指了一条还不存在的路径——自动建库建到他指的地方，别去猜别的目录。
function explicitBookTarget(options) {
  for (const c of [options.bookDir, process.env.OC_MEMORY_BOOK]) {
    if (!c) continue;
    return path.resolve(expandHome(c));
  }
  return "";
}

const plugin = {
  id: "oc-memoir",
  name: dshName,
  inject: dshInject,
  apply: dshApply,

  async setup(ctx) {
    const options = ctx?.options || {};
    const projectDir = ctx?.location?.directory || process.cwd();
    const here = path.dirname(fileURLToPath(import.meta.url));

    const logFile =
      options.logFile || process.env.OC_MEMORY_LOG || path.join(os.tmpdir(), "oc-memoir.log");

    function log(msg) {
      try {
        fs.mkdirSync(path.dirname(logFile), { recursive: true });
        fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${msg}\n`);
      } catch {
        /* ignore */
      }
    }

    // 作用域：auto（项目册优先）/ off（只用用户级）/ only（只认项目册）。
    // 显式配置优先：指了哪就是哪（哪怕还不存在），不再静默改用 home 那本书。
    const mode = projectMemoryMode(options);
    const rawExplicit = explicitBookTarget(options);
    let explicit = rawExplicit;
    try {
      const stdOld = [previousSharedMemoryDir(defaultHome()), legacyOpenCodeMemoryDir(defaultHome())].map((x) => path.resolve(x));
      const isStdOldExplicit = rawExplicit && stdOld.includes(path.resolve(rawExplicit));
      runLegacyPathMigration(
        { ...options, skipMemory: (!!rawExplicit && !isStdOldExplicit) || mode === "only" },
        { log },
      );
    } catch (e) {
      log("path-migration-failed: " + ((e && e.message) || e));
    }
    try {
      const red = resolveMigratedBookOverride(explicit, { home: defaultHome() });
      if (red.redirected) {
        log("bookDir 指向已迁移的旧默认路径，已自动重定向到 " + red.dir + "（建议移除配置中的旧 bookDir）");
        explicit = red.dir;
      }
    } catch { /* ignore */ }
    let bookDir = resolveBookDir({
      explicit,
      projectDir,
      homeBook: homeConfigMemory(),
      mode,
    });

    // 没有可用的书：只在「显式配置的路径」或「用户级默认路径」建。
    // 绝不往 <cwd>/.opencode/memory 建——打开别人的项目不该往里写东西。
    // only 模式整段跳过：只认项目册，不替用户在任何地方造册。
    if (!bookDir && mode !== "only") {
      const envOff = ["0", "off", "false"].includes(
        String(process.env.OC_MEMORY_AUTO_INIT ?? "").toLowerCase(),
      );
      if (options.autoInit !== false && !envOff) {
        const target = explicit || homeConfigMemory();
        if (!target) {
          log("auto-init failed: 找不到用户目录（USERPROFILE / HOME 未设置）");
        } else {
          try {
            initBook(target);
            bookDir = target;
            log(`auto-init: created book at ${target}`);
          } catch (e) {
            // 建不了（权限等）就退回原来的降级行为，不抛
            log(`auto-init failed: ${(e && e.message) || e}`);
          }
        }
      }
    }

    let skillsJunctionBridge = null;
    try {
      skillsJunctionBridge = startSkillsJunctionBridge(options, log);
    } catch (e) {
      log("skills-junction-bridge-start-failed: " + ((e && e.message) || e));
    }

    let skillsBridge = null;
    const skillsBridgeOff = options.sharedSkills === false || ["0", "off", "false"].includes(String(process.env.OC_SHARED_SKILLS ?? "").toLowerCase());
    if (!skillsBridgeOff) {
      try {
        skillsBridge = await registerOpenCodeSkillsBridge(ctx, { options, log });
      } catch (e) {
        log("skills-bridge-start-failed: " + ((e && e.message) || e));
      }
    }

    let agentsHardlinkBridge = null;
    try {
      agentsHardlinkBridge = startAgentsHardlinkBridge(options, log);
    } catch (e) {
      log("agents-hardlink-bridge-start-failed: " + ((e && e.message) || e));
    }

    let agentsBridge = null;
    const ocAgentLinked = (() => {
      try { return isNativeAgentLinked(openCodeAgentsFile(options), sharedAgentsFilePath(options)); } catch { return false; }
    })();
    if (ocAgentLinked) {
      log("AGENTS.md served natively via hardlink to master (entry.put injection skipped)");
      agentsBridge = { enabled: true, viaHardlink: true, dispose() {} };
    } else {
      try {
        agentsBridge = attachOpenCodeSharedAgents(ctx, { options, log });
      } catch (e) {
        log("agents-bridge-start-failed: " + ((e && e.message) || e));
      }
    }

    const rulesFile =
      options.rulesFile ||
      process.env.OC_MEMORY_RULES ||
      (bookDir ? path.join(bookDir, "recall-rules.json") : path.join(here, "recall-rules.json"));

    const state = {
      bookAt: 0,
      book: new Map(),
      cardsAt: 0,
      cards: [],
      linkAt: 0,
      linkCtx: null,
      rulesAt: 0,
      cfg: null,
      lastBlock: new Map(),
      protocolSent: new Set(),
      indexSent: new Set(),
      bookStamp: "",
    };

    const syncExternalStamp = () => {
      if (!bookDir) return;
      const cur = bookStamp(bookDir);
      if (cur !== state.bookStamp) {
        state.bookStamp = cur;
        state.bookAt = 0; state.cardsAt = 0; state.linkAt = 0; state.rulesAt = 0;
      }
    };

    function disabled() {
      if (options.enabled === false) return "options.enabled=false";
      const env = String(process.env.OC_MEMORY_RECALL || "").toLowerCase();
      if (["0", "off", "false"].includes(env)) return "env OC_MEMORY_RECALL";
      try {
        if (bookDir && fs.existsSync(path.join(bookDir, ".recall-off"))) return ".recall-off";
      } catch {
        /* ignore */
      }
      return "";
    }

    const book = () => {
      syncExternalStamp();
      const now = Date.now();
      if (now - state.bookAt < CACHE_MS && state.book.size) return state.book;
      state.book = loadBook(bookDir);
      state.bookAt = now;
      return state.book;
    };

    const cards = () => {
      syncExternalStamp();
      const now = Date.now();
      if (now - state.cardsAt < CACHE_MS && state.cards.length) return state.cards;
      state.cards = buildCards(bookDir);
      state.cardsAt = now;
      return state.cards;
    };

    const linkCtx = () => {
      syncExternalStamp();
      const now = Date.now();
      if (now - state.linkAt < CACHE_MS && state.linkCtx) return state.linkCtx;
      try {
        const idx = loadIndex(bookDir);
        state.linkCtx = buildLinkContext(bookDir, { cards: cards(), docs: idx ? idx.docs : [] });
      } catch {
        state.linkCtx = null;
      }
      state.linkAt = now;
      return state.linkCtx;
    };

    const cfg = () => {
      syncExternalStamp();
      const now = Date.now();
      if (now - state.rulesAt < CACHE_MS && state.cfg) return state.cfg;
      const c = loadRules(rulesFile);
      if (options.maxEntries != null) c.maxEntries = Math.max(1, Number(options.maxEntries) || 1);
      if (options.maxChars != null) c.maxChars = Math.max(120, Number(options.maxChars) || 600);
      if (options.enabled === false) c.enabled = false;
      state.cfg = c;
      state.rulesAt = now;
      return c;
    };

    log("plugin loaded");
    log(`bookDir: ${bookDir || "(none found)"}`);
    log(`project memory mode=${mode}`);
    if (!bookDir) log("no book → 先跑 `oc-memoir init` 生成记忆册");

    // ---- 1) 工具 ----
    try {
      const tools = buildTools({ getBookDir: () => bookDir, log, getStrict: () => options.strict === true });
      if (typeof ctx?.tool?.transform === "function") {
        await ctx.tool.transform((editor) => {
          for (const t of tools) editor.add(t);
        });
        log(`tools registered: ${tools.map((t) => t.name).join(", ")}`);
      } else {
        log("tool.transform 不可用 → 只启用召回，不启用写入工具");
      }
    } catch (e) {
      log(`tool-register-failed: ${(e && e.message) || e}`);
    }

    // ---- 1b) 斜杠命令 /mem-doctor · /mem-audit · /mem-why · /mem-consolidate · /mem-backup ----
    try {
      const reg = await registerCommands(ctx, {
        bookDir,
        log,
        cliPath: options.cliPath,
        pkgDir: here,
        timeout: options.commandTimeout,
      });
      log(
        `commands summary: verified=${(reg.verified || []).length} scheduled=${(reg.scheduled || []).length} callbackCalls=${reg.callbackCalls ?? "-"}`,
      );
      // 兜底：宿主惰性执行回调时，setup 里回查可能还没生效；3s 后再回查一次，日志里留下终态。
      if (typeof ctx?.command?.list === "function" && !(reg.verified || []).length) {
        setTimeout(() => {
          try {
            Promise.resolve(ctx.command.list())
              .then((res) => {
                const arr = Array.isArray(res) ? res : Array.isArray(res?.data) ? res.data : [];
                const names = arr.map((c) => c?.name).filter((n) => /^mem-/.test(String(n)));
                log(`commands live (deferred +3s): ${names.join(", ") || "(none)"} n=${names.length}`);
              })
              .catch((e) => log(`commands live deferred check failed: ${(e && e.message) || e}`));
          } catch (e) {
            log(`commands live deferred check failed: ${(e && e.message) || e}`);
          }
        }, 3000);
      }
    } catch (e) {
      log(`command-register-failed: ${(e && e.message) || e}`);
    }

    // ---- 2) + 3) 每轮发言：协议（每会话一次）+ 症状召回 ----
    try {
      ctx.session.hook("prompt", async (event) => {
        try {
          if (disabled() || !bookDir) return;
          const sessionID = event?.sessionID;
          if (!sessionID) return;

          const put = ctx?.session?.instructions?.entry?.put;
          if (typeof put !== "function") {
            log("skip: no instructions.entry.put channel");
            return;
          }

          // 注入日志统一一行：谁、哪个键、多少字符、注入了哪些条目。
          // items 用 "|" 分隔，没有条目就是 "-"；后续 oc-memoir injected 按这个格式解析。
          const recallKey = options.key || "oc-memoir";
          const injectLog = (key, value, items) =>
            log(
              "inject session=" +
                sessionID +
                " key=" +
                key +
                " chars=" +
                String((value || "").length) +
                " items=" +
                (items || "-"),
            );

          // 3) 协议只注入一次
          if (options.injectProtocol !== false && !state.protocolSent.has(sessionID)) {
            try {
              await put({ sessionID, key: "memory-protocol", value: PROTOCOL_SHORT });
              state.protocolSent.add(sessionID);
              injectLog("memory-protocol", PROTOCOL_SHORT, "-");
            } catch (e) {
              log(`protocol-inject-failed: ${(e && e.message) || e}`);
            }
          }

          // 3b) 会话开始：定过的事索引，只注入一次
          if (options.injectIndex !== false && !state.indexSent.has(sessionID)) {
            try {
              // 兜底：会话首条注入时查一次经验卡，把达阈值的教训草拟成技能页（每会话一次，失败静默）
              try {
                const all = Object.keys(loadLessons(bookDir).lessons || {});
                const drafted = autoDraft(bookDir, { ids: all, max: 3 });
                if (drafted.length) log(`skills drafted session=${sessionID} n=${drafted.length}`);
              } catch {
                /* ignore */
              }
              const si = standingIndex(cards(), {
                maxChars: Number(options.indexChars) || 1100,
              });
              if (si.block) {
                await put({ sessionID, key: "oc-memoir-index", value: si.block });
                injectLog("oc-memoir-index", si.block, (si.rels || []).join("|"));
              } else {
                injectLog("oc-memoir-index", "", "-");
              }
              state.indexSent.add(sessionID);
            } catch (e) {
              log(`index-inject-failed: ${(e && e.message) || e}`);
            }
          }

          // 2) 症状召回（踩坑）+ 提及召回（偏好/项目/决策），合成一段注入
          const c = cfg();
          if (!c.enabled) {
            injectLog(recallKey, "", "-");
            return;
          }
          const text = event?.prompt?.text || "";
          const ruleHit = recall({ entries: book(), cfg: c, text });
          const cardHit = recallCards({ cards: cards(), text, max: c.maxEntries, maxChars: c.maxChars });

          // 关联召回：从提及命中页再带出 1 页相连的（同标签/替代链/同见于/链接/共现词）
          let connBlock = "";
          let connIds = [];
          if (cardHit.ids.length) {
            try {
              const conn = connectedPages(cardHit.ids, linkCtx(), { max: 1 });
              if (conn.length) {
                connIds = conn.map((x) => x.rel);
                connBlock =
                  "【记忆关联 · 相连的页】与上面命中相连，供顺着查（不是命中本身）：\n" +
                  conn.map((x) => `- [${x.tier || "关联"}] ${x.title}（${x.rel}）—— ${x.why}`).join("\n");
              }
            } catch {
              /* ignore */
            }
          }

          const block = [ruleHit.block, cardHit.block, connBlock].filter(Boolean).join("\n");
          const ids = [...ruleHit.ids, ...cardHit.ids, ...connIds];
          if (!block) {
            injectLog(recallKey, "", "-");
            return;
          }
          if (state.lastBlock.get(sessionID) === block) {
            injectLog(recallKey, "", "-");
            return;
          }

          await put({ sessionID, key: recallKey, value: block });
          state.lastBlock.set(sessionID, block);

          // 经验卡记账：症状召回的条目计一次 offered
          if (ruleHit.ids.length) {
            try {
              recordLesson(bookDir, ruleHit.ids, "offered");
            } catch {
              /* ignore */
            }
          }

          injectLog(recallKey, block, ids.join("|"));
        } catch (e) {
          log(`prompt-handler-error: ${(e && e.message) || e}`);
        }
      });
      log("hook registered: prompt");
    } catch (e) {
      log(`hook-register-failed: ${(e && e.message) || e}`);
    }

    return () => {
      try { skillsBridge?.dispose?.(); } catch { /* ignore */ }
      try { skillsJunctionBridge?.dispose?.(); } catch { /* ignore */ }
      try { agentsBridge?.dispose?.(); } catch { /* ignore */ }
      try { agentsHardlinkBridge?.dispose?.(); } catch { /* ignore */ }
      log("plugin disposed");
    };
  },
};

export default plugin;
export { dshName as name, dshInject as inject, dshApply as apply };
