// 同义词扩展示例 / 自检：内置组 + 自定义 <book>/synonyms.json
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandSynonyms, getSynonyms, synonymStats, SYNONYMS_FILE } from "./lib/synonyms.js";
import { tokenize } from "./lib/tokenize.js";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-syn-"));
let failed = 0;
function check(name, ok, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

// 领域同义词写进 <book>/synonyms.json（数组写法）
fs.writeFileSync(
  path.join(TMP, SYNONYMS_FILE),
  JSON.stringify([
    ["功耗墙", "功耗上限", "power limit"],
    ["掉帧", "卡顿", "帧数低"],
  ]),
  "utf8",
);

console.log("=== 自定义同义词（synonyms.json）===\n");
for (const query of ["功耗墙 太高", "最近掉帧"]) {
  const tokens = tokenize(query);
  const expanded = expandSynonyms(tokens, TMP, { query });
  console.log(`查询: "${query}"`);
  console.log(`  原始分词: ${tokens.join(", ")}`);
  console.log(`  扩展后: ${expanded.join(", ")}  (+${expanded.length - tokens.length})\n`);
}

const e1 = expandSynonyms(tokenize("功耗墙"), TMP, { query: "功耗墙" });
check("自定义组能扩展到中文同义词", e1.includes("功耗上限"), e1.join(","));
const e2 = expandSynonyms(tokenize("power limit"), TMP, { query: "power limit" });
check("英文同义词也能命中", e2.includes("功耗墙") || e2.includes("功耗上限"), e2.join(","));

const st = synonymStats(TMP);
check("统计读到自定义组", st.exists && st.custom >= 2 && st.error === "", JSON.stringify(st));
check("getSynonyms 可查", getSynonyms("功耗墙", TMP).includes("功耗上限"));

// 内置组：不传 bookDir 时只用内置
console.log("=== 内置组（无自定义）===\n");
const b = expandSynonyms(tokenize("修复登录bug"), "", { query: "修复登录bug" });
console.log("扩展后:", b.join(", "));
check("内置组扩展 fix/解决", b.includes("fix") || b.includes("解决"), b.join(","));

// 关闭：synonyms.json 里 enabled=false
fs.writeFileSync(path.join(TMP, SYNONYMS_FILE), JSON.stringify({ enabled: false, builtin: true, groups: [["a1", "a2"]] }), "utf8");
// 缓存按 mtime+size 失效；写法变短会改变 size，应重新加载
const off = expandSynonyms(tokenize("a1"), TMP, { query: "a1" });
check("enabled=false 时不扩展", off.length === tokenize("a1").length, off.join(","));

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}
console.log(`\n${failed ? "有失败项" : "全部通过"}`);
process.exit(failed ? 1 : 0);