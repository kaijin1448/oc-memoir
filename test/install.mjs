// test/install.mjs — bin/install.mjs 的行为验收（临时目录里跑真实安装器）
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const INSTALLER = path.join(ROOT, "bin", "install.mjs");
const DIST = path.join(ROOT, "dist", "oc-memoir.js");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-install-"));

/** 造一个临时 OPENCODE_CONFIG_DIR 并跑安装器，返回 {ok, stdout, stderr, status}。 */
function runInstaller(configDir, args = []) {
  fs.mkdirSync(configDir, { recursive: true });
  try {
    const stdout = execFileSync(process.execPath, [INSTALLER, ...args], {
      env: { ...process.env, OPENCODE_CONFIG_DIR: configDir, USERPROFILE: path.dirname(configDir), HOME: path.dirname(configDir), OC_MEMORY_SHARED_DIR: "", OC_MEMORY_BOOK: "" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    });
    return { ok: true, stdout, stderr: "", status: 0 };
  } catch (e) {
    return {
      ok: false,
      stdout: String(e?.stdout ?? ""),
      stderr: String(e?.stderr ?? e?.message ?? e),
      status: typeof e?.status === "number" ? e.status : -1,
    };
  }
}

const listBackups = (pluginsDir) =>
  fs.existsSync(pluginsDir)
    ? fs.readdirSync(pluginsDir).filter((n) => n.startsWith("oc-memoir.js.bak-"))
    : [];

// ---------- 1：首次安装，字节一致 ----------
const CFG1 = path.join(TMP, "cfg1");
const r1 = runInstaller(CFG1);
const installed = path.join(CFG1, "plugins", "oc-memoir.js");
check("首次安装退出码 0", r1.ok, r1.stderr.trim().slice(0, 200));
check("首次安装产出 plugins/oc-memoir.js", fs.existsSync(installed));
check(
  "安装文件与 dist 字节一致",
  fs.existsSync(installed) && fs.readFileSync(installed).equals(fs.readFileSync(DIST)),
  String(fs.existsSync(installed) ? fs.statSync(installed).size : 0) + " 字节",
);
check("首次安装没有产生备份", listBackups(path.join(CFG1, "plugins")).length === 0);

// ---------- 2：幂等，备份 +1 ----------
const r2 = runInstaller(CFG1);
const backups2 = listBackups(path.join(CFG1, "plugins"));
check("重复执行退出码 0", r2.ok, r2.stderr.trim().slice(0, 200));
check("重复执行备份数 +1", backups2.length === 1, backups2.join(", "));
check(
  "备份内容与 dist 一致（装的还是同一份）",
  backups2.length === 1 &&
    fs.readFileSync(path.join(CFG1, "plugins", backups2[0])).equals(fs.readFileSync(DIST)),
);
const r3 = runInstaller(CFG1);
check("第三次执行备份数 = 2（每次重新备份，不覆盖）", listBackups(path.join(CFG1, "plugins")).length === 2,
  r3.ok ? "" : r3.stderr.slice(0, 120));

// ---------- 3：--dry-run 不写盘 ----------
const CFG2 = path.join(TMP, "dry-run", "cfg2");
const rd = runInstaller(CFG2, ["--dry-run"]);
check("--dry-run 退出码 0", rd.ok, rd.stderr.trim().slice(0, 200));
check("--dry-run 打印计划", /复制 .*oc-memoir\.js/.test(rd.stdout) && /未写任何文件/.test(rd.stdout));
check(
  "--dry-run 后 plugins/ 下没有 oc-memoir.js",
  !fs.existsSync(path.join(CFG2, "plugins", "oc-memoir.js")),
);
check("--dry-run 也不初始化记忆册", !fs.existsSync(path.join(path.dirname(CFG2), ".agents", "memory", "MEMORY.md")));

// ---------- 4：记忆册默认按需初始化 / --no-init 跳过 ----------
check(
  "默认安装建出 ~/.agents/memory/MEMORY.md（测试内 HOME 已隔离到临时目录）",
  fs.existsSync(path.join(path.dirname(CFG1), ".agents", "memory", "MEMORY.md")),
);
const CFG3 = path.join(TMP, "no-init", "cfg3");
const rn = runInstaller(CFG3, ["--no-init"]);
check("--no-init 退出码 0", rn.ok, rn.stderr.trim().slice(0, 200));
check(
  "--no-init 不建记忆册",
  !fs.existsSync(path.join(path.dirname(CFG3), ".agents", "memory", "MEMORY.md")) &&
    !fs.existsSync(path.join(path.dirname(CFG3), ".agents", "memory")),
);
// 已存在时不覆盖
const firstMem = fs.readFileSync(path.join(path.dirname(CFG1), ".agents", "memory", "MEMORY.md"), "utf8");
fs.writeFileSync(path.join(path.dirname(CFG1), ".agents", "memory", "MEMORY.md"), firstMem + "\n<!-- 用户自己加的 -->\n");
const rKeep = runInstaller(CFG1);
check(
  "记忆册已存在时保持原样（用户注释还在）",
  rKeep.ok &&
    fs.readFileSync(path.join(path.dirname(CFG1), ".agents", "memory", "MEMORY.md"), "utf8").includes("用户自己加的") &&
    /保持原样/.test(rKeep.stdout),
);

// ---------- 5：--book 指定目录 ----------
const CFG4 = path.join(TMP, "cfg4");
const customBook = path.join(TMP, "custom-book", "nested");
const rb = runInstaller(CFG4, ["--book", customBook]);
check("--book 退出码 0", rb.ok, rb.stderr.trim().slice(0, 200));
check("--book 在指定位置建出 MEMORY.md", fs.existsSync(path.join(customBook, "MEMORY.md")));
check(
  "--book 不改默认共享记忆册",
  fs.readFileSync(path.join(TMP, ".agents", "memory", "MEMORY.md"), "utf8").includes("用户自己加的"),
  customBook,
);
const rbEq = runInstaller(CFG4, [`--book=${customBook}`]);
check("--book=<dir> 等号写法也认", rbEq.ok && /保持原样/.test(rbEq.stdout));


// ---------- 6：旧 <configDir>/memory 自动迁移到上一层 ----------
const MIG_ROOT = path.join(TMP, "mig-root");
const CFG5 = path.join(MIG_ROOT, "opencode");
fs.mkdirSync(path.join(CFG5, "memory", "ref"), { recursive: true });
fs.writeFileSync(path.join(CFG5, "memory", "MEMORY.md"), ["# 老记忆索引", "<!-- legacy -->", ""].join("\n"));
fs.writeFileSync(path.join(CFG5, "memory", "ref", "X-1.md"), "legacy body");
const rmig = runInstaller(CFG5);
check("安装器迁移旧记忆册退出码 0", rmig.ok, rmig.stderr.trim().slice(0, 200));
check("旧 configDir/memory 自动迁移到上一层",
  fs.existsSync(path.join(MIG_ROOT, ".agents", "memory", "MEMORY.md")) &&
  fs.readFileSync(path.join(MIG_ROOT, ".agents", "memory", "ref", "X-1.md"), "utf8") === "legacy body" &&
  !fs.existsSync(path.join(CFG5, "memory")) &&
  /migrated memory book/.test(rmig.stdout));

check("安装器首次写入 CLI 指针文件",
  fs.readFileSync(path.join(CFG1, "oc-memoir-home"), "utf8").trim() === ROOT,
  path.join(CFG1, "oc-memoir-home"));
fs.writeFileSync(path.join(CFG1, "oc-memoir-home"), "custom-pointer\n");
runInstaller(CFG1);
check("已存在的 CLI 指针不被覆盖",
  fs.readFileSync(path.join(CFG1, "oc-memoir-home"), "utf8") === "custom-pointer\n");

// 清理
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
