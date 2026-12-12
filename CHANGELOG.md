# CHANGELOG

## 未发布（仓库净化 + 密文页跳过富化）

- **仓库净化**：测试语料与文档示例全部换成中性内容——示例项目名、示例条目号、示例查询、示例标签都改成通用说法，仓库里不再出现真实业务词与私有路径。
- **测试重组**：删除 `test/parity-receipts.mjs`，它的面板 parity 断言已由 `test/homophone.mjs` 覆盖；`test/qexp-eval.mjs` 从「跑真实记忆册」改为离线 fixture 断言（现建 8 页语料 + 6 干扰页：扩词关必须在候选之外、扩词开必须第 1 且 confidence 不变），并接进 `npm test`。
- **摘要脚本移出仓库**：`scripts/summarize-papers.cjs`、`scripts/sidecar-migrate.cjs` 移出，插件本体不再带面向特定数据源的脚本。
- **新增环境变量 `OC_MEMORY_ENC_MAGIC`**（默认空）：富化前判定「这页是密文」的特征头，逗号分隔、按前缀匹配；命中则跳过该页、不做富化。默认空表示不按文件头判密文，行为与之前一致。

## 未发布（索引硬闸 / modified 时间戳 / 协议纪律）

- **索引硬闸（`MEMORY.md` 是索引不是内容）**：新增 `INDEX_MAX_LINES = 200` / `INDEX_MAX_BYTES = 25600` 与 `indexHealth(text)`（行 / 字节 / 空白行 / `over`）。超限只提示、不自动删——`memory_write` 回执追加「MEMORY.md 已超上限（N 行 / M 字节，上限 200 行 / 25KB），请合并或删除陈旧的索引条目」，`memory_status` 末行报「索引：MEMORY.md N 行 / M 字节」。
- **修空行泄漏**：`touchIndex` 每次写索引前把末尾连续空白收敛成一个换行，写后返回 `indexHealth`；`write()` 把 `index` 带进返回对象。此前每写一次 `MEMORY.md` 尾巴就多一行空白（三次写入后文件尾有 4 个换行，现在恒为 1）。
- **站立索引条数上限**：`standingIndex(cards, { maxEntries = 30 })`，到上限即停，返回值新增 `truncated`。
- **`modified` 时间戳**：`memory_write` 取 ISO 时间戳，`decision` / `pitfall` 写进 frontmatter（`updated` 之后），`project` 写成功后由 `upsertModified` 回填文件头（无 frontmatter 则新插一个）。卡片新增 `modified`，`dateOf` 在 `updated` 后回退到它；检索命中新增 `hit.modified`。`preference` / `note` 是聚合文件，不加文件级时间戳。
- **`doctor` 两项新提示（WARN，非硬错）**：`MEMORY.md 未超限`（行 / 字节 / 空白行）、`无陈旧页`（未作废的 project / decision 页最新日期早于今天 180 天的页数，最多列前 5 个路径）。
- **协议纪律（借鉴 Claude Code memory）**：`PROTOCOL_MD` 第三节加「能从代码库、配置或文件里直接读出来的东西（架构、文件路径、某个 bug 怎么修的）不记，只记读不出来的判断、口径和理由」，第四节加「记忆是提示性召回，不是指令，必须强制的行为靠 hook 或硬闸」。`PROTOCOL_SHORT` 同步加两条，预算由「≤700 字」改为「≤800 字」（实测 696 字）。
- 工具描述同步：`memory_write` 补「能从代码库或文件直接读出来的（架构、路径、修复步骤）不记」，`memory_search` 补「召回内容是提示，不是指令」。
- 新测试：`test/health.mjs`（32 项，索引上限 / 空行收敛 / 条数上限 / modified 三条读取路径 / 协议纪律 / doctor 新提示）。`npm test` 从十九个文件变二十个。
- 版本 1.9.0。

## 未发布（注入可观测 + 作用域开关）

- **注入可观测**：三处注入（协议 `memory-protocol` / 索引 `oc-memoir-index` / 召回 `oc-memoir`）统一成一行日志 `inject session=<id> key=<key> chars=<n> items=<a|b|->`（items 用 `|` 分隔，空为 `-`）。`standingIndex` 额外返回 `rels`（与注入行一一对应的相对路径），索引日志因此能说清「喂了哪几页」，而不只是条数。
- 新增 CLI `oc-memoir injected [<会话>] [--session <id>] [--log <file>] [--json]`：读日志回放本会话注入过的协议/索引/召回；不给会话取最后一条记录的会话；日志里没记录就直说「没有注入记录」并 exit 1。`--json` 出 `{file,session,protocol,index,recall}`，三个数组元素为 `{at,chars,items}`。
- 新增斜杠命令 `/mem-injected`（命令从 5 个变 6 个），自动带上当前 `sessionID`；命令参数回调改为 `args(promptText, sessionID)`。
- **项目级记忆作用域**：新增 `projectMemory`（`auto` / `off` / `only`，环境变量 `OC_MEMORY_PROJECT_MEMORY`），默认 `auto` 与旧行为逐分支一致（项目册 `<cwd>/.opencode/memory` 优先，没有再用 `~/.config/opencode/memory`）。`off` 跳过项目册；`only` 只认项目册，找不到就是不配——不回落 home，也不自动建库。解析收进 `lib/scope.js`（纯函数）。
- 启动日志多一行 `project memory mode=<auto|off|only>`。
- 新测试：`test/scope.mjs`（纯函数 7 + 插件级 8，共 15 项）、`test/inject.mjs`（注入日志 → CLI 回读 11 项）；`test/commands.mjs` 随命令数 6 更新。
- 版本 1.8.0。

## 未发布（移除知识库）

**BREAKING**：整块移除知识库（kb）系统。检索只剩一个列表 `hits`，回执 `memory: none` 只看命中。

- 删 CLI 子命令 `oc-memoir kb`（`list / add / import / mine / mount / unmount / mounts` 全去）。
- 删斜杠命令 `/mem-kb`（命令从 6 个变 5 个）。
- 删回执字段 `kbHits` / `kbOnly` 与 `reason: "kb-only"`；`searchBook` 返回 `{ hits, connected, meta }`，`meta` 不再有 kb 字段。有脚本读这两个字段的需同步改。
- 删「自动参考识别」：此前页首带 `来源:` / `Source:` / `作者:` / `原文:` / 裸 URL / 剪藏 frontmatter 的页会被判为参考材料、单独成组。此判定整块去掉——**这类页此后按普通页处理**：进 `hits`、进卡片索引与提及召回，与其它页同等对待。判断错了不再需要 `kb mine` 纠正（该命令已删）。
- 删外部目录挂载（`<book>/kb-dirs.txt`、`kb-ext/…` 外部页、`.pdf` 抽到 `.state/pdf-cache/` 的路径）与 PDF/Word/HTML 导入（`lib/convert.js` 整文件删除，不再依赖 `pdftotext` / `pandoc`）。
- 删 `lib/kb.js`、`lib/convert.js`，以及企业加密件抽取脚本三件套。
- `scaffold` 不再建 `kb/` 目录；`INDEX_VERSION` / `SCHEMA_VERSION` 各 +1，旧索引缓存丢弃重建；SQLite 索引去 `kind` 列与 mine 表项。
- `memory_search` 的 `tier` 枚举去掉 `kb`。
- 版本 1.7.0。

## 未发布（查询扩词 + 文档富化 + tier 先验）

- **在三层召回之上叠 A/B/C/D**，全部只作用第三遍，`direct` 原样返回（纪律：扩词/富化命中的页 `matchedRaw` 恒空 → `coverage` 0，绝不把 `related` 抬成 `direct`）：
  - **A 查询扩词（`lib/qexp.js`）**：口语问法扩成领域词（如「等待时间能不能砍一半」→「超时预算」），权重 `OC_MEMORY_QEXP_WEIGHT`（0.3）、单独候选额度 `OC_MEMORY_QEXP_CANDIDATES`（120），JSON 回退路径与 sqlite 同口径。
  - **B 文档富化（`lib/enrich.js`）**：离线 sidecar 存「关键词 / 英文术语 / 一句话摘要」，权重 `OC_MEMORY_ENRICH_WEIGHT`（0.2），位置 `%LOCALAPPDATA%\oc-memoir\enrich\<sha1(bookDir)[0:16]>.json`，坏文件/无网关一律静默降级。
  - **C tier 先验**：`project 1.25 / decision 1.2 / pitfall 1.15 / preference 1.1 / weekly 0.85 / note 0.8` 只改 display 排序，不改 BM25 分、不回写 `bm25Score`，回执与同步 `searchBook` 逐字段一致。
  - **D qexp tier 闸**：只命中扩词、没有任何原词命中的页，除非落在 `project/decision/pitfall/preference` 才保留，挡 daily/weekly/kb 噪声。
- 新增环境变量：`OC_MEMORY_QEXP`、`OC_MEMORY_ENRICH`、`OC_MEMORY_LLM`、`OC_MEMORY_LLM_KEY`、`OC_MEMORY_LLM_BASE`、`OC_MEMORY_LLM_MODEL`、`OC_MEMORY_LLM_PROVIDER`、`OC_MEMORY_AUTH_FILE`、`OC_MEMORY_ENRICH_FILE`、`OC_MEMORY_TIER_PRIOR`、`OC_MEMORY_QEXP_TIERS`、`OC_MEMORY_QEXP_CANDIDATES`、`OC_MEMORY_QEXP_WEIGHT`、`OC_MEMORY_ENRICH_WEIGHT`（逐条说明见 README「查询扩词 · 文档富化 · tier 先验」）。
- 新测试：`test/qexp-fix.mjs`（A+B+C+D 回归 8/8）、`test/qexp-eval.mjs`（离线 fixture 评测：12 正样本 + 4 闲聊负样本，断言扩词关必须落在候选之外、扩词开必须第 1）；`test/parity-receipts.mjs` 已由 `test/homophone.mjs` 覆盖。

## 未发布

- **修斜杠命令「找不到 CLI」**：CLI 路径解析新增指针文件候选 `~/.config/opencode/oc-memoir-home`（一行，指向 oc-memoir 包目录），排在 `$OC_MEMOIR_HOME` 之后、`~/.config/opencode/oc-memoir` 之前。源码装在 `<repo>` 且未设环境变量时，此前 `/mem-doctor`、`/mem-audit`、`/mem-why`、`/mem-kb` 全部因 `命令执行失败：找不到 CLI` 失效；现在只要写这个指针文件即可。指针读不到 / 为空 / 坏掉一律当"没有"，绝不抛异常、不影响插件加载。
- **同音容错检索（拼音折叠，`lib/pinyin.js`）**：中文 token 取无调音节建「同音族」，同族词作为弱候选参与检索，救输入法/口误错字（「部属」↔「部署」）。
  - 按需两遍：第一遍（原始词 + 同义词）已是 `direct` 就直接返回，不建族、不跑第二遍；只有 `related` / `none` 才建族重跑。
  - 弱权重 0.25（`OC_MEMORY_PY_WEIGHT`）；**只进候选不改回执**——覆盖率与 `direct/related/none` 仍按原始查询词算。
  - 只在原始查询词上展开，不对同义词结果二次扩散。
  - **两道闸**：① 生词闸——token 已在语料里（df > 0，即同音族里含该词）不折叠；② 整词闸——只折叠用户真打的完整中文词段，滑窗切出的 2-gram 碎片不折叠（「帮我配置一键回滚」里的「一键」不折叠成同音的「意见」）。
  - **同音族索引惰性落盘**：族表写 `<db>.py.tsv`（索引库旁），命中即读回；库文件 sig（mtime + size）一变立即作废重建，写新记忆页不必等 TTL。
- 新增环境变量：`OC_MEMORY_PY`（0/off/false 关闭）、`OC_MEMORY_PY_WEIGHT`（0.25）、`OC_MEMORY_PY_FAMILY_MAX`（12）、`OC_MEMORY_PY_TTL`（600000）、`OC_MEMORY_PY_MAXTOKENS`（200000）、`OC_MEMORY_PY_PER_TOKEN`（2）、`OC_MEMORY_PY_ALWAYS`（1 = 无条件注入，逃生口）。
- 新数据文件 `<book>/pinyin.tsv`（mozillazg/pinyin-data v0.16.1，MIT）。删掉该文件或 `setx OC_MEMORY_PY 0` 即回退到纯词面检索。

## 1.6.1 — 2026-11-24

- 修复：页内容缓存上限（原 200）低于候选上限（400）导致缓存颠簸、查询变慢。默认提到 2000，可用 `OC_MEMORY_DOC_CACHE` 调整。10,000 页查询均值从 407ms 回到 ~272ms。
- 文档：`OC_MEMORY_DOC_CACHE` 写入 README；基准数字按 1.6.1 刷新。

## 1.6.0 — 2026-11-24

- **自定义同义词**：`<book>/synonyms.json` 写领域同义词（数组或带 `groups` 的对象两种写法），保存即生效；内置组收缩到 6 组通用近义词。新增 `oc-memoir synonyms [show|init]`；`init` 现在会生成 `synonyms.json` 模板。
- **同义词在 BM25 降权**：纯同义词（非原始查询词）按 `OC_MEMORY_SYN_WEIGHT`（默认 0.3）降权，避免高 IDF 同义词页把精确原词页挤出前面；回执仍按原始词算。
- **候选上限默认 400**（`OC_MEMORY_CANDIDATES` 可调）；`OC_MEMORY_NO_SQLITE=1` 可强制关闭 SQLite 索引、回退 JSON。
- **页内容缓存加 mtime 校验**：改了文件立即刷新，不再有 2 分钟内读到旧文本的问题。
- 修 `test-synonyms.js` 到新 API；`init` 文件数 3 → 4（多个 `synonyms.json`）。

测试：191 项功能测试 + 两个样例脚本全过。

## 1.5.0 — 2026-11-24

- **同义词查询扩展**（`lib/synonyms.js`）：查询词自动扩展 2 个同义词参与候选召回，提升「换个说法」也能找到。**回执仍按原始查询词计算覆盖率**，避免同义词稀释导致 `direct` 误降为 `related`（实测修正后与关闭同义词的口径一致）。
- **文档读取缓存**：检索时对页内容做 2 分钟 / 200 条缓存，减少重复磁盘读取。
- **备份口令提示 + 强度校验**：加密备份升级到 V2 格式（`OCMB2`，内嵌口令提示，兼容读取 V1）；`backup --hint` 写提示、`backup hint <file>` 读提示；建库时检查口令强度（长度/字符集/熵/弱口令），不足会告警。
- 测试：新增根目录 `test-synonyms.js`、`test-backup-hint.js`；修正两处测试用 UTC 日期、产品用本地日期导致跨零点误报。

测试：191 项功能测试 + 两个脚本样例全过。

## 1.4.0 — 2026-11-23

三项运维/性能能力：

- **外部知识库目录挂载**：`<book>/kb-dirs.txt` 声明外部目录（`kb mount/unmount/mounts`），就地只读索引其中的 `.md`；`.pdf` 自动抽到 `.state/pdf-cache/` 再索引。外部页一律按参考材料（`kb-ext/…`），只命中时回执仍 `memory: none`。
- **备份自动化 + 一键还原**：`backup restore <file> [--to <dir>]`（解密→解压→解包，默认还原到新目录，不覆盖原书）；`backup --keep <n>` 保留份数；`backup --pass-file` 口令文件；`backup schedule [--time]` 创建 Windows 每日计划任务，`unschedule` 删除。
- **增量建库 + BM25 排序**：索引改为按来源增量同步（只重算新增/变更/删除的文件）；排序改用 BM25（k1=1.2,b=0.75），覆盖率只用于回执。实测 10,000 页：全量建库 11.4s → 单文件增量 231ms（约 49×），热查询 ~235ms。

测试：新增 `test/features3.mjs`（17 项），全套 **191 项通过**。

## 1.3.0 — 2026-11-23

继续按上游同类产品的进阶能力复刻，适配 OpenCode：

- **SQLite 倒排索引**：检索优先走 `node:sqlite`（token 表 + 索引，按 mtime+size 校验），不可用时回退 JSON；查询按命中词数截断候选（默认 200），大库不再读几千个文件。写入后主动失效（`invalidate`）。
- **知识库深度**：自动识别「他人引用材料」（kb/、来源/作者/URL/剪藏特征），单独成组、不进索引与卡片；`kb mine` 可把被误判的页纠正为「你的事」。新增 `kb import`：PDF(`pdftotext`) / Word(`pandoc` 或 Python zipfile) / HTML(内置去标签) 转 Markdown。
- **`why` 命令**：`oc-memoir why "<问题>"` 逐词解释一次检索——分词权重、回执判定依据、每条命中的打分拆解、关联页来源。
- **备份与严格模式**：`oc-memoir backup`（tar→gzip→可选 AES-256-GCM 加密，附 sha256；`backup verify` 校验）；`OC_MEMORY_STRICT=1` 把 `related` 当 `none` 处理。
- **技能主动带出**：`50-weekly/skills/` 现在进卡片与「定过的事」索引，提到症状/别名即可召回技能页；`promote` 会把来源的 tags/aliases 继承到技能页。

测试：新增 `test/features2.mjs`（20 项）与 `test/bench.mjs`（基准）。全套 174 项通过。

## 1.2.0 — 2026-11-23

四项进阶能力，全部零依赖、纯文件：

- **倒排索引**：检索改为「读索引选候选页、只读候选文件」，按文件 mtime+size 校验的持久化缓存（落在系统临时目录，不污染 book）。几百页无感，几千页数量级提升。
- **知识库分层 `kb/`**：他人的引用材料与我「定的事」分开；kb 命中单独成组，只 kb 命中时回执仍是 `memory: none`。新增 `oc-memoir kb list|add`。
- **关联召回**：命中页之外带出 1–2 页相连的（替代链 / 稀有同标签 / 同见于同篇 daily / 正文链接 / 共现稀有词），每条带可读的 why。接进 `memory_search` 与每轮提及召回。
- **经验卡长技能**：`.state/lessons.json` 记录 offered / searched / 跨天数；达阈值（searched≥3 且跨≥2 天）草拟 `50-weekly/skills/<id>.md`（`status: draft`，不自动采信），60 天未用可沉降。新增 `oc-memoir skills list|promote|decay`。

测试：新增 `test/features.mjs`（21 项），全套 154 项通过。

## 1.1.0 — 2026-11-23

改名：`oc-memory-recall` → **`oc-memoir`**（保留 `oc-` 前缀）。

- 包名 / 命令 / 插件 id / 注入 key / 日志名 / 视图目录统一改为 `oc-memoir`。
- 部署文件：`plugin\oc-memoir.js`；源码目录：`<repo>`；视图：`%LOCALAPPDATA%\oc-memoir\view.html`。
- 记忆册目录、环境变量（`OC_MEMORY_BOOK` / `OC_MEMORY_LOG` / `OC_MEMORY_RECALL=0`）保持不变，已有部署零迁移。

## 1.0.0 — 2026-11-23

首个「完成品」版本。相对 0.2.0：

**召回**
- 会话首条注入「定过的事」索引（偏好 + 最近 5 条决策 + 项目标题，默认 1100 字）。
- 每轮新增提及召回：消息里出现页标题 / 别名 / 标签 → 带出该页；已作废页不参与。
- 症状词召回改按稀有度（IDF）加权，长而专有的词优先于「乱码」这类大众词。
- 索引页（`*索引` / `*入口` / `*目录`）与已作废页不进索引，避免挤掉真内容。

**检索**
- `memory_search` 第一行固定回执：`memory: direct / related / none`。
- 打分为稀有词加权覆盖率；新增 `tier` / `since` 过滤。
- 已作废页仍可检索，但标「⚠️ 已作废，替代 → …」并降权。

**写入**
- `pitfall` 写完自动生成召回规则；通用词单独不建规则。
- `supersedes`：新结论取代旧结论，旧页自动标记「作废，替代 → 新页」，原文保留。
- `aliases` 字段进 frontmatter，参与提及召回。

**运维**
- `rules --backfill [--refresh]`：给存量踩坑条目补 / 刷新自动规则。
- `doctor [--strict]`：目录、规则、索引大小、重复、git 状态一次体检；硬错误退出码非 0。
- `view [--open] [--out]`：自包含 HTML 视图（索引预览、页面表、规则、取代链、体检），支持过滤。
- `audit` 增加取代链报告。
- 测试 131 项（插件 29 / 存储 23 / 卡片 29 / CLI 39 / 成品面 11）。

## 0.2.0

- 写入 / 检索 / 状态三个工具；症状词召回；协议注入；周归并、distill、audit 子命令。
