// test/run.mjs — 插件层端到端（假宿主，不依赖真实 OpenCode）
// 覆盖：工具注册 / 写入 / 检索 / 协议注入 / 症状召回 / 去重 / 停用开关 / 配置覆盖

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { scaffold } from "../lib/store.js";
import { loadBook } from "../lib/book.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.join(HERE, "..");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

// ---------- 准备一个临时 book ----------
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-run-"));
const BOOK = path.join(TMP, "memory");
scaffold(BOOK);
fs.writeFileSync(
  path.join(BOOK, "recall-rules.json"),
  JSON.stringify({ enabled: true, maxEntries: 2, maxChars: 600, rules: [] }, null, 2),
  "utf8",
);

process.env.OC_SHARED_SKILLS = "0";
process.env.OC_SHARED_AGENTS = "0";
process.env.OC_MEMORY_BOOK = BOOK;
process.env.OC_MEMORY_LOG = path.join(TMP, "plugin.log");
delete process.env.OC_MEMORY_RECALL;

const { default: plugin } = await import(pathToFileURL(path.join(PKG, "index.js")).href);

check("plugin.id", plugin.id === "oc-memoir", plugin.id);
check("setup 是函数", typeof plugin.setup === "function");

function fakeHost(options) {
  const state = { handler: null, puts: [], tools: [] };
  const ctx = {
    location: { directory: TMP },
    options,
    session: {
      hook(name, cb) {
        if (name === "prompt") state.handler = cb;
      },
      instructions: { entry: { async put(i) { state.puts.push(i); } } },
    },
    tool: {
      transform(cb) {
        cb({
          add(t) {
            state.tools.push(t);
          },
        });
      },
    },
  };
  return { ctx, state };
}

// ---------- 1. 工具注册 ----------
{
  const { ctx, state } = fakeHost();
  const dispose = await plugin.setup(ctx);
  check("注册了 3 个工具", state.tools.length === 3, state.tools.map((t) => t.name).join(","));
  check(
    "工具名正确",
    ["memory_write", "memory_search", "memory_status"].every((n) => state.tools.some((t) => t.name === n)),
  );
  check("工具都有描述与 schema", state.tools.every((t) => t.description && t.input));
  check("setup 返回清理函数", typeof dispose === "function");

  const byName = (n) => state.tools.find((t) => t.name === n);

  // 写一条 pitfall
  const w = await byName("memory_write").execute({
    tier: "pitfall",
    title: "按默认编码读文件出现乱码",
    text: "- 现象：中文显示成乱码\n- 正确做法：显式指定 UTF-8 读取",
    tags: ["env"],
  });
  check("memory_write 成功", /已记入/.test(w.content), w.content);
  check("落盘到 ref/", fs.readdirSync(path.join(BOOK, "ref")).length === 1);

  // 拒收遥测
  const t = await byName("memory_write").execute({ tier: "note", text: "耗时 1234ms exit code 0" });
  check("memory_write 拒收遥测", /未写入/.test(t.content) && /遥测/.test(t.content), t.content);

  // 写一条决策 + 一个项目，供「定过的事索引」与「提及召回」使用
  const d = await byName("memory_write").execute({
    tier: "decision",
    title: "选 Markdown 而不是 SQLite 做记忆体",
    text: "理由：可读可 git，零依赖；备选是 SQLite + 向量检索，被否因为单机体量不需要。",
  });
  check("decision 写入成功", /已记入 decision/.test(d.content), d.content);
  const p = await byName("memory_write").execute({
    tier: "project",
    title: "demo 服务迁移",
    text: "结论：迁移总工时 1200 小时，含复核 1350 小时。",
  });
  check("project 写入成功", /已记入 project/.test(p.content), p.content);

  // 检索
  const s = await byName("memory_search").execute({ query: "默认编码 乱码" });
  check("memory_search 命中", /命中 [12] 条/.test(s.content) && /ref[\\/]/.test(s.content), s.content.split("\n")[0]);

  const st = await byName("memory_status").execute({});
  check("memory_status 给出分档计数", /pitfall=1/.test(st.content), st.content.split("\n")[1]);

  // ---------- 2. 协议注入（每会话一次）----------
  await state.handler({ sessionID: "s1", prompt: { text: "随便说点什么" } });
  const proto = state.puts.filter((p) => p.key === "memory-protocol");
  check("首次发言注入协议", proto.length === 1, `keys=${state.puts.map((p) => p.key).join(",")}`);
  check("协议文本在预算内", proto[0].value.length < 900, `${proto[0].value.length} chars`);

  await state.handler({ sessionID: "s1", prompt: { text: "再说一句" } });
  check("协议不重复注入", state.puts.filter((p) => p.key === "memory-protocol").length === 1);

  // ---------- 3. 症状召回 ----------
  const id = fs.readdirSync(path.join(BOOK, "ref"))[0].replace(/\.md$/, "");
  fs.writeFileSync(
    path.join(BOOK, "recall-rules.json"),
    JSON.stringify({ enabled: true, maxEntries: 2, maxChars: 600, rules: [{ match: ["默认编码"], ids: [id] }] }),
    "utf8",
  );
  await new Promise((r) => setTimeout(r, 10)); // 让缓存过期逻辑走不到（TTL 60s，这里直接换 session 也不行）
  // 缓存 TTL 60s，测试里换个新 host 拿新 state 更干净
}

// ---------- 4. 新 host：召回 / 去重 / 停用 ----------
{
  const { ctx, state } = fakeHost();
  await plugin.setup(ctx);
  // 直接构造一条命中：rules 里已写入 %tsd
  const bookFile = path.join(BOOK, "ref");
  const id = fs.readdirSync(bookFile)[0].replace(/\.md$/, "");
  fs.writeFileSync(
    path.join(BOOK, "recall-rules.json"),
    JSON.stringify({ enabled: true, maxEntries: 2, maxChars: 600, rules: [{ match: ["默认编码"], ids: [id] }] }),
    "utf8",
  );

  const recallPuts = () => state.puts.filter((p) => p.key === "oc-memoir");
  const indexPuts = () => state.puts.filter((p) => p.key === "oc-memoir-index");

  await state.handler({ sessionID: "r1", prompt: { text: "这个文件用默认编码读出来是乱码" } });
  const rec = recallPuts();
  check("命中症状 → 注入召回", rec.length === 1, `n=${rec.length}`);
  check("召回内容含条目 ID", rec[0] && rec[0].value.includes(id), rec[0] && rec[0].value.split("\n")[1]);

  check("注入定过的事索引", indexPuts().length === 1 && indexPuts()[0].value.includes("【记忆索引"), `keys=${state.puts.map((p) => p.key).join(",")}`);
  check("索引含决策与项目", /\[decision/.test(indexPuts()[0].value) && /\[project/.test(indexPuts()[0].value), indexPuts()[0].value.split("\n")[0]);
  check("索引在预算内", indexPuts()[0].value.length <= 900, `${indexPuts()[0].value.length} chars`);

  await state.handler({ sessionID: "r1", prompt: { text: "还是默认编码乱码" } });
  check("同会话同内容去重", recallPuts().length === 1);
  check("索引不重复注入", indexPuts().length === 1);

  // 提到页名 / 别名 → 带出该页（不依赖 recall-rules 的症状词）
  await state.handler({ sessionID: "r1", prompt: { text: "选 Markdown 而不是 SQLite 做记忆体，这事后来怎么定的？" } });
  check("提到页名 → 提及召回", recallPuts().length === 2 && /30-decisions/.test(recallPuts()[1].value), recallPuts()[1] && recallPuts()[1].value.split("\n")[1]);

  await state.handler({ sessionID: "r2", prompt: { text: "帮我算个成本" } });
  check("未命中不注入召回", recallPuts().length === 2);

  // 停用开关
  const before = state.puts.length;
  fs.writeFileSync(path.join(BOOK, ".recall-off"), "");
  try {
    await state.handler({ sessionID: "r3", prompt: { text: "默认编码乱码" } });
  } finally {
    fs.unlinkSync(path.join(BOOK, ".recall-off"));
  }
  check(".recall-off 生效（协议与召回都停）", state.puts.length === before, `before=${before} after=${state.puts.length}`);
}

// ---------- 5. options 覆盖 ----------
{
  const { ctx, state } = fakeHost({ bookDir: BOOK, maxEntries: 1, injectProtocol: false });
  await plugin.setup(ctx);
  await state.handler({ sessionID: "o1", prompt: { text: "默认编码乱码" } });
  check("injectProtocol=false 生效", state.puts.every((p) => p.key !== "memory-protocol"));
  const recallPuts = state.puts.filter((p) => p.key === "oc-memoir");
  check("maxEntries=1 生效", recallPuts.length === 1 && recallPuts[0].value.split("\n").length === 2);
}

// ---------- 6. 缺工具通道 / 空 ctx 不炸 ----------
{
  let ok = true;
  try {
    await plugin.setup({ session: { hook() {} } });
    await plugin.setup({});
  } catch {
    ok = false;
  }
  check("缺 tool.transform / 空 ctx 不抛错", ok);
}

// ---------- 7. 数字开头 ID 加载，完整日期标题不误识别 ----------
{
  fs.writeFileSync(
    path.join(BOOK, "ref", "numeric-id-regression.md"),
    "### 42AB-99990101 测试数字开头条目\n\n- 正确做法：加载该条目\n\n### 2026-12-01 日期标题\n",
    "utf8",
  );
  const entries = loadBook(BOOK);
  const ids = [...entries.keys()];
  check("数字开头的 pitfall ID 可加载", entries.has("42AB-99990101"), ids.join(", "));
  check("完整日期没有被当成条目 ID", !ids.some((id) => /^\d{4}-\d{1,2}-\d{1,2}$/.test(id)), ids.filter((id) => /^\d{4}-\d{1,2}-\d{1,2}$/.test(id)).join(", "));
}

// 清理
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
