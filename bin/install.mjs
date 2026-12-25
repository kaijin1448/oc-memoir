#!/usr/bin/env node
// 安装器：把 dist/oc-memoir.js 复制进 OpenCode 的 plugins/ 目录，并按需初始化记忆册。
// 零依赖（只用 node: 内置模块）。幂等：重复执行只重新复制 + 再备份，从不删任何用户文件。
//
// 落点是单文件 bundle：OpenCode 自动扫描 plugins/，不需要往 opencode.jsonc 的 plugins
// 数组登记，所以这里没有 JSONC 编辑。
//
// 用法：node ./bin/install.mjs [--dry-run] [--no-init] [--book <dir>]
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { previousSharedMemoryDir, sharedMemoryDir } from "../lib/shared-memory.js"
import { runLegacyPathMigration } from "../lib/path-migration.js"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(HERE, "..")
const DIST = path.join(PKG_ROOT, "dist", "oc-memoir.js")
const PLUGIN_NAME = "oc-memoir.js"

const argv = process.argv.slice(2)
const DRY = argv.includes("--dry-run")
const NO_INIT = argv.includes("--no-init")

/** --book <dir> 与 --book=<dir> 都认。 */
function argValue(flag) {
  const eq = argv.find((a) => a.startsWith(`${flag}=`))
  if (eq) return eq.slice(flag.length + 1)
  const i = argv.indexOf(flag)
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--")) return argv[i + 1]
  return null
}

const expandHome = (p) => (p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p)

/** 自检：把复制过去的文件当 ES 模块 import，确认导出形状没坏。 */
const SELFCHECK = `
const url = await import("node:url")
const m = await import(url.pathToFileURL(process.env.OC_MEMOIR_CHECK).href)
const d = m.default
if (!d || typeof d !== "object") { console.error("default 不是对象"); process.exit(9) }
if (typeof d.setup !== "function") { console.error("default.setup 不是函数"); process.exit(9) }
if (typeof d.apply !== "function") { console.error("default.apply 不是函数"); process.exit(9) }
`

function timestamp() {
  const d = new Date()
  const p = (n, w = 2) => String(n).padStart(w, "0")
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`
}

/** 备份名唯一：同一毫秒内重复执行也不覆盖上一份备份。 */
function uniqueBackupPath(target) {
  const base = `${target}.bak-${timestamp()}`
  if (!fs.existsSync(base)) return base
  let n = 2
  while (fs.existsSync(`${base}-${n}`)) n++
  return `${base}-${n}`
}

/** 源码 mtime 是否晚于 dist（只用来看「要不要先重新构建」）。 */
function newerSources() {
  const files = [path.join(PKG_ROOT, "index.js")]
  const libDir = path.join(PKG_ROOT, "lib")
  if (fs.existsSync(libDir)) {
    for (const d of fs.readdirSync(libDir, { withFileTypes: true })) {
      if (d.isFile() && d.name.endsWith(".js")) files.push(path.join(libDir, d.name))
    }
  }
  const distTime = fs.statSync(DIST).mtimeMs
  return files.filter((f) => {
    try {
      return fs.statSync(f).mtimeMs > distTime
    } catch {
      return false
    }
  })
}

/** tmp + rename：中途失败不会留下半截插件文件。 */
function atomicCopy(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  const tmp = `${dst}.tmp-${process.pid}`
  try {
    fs.copyFileSync(src, tmp)
    fs.renameSync(tmp, dst)
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
    throw e
  }
}

function selfCheck(file) {
  execFileSync(process.execPath, ["--input-type=module", "-e", SELFCHECK], {
    env: { ...process.env, OC_MEMOIR_CHECK: file },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  })
}

async function main() {
  const configDir = process.env.OPENCODE_CONFIG_DIR || path.join(os.homedir(), ".config", "opencode")
  // OpenCode 没装过时不自作主张造目录树，直接报错。
  if (!fs.existsSync(configDir)) {
    throw new Error(
      `OpenCode 配置目录不存在：${configDir}（先装 OpenCode，或用 OPENCODE_CONFIG_DIR 指定）`,
    )
  }

  if (!fs.existsSync(DIST)) {
    throw new Error(`找不到 ${DIST}（先运行 bun run build:plugin 生成单文件 bundle）`)
  }

  const pluginsDir = path.join(configDir, "plugins")
  const target = path.join(pluginsDir, PLUGIN_NAME)
  const bookArg = argValue("--book")
  const bookDir = bookArg ? path.resolve(expandHome(bookArg)) : sharedMemoryDir(os.homedir())
  const backups = fs.existsSync(pluginsDir)
    ? fs.readdirSync(pluginsDir).filter((n) => n.startsWith(`${PLUGIN_NAME}.bak-`)).length
    : 0
  const hasPlugin = fs.existsSync(target)

  const pointerFile = path.join(configDir, "oc-memoir-home")
  const cliScript = path.join(PKG_ROOT, "bin", "cli.js")
  const writePointer = !fs.existsSync(pointerFile) && fs.existsSync(cliScript)
  const plan = []
  plan.push(`复制 ${path.relative(PKG_ROOT, DIST)} → ${target}`)
  plan.push(
    hasPlugin
      ? `备份旧插件 → ${path.join(pluginsDir, `${PLUGIN_NAME}.bak-<时间戳>`)}（现有 ${backups} 份）`
      : "备份旧插件：跳过（目标不存在，首次安装）",
  )
  plan.push("自检：import 新文件，断言 default.setup 与 default.apply 是函数")
  plan.push(writePointer ? `CLI 指针：写入 ${pointerFile} → ${PKG_ROOT}` : "CLI 指针：已存在或不适用，保持原样")
  const prevSharedDir = previousSharedMemoryDir(os.homedir())
  const legacyMemDirsForInstall = [prevSharedDir, path.join(configDir, "memory")].filter(Boolean)
  const pmPreview = runLegacyPathMigration(
    { home: os.homedir(), legacyMemoryDirs: legacyMemDirsForInstall, skipMemory: !!bookArg || NO_INIT },
    { dryRun: true, log: () => {} },
  )
  if (pmPreview.memory && (pmPreview.memory.changed || pmPreview.memory.wouldChange)) {
    plan.push(`记忆册路径迁移（非覆盖合并） → ${bookDir}`)
  }
  if (pmPreview.skills && (pmPreview.skills.moved > 0 || pmPreview.skills.targetCreated)) {
    plan.push(`共享技能：迁移/准备 ~/.agents/skills（非覆盖，拟移入 ${pmPreview.skills.moved || 0} 个真技能）`)
  }
  if (pmPreview.agentsFile && pmPreview.agentsFile.migrated) {
    plan.push(`共享 AGENTS.md：迁移旧共享文件 → ${pmPreview.agentsFile.target}（${pmPreview.agentsFile.reason}）`)
  }
  if (NO_INIT) plan.push(`记忆册：跳过（--no-init）`)
  else
    plan.push(
      fs.existsSync(path.join(bookDir, "MEMORY.md"))
        ? `记忆册：${bookDir} 已存在，保持原样`
        : `记忆册：初始化 ${bookDir}（MEMORY.md 等骨架文件）`,
    )

  if (DRY) {
    console.log(`[dry-run] 目标：${target}`)
    for (const line of plan) console.log(`  - ${line}`)
    console.log("[dry-run] 未写任何文件")
    return 0
  }

  // 陈旧检查：只提醒，不自动构建、不阻塞安装。
  let staleWarning = ""
  try {
    const stale = newerSources()
    if (stale.length) {
      staleWarning = `WARN dist 可能落后于源码（${stale.map((f) => path.relative(PKG_ROOT, f)).join(", ")} 比 dist 新），建议先 bun run build:plugin`
      console.log(staleWarning)
    }
  } catch {
    /* 统计不出新旧就不提醒 */
  }

  // 备份 + 复制（原子改名）
  fs.mkdirSync(pluginsDir, { recursive: true })
  let backup = null
  if (hasPlugin) {
    backup = uniqueBackupPath(target)
    fs.copyFileSync(target, backup)
  }
  try {
    atomicCopy(DIST, target)
  } catch (e) {
    throw new Error(
      `复制失败：${e?.message ?? e}（文件可能正被 OpenCode 占用，先退出 OpenCode 再装）`,
    )
  }

  // 自检失败 → 回滚到备份，退出码 1
  try {
    selfCheck(target)
  } catch (e) {
    const detail = String(e?.stderr || e?.message || e).trim().split("\n").slice(-3).join(" | ")
    if (backup) {
      try {
        atomicCopy(backup, target)
      } catch {
        /* 回滚失败也如实报 */
      }
      throw new Error(`自检失败，已回滚到 ${path.basename(backup)}：${detail}`)
    }
    try {
      fs.rmSync(target, { force: true })
    } catch {
      /* ignore */
    }
    throw new Error(`自检失败，已删除刚复制的文件：${detail}`)
  }

  if (writePointer) {
    fs.writeFileSync(pointerFile, PKG_ROOT + "\n", "utf8")
  }

  try {
    const homeDir = os.homedir()
    const mr = runLegacyPathMigration(
      { home: homeDir, legacyMemoryDirs: legacyMemDirsForInstall, skipMemory: !!bookArg || NO_INIT },
      { log: (line) => console.log("  " + line) },
    )
    if (mr.skills && mr.skills.moved) console.log(`  共享技能：已迁移 ${mr.skills.moved} 个真技能 → ${mr.skills.target}`)
  } catch (e) {
    console.log("  路径迁移出现非致命异常（已跳过，不覆盖已有文件）：" + (e?.message ?? e))
  }

  // 记忆册：只在不存在 MEMORY.md 时按需初始化（复用 lib/init.js，不自己造目录结构）。
  // 已有 MEMORY.md 一律不碰——那是用户的活记忆。
  let bookNote
  if (NO_INIT) {
    bookNote = "跳过（--no-init）"
  } else if (fs.existsSync(path.join(bookDir, "MEMORY.md"))) {
    bookNote = `已存在，保持原样 → ${bookDir}`
  } else {
    const { initBook } = await import(pathToFileURL(path.join(PKG_ROOT, "lib", "init.js")).href)
    const res = initBook(bookDir)
    if (!res.ok) throw new Error(`记忆册初始化失败：${res.reason || "未知原因"}（${bookDir}）`)
    bookNote = `已初始化 → ${res.bookDir}（新建 ${res.created.join(", ") || "无"}）`
  }

  console.log(`已安装 oc-memoir → ${target}`)
  console.log(`  来源：${path.relative(PKG_ROOT, DIST)}（${fs.statSync(DIST).size} 字节）`)
  console.log(`  备份：${backup ? path.basename(backup) : "无（首次安装）"}`)
  console.log("  自检：default.setup 与 default.apply 可加载")
  if (writePointer) console.log(`  CLI 指针：${pointerFile}`)
  console.log(`  记忆册：${bookNote}`)
  console.log("重启 OpenCode 生效。")
  return 0
}

try {
  process.exitCode = await main()
} catch (e) {
  console.error(`安装失败：${e?.message ?? e}`)
  process.exitCode = 1
}
