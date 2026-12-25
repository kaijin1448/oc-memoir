// test/skills.mjs — 共享技能库（纯接口联邦方案）测试，全程临时目录隔离

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  parseSkillDocument,
  sharedSkillsDir,
  listSkillItems,
  collectSkillCandidates,
  createSharedSkillsProvider,
  registerOpenCodeSkillsBridge,
  pruneLegacySkillLinks,
} from "../lib/skills-bridge.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  — " + String(detail).slice(0, 200) : ""));
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ocmr-skills-api-"));
const oldEnv = process.env.OC_SHARED_SKILLS_DIR;

function mkSkill(root, dirName, fmName, desc, extra = "", body = "") {
  const d = path.join(root, dirName);
  fs.mkdirSync(d, { recursive: true });
  const text = ["---", "name: " + fmName, "description: " + desc, extra].filter(Boolean).join("\n") + "\n---\n\n" + (body || ("# " + fmName + " 正文规则"));
  fs.writeFileSync(path.join(d, "SKILL.md"), text, "utf8");
  return d;
}

try {
  delete process.env.OC_SHARED_SKILLS_DIR;

  // 1) frontmatter 解析
  const doc = parseSkillDocument(["---", "name: test-skill", "description: >-", "  第一行", "  第二行", "disable-model-invocation: true", "---", "", "# 正文", "内容行"].join("\n"));
  check("frontmatter 块标量描述与 invocation 解析正确", doc?.description === "第一行 第二行" && doc.invocation.modelInvocable === false && doc.autoinvoke === false && doc.body.includes("内容行"));
  check("非 frontmatter 纯文档返回 undefined 不抛错", parseSkillDocument("# Readme\n没有元数据") === undefined);

  // 2) 默认共享目录
  check("默认共享目录为 ~/.agents/skills", sharedSkillsDir({}, path.resolve("/tmp/home")).replace(/\\/g, "/").endsWith("/.agents/skills"), sharedSkillsDir({}, path.resolve("/tmp/home")));

  const O = path.join(TMP, "oc-skills");
  const D = path.join(TMP, "dsh-skills");
  const S = path.join(TMP, "skills-shared");
  for (const d of [O, D, S]) fs.mkdirSync(d, { recursive: true });
  mkSkill(O, "oc-one", "oc-one", "OpenCode 独有");
  mkSkill(O, "same-skill", "same-skill", "OC 版本");
  mkSkill(D, "dsh-one", "dsh-one", "DSH 独有");
  mkSkill(D, "same-skill", "same-skill", "DSH 版本");
  mkSkill(S, "gbrain-one", "gbrain-one", "共享库原生技能");
  fs.writeFileSync(path.join(S, "RESOLVER.md"), "# 纯说明文档无 frontmatter\n", "utf8");

  check("listSkillItems 只收合法技能并跳过纯文档", listSkillItems(S).length === 1 && listSkillItems(S)[0].id === "gbrain-one");

  // 3) 模拟 OpenCode 官方 @opencode/Skill 的 editor（按 id 存 Map）
  const makeFakeOpenCodeCtx = () => {
    const entries = new Map();
    const transforms = [];
    let reloadCount = 0;
    const rebuild = () => {
      // 原生 base（模拟 ConfigSkillPlugin 先注册的原生技能）
      entries.clear();
      const native = { id: "same-skill", name: "same-skill", description: "OC 原生版本", path: path.join(O, "same-skill", "SKILL.md"), content: "NATIVE_OC_BODY" };
      entries.set(native.id, native);
      for (const cb of transforms) {
        const editor = {
          list: () => Array.from(entries.values()),
          get: (id) => entries.get(id),
          add: (info) => entries.set(info.id, info),
          remove: (id) => entries.delete(id),
        };
        cb(editor);
      }
    };
    const ctx = {
      skill: {
        transform: async (cb) => { transforms.push(cb); rebuild(); return () => {}; },
        list: async () => Array.from(entries.values()),
        reload: async () => { reloadCount++; rebuild(); },
      },
    };
    return { ctx, entries, rebuild, stats: () => ({ transforms: transforms.length, reloadCount }) };
  };

  const fake = makeFakeOpenCodeCtx();
  const bridge = await registerOpenCodeSkillsBridge(fake.ctx, { options: { sharedSkillsDir: S, dshSkillsDir: D }, log: () => {} });
  const ids = [...fake.entries.keys()];
  check("OpenCode ctx.skill.transform 加入共享与 DSH 技能", ids.includes("gbrain-one") && ids.includes("dsh-one"), ids.join(","));
  check("不覆盖 OpenCode 原生同名技能 same-skill", fake.entries.get("same-skill").content === "NATIVE_OC_BODY");
  check("不污染目录（S/O/D 零符号链接零新增文件）",
    fs.readdirSync(S).length === 2 && listSkillItems(S).length === 1 && fs.readdirSync(D).length === 2 && listSkillItems(O).length === 2);
  bridge.dispose();

  // 4) DSH provider 多源汇总 + 低 rank
  const prov = createSharedSkillsProvider({ getDirs: () => [S, O, D], log: () => {} });
  const list = await prov.list({});
  const names = list.map((x) => x.name);
  check("DSH provider 汇总三源技能且去重", names.includes("gbrain-one") && names.includes("oc-one") && names.includes("dsh-one") && list.filter((x) => x.name === "same-skill").length === 1, "count=" + list.length);
  check("DSH provider 所有候选 rank=700 且不冲突", list.every((x) => x.rank === 700 && x.provider === "oc-memoir-shared-skills"));

  // 5) 真 DSH SkillRegistry 集成
  const dshModules = path.join(process.env.LOCALAPPDATA ?? "", "Programs", "DSH Desktop", "resources", "app", "node_modules");
  const skillPkg = path.join(dshModules, "@deepseek-ai", "dsh-skill", "lib", "index.js");
  if (fs.existsSync(skillPkg)) {
    const { Context } = await import(pathToFileURL(path.join(dshModules, "@deepseek-ai", "cordis", "lib", "index.js")).href);
    const { SkillRegistry } = await import(pathToFileURL(skillPkg).href);
    const ctx = new Context();
    await ctx.plugin(SkillRegistry);
    ctx.skills.registerProvider(() => ({
      name: "native",
      async list() {
        return [{ name: "same-skill", description: "DSH 原生同名", invocation: { modelInvocable: true, userInvocable: true }, provider: "native", source: "user-dsh", rank: 400, locator: "n" }];
      },
      async get(c) {
        return { name: c.name, description: c.description, invocation: c.invocation, provider: "native", source: "user-dsh", content: "DSH_NATIVE_WINS" };
      },
    }));
    ctx.skills.registerProvider(() => prov);
    const catalog = await ctx.skills.list({});
    check("真 SkillRegistry 目录合并共享技能", ["gbrain-one", "oc-one", "dsh-one"].every((n) => catalog.some((s) => s.name === n)));
    const win = await ctx.skills.get("same-skill", {});
    check("真 SkillRegistry 同名时 DSH 原生技能胜出", win?.content === "DSH_NATIVE_WINS");
    const g = await ctx.skills.get("gbrain-one", {});
    check("真 SkillRegistry 加载共享技能正文并带 resourceBase", g?.content.includes("正文规则") && g.resourceBase?.path);
  }

  // 6) 旧链接清理 helper
  const target = mkSkill(TMP, "real-target", "real-target", "真实技能");
  const lnk = path.join(TMP, "fake-junction");
  fs.symlinkSync(target, lnk, "junction");
  const mp = path.join(TMP, "m.json");
  fs.writeFileSync(mp, JSON.stringify({ version: 1, links: [{ link: lnk, target, kind: "dir" }] }));
  const pr = pruneLegacySkillLinks(mp);
  check("pruneLegacySkillLinks 只删链接不删真实目录", pr.removed.length === 1 && !fs.existsSync(lnk) && fs.existsSync(target));

} finally {
  if (oldEnv === undefined) delete process.env.OC_SHARED_SKILLS_DIR; else process.env.OC_SHARED_SKILLS_DIR = oldEnv;
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}

const failed = results.filter((r) => !r.ok);
console.log("\n" + (results.length - failed.length) + "/" + results.length + " passed");
process.exit(failed.length ? 1 : 0);
