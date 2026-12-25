// test/scope.mjs — 记忆册作用域（项目级 / 用户级）
// 覆盖：模式解析 5 条纯函数 + 3 条插件级（默认 auto / off 只用 home / only 不回落也不建库）
// 运行：node test/scope.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { scaffold } from "../lib/store.js";
import { projectMemoryMode, resolveBookDir } from "../lib/scope.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.join(HERE, "..");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-scope-"));
const projDir = path.join(TMP, "proj");
const projBook = path.join(projDir, ".opencode", "memory");
const homeDir = path.join(TMP, "home");
const homeBook = path.join(homeDir, ".agents", "memory");
scaffold(projBook);
scaffold(homeBook);

// ---------- 1) 纯函数：模式解析 ----------
check("默认模式 = auto", projectMemoryMode({}, {}) === "auto", projectMemoryMode({}, {}));
check(
  "options.projectMemory 优先于环境变量",
  projectMemoryMode({ projectMemory: "off" }, { OC_MEMORY_PROJECT_MEMORY: "only" }) === "off",
);
check(
  "非法值回落 auto",
  projectMemoryMode({ projectMemory: "always" }, {}) === "auto" &&
    projectMemoryMode({}, { OC_MEMORY_PROJECT_MEMORY: "project" }) === "auto",
);

// ---------- 2) 纯函数：目录解析 ----------
check(
  "auto：两本都在时项目优先",
  resolveBookDir({ projectDir: projDir, homeBook, mode: "auto" }) === projBook,
);
check(
  "off：两本都在时跳过项目、只用 home",
  resolveBookDir({ projectDir: projDir, homeBook, mode: "off" }) === homeBook,
);
check(
  "only：只认项目册（home 在也不看）",
  resolveBookDir({ projectDir: projDir, homeBook, mode: "only" }) === projBook &&
    resolveBookDir({ projectDir: path.join(TMP, "empty-proj"), homeBook, mode: "only" }) === "",
);
check(
  "显式配置：存在就用它，不存在返回空（不偷换目录）",
  resolveBookDir({ explicit: projBook, projectDir: projDir, homeBook, mode: "off" }) === projBook &&
    resolveBookDir({ explicit: path.join(TMP, "nope"), projectDir: projDir, homeBook }) === "",
);

// ---------- 3) 插件级：假宿主 ----------
process.env.USERPROFILE = homeDir;
process.env.OC_SHARED_SKILLS = "0";
process.env.OC_SHARED_AGENTS = "0";
const savedOpencodeConfigDir = process.env.OPENCODE_CONFIG_DIR;
delete process.env.OPENCODE_CONFIG_DIR;
delete process.env.OC_MEMORY_SHARED_DIR;
delete process.env.OC_MEMORY_BOOK;
delete process.env.OC_MEMORY_RECALL;
delete process.env.OC_MEMORY_AUTO_INIT;
delete process.env.OC_MEMORY_PROJECT_MEMORY;


const { default: plugin } = await import(pathToFileURL(path.join(PKG, "index.js")).href);

function fakeHost(options, directory) {
  const state = { handler: null, puts: [], tools: [] };
  const ctx = {
    location: { directory },
    options,
    session: {
      hook(name, cb) {
        if (name === "prompt") state.handler = cb;
      },
      instructions: { entry: { async put(i) { state.puts.push(i); } } },
    },
    tool: {
      transform(cb) {
        cb({ add(t) { state.tools.push(t); } });
      },
    },
  };
  return { ctx, state };
}

function logFor(name) {
  const file = path.join(TMP, `${name}.log`);
  process.env.OC_MEMORY_LOG = file;
  return file;
}

// 默认（auto）：项目册在 → 用项目册
{
  const logFile = logFor("auto");
  const { ctx } = fakeHost({}, projDir);
  await plugin.setup(ctx);
  const log = fs.readFileSync(logFile, "utf8");
  check("默认 auto：bookDir 是项目册", log.includes(`bookDir: ${projBook}`), log.split("\n")[1]);
  check("默认 auto：日志写明模式", /project memory mode=auto/.test(log));
}

// off：跳过项目册，只用 home
{
  const logFile = logFor("off");
  const { ctx } = fakeHost({ projectMemory: "off" }, projDir);
  await plugin.setup(ctx);
  const log = fs.readFileSync(logFile, "utf8");
  check("projectMemory=off：bookDir 是 home 册", log.includes(`bookDir: ${homeBook}`), log.split("\n")[1]);
  check("projectMemory=off：日志写明模式", /project memory mode=off/.test(log));
}

// only + 项目册不存在：不回落 home、不自动建库，工具明确回「没有配置记忆册目录」
{
  const emptyProj = path.join(TMP, "no-project-book");
  fs.mkdirSync(emptyProj, { recursive: true });
  const logFile = logFor("only");
  const { ctx, state } = fakeHost({ projectMemory: "only" }, emptyProj);
  await plugin.setup(ctx);
  const log = fs.readFileSync(logFile, "utf8");
  check("projectMemory=only：日志模式正确", /project memory mode=only/.test(log));
  check("projectMemory=only：找不到册就不回落 home", log.includes("bookDir: (none found)"));
  check("projectMemory=only：不自动建库（home 未被新建）", !fs.existsSync(path.join(emptyProj, ".opencode", "memory")));
  const w = await state.tools.find((t) => t.name === "memory_write").execute({
    tier: "note",
    text: "作用域测试写入",
  });
  check("projectMemory=only：工具回「没有配置记忆册目录」", /没有配置记忆册目录/.test(w.content), w.content);
}

try {
  fs.rmSync(TMP, { recursive: true, force: true });
try { delete process.env.OC_MEMORY_SHARED_DIR; } catch { /* ignore */ }
if (savedOpencodeConfigDir !== undefined) process.env.OPENCODE_CONFIG_DIR = savedOpencodeConfigDir;
} catch {
  /* ignore */
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
