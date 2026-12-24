# oc-memoir 双 Harness 与共享记忆改造交接（已完成）

更新时间（主目录路径版）：2026-12-24T16:06:22.550Z

## 最终成果（共享路径已按用户要求定为 ~/memory）

1. **真实记忆库已搬迁到上一层共享目录**
   - 原位置：`<user-home>\.config\opencode\memory`（已不存在）。
   - 新共享位置：`<user-home>\memory`（包含原有 600+ 文件、`.git` 目录以及迁移窗口里旧插件新写入的 2 条记忆，已全部合并校验）。
   - 包源码里的示例 `memory/EXAMPLE.md` 移至 `examples/EXAMPLE.md`，插件包与仓库顶层不再有 `memory/` 目录。

2. **OpenCode 已热重载并跑在共享目录上（实时验证）**
   - 新 bundle 已安装到 `<user-home>\.config\opencode\plugins\oc-memoir.js`（与 `dist/oc-memoir.js` 字节一致；旧版自动备份为 `oc-memoir.js.bak-*`）。
   - 安装器写入 `<user-home>\.config\opencode\oc-memoir-home` CLI 指针（已存在则不覆盖）。
   - OpenCode 运行日志确认：`bookDir: <user-home>\memory`、6 个 `/mem-*` 命令在线且 `--book` 指向共享库、CLI 路径解析成功。
   - 用本机运行中的 `memory_write` / `memory_search` 实测写入 2 条 pitfall（`DSHHOM-YYMMDD01`、`CORDIS-YYMMDD01`），落盘在共享库 `ref/`，检索回执 `memory: direct`（100%）。

3. **DSH Desktop 已安装到真实 DSH_HOME 的两个 profile（待重启 DSH Desktop 挂载）**
   - Desktop 真实 `DSH_HOME` = `<user-home>\AppData\Roaming\dsh-desktop\harness`（不是默认 `~/.dsh`）。
   - 通过官方 `runPlugin` + pnpm 10.34.5 安装到 `<DSH_HOME>/profiles/desktop` 和 `<DSH_HOME>/profiles/web`：`dependencies["oc-memoir"]`、`dsh.profile.bundles`、`pnpm-lock.yaml`、`node_modules/oc-memoir` 链接均已就位（link 指向本仓库）。
   - 误装进 `~/.dsh` 的临时改动已完整回滚；`~/.dsh` 原有的 `dsh-caveman` 失效链接等老问题未动。
   - 官方 `loadProfileDirectory` + `composeEntries` 验证：两个 profile 中 `oc-memoir` 层均加载成功（skippedBundles=0），最终组合树各有且仅有 1 行 `{ id: "oc-memoir", name: "oc-memoir" }`，0 告警。
   - DSH 自带 `resolvePluginResource("oc-memoir", ...)` 在两个 profile 下均解析到 `<repo>\index.js`，挂载后注册 3 个工具并指向 `<user-home>\memory`。

## 关键实现要点

- 共享目录解析（`lib/shared-memory.js`）：`OC_MEMORY_SHARED_DIR` 优先；否则取 `dirname(OPENCODE_CONFIG_DIR || ~/.config/opencode) + "/memory"`。与插件装在哪个目录无关。
- 双入口兼容（`index.js` + `lib/dsh.js`）：Cordis `unwrapExports` 取 `exports.default`，所以默认导出同时带 `id/setup`（OpenCode）和 `name/inject/apply`（DSH）。
- DSH 召回（`lib/dsh.js`）：
  - `systemPrompt.section` 注入 `PROTOCOL_SHORT` 与按会话 cwd 计算的长期索引。
  - `agent/pre-step` waterfall：先 `await next()`，仅对 `source.kind === "user"` 的新消息做召回，去重后追加 `createUserMessage` 同构的 snapshot 消息到 `decision.messages` 末尾，不改原始消息。
  - `memory_write` 后立即使读取缓存失效；工具注册用幂等 `ctx.effect` 包装以便卸载清理。
  - 按 `agent.session.header.cwd`（工具执行与 pre-step 都适用）解析项目册 / 共享册，规则与 OpenCode `projectMemory`（auto/off/only）一致。
- 顺带修复原有 bug：`lib/commands.js` 的 `/mem-*` 此前不把 `bookDir` 传给 CLI，现统一加 `--book <bookDir>`（`mem-injected` 除外）；`readHomePointer` 支持 `OPENCODE_CONFIG_DIR`。
- CLI 只读查询（`resolveBook`）不再隐式搬目录：候选依次为 `OC_MEMORY_BOOK` → 项目 `.opencode/memory` → 共享目录 → 旧目录只读兜底。自动迁移只发生在插件启动（可用 `migrate:false` / `OC_MEMORY_MIGRATE=0` 关闭）、安装器和 `oc-memoir init`。
- 迁移保护：仅在目标共享目录不存在时整体 `renameSync` 旧目录（失败则复制并校验文件数/字节后再清理旧目录）；目标已存在则保持两处原样不覆盖。

## 验证结论

- `npm test`：退出码 0，0 个失败用例（含新增 `test/dsh.mjs` 21/21、`test/install.mjs` 24/24、`test/scope.mjs` 15/15、`test/commands.mjs` 28/28）。
- 真 DSH 模块测试：用 Desktop 自带 `@deepseek-ai/cordis`、`dsh-tools` 的 schema 校验 / `projectToolSchema`、`loadOverlayPatches`、`composeEntries` 验证全部通过。
- `git diff --check`：无输出（干净）；未执行 git commit / push。

- 兼容 junction 已于 DSH 重启后拆除，`~/.config/memory` 不存在，唯一共享记忆库为 `<user-home>\memory`。

## 用户还需做的一步

重启一次 DSH Desktop（让 `desktop` profile 重建代际并挂载 `oc-memoir`）。重启后新会话即可在工具列表看到 `memory_write`、`memory_search`、`memory_status`，并与 OpenCode 读写同一本 `<user-home>\memory`。
\n\n---\n\n## 追加：共享技能库（v1.11.0 正式版，纯接口方案）\n\n- 共享技能根目录默认 `~/skills`（本机为 `<user-home>\skills`，原有 gbrain 64 个技能原样保留），可配 `sharedSkillsDir` / `OC_SHARED_SKILLS_DIR`。\n- OpenCode：走官方 `ctx.skill.transform` 注入 S（`~/skills`）+ D（`harness/skills`）技能，`id`/`name` 已存在则跳过；源目录监听后 `ctx.skill.reload()`。实测真实 OpenCode 日志：`added=117 before=2 totalAfterAllTransforms=152`（OpenCode 原生技能 35 个 + 共享/DSH 注入 117 个共存于同一 store）。\n- DSH：走官方 `ctx.skills.registerProvider` 注册 `oc-memoir-shared-skills`，汇总 S + OpenCode 原生 `skills` 目录 + DSH `harness/skills`，`rank=700` 保证任何同名原生/内置技能优先。已用真 DSH `SkillRegistry` 验证目录合并、rank 优先级与 `get` 正文加载。\n- 零符号链接、零文件复制、不改 `opencode.jsonc`。开发中测试过的符号链接方案已完全撤回：OpenCode `skills` 目录恢复为原始 31 项，`~/skills` 恢复为原始 70 项，`opencode.jsonc` 恢复原样且备份比对一致。\n- 配置开关：`sharedSkills`（或 `OC_SHARED_SKILLS=0`）关闭；`dshSkillsDir` 覆盖 DSH 技能源目录；`skillsRank` 改 provider 优先级。\n- 新增测试 `test/skills.mjs`（13/13 通过），完整 `npm test` 退出码 0。\n- 待用户操作：重启一次 DSH Desktop 清掉运行进程里缓存的旧 `lib/dsh.js`（ESM 相对导入缓存），让 DSH 正式挂载最新的共享技能 provider。\n

---

## 追加：共享技能库（v1.11.0 正式版，纯接口方案）

- 共享技能根目录默认 `~/skills`（本机为 `<user-home>\skills`，原有 gbrain 64 个技能与目录原样保留），可配 `sharedSkillsDir` / `OC_SHARED_SKILLS_DIR` 覆盖。
- OpenCode：走官方 `ctx.skill.transform` 注入 S（`~/skills`）+ D（`harness/skills`）技能，`id`/`name` 已存在则跳过；源目录监听后调用 `ctx.skill.reload()`。实测运行中的 OpenCode 日志：`shared skills transform applied: added=117 before=2 totalAfterAllTransforms=152`（OpenCode 原生技能 + 注入的 117 个共享/DSH 技能在同一 store 中共存）。
- DSH：走官方 `ctx.skills.registerProvider` 注册 `oc-memoir-shared-skills`，汇总 S + OpenCode 原生 `skills` 目录 + DSH `harness/skills`，`rank=700` 保证任何同名原生/内置技能优先。已用真 DSH `SkillRegistry` 验证目录合并、rank 优先级与 `get` 正文加载。
- 零符号链接、零文件复制、不改 `opencode.jsonc`。开发过程中试过的符号链接方案已完全撤回：OpenCode `skills` 目录恢复为原始 31 项，`~/skills` 恢复为原始 70 项，`opencode.jsonc` 字节级恢复原样（临时备份已比对后删除）。
- 配置开关：`sharedSkills`（或环境变量 `OC_SHARED_SKILLS=0`）关闭；`dshSkillsDir` 覆盖 DSH 技能源目录；`skillsRank` 修改 provider 优先级。CLI `oc-memoir shared-skills` 只读查看三源统计。
- 新增测试 `test/skills.mjs`（13/13 通过），最终完整 `npm test` 退出码 0、0 失败；`git diff --check` 干净，未提交 git commit。
- 待用户操作：重启一次 DSH Desktop 清掉运行进程里缓存的旧 `lib/dsh.js`（Node ESM 相对导入缓存），让 DSH 正式挂载最新的共享技能 provider（OpenCode 侧已经热重载生效）。


## 重启验收结论（已通过）
- 重启后 DSH host PID <pid>（16:34:29 启动）挂载最新插件：日志含 `dsh shared skills provider registered: oc-memoir-shared-skills`、3 个记忆工具注册、`sharedBook: <user-home>\memory`；活 `memory_status` 报告 `<user-home>\memory` 且计数完整（junction 拆除后仍正常）。
- OpenCode 活服务器 `/api/skill` 实测返回 152 个技能，含 OC 原生、DSH `docx/pdf/pptx` 与 `~/skills` 的 `brain-ops/capture`。
- 双端活 `memory_search` 交叉读取 OC 写入与 DSH 写入的条目均为 `memory: direct`。


## 反向审计与加固（v1.11.1）
- 已修复 9 处失效点（含遥测门纯词面匹配误拒含 mtime/pid/exit code 的工程结论，已收紧为数值指标形态）：同标签 pitfall 序号恒 1 误拒写、decision 文件数计序删号撞 ID、非原子写致半截 JSON 静默关召回、跨进程无锁丢规则/索引、60s 缓存跨 Harness 延迟、DSH 同 root 重复 apply 触发 AmbiguousCandidate 拖垮工具目录、技能 watch 60s 盲 reload、memory_write 返回错误 cwd 的 ../../ 相对路径。
- 新增 `lib/file-lock.js`（可重入 `wx` 锁 + 原子写）与 `test/robustness.mjs`（13 用例，含 4 进程×5 同标签真并发写入测试：20 文件 / 20 唯一 ID / 20 规则 / JSON 完整无锁残留）。
- 全量 `npm test` 退出码 0；dist 与已安装 OpenCode `plugins/oc-memoir.js` 字节一致，OpenCode 已热重载生效（日志确认 152 技能合并、记忆路径 `~/memory`）。
- 注意：当前正在运行的 DSH 宿主进程是 16:34 启动的，Node ESM 缓存里的 `lib/store.js`、`lib/dsh.js`、`lib/book.js` 等仍是 v1.11.1 之前的版本；DSH 侧需方便时再重启一次才能加载本轮并发锁/ID/防重挂载加固代码（不重启也能用，OpenCode 原子写仍可避免 DSH 读到半文件）。

## v1.11.1 加固版重启验收（已通过）
- DSH 新宿主 PID <pid> 于 16:48:50Z 启动、插件 16:48:55Z 加载：共享技能 provider、3 记忆工具、~/memory、agent/pre-step 均在线，自 16:34 起 0 报错。
- 活 DSH memory_write 含 mtime/pid/exit code 裸词探针甲（ACCEPT-YYMMDD03）通过遥测门；同标签探针乙（04）不被吞；OpenCode 安装包同标签写丙拿到 05（跨进程序号连续不撞号）。
- 双端活 memory_search 交叉读取对方刚写的探针全部 memory: direct 100%。
- 验收探针在锁内清理后 ref 精确回到 134 篇、规则/索引无残留、索引重建后搜索回 memory: none、无锁残留；技能目录 O=31/S=70 零符号链接；旧目录与过渡 junction 均不存在。


## 共享全局 AGENTS.md（v1.11.1 之上新增，版本号未动）
- 新模块 `lib/agents-bridge.js`：同步 OpenCode `<configDir>/AGENTS.md` 与 DSH `$DSH_HOME/AGENTS.md` 保持字节一致，目录级监听防抖原子写 + 跨进程锁，已一致零写入；首次以 OC 为底（可配 `agentsInitSource: opencode|dsh|merge`），覆盖原文件前备份 `.bak-oc-memoir-<ts>`，冲突按 mtime 最新者胜并备份输家。
- CLI `oc-memoir shared-agents [--sync|--init --source ...] [--apply]`；开关 `sharedAgents` / `OC_SHARED_AGENTS=0`。
- 测试 `test/agents.mjs`（11 用例，带 TMP 路径硬闸门）已加入 `npm test`，全量测试退出码 0。OpenCode bundle 已热重载生效：实测真实两份 `AGENTS.md` 均为 7493 字节且往返同步字节级恢复；DSH 原 32,314 字节文件完整备份于 `harness/AGENTS.md.bak-oc-memoir-<timestamp>`。当前 OpenCode 侧桥正在同时监听两份文件，DSH 重启后 DSH 侧桥也会挂载。
- 注意：开发测试中曾因测试键名（ocFile/dshFile）与选项名（openCodeAgentsFile/dshAgentsFile）不一致短暂误用默认路径，已立即从自动备份 100% 恢复两份真实文件并核对字节数与 mtime；测试现已加 TMP 越界硬闸门。


## 反向纠错与非破坏 AGENTS.md 重构 + DSH 备份临时清理（本次完成）
- 反向纠错：废弃并删除了会互相覆盖原生 AGENTS.md 的镜像同步方案。曾发生镜像覆盖 DSH 32KB 原件、测试选项键名不一致误碰真实路径、HMR 遗留旧镜像桥在宿主里持续改写文件三处问题，均已逐一修复和恢复。
- 恢复验证：OC 原生 AGENTS.md 恢复为精确 7493B（SHA-256 `<digest>`），DSH 原生 AGENTS.md 恢复为精确 32,314B（SHA-256 `<digest>`，从覆盖前 zstd 会话日志找回并哈希校验，另存留证 `~/memory/archive/AGENTS-dsh-original-<timestamp>.md`）。DSH 旧 HMR 残留镜像实例已通过重启 DSH host 彻底清除；新 DSH host 与非破坏 OpenCode bundle 下，两份不同原生文件共存 15 秒零改动、零镜像日志。OpenCode 活 `/api/skill` 仍返回 152。
- 最终共享 AGENTS.md 方案：`lib/agents-bridge.js` 非破坏注入——唯一共享文件默认 `~/.config/oc-memoir/AGENTS.md`（`sharedAgentsFile`/`OC_SHARED_AGENTS_FILE` 可改），OC 用 `ctx.session.instructions.entry.put/remove`（key `shared-agents`），DSH 用 `systemPrompt.section`（`oc-memoir:shared-agents`，order 8700 动态 text），HTML 注释剥离不注入，默认模板正文为 0 字。全量 `npm test` 退出码 0，`test/agents.mjs` 10 用例全过，版本号保持 1.11.1 未动。
- DSH `.bak` 与临时文件清理：先打包 90 个配置类 bak/tmp 到 `~/.local/share/oc-memoir-cleanup/dsh-bak-tmp-archive-<timestamp>.tar.gz`（已校验 90 条），再删除 81 个配置 `.bak`（harness + `~/.dsh/profiles`）与 9 个 `desktop-storage.json.tmp.*` 残留，0 失败、harness 内配置 `.bak` 清零；清理 `%TEMP%` 26 个测试/安装临时目录与 1 个临时文件；`oc-memoir-merge-backup-*` 移至 `~/.local/share/oc-memoir-cleanup/` 保留。保留未删：12 个数据库/二进制回滚备份（约 405MB，位于 `storages/**/.backup` 和 `~/.dsh/app.asar.bak`）与 `_audit_tmp`（1.9GB 历史会话审计数据副本）。
