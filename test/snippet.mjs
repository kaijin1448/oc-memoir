// test/snippet.mjs — 命中片段口径：整句扩句 + 硬换行还原 + 200 字符上限
//
// 覆盖：
//   1. 中文断行拼接（CJK 两侧不加空格）
//   2. 英文断行拼接（拉丁两侧补一个空格）
//   3. 行尾连字符一律保留（不做断词合并，含日期/复合词）
//   4. 空行边界不越界（段落之间不跨）
//   5. 200 字符上限（以命中词为中心截断）
//   6. 单行命中不扩展过度（前一句不带上）
//   7. 走 searchBook 的整链：line 仍指命中起始行，snippet 已是整句

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandSnippet, joinWrapped, snippetAt, SNIPPET_MAX } from "../lib/search.js";
import { searchBook } from "../lib/search.js";
import { scaffold } from "../lib/store.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-snippet-"));

// ---------- 1. 中文折行：不插空格 ----------
{
  const text = "缓存在高并发下形成热点数据，响应时间基本不\n随缓存策略种类变化，淘汰策略则决定响应段。后续另起一句。";
  const at = text.indexOf("响应时间");
  const out = expandSnippet(text, at, at + 4);
  check(
    "中文折行无空格拼接",
    out === "缓存在高并发下形成热点数据，响应时间基本不随缓存策略种类变化，淘汰策略则决定响应段。",
    out,
  );
}

// ---------- 2. 英文折行：补一个空格 ----------
{
  const text = "The response time of the cache layer is mainly\nattributed to network round trips. Another sentence follows here.";
  const at = text.indexOf("response");
  const out = expandSnippet(text, at, at + 8);
  check(
    "英文折行补单空格",
    out === "The response time of the cache layer is mainly attributed to network round trips.",
    out,
  );
  check("英文折行不粘连", !out.includes("mainlyattributed") && !out.includes("mainly  attributed"), out);
}

// ---------- 3. 行尾连字符：默认保留，不做断词合并 ----------
{
  // 断词形态也保留连字符（宁可留 "-"，也不猜它是不是被折断的单词）
  check("折行断词保留连字符", joinWrapped("plateau capa-\ncity grows") === "plateau capa-city grows", joinWrapped("plateau capa-\ncity grows"));
  // 核心术语：read-only 不能被粘成 readonly
  const text = "The read-\nonly mode drives the response. Tail.";
  const at = text.indexOf("mode");
  const out = expandSnippet(text, at, at + 4);
  check("read-only 不被粘成 readonly", out === "The read-only mode drives the response.", out);
  check("复合名连字符不被吞", joinWrapped("TTL of A-\nB001 are high") === "TTL of A-B001 are high", joinWrapped("TTL of A-\nB001 are high"));

  // 行内连字符：本就没有换行，原样保留
  check("行内 co-organize 保留", joinWrapped("we co-organize the tests") === "we co-organize the tests", joinWrapped("we co-organize the tests"));
  check("行内 well-known 保留", joinWrapped("a well-known result") === "a well-known result", joinWrapped("a well-known result"));
  check("行内 sub-zero 保留", joinWrapped("works at sub-zero temperature") === "works at sub-zero temperature", joinWrapped("works at sub-zero temperature"));
  // 折行后的复合词：规则统一保留，不依赖前缀白名单
  check("折行 co- 复合词保留连字符", joinWrapped("we co-\norganize the tests") === "we co-organize the tests", joinWrapped("we co-\norganize the tests"));
  check("折行 well- 复合词保留连字符", joinWrapped("a well-\nknown result") === "a well-known result", joinWrapped("a well-\nknown result"));
  check("折行 sub- 复合词保留连字符", joinWrapped("at sub-\nzero temperature") === "at sub-zero temperature", joinWrapped("at sub-\nzero temperature"));
  // 日期连字符（含中文环绕、折行）不能被删
  check("日期连字符保留", joinWrapped("截至 2026-11-30 的统计") === "截至 2026-11-30 的统计", joinWrapped("截至 2026-11-30 的统计"));
  check("折行日期连字符保留", joinWrapped("截至 2026-11-\n30 的统计") === "截至 2026-11-30 的统计", joinWrapped("截至 2026-11-\n30 的统计"));
  check("中文折行后日期连字符保留", joinWrapped("截至 2026-11-30-\n01 的统计") === "截至 2026-11-30-01 的统计", joinWrapped("截至 2026-11-30-\n01 的统计"));
  check("数字断行连字符保留", joinWrapped("编号 2026-\n11 的记录") === "编号 2026-11 的记录", joinWrapped("编号 2026-\n11 的记录"));
}

// ---------- 4. 空行边界不越界 ----------
{
  const text = "第一段没有终止符只有逗号\n\n命中词出现在第二段也没有终止符";
  const at = text.indexOf("命中词");
  const out = expandSnippet(text, at, at + 3);
  check("空行是硬边界", out === "命中词出现在第二段也没有终止符", out);
}

// ---------- 5. 200 字符上限 ----------
{
  const filler = "很长的一段没有终止符只有逗号的文字".repeat(30);
  const text = `前缀${filler}命中词${filler}后缀`;
  const at = text.indexOf("命中词");
  const out = expandSnippet(text, at, at + 3);
  check("上限生效", out.length <= SNIPPET_MAX, `len=${out.length}`);
  check("上限内保留命中词", out.includes("命中词"), out.slice(0, 24) + "…");
  check("上限内两侧都留了内容", /^…/.test(out) && /…$/.test(out), `${out[0]} … ${out.slice(-1)}`);
}

// ---------- 6. 单行命中不扩展过度 ----------
{
  const text = "前一句已经彻底结束。命中词在这里出现，随后还有半句。下一句。";
  const at = text.indexOf("命中词");
  const out = expandSnippet(text, at, at + 3);
  check("不带上上一句", out === "命中词在这里出现，随后还有半句。", out);
}

// ---------- 7. 双栏 PDF（转换层一行=左栏+空格+右栏）：按命中所在栏取流 ----------
{
  const text = [
    "缓存命中率有所回落［２１］ ，响应时延上升，响应时间基本不            ＱＰＳ、ＲＴＴ 等指标［１８］ ，集群吞吐能力有所提升。 ３ ０００ ｍｓ ／ 次",
    "变，响应时延占比下降，稳定吞吐提升。 在 ３００ ｍｓ ／ 次        并发压力下，ＡＢ⁃Ｗ１、ＣＤ⁃Ｗ２ 的响应比",
    "并发压力下循环 １００ 圈，ＡＢ⁃Ｗ１、ＣＤ⁃Ｗ２ 和 ＥＦＧ⁃Ｗ３   吞吐分别为 ５７．６０、１３８．９４ ｍｓ ／ 次。",
  ].join("\n");
  const at = text.indexOf("响应时间基本不");
  const out = snippetAt(text, at, 4);
  check(
    "双栏命中取本栏续行（不跳隔壁栏）",
    out === "缓存命中率有所回落［２１］ ，响应时延上升，响应时间基本不变，响应时延占比下降，稳定吞吐提升。",
    out,
  );
  check("双栏片段不留大段空格", !/ {2,}/.test(out), out.slice(0, 40));
}

// ---------- 8. 全链路：searchBook 的行号与片段 ----------
{
  const BOOK = path.join(TMP, "book");
  scaffold(BOOK);
  const dir = path.join(BOOK, "note");
  fs.mkdirSync(dir, { recursive: true });
  const body = [
    "---",
    "tier: note",
    "---",
    "# 第一节",
    "",
    "缓存的命中数据来自预热阶段，而响应时间基本不",
    "随缓存策略种类变化，淘汰策略决定这一段的高低。",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(dir, "plateau.md"), body, "utf8");

  const r = searchBook(BOOK, "响应时间", { limit: 5 });
  const hit = r.hits.find((h) => /plateau\.md$/.test(h.file));
  check("全链路有命中", !!hit);
  if (hit) {
    check("行号仍指命中起始行", hit.line === 6, `line=${hit.line}`);
    check(
      "片段是整句（跨行已拼）",
      hit.snippet === "缓存的命中数据来自预热阶段，而响应时间基本不随缓存策略种类变化，淘汰策略决定这一段的高低。",
      hit.snippet,
    );
  }
}

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
