// test/product.mjs — CLI 成品面：doctor / view / audit（子进程跑真命令）
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { scaffold, write } from "../lib/store.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "bin", "cli.js");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-product-"));
const BOOK = path.join(TMP, "memory");
scaffold(BOOK);
fs.writeFileSync(
  path.join(BOOK, "recall-rules.json"),
  JSON.stringify({ enabled: true, maxEntries: 2, maxChars: 600, rules: [] }, null, 2),
  "utf8",
);

write({ bookDir: BOOK, tier: "preference", text: "输出用中文" });
write({ bookDir: BOOK, tier: "project", title: "demo 服务迁移", text: "结论：迁移总工时 1200 小时。" });
const oldDec = write({
  bookDir: BOOK,
  tier: "decision",
  title: "旧方案 A",
  text: "理由：A 改动最小可以先上，B 需要重做模板所以以后再说；备选是直接上 B，被否。",
});
write({
  bookDir: BOOK,
  tier: "decision",
  title: "改用方案 B",
  text: "理由：A 在压测阶段测不过，B 已验证可以量产；备选是回到 A，被否。",
  supersedes: path.basename(oldDec.file),
});
write({
  bookDir: BOOK,
  tier: "pitfall",
  title: "WPS COM 复制页表格串行",
  text: "- 现象：Duplicate 后表格内容串行\n- 正确做法：新建表再填",
  tags: ["wps"],
});

function run(args) {
  return execFileSync(process.execPath, [CLI, ...args, "--book", BOOK], { encoding: "utf8" });
}

// ---------- doctor ----------
let doc = "";
try {
  doc = run(["doctor", "--json"]);
} catch (e) {
  doc = (e.stdout || "") + (e.stderr || "");
}
const dj = JSON.parse(doc);
check("doctor --json 可解析", !!dj && Array.isArray(dj.checks));
check("doctor 通过", dj.ok === true, (dj.checks || []).filter((c) => !c.ok).map((c) => c.name).join(","));
check("doctor 报告索引大小", dj.index && dj.index.count > 0, JSON.stringify(dj.index));
check("doctor 报告规则数", (dj.checks || []).some((c) => c.name === "召回规则可解析" && /自动 1/.test(c.detail)), "");

// 硬错误：目录不存在
let badExit = 0;
try {
  execFileSync(process.execPath, [CLI, "doctor", "--book", path.join(TMP, "nope")], { encoding: "utf8", stdio: "pipe" });
} catch (e) {
  badExit = e.status;
}
check("doctor 目录不存在时退出码非 0", badExit !== 0, String(badExit));

// ---------- view ----------
const outFile = path.join(TMP, "view.html");
run(["view", "--out", outFile]);
const html = fs.readFileSync(outFile, "utf8");
check("view 生成 HTML", html.startsWith("<!doctype html>"), `${html.length} bytes`);
check("HTML 自带样式与脚本", html.includes("<style>") && html.includes("addEventListener"));
check("HTML 含页面与索引", html.includes("demo-服务迁移") && html.includes("会话开头会看到什么"));
check("HTML 含规则与取代链", html.includes("召回规则") && html.includes("已作废"));
check("HTML 标出已作废页", html.includes("旧方案 A") && html.includes("已作废 →"));

// ---------- audit ----------
const aj = JSON.parse(run(["audit", "--json"]));
check("audit 报告取代链", Array.isArray(aj.superseded) && aj.superseded.length === 1, JSON.stringify(aj.superseded));

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
