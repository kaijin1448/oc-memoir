# oc-memoir

给 **OpenCode 2.x** 用的完整本地记忆系统：一个纯 Markdown 记忆册 + 三个写入/检索工具 + 两层召回 + 关联召回 + 经验卡长技能。

零依赖、纯文件、可 git、可 grep。装到新机器上跑一次 `init`，之后它自己积累。

```
                    ┌────────────────────────────────────────┐
  你说话 ──────────▶│ 插件                                    │
                    │  ① 每会话首次：注入记忆协议             │──▶ <context>
                    │  ② 每会话首次：注入「定过的事」索引      │──▶ <context>
                    │  ③ 每轮发言：症状词 → 踩坑条目           │──▶ <context>
                    │  ④ 每轮发言：提到页名/别名 → 该页 + 关联页│──▶ <context>
                    │  ⑤ memory_write/search/status           │──▶ 模型主动调用
                    └───────────────────┬────────────────────┘
                                        │
                             ┌──────────▼───────────┐
                             │  memory book          │  纯 Markdown，你的目录
                             │  10-profile/  偏好     │
                             │  20-projects/ 项目     │
                             │  30-decisions/ 决策    │
                             │  40-daily/    情景     │
                             │  50-weekly/   巩固     │
                             │  50-weekly/skills/ 技能│
                             │  ref/  带编号的踩坑     │
                             │  .state/ 运行时计数     │
                             └──────────────────────┘
```

- **版本**：1.9.0
- **依赖**：无硬依赖。插件运行于 Node ≥ 20；SQLite 倒排索引用内置 `node:sqlite`（不可用时自动回退 JSON）；`distill` 需 `node:sqlite`
- **许可**：MIT，全文见仓库根目录 `LICENSE`

---

## 目录

- [新机三步](#新机三步)
- [三个工具](#三个工具)
- [两层召回 + 关联召回](#两层召回--关联召回)
- [回执语义](#回执语义)
- [同义词](#同义词synonymsjson)
- [经验卡与技能](#经验卡与技能)
- [取代链：改主意](#取代链改主意)
- [分档表](#分档表)
- [安装](#安装)
- [配置](#配置)
- [召回规则](#召回规则)
- [命令全表](#命令全表)
- [源码目录](#源码目录)
- [备份与严格模式](#备份与严格模式)
- [停用](#停用)
- [验证](#验证)
- [日志与排查](#日志与排查)
- [已知限制](#已知限制)
- [后续（可选，未实现）](#后续可选未实现)
- [许可](#许可)

---

## 新机三步

```bash
# 1. 装插件（见「安装」）
git clone https://github.com/kaijin1448/oc-memoir.git
cd oc-memoir && node ./bin/install.mjs   # 复制到 plugins/，顺带建记忆册

# 2. 生成记忆册（上一步已建就跳过）
npx oc-memoir init              # 默认 ~/memory（用户主目录下的 memory）
npx oc-memoir init --project    # 或当前仓库的 .opencode/memory

# 3. 重启 OpenCode，正常干活
```

`init` 会建出：`MEMORY.md`（索引）、`MEMORY-PROTOCOL.md`（写入规则）、`recall-rules.json`（召回规则，初始为空）、`synonyms.json`（自定义同义词模板，初始为空），以及各分档目录。**幂等**：已存在的文件不覆盖（要覆盖加 `--force`）。

`init` 建出后建议顺手看一眼 `synonyms.json`——项目里的**领域同义词**（如「功耗墙 = 功耗上限」）写进去，检索换个说法也能找到；项目专有叫法仍优先写进页面的 `aliases`。

---

## 三个工具

模型通过这三个工具读写记忆，工具描述本身承担部分协议作用——即使没读 `MEMORY-PROTOCOL.md`，也知道该写什么。

| 工具 | 作用 | 关键约束 |
|---|---|---|
| `memory_write` | 写一条记忆 | tier 五选一；`decision` 必须带理由（正文 ≥20 字）；遥测数据直接拒收；标题相似度 ≥0.9 判重复；`pitfall` 写完自动生成召回规则；`supersedes` 可作废旧结论 |
| `memory_search` | 词面检索 | 返回 `文件:行号 + 该行片段`；片段是**整句口径、上限 200 字符**（跨 PDF/OCR 硬换行已拼回，双栏 PDF 按命中所在栏取材），`行号` 恒指命中起始行；第一行是回执 `direct/related/none`；可按 `tier` / `since` 过滤，`as_of` 按某天时点回看结论；命中页外附「关联页」；已作废页标出来并降权（用 `as_of` 时按那时是否已失效决定扣不扣）；`OC_MEMORY_STRICT=1` 时 related 按 none 处理 |
| `memory_status` | 看现状 | 各档条目数 + 今天有没有记 + 索引里的最近 5 条 |

> 想看一次检索「为什么这么判」，用 CLI：`oc-memoir why "<问题>"`——逐词权重、回执依据、每条命中的打分拆解、关联页来源。

### memory_write 入参

```jsonc
{
  "tier": "pitfall",                 // preference | project | decision | note | pitfall
  "text": "- 现象：…\n- 正确做法：…",  // 结论正文；decision 需含理由
  "title": "WPS COM 复制页会带纵向合并", // 短标题（≤20 字），用于文件名/索引/召回
  "tags": ["wps", "com"],            // 可选；pitfall 的 tags 直接变成召回特征词
  "aliases": ["表格串行"],            // 可选；用户平时怎么称呼它，提到即召回
  "supersedes": "ENV-26010101"       // 可选；本条取代哪条旧记录
}
```

### memory_search 入参

```jsonc
{
  "query": "缓存 超时 重试",  // 必填
  "limit": 5,                 // 可选，默认 5
  "tier": "pitfall",          // 可选：preference|project|decision|note|weekly|pitfall
  "since": "2026-11-01",      // 可选：只看这天之后的页
  "as_of": "2026-11-20"       // 可选：按这天的时点检索——那时还没失效的作废页不扣分
}
```

`as_of` 的判定只用 `invalidated_at`：`invalidated_at > as_of`（或没有该字段）视为当时有效，正常打分、不加作废惩罚；`<= as_of` 视为当时已失效，仍返回但标 ⚠️ 并扣 2 分，排序按扣分后的 score。不传 `as_of` 时与旧行为完全一致。

输出结构：

```
memory: direct · 命中 N 条（最优覆盖 …%；可以引用，引用时带路径）
1. [tier] 文件:行号　标题　命中：词1/词2　⚠️ 已作废…
   该行内容
...
关联页（与上面命中相连，供顺着查，不是命中本身）：
- [tier] 标题（路径）—— 同标签 #项目/demo；同见于 40-daily/…
```

---

## 两层召回 + 关联召回

1. **会话开始**：把「定过的事」压成一份紧凑索引（偏好 → 最近 5 条决策 → 项目标题），每会话注入一次（默认 ≤1100 字）。只给标题和路径，数字仍要 `memory_search` 取原文。
2. **每轮发言**：
   - 症状词命中 `recall-rules.json` → 带出踩坑条目；
   - 消息里点到了某页的标题 / 别名 / 标签 → 带出那一页（项目、决策、偏好都算）；
   - 命中页之外再带出 1 页**关联页**，并写明为什么相连。

**关联召回**（`memory_search` 与每轮召回都有）：在命中页之外附最多 2 页「相连的页」，每条带一个可读的 why。连接来源：

- **替代链**——旧页被新页取代，或反之；
- **稀有同标签**——共享一个只出现在少数页的标签（避免「项目」这种大众标签连成一片）；
- **同见于**——同一篇 `40-daily` / `50-weekly` 里被一起引用；
- **正文链接**——`[..](x.md)` 或 `[[x]]`；
- **共现稀有词**——与命中页共享若干「只在少数页出现」的词。

关联页只供顺着查，**不算命中本身，也不进回执置信度**。

写 `project` / `decision` 时顺手给 `aliases`，写 `pitfall` 时给 `tags`——召回命中率就靠它们。

---

## 回执语义

`memory_search` 第一行固定是回执，模型必须据此决定能不能引用：

| 回执 | 含义 | 模型该怎么做 |
|---|---|---|
| `memory: direct` | 确实有相关记录 | 可以引用，引用时带路径 |
| `memory: related` | 只对上部分词，只是相近内容 | 若没直接回答，就说记忆里没有，别拿相近内容冒充 |
| `memory: none` | 记忆里没有 | 不要猜，直接说记忆里没有 |
| `memory: none`（严格模式） | 只找到相近内容，`OC_MEMORY_STRICT=1` 降级 | 不当作答案；下面列出的仅供你判断 |

---

## 同义词（synonyms.json）

通用近义词的兜底，让「换个说法」也能找到候选页：

```jsonc
// <book>/synonyms.json —— 数组写法
[
  ["功耗墙", "功耗上限", "power limit"],
  ["掉帧", "卡顿", "帧数低"]
]
```

也可以写成对象：`{ "enabled": true, "builtin": true, "maxPerToken": 2, "groups": [[...]] }`。保存即生效（按 mtime 重载）。

- 只用于**把候选页找回来**；`memory_search` 的回执覆盖率仍按原始查询词算，不会被同义词稀释。
- BM25 里纯同义词降权（`OC_MEMORY_SYN_WEIGHT`，默认 0.3），不会挤掉精确原词页。
- 命令行：`oc-memoir synonyms`（看当前组）/ `oc-memoir synonyms init`（生成模板）。
- 项目专有叫法（如「demo」「QX-Z01」）优先写进页面的 `aliases`，不要堆进这里。

## 同音容错（拼音折叠）

输入法 / 口误造成的同音错字（「部属」↔「部署」、「辉度」↔「灰度发布」）靠拼音折叠兜一层：中文 token 取无调音节，音节相同的字归成一个「同音族」，同族词作为**弱候选**进第二遍检索。

- **按需触发两遍**：第一遍只带原始词 + 同义词；回执已经是 `direct` 就直接返回，不建同音族、不跑第二遍（绝大多数查询零额外开销）。只有 `related` / `none` 才建族重跑。
- **弱权重 0.25**：同音扩展词按 `OC_MEMORY_PY_WEIGHT`（默认 0.25）参与 BM25，只用来把候选页捞回来。
- **不改回执**：覆盖率与 `direct/related/none` 仍按原始查询词算，同音词不会把 `related` 抬成 `direct`。
- 只对原始查询词展开，不会对同义词扩展结果二次扩散。
- **生词闸**：token 已经出现在语料里（df > 0）就**不折叠**——语料里真有的词，字面命中比同音更硬，折叠只会把无关页拖进来。
- **整词闸**：只折叠**用户真打出来的完整中文词段**；滑窗切出的 2-gram 碎片不折叠（例：「帮我配置一键回滚」碎成「我一」「置一」「键回」，这些碎片语料里没有（过得了生词闸），但「一键」同音的「意见」在语料里 df=3 且语义无关）。直接调 `expandHomophones()` 不传 `query` 时只过生词闸。
- **同音族索引惰性落盘**：建好的族表写在索引库旁 `<db>.py.tsv`（索引库在 `<tmp>/oc-memoir-idx/<hash>.db`，族表就是同目录 `<hash>.py.tsv`，同样不写进 book 文件夹），首行 `#{...}` 记库文件 sig（mtime + size）、token / 族 / 丢弃数，下面每行「音节`<TAB>`token…」。下次查询只要 sig 对得上就直接读回，免一次全量重扫。**库文件一变（写了新记忆页）sig 不匹配，族表立刻作废并自动重建**，不会出现「新写的页要等 TTL 过期才可能被同音命中」。

| 环境变量 | 默认 | 作用 |
| --- | --- | --- |
| `OC_MEMORY_PY` | 开 | `0` / `off` / `false` 整体关闭（关掉后行为与加同音前逐字一致） |
| `OC_MEMORY_PY_WEIGHT` | `0.25` | 同音弱候选的 BM25 权重 |
| `OC_MEMORY_PY_FAMILY_MAX` | `12` | 单个同音族 token 数上限，超过整族丢弃 |
| `OC_MEMORY_PY_TTL` | `600000` | 同音索引缓存毫秒 |
| `OC_MEMORY_PY_MAXTOKENS` | `200000` | 建族扫描的 token 上限，超限本次放弃建族 |
| `OC_MEMORY_PY_PER_TOKEN` | `2` | 单个查询词最多扩展几个同音词 |
| `OC_MEMORY_PY_ALWAYS` | 关 | `1` 时无条件注入同音候选（不看第一遍是否 direct），排障用逃生口 |

数据文件：`<book>/pinyin.tsv`（UTF-8 无 BOM、LF，每行「无调音节`<TAB>`字符…」），来源 [mozillazg/pinyin-data](https://github.com/mozillazg/pinyin-data) v0.16.1，MIT。

回退：`setx OC_MEMORY_PY 0`（需重启宿主），或直接删掉 `pinyin.tsv`——文件不存在时同音族为空，退化为纯词面检索。

## 查询扩词 · 文档富化 · tier 先验

同音容错之上再叠三层，都只影响**第三遍召回**，`direct` 查询一律原样返回：A 查询扩词（`lib/qexp.js`，把口语问法扩成领域词）、B 文档富化（`lib/enrich.js`，离线 sidecar 存关键词/英文术语/一句话摘要）、C tier 先验（只改 display 顺序，不改 BM25、不回写回执）。扩词命中的页 `matchedRaw` 恒为空 → `coverage` 0 → **不可能把 `related` 抬成 `direct`**。

| 环境变量 | 默认 | 作用 |
| --- | --- | --- |
| `OC_MEMORY_QEXP` | 开 | `0` / `off` / `false` / `no` 关闭查询扩词；关断时 `meta.expanded` 不出现 `qexp` 字段 |
| `OC_MEMORY_ENRICH` | 开 | `0` / `off` 关闭文档富化；关断时不读 `enrich` sidecar |
| `OC_MEMORY_ENC_MAGIC` | 空 | 富化时判定「这页是密文」的特征头，逗号分隔、按前缀匹配；默认空表示不按文件头判密文。透明加密环境按本机加密软件的文件头填（如该软件给密文加的固定开头），命中则跳过该页、不做富化 |
| `OC_MEMORY_LLM` | 开 | `0` / `off` / `false` 停止任何生成（扩词/富化退化成纯本地逻辑） |
| `OC_MEMORY_LLM_KEY` | 空 | LLM API key；不设则从 `auth.json` 的 `example-provider` 供应商取 |
| `OC_MEMORY_LLM_BASE` | `http://127.0.0.1:3001/v1` | 网关地址（OpenAI 兼容，本机或自建） |
| `OC_MEMORY_LLM_MODEL` | `example-model` | 模型名 |
| `OC_MEMORY_LLM_PROVIDER` | `example-provider` | 从 `auth.json` 取 key 时用的供应商键名 |
| `OC_MEMORY_AUTH_FILE` | 空（自动探测） | 显式指定 `auth.json` 路径；不设则依次找 `~/.config/opencode/auth.json`、`~/.local/share/opencode/auth.json` |
| `OC_MEMORY_ENRICH_FILE` | 空（自动） | 富化 sidecar 路径；不设则为 `%LOCALAPPDATA%\oc-memoir\enrich\<sha1(bookDir)[0:16]>.json` |
| `OC_MEMORY_TIER_PRIOR` | 开 | `0` / `off` 关闭 tier 先验（project 1.25 / decision 1.2 / pitfall 1.15 / preference 1.1 / weekly 0.85 / note 0.8，仅排 display 顺序） |
| `OC_MEMORY_QEXP_TIERS` | `project,decision,pitfall,preference` | tier 闸：只保留这些 tier 的「纯扩词命中」页；`off` / `none` / `all` 关闭闸 |
| `OC_MEMORY_QEXP_CANDIDATES` | `120` | 扩词命中单独留的候选额度（防止被 `OC_MEMORY_CANDIDATES` 截断切掉） |
| `OC_MEMORY_QEXP_WEIGHT` | `0.3` | 扩词词的 BM25 权重（补面，不顶原词页） |
| `OC_MEMORY_ENRICH_WEIGHT` | `0.2` | 富化命中的 BM25 权重（最轻，只负责把侧写索引命中的页捞回来） |

回退：`setx OC_MEMORY_QEXP 0` + `setx OC_MEMORY_ENRICH 0`——两者都关时行为与加这层之前逐字一致。

---

## 经验卡与技能

同一条教训被反复用到，才值得从「一条坑」升级成「一张技能页」。

- 计数落在 `<book>/.state/lessons.json`（隐藏目录，不进索引、不进 git 正文）；
- `offered` = 症状召回注入次数，`searched` = 在 `memory_search` 被翻到的次数，`days` = 出现在多少不同日期；
- **升级条件（默认）**：`searched ≥ 3` 且跨 `≥ 2` 天 → 草拟 `50-weekly/skills/<id>.md`，标 `status: draft`，**等人确认，不自动当结论**；
- **沉降**：升级后超过 60 天没再用 → 体检列出，可清理。

技能页会**进入会话索引与提及召回**：消息里提到它的标题 / 别名 / 症状标签，就能把这张「套路」带出来；`promote` 会把来源条目的 tags/aliases 继承过去。

```bash
oc-memoir skills list                  # 技能页 + 待升级教训 + 可沉降项
oc-memoir skills promote [选项]        # 达到阈值的升级（默认 dry-run）
oc-memoir skills promote <id> --apply  # 指定某条并落盘
oc-memoir skills decay --older-than 60 # 沉降
```

`skills promote` 选项：`--apply`（真写）、`--min <n>`（默认 3）、`--days <n>`（默认 2）。

---

## 取代链：改主意

新结论取代旧结论时，不要删旧页，用 `supersedes`：

```jsonc
memory_write({ tier: "decision", title: "改用方案 B", text: "理由：…", supersedes: "20261123-01-用方案-A" })
```

插件会在旧页顶部写 `> ⚠️ 2026-11-23 作废，替代 → 30-decisions/….md`（人眼用），同时在旧页 frontmatter 写结构化有效期：

```yaml
status: superseded
valid_from: 2026-11-03        # 旧页原 updated，没有就用文件 mtime
invalidated_at: 2026-11-23    # 新页写入当日
superseded_by: 30-decisions/20261123-01-改用方案-B.md
```

然后：

- 旧页**退出**会话索引与提及召回；
- `memory_search` 仍能查到旧页，但标「⚠️ 已作废，替代 → …」并降权；
- 带 `as_of: "2026-11-20"` 检索时，旧页当时还没失效，**不扣作废分**、标 ✓，能查到「那天我们定的是什么」；
- 新旧链路在 `audit`、`view` 与**关联召回**里都列得出来。

手写标记也行：在旧文件顶部加 `> ⚠️ YYYY-MM-DD 作废，替代 → …`。但这种页没有 `invalidated_at`，按「一直有效」降级处理——任何 `as_of` 都不会扣它的分；要能按日期回看，就让它走 `supersedes` 写入（或手工补 `invalidated_at`）。

---

## 分档表

| tier | 落点 | 什么时候写 | 保留 |
|---|---|---|---|
| `preference` | `10-profile/` | 用户的稳定偏好/禁忌 | 长期 |
| `project` | `20-projects/<名>.md` | 项目目标、关键数字、当前状态 | 长期 |
| `decision` | `30-decisions/YYYYMMDD-NN-<标题>.md` | 有取舍、有备选、需留理由链 | 长期（作废不删） |
| `note` | `40-daily/YYYY-MM-DD.md` | 每完成一件有产出的任务一行 | 90 天后归档 |
| `pitfall` | `ref/<ID>.md` | 踩坑并解决（环境/工具类） | 长期 |

写入门只拦三类：**遥测快照**（mtime/哈希/PID/通过率/耗时）、**结构缺失**（decision 没理由、正文为空）、**高度重复**（标题相似 ≥0.9）。不拦文风。

### modified 时间戳与索引硬闸

- 每次 `memory_write` 都取一个 ISO 时间戳：`decision` / `pitfall` 直接写进新页 frontmatter 的 `updated` 之后；`project` 是聚合页，写成功后回填文件头（没有 frontmatter 就在文件头插一个）。卡片与检索命中都带 `modified`，日期取值在 `updated` 之后回退到它。
- `MEMORY.md` 是索引不是内容：上限 **200 行 / 25KB**（`INDEX_MAX_LINES` / `INDEX_MAX_BYTES`）。超限只提示、不自动删：`memory_write` 回执追加「MEMORY.md 已超上限…请合并或删除陈旧的索引条目」，`memory_status` 末行报「索引：MEMORY.md N 行 / M 字节」，`doctor` 出 WARN。每次写索引还会把末尾连续空行收敛成一个，不再越写越长。
- 会话开头注入的「定过的事」索引最多 30 行（`standingIndex` 的 `maxEntries`），到上限即停并返回 `truncated: true`，其余条目照样能 `memory_search`。
- `doctor` 另有两项 WARN（不算硬错）：`MEMORY.md 未超限`（报行 / 字节 / 空白行）、`无陈旧页`（未作废的 project / decision 页最新日期早于今天 180 天的页数，最多列前 5 个路径）。

---

## 安装

OpenCode 2.x 会自动扫描 `~/.config/opencode/plugins/`（全局）与 `<项目>/.opencode/plugins/`（本项目）目录，**放文件即生效，不用改配置**。

本包没有发布到 npm registry（只在 GitHub），所以要 clone 下来本地安装。

### 方式 A：clone 后本地安装（推荐）

```bash
git clone https://github.com/kaijin1448/oc-memoir.git
cd oc-memoir
node ./bin/install.mjs
```

安装器做什么：

- 把 `dist/oc-memoir.js` 复制到 `<configDir>/plugins/oc-memoir.js`（`configDir` 取 `$OPENCODE_CONFIG_DIR`，默认 `~/.config/opencode`）；目标目录不存在直接报错退出，不自作主张造目录树；
- 旧文件先备份成 `oc-memoir.js.bak-<时间戳>`，再用 `tmp + rename` 原子替换（失败不留半截文件）；
- 复制后 `import` 一次新文件，断言 `default` 是对象且 `default.setup`、`default.apply` 是函数，不通过就回滚到备份、退出码 1；
- 源码（`index.js` / `lib/*.js`）比 `dist` 新时打一行 WARN，只提醒、不自动构建、不阻塞；
- 记忆册不存在时调 `lib/init.js` 的 `initBook` 建骨架；已有 `MEMORY.md` 就完全不动（幂等，重复执行只重新复制 + 再备份，绝不删用户文件）。

参数：

```bash
node ./bin/install.mjs --dry-run          # 只打印计划，不写任何文件
node ./bin/install.mjs --no-init          # 只装插件，不碰记忆册
node ./bin/install.mjs --book <dir>       # 记忆册位置，默认 用户主目录下的 memory（即 ~/memory）
```

等价写法：`npm run install:plugin`（脚本名不用 `install`，避免和 npm 生命周期钩子撞名）。

仓库里带构建好的 `dist/oc-memoir.js`；自己改过源码就先 `bun run build:plugin` 再装。

装完**重启 OpenCode** 生效。卸载：删掉 `<configDir>/plugins/oc-memoir.js` 即可，记忆册是独立目录，不受影响。

### 方式 B：手动安装（单文件）

```bash
bun build index.js --target=node --format=esm --outfile=dist/oc-memoir.js
mkdir -p ~/.config/opencode/plugins
cp dist/oc-memoir.js ~/.config/opencode/plugins/
```

> 别把同一份插件同时放进全局和项目两处 `plugins/`——插件 id 相同会加载两次，第二个报错。只留一处。

### 方式 C：本地目录

```jsonc
// opencode.jsonc
{ "plugins": ["./oc-memoir"] }
```

### 方式 D：npm / git

```jsonc
{
  "plugins": [
    { "package": "oc-memoir", "options": { "bookDir": "~/memory" } }
  ]
}
```

> 2.x 的键是 **`plugins`（复数）**，写成 `plugin` 不生效。改完重启桌面版。

> 首次加载若找不到记忆册，插件会自动在共享目录 `~/.agents/memory`（OpenCode 配置目录的上一层）建一份骨架（也可先手动 `oc-memoir init`）。不想要这个行为：配置 `autoInit: false` 或设 `OC_MEMORY_AUTO_INIT=0`。

---

## 配置

优先级：`options` > 环境变量 > 约定路径。共享用户册默认为 `~/.agents/memory`（OpenCode 配置目录上一层的 `memory`），OpenCode 与 DSH 解析结果一致。

| 项 | 默认 | 说明 |
|---|---|---|
| `bookDir` | `.opencode/memory` → `~/.agents/memory` | 记忆册根目录（显式指定时优先） |
| `projectMemory` | `auto` | 作用域：`auto` 项目册优先、没有再用共享册；`off` 只用共享册（跳过项目册，确保两个 Harness 始终共用一本）；`only` 只认项目册，找不到就是不配（不回落、不自动建库）；`OC_MEMORY_PROJECT_MEMORY` 同名覆盖 |
| `autoInit` | `true` | 找不到记忆册时自动建一份（只建在共享目录 `~/.agents/memory` 或显式配置的 `bookDir` / `OC_MEMORY_BOOK`；**不会**建在项目目录）；`OC_MEMORY_AUTO_INIT=0` 关 |
| `rulesFile` | `<bookDir>/recall-rules.json` | 召回规则文件 |
| `maxEntries` / `maxChars` | `2` / `600` | 单次召回的上限（条数 / 字符） |
| `injectProtocol` | `true` | 每会话首次注入记忆协议（约 300 字） |
| `injectIndex` | `true` | 每会话首次注入「定过的事」索引 |
| `indexChars` | `1100` | 索引字符预算 |
| `logFile` | 系统临时目录 `/oc-memoir.log` | 诊断日志 |
| `enabled` | `true` | `false` 全停 |
| `strict` | `false` | 严格模式：把 related 当 none |

环境变量：`OC_MEMORY_SHARED_DIR`（共享目录位置覆盖，默认 `~/.agents/memory`） / `OC_MEMORY_BOOK` / `OC_MEMORY_PROJECT_MEMORY`（`auto` / `off` / `only`，默认 `auto`） / `OC_MEMORY_RULES` / `OC_MEMORY_LOG` / `OC_MEMORY_RECALL=0` / `OC_MEMORY_AUTO_INIT=0`（关自动建库） / `OC_MEMORY_STRICT=1` / `OC_MEMORY_INDEX_TTL`（索引清单校验间隔毫秒，默认 20000）/ `OC_MEMORY_CANDIDATES`（单次检索候选上限，默认 400）/ `OC_MEMORY_SYN_WEIGHT`（纯同义词 BM25 权重，默认 0.3）/ `OC_MEMORY_NO_SQLITE=1`（强制回退 JSON 索引）/ `OC_MEMORY_DOC_CACHE`（页内容缓存条数，默认 2000）/ `OC_MEMORY_PY`（同音容错总开关，`0` 关；其余 `OC_MEMORY_PY_*` 见「同音容错」）。

**找不到 book 时**：默认自动在共享目录 `~/.agents/memory` 建一份（已存在的书一律不碰；建库失败只写日志，不阻塞启动）。关掉自动建库后，工具仍注册，但明确回「没有配置记忆册目录」，不静默失败。

### 倒排索引

检索优先走 **SQLite 倒排索引**（`lib/sqlite-index.js`，内置 `node:sqlite`）：token 表带索引，按文件 `mtime + size` 校验，库落在系统临时目录 `<tmp>/oc-memoir-idx/<hash>.db`，**不写进 book 文件夹**。宿主不支持 `node:sqlite`（如某些 Bun 运行时）时自动回退 JSON 索引（`lib/index.js`），不影响使用。

- **增量同步**：只对「新增 / mtime+size 变化 / 删除」的来源重算，未变的不动；初次全量建库后，单文件改动是毫秒级。
- **BM25 排序**（k1=1.2, b=0.75）；覆盖率只用于回执判定，排序变化不影响「能不能引用」。
- 查询按命中词数截断到 `OC_MEMORY_CANDIDATES`（默认 400）个候选再算分，避免读几千个文件。
- 清单校验有 20 秒缓存（`OC_MEMORY_INDEX_TTL`），写入后主动失效，改文件也会在过期后自动重建。
- **同义词扩展**：查询词自动扩展 2 个同义词，仅用于把候选页找回来；**回执覆盖率仍按原始查询词算**，不让同义词把 `direct` 稀释成 `related`。词典 = 内置 6 组通用近义 + `<book>/synonyms.json` 自定义（见「同义词」节）。
- **页内容缓存**：检索时对文件内容做 2 分钟 / 200 条缓存，**按文件 mtime 校验**，改了文件立即刷新。
- 参考量级：千页级查询在**几十毫秒**、万页级在**两三百毫秒**（因机器而异，CPU / 磁盘 / 宿主实现都会影响）。`node test/bench.mjs` 可在自己机器上复现（默认 1000 / 5000 / 10000 页）。

---

## 召回规则

```json
{
  "enabled": true,
  "maxEntries": 2,
  "maxChars": 600,
  "rules": [
    { "match": ["demo-tool", "启动慢"], "ids": ["DEMO-26010101"], "auto": true }
  ],
  "lostIds": ["ABC-10~ABC-14"]
}
```

- `match` 是小写子串匹配，放「一出现就说明在踩坑」的特征词，别放「问题」「错误」这种通用词；
- `ids` 指向 `ref/` 里 `### <ID>` 的编号；
- 新写的 `pitfall` 会自动补规则；存量条目用 `oc-memoir rules --backfill`；
- `lostIds` 声明「已知缺失」，`audit` 不再报成悬空引用（支持区间写法）。

---

## 命令全表

```bash
oc-memoir init [--project] [--dir <p>] [--force]   生成记忆册
oc-memoir distill [--apply] [--json]               从会话库捞候选；--apply 写 daily 草稿
oc-memoir consolidate [--if-due] [--apply] [--json]  daily → weekly 归并 + 90 天归档；--if-due 只判断
oc-memoir rules [--backfill] [--refresh] [--json]  给存量 / 新踩坑补召回规则
oc-memoir doctor [--strict] [--json]               体检：目录 / 规则 / 索引 / git / 重复 / 索引超限 / 陈旧页
oc-memoir view [--open] [--out <file>] [--chars <n>]  生成本地 HTML 视图
oc-memoir audit [--json] [--ignore A-1,A-2] [--dup <n>]  悬空 / 孤立 / 近似重复 / 已作废
oc-memoir skills [list | promote | decay] [--apply] 经验卡长技能
oc-memoir why "<问题>" [--strict] [--limit <n>]  逐词解释一次检索（权重/回执/BM25/关联）
oc-memoir synonyms [show|init] [--force]  查看 / 生成自定义同义词配置
oc-memoir backup [--out <dir>] [--keep <n>] [--pass-file <f>|--pass-env VAR] [--hint <提示>]  备份
oc-memoir backup verify <file>                    校验 sha256
oc-memoir backup hint <file>                      显示加密文件的口令提示
oc-memoir backup restore <file> [--to <dir>]      一键还原
oc-memoir backup schedule [--time 03:00]          每日计划任务（Windows schtasks）
oc-memoir backup unschedule                       删除计划任务
oc-memoir help | --version
```

通用选项：`--book <dir>` 记忆册目录（默认 `.opencode/memory` → `~/.agents/memory`）；`--db <file>` opencode 会话库（默认 `~/.local/share/opencode/opencode.db`）；`--out <file>` 报告写到文件；`--json` 输出 JSON。

各命令说明：

- **install.mjs** — 本地安装器，不是 `oc-memoir` 的子命令：`node ./bin/install.mjs [--dry-run] [--no-init] [--book <dir>]`（`npm run install:plugin` 等价）。复制 `dist/oc-memoir.js` → `<configDir>/plugins/`，旧文件备份成 `.bak-<时间戳>`，复制后自检 `default.setup` 与 `default.apply` 可加载，旧记忆册按需迁移，记忆册缺失时按需初始化。
- **init** — 幂等生成记忆册骨架与模板；`--force` 覆盖已存在文件。
- **distill** — 读 opencode 会话库（`part` 表里 `type=tool` 且 `status=error`），把同工具同类报错聚起来；路径/UUID/长数字归一化成占位符。`--min <n>`（默认 2）次才列候选；`--apply` 只写进 `40-daily/<今天>.md` 的 `[draft]`，**不自动进 `ref/`**。需要 `node:sqlite`。
- **consolidate** — 默认 dry-run；`--apply` 才真写。不满一周的 daily 跳过，90 天前的移到 `archive/daily-YYYY-MM/`。
  - `--if-due`：只判断该不该跑，不写任何东西。退出码 **0=该跑 / 1=不该跑**，JSON 里带 `checks` 与 `stats`。三条判据满足任一即 due：距 `50-weekly/` 最新一期 ≥ 7 天；未被任何周报引用的可归并 daily ≥ 5 篇；有 daily 超过 90 天未归档。`--if-due --apply` 组合时，due 才继续归并。
  - **来源硬约束**：写进 weekly 的每条都带 `（来源：40-daily/YYYY-MM-DD.md）`。只有两种情况会整次**中止且不写任何文件**（退出码 2，列出无法归因的条目）：条目自带 `（来源：…）` 却解析不成 `40-daily/YYYY-MM-DD.md`（如「来源：未知」），或指向的 daily 在册里不存在。
  - **多来源合并**：同一条要点出现在多篇 daily 里不算冲突，合并成一条并在来源里列全：`（来源：40-daily/A.md；40-daily/B.md）`，按日期升序、最多列 5 个，超出写「；等 N 篇」。dry-run 输出里有「多来源合并：N 条」及逐条来源。
  - **只追加不改写**：目标 weekly 不存在 → 按模板新建（带「待语义压缩」标记）；已存在 → 只在文末追加 `## 自动归并（补充） · YYYY-MM-DD` 小节，既有段落一字不动。改前把原文件备份到系统临时目录下的备份子目录，改后校验原内容逐字节仍是新文件前缀，不成立就放弃写入。
  - **幂等**：weekly 里已引用过的 daily（新格式来源标记、或旧格式行尾 `（YYYY-MM-DD）`）直接跳过；已有同文本条目（含人工语义压缩出来的）不再重复追加；重复 `--apply` 零新增，输出里报「已归并跳过 N 篇」。
- **rules** — 给存量 pitfall 补自动规则；`--refresh` 连自动规则的特征词一起刷新；幂等。
- **doctor** — 一次性回答「现在这套记忆能不能用」。硬错误退出码非 0（`--strict` 连 WARN 也算失败），适合放定时任务。
- **view** — 把索引、所有页、召回规则、取代链、重复项渲染成自包含 HTML，默认写临时目录，`--open` 直接打开，`--chars` 控制正文截断。
- **audit** — 悬空引用 / 孤立条目 / 近似重复 / 已作废；`--ignore` 抑制已知缺号，`--dup <n>` 调近似阈值。
- **skills** — `list` 看技能与候选；`promote` 把达标教训草拟成技能页（默认 dry-run）；`decay` 列 60 天未用的。
- **why** — 复现一次检索的判定过程：分词与 IDF 权重、回执为何是 direct/related/none、每条命中的 BM25 与打分拆解、关联页从哪来。排障首选。
- **injected** — 读插件日志，列出这个会话实际注入过什么：协议次数/字符、索引条数与逐条 rel、召回次数与最近一次的 items；不给会话就取日志最后一条的。`--json` 给结构化输出，`--log` 指定日志文件。
- **backup** — 生成 `oc-memoir-<时间>.tar.gz[.enc]` + `.sha256`；`--keep` 保留份数；`--pass-file`/`--pass-env` 读口令做 AES-256-GCM；`verify` 校验；`restore` 一键还原到新目录；`schedule`/`unschedule` 管理每日计划任务。

### 会话内斜杠命令（/mem-*）

装成插件后，这几个子命令可以直接在会话里打，输出只显示、不触发模型（走 `ctx.session.synthetic({ resume:false })`；该接口不可用时回落成一次 prompt，并在日志记 `command delivery: fallback`）：

```
/mem-doctor       等价 oc-memoir doctor
/mem-audit        等价 oc-memoir audit
/mem-why <问题>   等价 oc-memoir why "<问题>"（带空格/引号的查询词原样传参，不拼 shell）
/mem-injected     等价 oc-memoir injected（看本会话实际注入的索引条目与召回页，会话 ID 自动带上）
/mem-consolidate  等价 oc-memoir consolidate --if-due（只判定，不写）
/mem-backup       等价 oc-memoir backup
```

CLI 路径解析顺序：`options.cliPath` → `$OC_MEMOIR_HOME/bin/cli.js` → **指针文件 `~/.config/opencode/oc-memoir-home`**（一行，指向 oc-memoir 包目录）→ `~/.config/opencode/oc-memoir/bin/cli.js` → 插件包目录兜底。都找不到时命令只回一句「找不到 CLI，请设 OC_MEMOIR_HOME 或写 ~/.config/opencode/oc-memoir-home」，不抛异常、不影响插件加载。单条命令超时默认 60s（`options.commandTimeout` 可调）。

指针文件写法：把 oc-memoir 包目录的绝对路径写一行进去即可（允许 `~` 开头、允许首尾空白与成对引号），例如：

```
<user-home>\oc-memoir
```

读不到 / 为空 / 内容坏掉一律当"没有"，绝不抛异常。此前源码装在 `<repo>`（不在 `~/.config/opencode` 下）、又没设 `OC_MEMOIR_HOME` 时，`/mem-doctor`、`/mem-audit`、`/mem-why` 会全部报 `命令执行失败：找不到 CLI`；有了指针文件就无需改环境变量。

---

## 源码目录

`index.js` 是插件入口（注册工具、hook、斜杠命令），业务逻辑都在 `lib/`，CLI 在 `bin/cli.js`。同一份逻辑插件与 CLI 共用，没有第二套实现。

| 模块 | 职责 |
|---|---|
| `lib/scope.js` | 记忆册作用域：项目级 `<cwd>/.opencode/memory` 与共享册 `~/.agents/memory` 的 `auto` / `off` / `only` 判定（纯函数） |
| `lib/store.js` | 读写入层：分档落盘、写入门（遥测/结构/重复）、索引维护与硬闸 |
| `lib/init.js` | 记忆册骨架生成（CLI `init` 与插件自动建库共用） |
| `lib/sources.js` | 统一「页面来源」：只认 book 内部的 `.md` 页 |
| `lib/book.js` | 记忆册加载与召回（纯函数，便于单测） |
| `lib/cards.js` | 把页解析成卡片，供两层召回与「定过的事」索引使用 |
| `lib/rules.js` | 自动维护 `recall-rules.json`（pitfall 写入即补规则，存量可 `--backfill`） |
| `lib/search.js` | 词面检索主链：候选截断、BM25、覆盖率与回执 |
| `lib/tokenize.js` | 查询/文档共用分词（中文二元组 + 英文词） |
| `lib/synonyms.js` | 同义词扩展：内置极小核心组 + `<book>/synonyms.json` |
| `lib/pinyin.js` | 同音容错：同音族折叠为弱候选（两道闸 + 族表惰性落盘） |
| `lib/qexp.js` | 查询扩词（第三遍召回）：口语问法扩成领域词 |
| `lib/llm.js` | 共享 LLM 客户端（只用内建 `fetch` / `AbortController`，零第三方依赖） |
| `lib/enrich.js` | 文档富化 sidecar：关键词/英文术语/摘要，含密文头判定（`OC_MEMORY_ENC_MAGIC`） |
| `lib/links.js` | 关联召回：替代链 / 稀有同标签 / 同见于 / 正文链接 / 共现稀有词 |
| `lib/lessons.js` | 经验卡：教训被反复用到后长成技能页 |
| `lib/sqlite-index.js` | SQLite 倒排索引（`node:sqlite`）：增量同步 + BM25 |
| `lib/index.js` | JSON 后备倒排索引（`node:sqlite` 不可用时） |
| `lib/audit.js` | 一致性检查：悬空引用 / 孤立条目 / 近似重复 / 取代链 |
| `lib/consolidate.js` | daily → weekly 归并（来源硬约束、只追加不改写、幂等） |
| `lib/distill.js` | 从会话库蒸馏待入册候选与沉降候选 |
| `lib/opencode-db.js` | 只读打开 OpenCode 会话库 |
| `lib/backup.js` | 备份：tar → 可选 gzip → 可选 AES-256-GCM，附 sha256 |
| `lib/protocol.js` | 规则文本：`init` 落盘、运行时注入摘要 |
| `lib/tools.js` | 暴露给模型的三个工具（写 / 查 / 状态） |
| `lib/commands.js` | 斜杠命令 `/mem-*` 的参数解析与交付方式 |
| `bin/cli.js` | 命令行入口；`bin/install.mjs` 是本地安装器 |

---

## 备份与严格模式

### 备份

```bash
# 明文 tar.gz，默认写到 book 同级的 oc-memoir-backups/
oc-memoir backup
oc-memoir backup --out "X:\sync\memoir-bk" --keep 14

# 加密：口令从环境变量或文件读（不落命令历史），AES-256-GCM
OC_BK_PASS='你的口令' oc-memoir backup --out "X:\sync\memoir-bk" --pass-env OC_BK_PASS
oc-memoir backup --out "X:\sync\memoir-bk" --pass-file "X:\keys\memoir.key"
oc-memoir backup --out "X:\sync\memoir-bk" --pass-file "X:\keys\memoir.key" --hint "提示：和工作项目有关"

# 校验完整性（重算 sha256 对比 .sha256）
oc-memoir backup verify "X:\sync\memoir-bk\oc-memoir-20261124-0009.tar.gz.enc"

# 忘记口令时看提示（不解密）
oc-memoir backup hint "X:\sync\memoir-bk\oc-memoir-20261124-0009.tar.gz.enc"

# 一键还原（默认解到一个新目录，绝不覆盖原书）
oc-memoir backup restore "X:\sync\memoir-bk\oc-memoir-20261123-2309.tar.gz.enc" --to "X:\restore\memoir" --pass-file "X:\keys\memoir.key"

# 夜间自动备份：创建 Windows 每日计划任务（默认 03:00，保留最近 14 份）
oc-memoir backup schedule --time 03:00 --keep 14 --pass-file "X:\keys\memoir.key"
oc-memoir backup unschedule
```

- 备份内容：book 内所有页 + 规则 + MEMORY（排除 `.git`、`.state`、`node_modules`）。
- 每次生成 `oc-memoir-<YYYYMMDD-HHmmss>.tar.gz[.enc]` 和一个 `.sha256`。
- `--keep <n>` 只保留最新 n 份；`schedule` 用 `schtasks` 建每日任务（非 Windows 会打印 crontab 行）。
- 加密备份为 V2 格式（`OCMB2`），可内嵌**口令提示**（`--hint`，`backup hint <file>` 不解密即可读回）；仍兼容读取旧的 V1 文件。
- 加密时会做**口令强度检查**（长度/字符集/熵/弱口令），不足会告警但不阻止（用强口令仍然是你自己的事）。
- `restore` 会先解密、再解压、再解 tar；**默认写到一个新目录**，确认无误后你自己替换记忆册。
- 加密口令丢了无法找回——自己保管好。

### 严格模式

```bash
OC_MEMORY_STRICT=1 oc-memoir why "某个问题"   # CLI 预览严格模式下的判定
```

插件侧设环境变量 `OC_MEMORY_STRICT=1` 或 `options.strict = true` 后，`memory_search` 会把「只找到相近内容」的 `related` 一律当 `none`：宁可说不知道，也不给近似答案。适合对准确性要求高、能接受回答变少的场景。

## 停用

三种，即时生效：

1. 环境变量 `OC_MEMORY_RECALL=0`
2. 记忆册目录下建空文件 `.recall-off`
3. 配置 `options.enabled = false`

---

## 验证

```bash
node test/run.mjs        # 插件端到端（工具注册 / 写入 / 索引 / 两类召回 / 取代 / 停用）
node test/tools.mjs      # 存储层与写入门
node test/validity.mjs   # 取代链有效期窗口与 as_of 时点检索
node test/cards.mjs      # 卡片索引 / 提及召回 / 检索回执 / 规则自动生成 / 取代链
node test/cli.mjs        # 子命令（fixture 会话库，不碰真实日志）
node test/product.mjs    # doctor / view / audit 成品面
node test/features.mjs   # 倒排索引 / 分层召回 / 关联召回 / 经验卡长技能
node test/features2.mjs  # SQLite 后端 / 带来源行的页 / why / 严格模式 / 技能进卡片 / 备份
node test/features3.mjs  # 备份还原 / 增量索引 + BM25
node test/features4.mjs  # 共享 LLM 客户端与查询扩词（伪造 fetch，不打网关）
node test/snippet.mjs    # 命中片段整句口径（中文断行/英文断行/连字符/空行边界/200 字符上限/双栏 PDF 按栏取流）
node test/consolidate.mjs # daily → weekly 归并：阈值判断 / 多来源合并 / 来源硬约束 / 只追加不改写 / 幂等
node test/commands.mjs   # 斜杠命令层 /mem-*（参数数组、CLI 三级回落、超时、交付选择）
node test/enrich.mjs     # 文档富化 sidecar（含 OC_MEMORY_ENC_MAGIC 密文头判定）
node test/mix.mjs        # 扩词 + 富化接进检索链（权重单调、只捞候选、不抬回执）
node test/qexp-fix.mjs   # 查询扩词 A+B+C+D 回归
node test/qexp-eval.mjs  # 扩词离线 fixture 评测：覆盖「给定扩词之后的召回」；扩词质量本身需私有集 + 真网关
node test/homophone.mjs  # 同音容错（生词闸 / 整词闸 / 按需两遍 / PY=0 逐字回退）
node test/scope.mjs      # 项目级 / 用户级作用域
node test/inject.mjs     # inject 日志 → oc-memoir injected 回读
node test/health.mjs     # 索引硬闸（行/字节/条数）/ modified 时间戳 / 协议纪律 / doctor 提示
node test/install.mjs    # bin/install.mjs 安装器（临时目录里跑真实安装器）
node test/bench.mjs [sizes...]  # 索引基准（默认 1000 5000 10000 页；不计入 npm test）
npm test                 # 上面 22 个测试文件一起跑
node test-synonyms.js    # 同义词扩展示例
node test-backup-hint.js # 备份口令提示/强度示例
```

---

## 日志与排查

运行日志默认 `%TEMP%/oc-memoir.log`：

```
plugin loaded
bookDir: <user-home>\memory
project memory mode=auto
tools registered: memory_write, memory_search, memory_status
hook registered: prompt
inject session=ses_xxx key=memory-protocol chars=580 items=-
inject session=ses_xxx key=oc-memoir-index chars=514 items=10-profile/preferences.md|30-decisions/...
inject session=ses_xxx key=oc-memoir chars=234 items=GHELPE-26112201
```

三处注入（协议 / 索引 / 召回）统一一行 `inject session=<id> key=<key> chars=<n> items=<a|b|->`：items 用 `|` 分隔，没条目就是 `-`。要看某个会话到底被喂了什么，`oc-memoir injected --session ses_xxx`（或会话里打 `/mem-injected`）直接读回日志。

只有 `plugin loaded` 而没有 `inject ... key=oc-memoir` = 规则太窄，调 `recall-rules.json` 或跑 `rules --backfill`。

---

## 已知限制

- 召回是**词面匹配**，同义不同词召回不到；别名的质量决定命中率。
- 提及召回靠「消息里出现了页名/别名/标签」，口语改写（"上次那个回滚方案"）未必命中；会话索引那层能兜一部分。
- 会话索引只给标题与路径：偏好 + 最近 5 条决策 + 项目，超预算时先砍老项目。
- 关联召回是**启发式**（同标签/替代链/同见于/链接/稀有共现词），可能带出边角页；带出的是线索不是答案。
- 取代链由 `supersedes` 维护；手写 ⚠️ 标记也行，但不会自动写 `invalidated_at` 等结构化字段——这类老页在 `as_of` 下按「一直有效」处理。
- `as_of` 只看 `invalidated_at`，不看 `valid_from`：检索时点早于某页诞生时，该页仍会作为候选返回。
- 注入块占后续每轮 token（索引 ≤1100 字 + 协议 ~500 字 + 召回 ≤600 字），觉得吵就关 `injectIndex` / `injectProtocol` 或整体停用。
- `memory_write` 查重是标题级的（相似 ≥0.9），正文重复需 `memory_search` 自查。
- 回执的 `related` 阈值是覆盖率的硬规则，不是语义判断。
- 倒排索引按 token 集合匹配（英文整词边界），不再命中 `sqlite`→`sql` 这类子串；中文二元组等价。
- 大库检索按命中词数截断候选（默认 400），是近似排序；精确需要时可调大 `OC_MEMORY_CANDIDATES`。
- `node:sqlite` 不可用的宿主自动回退 JSON 索引，功能一致、大库更慢。
- `distill` 只对 OpenCode 有效（依赖它的会话库 schema）；子代理会话也会触发协议与索引注入。
- 技能页默认 `status: draft`，自动只草拟不采信。
- `backup` 只生成备份、`verify` 只校验、`restore` 解到新目录；`schedule` 依赖 Windows `schtasks`（非 Windows 只打印 cron 行）。加密口令丢失无法找回。
- 严格模式会把所有 `related` 降为 `none`，回答会明显变少，按需开启。
- BM25 排序按中文二元组计算；通用近义靠 `synonyms.json` 兜底，未收录的改写仍召回不到；`OC_MEMORY_CANDIDATES` 截断是近似，尾部页可能被截掉。
- 增量同步靠「目录指纹 + mtime/size」判断：同一 20 秒窗口内对已有文件的**原地编辑**可能延迟一个窗口才生效（增删会立即发现）。
- 同义词是内置小词典（固定词组，每词最多扩 2 个），只扩候选、不影响回执；但可能引入无关候选。
- 同义词是「通用近义」兜底：项目专有叫法应写进页面的 `aliases`，不要堆进 `synonyms.json`。
- `preference` 与 `note` 没有文件级 `modified`：这两档是聚合文件（`10-profile/preferences.md`、当天 `40-daily/YYYY-MM-DD.md`），逐条时间戳在正文行首日期里；文件级 `modified` 只落在 `project` / `decision` / `pitfall` 页上。
- `MEMORY.md` 里历史遗留的空行不会被主动清理，要等下一次 `memory_write` 由索引维护收敛；`doctor` 此时报 WARN 属预期。

---

## 后续（可选，未实现）

`why`、备份/还原、严格模式、BM25 与增量建库都已落地。还可能做、但**尚未实现**：

- **记忆质量评测**：造一套 held-out 小集（召回率 / 误报率），给出可复现数字。现有评测是离线 fixture：它覆盖的是「给定扩词之后的召回」（能不能把候选页捞回来、回执不被第三遍抬高）；扩词质量本身——模型会不会给出对的词——离线验不了，需要私有集 + 真网关，私有集不入库。
- **向量 / 语义召回**：目前是词面匹配（中英二元组 + BM25），同义改写召回不到；语义检索需要嵌入模型，与「零依赖、可 grep」的取舍冲突，暂不做。

---

## 共享主体与原生链接（AGENTS.md + skills）

为保证 DSH 和 OpenCode 的原生加载器各自从“自己目录”读到同一份内容，插件默认采用 **主体放在 `~/.agents` + 原生目录链接指回主体** 的方式：

| 项目 | 唯一主体（真实数据所在） | OpenCode 原生路径 | DSH 原生路径 | 链接方式 |
|---|---|---|---|---|
| `AGENTS.md` | `~/.agents/AGENTS.md` | `<OpenCode配置目录>/AGENTS.md` | `$DSH_HOME/AGENTS.md`（Desktop 为 `.../harness/AGENTS.md`） | NTFS 硬链接（无需管理员，共享同一 inode） |
| 技能库 | `~/.agents/skills` | `<OpenCode配置目录>/skills` | `$DSH_HOME/skills` | 目录 junction（无需管理员） |

- **为什么不用文件 `symlink`**：Windows 普通权限创建文件符号链接会报 `EPERM`；NTFS 硬链接与目录 junction 都不需要管理员权限。DSH 原生还会把 `$DSH_HOME/AGENTS.md` 与 `~/.agents/AGENTS.md` 视为同一用户级候选组（同内容只渲染一次），所以主体只经原生路径加载一次。
- **首次接入零丢失**：
  - `AGENTS.md`：主文件为空模板时，**默认以 OpenCode 原生 `AGENTS.md` 原文填充为共用主体**（`agentsSeedFrom: "dsh"` 可改用 DSH 原文；只取一份原文、绝不拼接两份；覆盖原生路径前把原文件字节备份到 `~/.local/share/oc-memoir-link-backups/files/`，绝不在原生目录留 `.bak`）。
  - `skills`：先把原生 `skills` 目录里的技能**非覆盖并入** `~/.agents/skills`（同名保留主库版本），再把原目录整体移动到 `~/.local/share/oc-memoir-link-backups/dirs/` 备份，原地建 junction 指向主库。新增/修改 `~/.agents/skills` 下的技能，两端原生目录立即同步可见。
- **原生加载、插件不重复注入**：检测到原生路径已硬链接/链接到主体时，OpenCode 自动跳过 `entry.put` 和 `skill.transform` 注入、DSH 跳过 `systemPrompt.section`，完全由宿主原生加载器读取并监听主文件。
- **断链自愈**：编辑器若用「写临时文件再改名」保存导致硬链接断开，插件监听器在约 0.5 秒内把较新的内容写回主体并重新建立硬链接。
- **降级兜底**：若文件系统不支持硬链接（例如主库与配置目录不在同一个 NTFS 卷），自动回退到官方注入（OpenCode `entry.put` / DSH `systemPrompt.section`），仍从同一个 `~/.agents/AGENTS.md` 读取。
- **开关**：`nativeAgentsLinks: false`（或 `OC_SHARED_AGENTS=0`）关闭硬链接桥；`skillsNativeLinks: false`（或 `sharedSkills: false` / `OC_SHARED_SKILLS=0`）关闭技能 junction 桥；`linkBackupDir` 可自定义外部备份目录。

## 稳定性加固与反向审计结论（v1.11.1）

针对“双 Harness 共用同一份记忆与技能”场景做了反向失效排查，以下问题已复现并修复（全部带自动化回归测试 `test/robustness.mjs`）：

| 失效点 | 根因 | 修复 |
|---|---|---|
| 同标签第二条 pitfall 被误报“重复”拒写 | 序号统计正则 `/^\d+-/` 匹配不到字母开头的文件名（如 `SAMETA-...`），序号恒为 `1`，同一天同标签生成相同 ID 触发 `duplicate-marker` | 改为匹配 `-YYMMDDNN.md` 后缀取当日最大序号 + 文件名存在性循环兜底 |
| decision 删号后或并发写撞 ID | 序号按“目录文件数 + 1”算，删掉 01 剩 4 篇会再算出 05 撞已有 ID | 改为当日 `YYYYMMDD-NN-` 前缀最大序号 + 1 并循环避开已存在文件 |
| 并发写导致读到半截 JSON 后召回全停 | `recall-rules.json`、`MEMORY.md` 直接 `writeFileSync` 覆盖写；读到半截 JSON 时 `loadRules` 返回 `enabled: false`，连带关掉提及/卡片召回 | 全部改为同目录临时文件 + `rename` 原子写；`loadRules` 失败自动重试 3 次，仍失败保持 `enabled: true`（仅空规则），显式 `enabled:false` 依然生效 |
| 两个 Harness 并发写丢规则/丢索引 | 多文件读-改-写无跨进程锁 | 新增 `lib/file-lock.js`：`wx` 排他锁文件 + 进程内可重入（`Symbol.for` 全局深度表，兼容 HMR）+ 20s 死锁属主恢复 + 2.5s 有界等待后降级执行（绝不卡死写记忆） |
| 一端写记忆后另一端最长 60 秒召回不到 | OpenCode / DSH 插件层对 book/cards 做了 60s 固定 TTL 缓存 | 改为 `bookStamp` 轻量指纹（`MEMORY.md`、规则文件与分档目录 mtime/size）比对，一变即清缓存；检索索引经实测本身即为实时感知 |
| DSH 同一 root 被挂载两次导致工具目录报错 | 两次 `apply` 产生同名不同 `def` 对象，`dsh-tools` `resolveToolCandidates` 判为 `AmbiguousCandidate` 并抛 `ToolCompositionError` | 用 `ctx[Symbol.for("cordis.root")]` 全局 Set 防重挂载，插件 dispose 时自动释放标记（重载后可正常重挂） |
| 共享技能目录每 60 秒空转 `reload()` | 兜底轮询不比对内容直接调 `ctx.skill.reload()` | 改为 stat-only 的 `skillSourceStamp` 指纹比对，只有真实技能增删改才 `reload()` / `invalidate()`；目录后出现也会自动补挂 watcher |
| 模型拿到指错的相对路径 | `memory_write` 用宿主 `process.cwd()` 拼相对路径，DSH 会话 cwd 不同导致 `..\..\` 指错 | 相对路径落在 cwd 之外时回退输出绝对路径 |
| 遥测门误拒工程结论/坑 | `TELEMETRY` 用纯词面匹配，提到 `mtime`/`pid`/`hash`/`exit code` 概念就被当遥测拦截 | 收紧为“指标 + 数值”形态（如 `exit code 0`、`耗时 123ms` 仍拦；裸词概念放行） |

### 属于设计边界（非 bug，但配置不当会像“失效”）

- **`projectMemory` 默认是 `auto`**：只要当前项目目录下存在 `<project>/.opencode/memory`，该项目内两个 Harness 都会优先用它而不是 `~/.agents/memory`。若希望任何情况下都严格共用 `~/.agents/memory`，两边配置都设 `projectMemory: "off"`。
- **显式 `bookDir` / `OC_MEMORY_BOOK` 优先级最高**：只给一端指定自定义 `bookDir` 会造成两边读写不同册。默认不配即共用 `~/.agents/memory`。
- **DSH `link:` 热重载的 ESM 缓存**：DSH 对入口文件重载不会刷新不带 query 的 `lib/*.js` 相对导入；改动 `lib/` 代码后需重启 DSH 才加载到最新 `lib`（OpenCode 装的是单文件 bundle，热重载立即全量生效）。
- **技能只桥接文件系统技能**：只收带 `name` + `description` frontmatter 的 `SKILL.md` / `.md`；插件内建 provider 技能不复制（避免把依赖宿主专属工具的技能搬到另一端误用）。
- **写锁超时策略**：写锁等待上限 2.5 秒、属主僵死判据 20 秒；超时降级继续写，以可用性优先。

## 共享技能库（OpenCode ↔ DSH）

安装插件后，OpenCode 和 DSH 通过**各自的官方技能接口**直接共享技能，**不建符号链接、不复制技能文件、不修改 `opencode.jsonc` 或 `cordis.patch.yml` 技能配置**。

参与共享的三个目录：

| 角色 | 默认目录 | 说明 |
|---|---|---|
| 共享库目录 S | `~/.agents/skills`（如 `<user-home>\skills`） | 共享库根目录；用户已有的 `~/.agents/skills` 技能天然进入共享。可用 `sharedSkillsDir` / `OC_SHARED_SKILLS_DIR` 改位置 |
| OpenCode 原生技能目录 O | `<OpenCode配置目录>/skills` | OpenCode 自己的技能，全部共享给 DSH |
| DSH 用户技能目录 D | `<DSH_HOME>/skills`（Desktop 为 `.../harness/skills`） | DSH 的用户技能，全部共享给 OpenCode |

- **OpenCode 侧**：插件通过官方 `ctx.skill.transform` 把 S 和 D 中的技能（`<name>/SKILL.md` 或带 frontmatter 的 `<name>.md`）转成原生 `Skill.Info`（`id`、`name`、`description`、真实 `SKILL.md` 路径 `path`、去 frontmatter 的 `content`、`autoinvoke`）加入技能库。编辑器已有的 `id` 或 `name` 一律跳过，且 OpenCode 原生加载器对同 `id` 也有覆盖优先级，绝不顶掉原生技能。源目录新增/修改/删除文件后插件自动调用 `ctx.skill.reload()` 重新计算并触发 `skill.updated` 通知模型。
- **DSH 侧**：插件通过官方 `ctx.skills.registerProvider` 注册名为 `oc-memoir-shared-skills` 的 provider，提供 S、O、D 三处来源的技能。候选 `rank` 默认为 **700**（高于 DSH 原生文件系统 100~500 和内置 provider 的 600），所以任何同名原生或插件内建技能都优先胜出，共享 provider 只补充 DSH 还没有的技能。`resourceBase` 指向真实技能目录，技能里的相对脚本/引用照常可用。
- **同名取舍规则**：OC 和 DSH 各自原生已有的同名技能各自保留；共享 provider 补充双方都缺的那一份。例如两边都存在的 `skill-creator` 不会互相覆盖；DSH 的 `reverse-engineer-anything` 这类由插件 provider 提供、依赖 DSH 专属工具的版本也留在 DSH 原生使用，不会被顶掉。
- **只收真技能**：只处理带 `name` + `description` frontmatter 的 `SKILL.md` 或 `.md` 文件；目录里的 `_README.md`、`RESOLVER.md` 等无 frontmatter 说明文档自动跳过。
- **配置项**（OpenCode `options` 与 DSH `cordis.patch.yml` `config` 通用）：

| 项 | 默认 | 说明 |
|---|---|---|
| `sharedSkills` | `true` | 设为 `false`（或环境变量 `OC_SHARED_SKILLS=0`）关闭共享技能功能（不影响记忆功能） |
| `sharedSkillsDir` | `~/.agents/skills` | 共享库目录位置，环境变量 `OC_SHARED_SKILLS_DIR` 同名覆盖 |
| `dshSkillsDir` | 自动识别 `DSH_HOME/skills` 或 Desktop `harness/skills` | 手动指定 DSH 用户技能目录位置 |
| `skillsRank` | `700` | DSH 共享 provider 优先级数值（越大越靠后，越小越优先） |
| `linkOpenCodeSkills` | 已废弃 | 1.11.0 早期曾用符号链接桥，正式版改为纯 `ctx.skill.transform` 接口注入，不再写链接 |

CLI 查看三源状态（只读）：

```bash
oc-memoir shared-skills            # 打印 S / O / D 各自技能数和合并预估
oc-memoir shared-skills --json     # JSON 输出
```

> 注意：DSH 对 `link:` 插件做热重载时只重载入口文件，Node 的 ESM 缓存仍保留旧版 `lib/*.js`；要让 DSH 侧的最新共享 provider 干净挂载（不残留旧缓存代码），重启一次 DSH Desktop 即可。

## 共享记忆目录与旧库迁移

OpenCode 与 DSH（DeepSeek Harness）使用**同一套 Markdown 记忆册**。用户级共享记忆册默认放在用户主目录下（`~/.agents/memory`），与插件代码装在哪个目录无关：

- 默认位置：`~/.agents/memory`（例如 `<user-home>\memory`），即用户主目录下直接建 `memory` 文件夹。设 `OPENCODE_CONFIG_DIR` 不会改变这个默认位置；只有旧库迁移来源仍取 `<OPENCODE_CONFIG_DIR>/memory`。
- 环境变量 `OC_MEMORY_SHARED_DIR` 可以强制指定共享目录（OpenCode 与 DSH 都会读它）。
- 迁移兼容说明：迁移过渡期间曾用过 `~/.config/memory` 目录 junction 兜住缓存旧模块的进程；重启完成后该 junction 已清理，`~/.config` 下不再有任何 `memory` 目录或链接，唯一数据落点就是 `~/.agents/memory`。
- 旧目录迁移：首次加载插件（OpenCode 或 DSH）、执行 `install.mjs` 或运行 `oc-memoir init` 时，如果 `<OpenCode配置目录>/memory`（旧位置）存在且新的共享目录还不存在，会自动把整个旧目录搬过去（包含子目录和 `.git`），日志会记录 `migrated memory book: ...`。如果新共享目录已经存在，则**保持两处原样、绝不覆盖**，避免误删任何一本记忆。设 `OC_MEMORY_MIGRATE=0` 或 `options.migrate: false` 可关闭自动迁移。只读查询命令（`doctor` / `audit` 等）不会搬动目录，未迁移时只读兜底读旧位置。
- 项目级目录 `<project>/.opencode/memory` 仍受 `projectMemory` 作用域控制：默认 `auto`（当前项目有项目册就用项目册，否则用共享册）；如果你希望两个 Harness 在所有项目里都严格读写同一本共享册，设为 `projectMemory: "off"`。
- 仓库里原先附带的示例 `memory/EXAMPLE.md` 已移到 `examples/EXAMPLE.md`，发布包与插件目录内不再带 `memory/` 子目录。

## DSH 安装与配置

DSH 入口与 OpenCode 入口在同一个包里：`index.js` 默认导出同时带有 `setup`（OpenCode 2.x）和 `apply` / `name` / `inject`（DSH / Cordis）。因为 Cordis loader 会优先取 `exports.default`，把 `apply` 放在默认导出上可以保证两种加载方式都直接可用。纯 `node:` 内置模块实现，零第三方依赖，链接安装不需要构建步骤。

安装到 DSH profile：

```bash
# web 等普通 profile（dsh plugin 会执行 pnpm add，并自动把声明了 dsh.bundle 的包加入 dsh.profile.bundles）
dsh plugin --profile web add link:X:/path/to/oc-memoir
```

DSH Desktop 与命令行 `dsh` 的默认 `DSH_HOME` **不一样**：
- 命令行 `dsh` 默认用 `~/.dsh`（除非 shell 里设置了 `DSH_HOME`），它的 `web` profile 在 `~/.dsh/profiles/web`。
- DSH Desktop 默认用自己的 `DSH_HOME`（Windows 通常是 `%APPDATA%\dsh-desktop\harness`），正在运行的 `desktop` profile 在 `<Desktop的DSH_HOME>/profiles/desktop`。
- 因此给 **正在运行的 DSH Desktop** 装插件时，要在它的 profile 目录（或用 Desktop 插件面板 / 指定 `DSH_HOME` 后调用官方 `runPlugin`）安装，否则容易装进 `~/.dsh` 而 Desktop 重启后看不到。同时 `desktop` 是保留 profile，普通 `dsh plugin --profile desktop` 会被 CLI 拦截，需走 Desktop 侧安装入口。改完 `dsh.profile.bundles` 后需重启 DSH Desktop 或重建该 profile 的代际（generation）才会挂载新插件。

DSH 侧实现了：

- **同名工具**：注册 `memory_write`、`memory_search`、`memory_status`，写入门、分档、检索回执、关联页与 OpenCode 完全一致；工具执行时按当前会话 `session.header.cwd` 判定项目册 / 共享册。
- **记忆协议与长期索引**：通过 `systemPrompt.section` 注入 `PROTOCOL_SHORT` 和「定过的事」索引（按会话 cwd 对应记忆册生成）。
- **自动召回**：监听 `agent/pre-step`（waterfall），只在领到了真实用户消息（`source.kind === "user"`）且未命中去重时，把症状召回 / 提及召回 / 关联召回拼成一条 `<system-reminder>` 上下文消息追加到 `decision.messages` 末尾，不修改原始用户消息；工具续步不会重复刷屏。
- **斜杠命令**：`/mem-*` 走 OpenCode 的 `ctx.command` / `ctx.session` 接口（调用 CLI 时会显式带上当前 `bookDir` 的 `--book` 参数），DSH 侧不注册这组斜杠命令，改用 `memory_status`、`memory_search` 工具或 `oc-memoir` CLI。

DSH bundle config（在 profile 的 `cordis.patch.yml` 覆盖 `id: oc-memoir` 那一项的 `config`）支持：`bookDir`、`projectMemory`（推荐双 Harness 共用同一本时设为 `"off"`）、`autoInit`、`migrate`、`rulesFile`、`maxEntries`、`maxChars`、`indexChars`、`injectProtocol`、`injectIndex`、`enabled`、`strict`、`logFile`，以及 `OC_MEMORY_*` 环境变量。共享目录默认就是 `~/.agents/memory`，两个 Harness 不需要各自配 `bookDir`。

---

## 许可

MIT，全文见仓库根目录 [`LICENSE`](./LICENSE)。
