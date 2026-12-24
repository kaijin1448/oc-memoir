// test/robustness.mjs — 反向审计发现的失效点回归测试（全部临时目录，不碰真实数据）

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const imp = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

const { write, initBook: _s, today } = await imp("lib/store.js");
const { initBook } = await imp("lib/init.js");
const { loadRules } = await imp("lib/book.js");
const { withBookLock } = await imp("lib/file-lock.js");
const { skillSourceStamp, watchSkillSourceDirs } = await imp("lib/skills-bridge.js");
const { buildTools } = await imp("lib/tools.js");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  — " + String(detail).slice(0, 220) : ""));
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-robust-"));
const savedEnv = {};
for (const k of ["OC_SHARED_SKILLS", "OC_SHARED_AGENTS", "OC_MEMORY_BOOK", "OC_MEMORY_LOG", "OC_MEMORY_AUTO_INIT", "OC_MEMORY_PROJECT_MEMORY", "USERPROFILE", "HOME"]) {
  savedEnv[k] = process.env[k];
}
process.env.OC_SHARED_SKILLS = "0";
process.env.OC_SHARED_AGENTS = "0";
delete process.env.OC_MEMORY_BOOK;
delete process.env.OC_MEMORY_PROJECT_MEMORY;
process.env.USERPROFILE = TMP;
process.env.HOME = TMP;
process.env.OC_MEMORY_LOG = path.join(TMP, "robust.log");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runChildNode(code) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", code], {
      cwd: TMP,
      env: { ...process.env, OC_SHARED_SKILLS: "0", OC_SHARED_AGENTS: "0", OC_MEMORY_AUTO_INIT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "", err = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { err += d; });
    p.on("error", reject);
    p.on("close", (codeNum) => resolve({ code: codeNum, out, err }));
  });
}

try {
  // ---------- 1. 同标签不同标题不撞号、不误吞 ----------
  {
    const book = path.join(TMP, "b1");
    initBook(book);
    const r1 = write({ bookDir: book, tier: "pitfall", title: "场景甲完全不一样的症状甲", text: "现象：甲挂了\n正确做法：修甲", tags: ["sametag"] });
    const r2 = write({ bookDir: book, tier: "pitfall", title: "场景乙另一个问题乙", text: "现象：乙超时\n正确做法：修乙", tags: ["sametag"] });
    const ids = fs.readdirSync(path.join(book, "ref"));
    const rules = loadRules(path.join(book, "recall-rules.json"));
    check("同标签第二条 pitfall 成功写入且 ID 不同",
      r1.ok && r2.ok && r1.id !== r2.id && ids.length === 2 && rules.rules.length === 2,
      JSON.stringify({ id1: r1.id, id2: r2.id, ok1: r1.ok, ok2: r2.ok, files: ids.length, ruleCount: rules.rules.length }));
  }

  // ---------- 2. decision 删号后不复用序号 ----------
  {
    const book = path.join(TMP, "b2");
    initBook(book);
    const a = write({ bookDir: book, tier: "decision", title: "决策甲", text: "理由：因为甲方案在长期维护成本与运行稳定性上明显优于其它备选方案" });
    const b = write({ bookDir: book, tier: "decision", title: "决策乙", text: "理由：因为乙方案更便于团队长期维护且现有工程师对其技术栈最熟悉" });
    const c = write({ bookDir: book, tier: "decision", title: "决策丙", text: "理由：因为丙方案的迁移风险最低且支持按模块灰度放量逐步切换流量" });
    fs.rmSync(a.file);
    const d = write({ bookDir: book, tier: "decision", title: "决策丁", text: "理由：丁是重新评估容量与回滚预案之后的新方案，保留完整决策理由链" });
    const idOf = (r) => path.basename(r.file || "").match(/^(\d{8}-\d+)-/)?.[1] || "";
    const ids = [idOf(a), idOf(b), idOf(c), idOf(d)];
    check("decision 删除中间编号后新写不复用已有 ID", a.ok && b.ok && c.ok && d.ok && ids[3] !== ids[2] && ids[3] !== ids[1] && fs.readdirSync(path.join(book, "30-decisions")).filter((f) => f.startsWith(ids[3] + "-")).length === 1,
      JSON.stringify({ ids }));
  }

  // ---------- 3. 进程内可重入锁不死锁 ----------
  {
    const book = path.join(TMP, "b-reentrant");
    initBook(book);
    const v = withBookLock(book, () => withBookLock(book, () => withBookLock(book, () => 42)));
    check("withBookLock 三层嵌套可重入不卡死且返回正确值", v === 42 && !fs.existsSync(path.join(book, ".state", "write.lock")));
  }

  // ---------- 4. 跨 OS 进程并发写同标签坑：不撞号、不丢规则、JSON 不撕裂 ----------
  {
    const book = path.join(TMP, "b-conc");
    initBook(book);
    const storeUrl = pathToFileURL(path.join(ROOT, "lib", "store.js")).href;
    const N_PROC = 4, PER_PROC = 5;
    const procs = Array.from({ length: N_PROC }, (_, pi) => {
      const childCode = [
        "import { write } from " + JSON.stringify(storeUrl) + ";",
        "const out = [];",
        "for (let i = 0; i < " + PER_PROC + "; i++) {",
        "  const body = '现象：P" + pi + "-" + "I' + i + '异常挂起需要处理\\n正确做法：按步骤' + i + '逐项修复并复核结果';",
        "  const r = write({ bookDir: " + JSON.stringify(book) + ", tier: 'pitfall', title: '并发测试P" + pi + "I' + i + '独特标题甲乙', text: body, tags: ['conctag'] });",
        "  out.push({ ok: r.ok, id: r.id || '', reason: r.reason || '' });",
        "}",
        "console.log(JSON.stringify(out));",
      ].join("\n");
      const code = childCode;
      return runChildNode(code);
    });
    const settled = await Promise.all(procs);
    const allResults = settled.flatMap((s) => { try { return JSON.parse(s.out.trim().split("\n").pop() || "[]"); } catch { return [{ ok: false, reason: "parse:" + s.err.slice(0, 80) }]; } });
    const okCount = allResults.filter((x) => x.ok).length;
    const uniqueIds = new Set(allResults.filter((x) => x.ok).map((x) => x.id));
    const refFiles = fs.readdirSync(path.join(book, "ref")).filter((f) => f.endsWith(".md"));
    const rules = loadRules(path.join(book, "recall-rules.json"));
    const ruleIds = new Set(rules.rules.flatMap((r) => r.ids || []));
    const allRuleIdsCovered = [...uniqueIds].every((id) => ruleIds.has(id));
    check("4 进程×5 并发写同标签坑全部成功", settled.every((s) => s.code === 0) && okCount === N_PROC * PER_PROC,
      "ok=" + okCount + "/" + (N_PROC * PER_PROC) + (okCount !== 20 ? " firstErr=" + (settled.find((x) => x.code !== 0)?.err || "").slice(-300) : ""));
    check("并发后文件数、唯一 ID 数、规则 ID 全覆盖且无撕裂无残留锁",
      refFiles.length === N_PROC * PER_PROC && uniqueIds.size === N_PROC * PER_PROC && rules.rules.length === N_PROC * PER_PROC && allRuleIdsCovered && !rules.error && !fs.existsSync(path.join(book, ".state", "write.lock")),
      "files=" + refFiles.length + " uniqIds=" + uniqueIds.size + " rules=" + rules.rules.length + " err=" + (rules.error || "none"));
  }

  // ---------- 5. 半截 JSON 不关掉提及召回；显式 enabled:false 仍尊重 ----------
  {
    const f = path.join(TMP, "torn-rules.json");
    fs.writeFileSync(f, '{"enabled": true, "rules": [{"match": ["abc"', "utf8");
    const r = loadRules(f);
    fs.writeFileSync(f, JSON.stringify({ enabled: false, rules: [] }), "utf8");
    const r2 = loadRules(f);
    check("损坏 JSON 返回 enabled:true（只空规则）且显式 enabled:false 仍生效",
      r.enabled === true && r.error === "rules-unreadable" && r.rules.length === 0 && r2.enabled === false);
  }

  // ---------- 6. OpenCode 跨 Harness 写入即时召回（不受 60s 缓存阻挡）----------
  {
    const book = path.join(TMP, "b-oc-fresh");
    initBook(book);
    delete process.env.OC_MEMORY_BOOK;
    const mod = await import(pathToFileURL(path.join(ROOT, "index.js")).href + "?fresh=" + Date.now());
    let promptHandler = null;
    const puts = [];
    const dispose = await mod.default.setup({
      location: { directory: TMP },
      options: { bookDir: book, projectMemory: "off", autoInit: false, sharedSkills: false, sharedAgents: false },
      tool: { transform() {} },
      command: { transform: async () => {}, list: async () => [] },
      session: { hook(n, cb) { if (n === "prompt") promptHandler = cb; }, instructions: { entry: { async put(i) { puts.push(i); } } } },
    });
    await promptHandler({ sessionID: "warm-s", prompt: { text: "预热发言无关键词" } });
    const before = puts.length;
    const w = write({ bookDir: book, tier: "pitfall", title: "外部写入坑FLASH777", text: "现象：FLASH777 报错\n正确做法：检查 FLASH777 配置", tags: ["flash777"] });
    await promptHandler({ sessionID: "fresh-s", prompt: { text: "用户遇到 flash777 报错怎么处理" } });
    const recall = puts.slice(before).filter((p) => p.key === "oc-memoir" && p.value.includes("FLASH777"));
    check("OpenCode 预热后外部写盘立即提问能召回到新坑", w.ok && recall.length === 1, "recall=" + recall.length);
    dispose?.();
  }

  // ---------- 7. DSH 根去重、缓存即时失效、卸载后可重挂 ----------
  {
    const book = path.join(TMP, "b-dsh-fresh");
    initBook(book);
    const mod = await import(pathToFileURL(path.join(ROOT, "lib", "dsh.js")).href + "?fresh=" + Date.now());
    const rootObj = { id: "test-root" };
    const toolReg = [];
    const hooks = [];
    const effectFns = [];
    const makeChildCtx = () => ({
      [Symbol.for("cordis.root")]: rootObj,
      tools: { register(def) { toolReg.push(def); return () => { const i = toolReg.indexOf(def); if (i >= 0) toolReg.splice(i, 1); }; } },
      on(ev, cb) { if (ev === "agent/pre-step") hooks.push(cb); const off = () => { const i = hooks.indexOf(cb); if (i >= 0) hooks.splice(i, 1); }; autoDisposers.push(off); return off; },
      effect(fn) { effectFns.push(fn); }, // 不立即执行，手动收集后统一模拟 Cordis 执行
      logger: { info() {}, warn() {} },
    });
    // 按真实 Cordis effect 语义立即执行回调并收集 disposer
    const autoDisposers = [];
    const disposers = autoDisposers;
    const ctxFactory = () => {
      const c = makeChildCtx();
      c.effect = (fn) => { const d = fn(); if (typeof d === "function") disposers.push(d); };
      return c;
    };
    const cfg = { bookDir: book, projectMemory: "off", autoInit: false, sharedSkills: false, sharedAgents: false, autoInitSkills: false };
    const ret1 = mod.apply(ctxFactory(), cfg);
    if (typeof ret1 === "function") disposers.push(ret1);
    const countAfterFirst = { tools: toolReg.length, hooks: hooks.length };
    const ret2 = mod.apply(ctxFactory(), cfg);
    if (typeof ret2 === "function") disposers.push(ret2);
    check("DSH 同一 root 第二次 apply 被拦截不重复注册工具/钩子",
      countAfterFirst.tools === 3 && countAfterFirst.hooks === 1 && toolReg.length === 3 && hooks.length === 1,
      JSON.stringify({ first: countAfterFirst, afterSecond: { tools: toolReg.length, hooks: hooks.length } }));

    // DSH 预热缓存后外部写盘 → 立即触发 pre-step 看召回
    const mkUser = (id, text) => ({ id, role: "user", content: [{ type: "text", text }], source: { kind: "user" } });
    const nextDefault = (payload) => async () => ({ kind: "enter", messages: [...payload.messages] });
    await hooks[0]({ agent: { id: "d1", session: { id: "d1", header: { cwd: TMP } } }, messages: [mkUser("m1", "预热内容")], signal: new AbortController().signal }, nextDefault({ messages: [] }));
    const w = write({ bookDir: book, tier: "pitfall", title: "DSH外部写入坑NEO999", text: "现象：NEO999 崩溃\n正确做法：重装 NEO999 插件", tags: ["neo999"] });
    const p2 = { agent: { id: "d2", session: { id: "d2", header: { cwd: TMP } } }, messages: [mkUser("m2", "遇到 neo999 崩溃怎么办")], signal: new AbortController().signal };
    const dec = await hooks[0](p2, nextDefault(p2));
    check("DSH 预热后外部写盘立即 pre-step 能召回新坑", w.ok && dec.messages.some((m) => m.source?.kind === "oc-memoir"), "len=" + dec.messages.length);

    // 模拟插件卸载 → 根去重标记释放 → 可重新挂载
    for (const d of disposers.splice(0).reverse()) { try { d(); } catch { /* ignore */ } }
    await sleep(20);
    check("DSH 卸载后清理工具/钩子并释放根标记，可再次挂载",
      toolReg.length === 0 && hooks.length === 0, "afterDispose tools=" + toolReg.length + " hooks=" + hooks.length);
    const ret3 = mod.apply(ctxFactory(), cfg);
    check("卸载后再次 apply 成功注册 3 工具", toolReg.length === 3, "tools=" + toolReg.length);
    if (typeof ret3 === "function") ret3();
  }

  // ---------- 8. 共享技能 watch 无变化不触发 onChange，有变化才触发，dispose 后停止 ----------
  {
    const d = path.join(TMP, "skill-watch");
    mkS(d, "w-one", "w-one", "第一版描述");
    function mkS(root, dirName, fmName, desc) {
      const dir = path.join(root, dirName);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "SKILL.md"), ["---", "name: " + fmName, "description: " + desc, "---", "正文"].join("\n"), "utf8");
    }
    let calls = 0;
    const stop = watchSkillSourceDirs([d], () => { calls++; }, { intervalMs: 150, debounceMs: 60 });
    await sleep(500);
    const idleCalls = calls;
    fs.appendFileSync(path.join(d, "w-one", "SKILL.md"), "\n追加新规则内容\n", "utf8");
    await sleep(450);
    const changedCalls = calls;
    stop();
    fs.appendFileSync(path.join(d, "w-one", "SKILL.md"), "\n再次追加\n", "utf8");
    await sleep(350);
    check("watchSkillSourceDirs 空闲时不触发 reload、变更才触发、停止后不再触发",
      idleCalls === 0 && changedCalls >= 1 && calls === changedCalls,
      JSON.stringify({ idleCalls, changedCalls, afterDispose: calls }));
  }

  // ---------- 9. memory_write 在 cwd 外返回绝对路径而非 ../../ ----------
  {
    const outsideBook = path.resolve(ROOT, "..", ".ocmr-rel-book-" + process.pid);
    initBook(outsideBook);
    const tools = buildTools({ getBookDir: () => outsideBook, log: () => {}, getStrict: () => false });
    const r = await tools.find((t) => t.name === "memory_write").execute({ tier: "note", text: "路径回退验收测试正文" });
    check("cwd 之外的记忆文件回退显示绝对路径不含 ../../", !r.content.includes("→ ..") && r.content.includes(outsideBook), r.content.slice(0, 120));
    fs.rmSync(outsideBook, { recursive: true, force: true });
  }
} finally {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}

  // ---------- 10. 遥测门：数值快照拒写，概念讨论放行 ----------
  {
    const book = path.join(TMP, "b-telemetry");
    initBook(book);
    const ok1 = write({ bookDir: book, tier: "decision", title: "缓存失效改用文件修改时间指纹", text: "结论：缓存失效采用 mtime 与文件大小做指纹，理由：另一进程写盘后不应盲等固定 TTL 时间窗口，出处：本机对比实验。" });
    const ok2 = write({ bookDir: book, tier: "pitfall", title: "锁文件 pid 残留导致互斥假死", text: "现象：锁文件里记录 pid 后进程被强杀，正确做法：拿锁时校验对应进程是否存活或按锁龄回收，不要只看文件是否存在", tags: ["filelock"] });
    const ok3 = write({ bookDir: book, tier: "pitfall", title: "子进程退出码非零被当成超时", text: "现象：调用方只看 exit code 非零就判定为超时重试，正确做法：先区分参数错误与超时信号再决定是否重试", tags: ["exitcode"] });
    const bad1 = write({ bookDir: book, tier: "note", text: "构建耗时 1234ms，exit code 0" });
    const bad2 = write({ bookDir: book, tier: "note", text: "本轮评测通过率 98.5%，耗时 45ms" });
    check("遥测误拒防线：概念讨论全放行，数值遥测快照全拦截",
      ok1.ok && ok2.ok && ok3.ok && bad1.ok === false && bad1.reason === "telemetry" && bad2.ok === false && bad2.reason === "telemetry",
      JSON.stringify({ ok1: ok1.ok, ok2: ok2.ok, ok3: ok3.ok, bad1: bad1.reason, bad2: bad2.reason }));
  }
const failed = results.filter((r) => !r.ok);
console.log("\n" + (results.length - failed.length) + "/" + results.length + " passed");
process.exit(failed.length ? 1 : 0);
