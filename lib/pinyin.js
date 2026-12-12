// lib/pinyin.js — 同音容错：拼音串相同的写法互换当「弱候选」
//
// 只做一件事：查询里的中文 token 若与语料里某些 token 拼音串完全相同（部属→部署、辉度→灰度发布），
// 就把那些 token 作为弱候选加进检索，BM25 权重（默认 0.25）低于同义词（0.3），更低于原词（1）。
//
// 不参与回执：拼音 token 永远不在 tokenize(query) 的结果里，所以覆盖率恒按原始词算（见 search.js）。
//
// 数据：<book>/pinyin.tsv —— UTF-8 无 BOM、LF，每行「无调音节<TAB>字符…」。
// 末行以 ? 开头，是多音字名单（已按首选音折叠过），这里跳过，不当音节表用。
//
// 触发方式（见 search.js 的两遍检索）：按需触发——第一遍只带「原始词 + 同义词」，回执已是 direct
// 就不注入同音候选（原查询命中得好时，弱证据只会制造噪声，例如「灰度发布配置」会被同音候选
// 把 top1 翻到无关页）；只有 related / none 才建族并带弱候选重跑。
//
// 展开还要过两道闸（两道都不改回执口径，只决定「哪些弱候选进第二遍」）：
//
//   ① 生词闸：token 的 df（出现在多少候选页）**≤ 阈值**才折叠，默认阈值 2（OC_MEMORY_PY_MAXDF）。
//      为什么不是「df = 0 才折叠」：一个错字在语料里出现一两次仍然只是错字（可能是别人写错的记忆页、
//      测试用例、引用原文），按 df=0 一刀切会把「部属（df=1）」这类真实错字判成已知词，功能直接失效。
//      而 df ≥ 3 的才是真·已知词（部署/灰度发布），字面匹配是比同音更硬的证据，折出去只会引入无关页。
//      df 由族表随行携带（见下面的落盘格式），所以阈值可以在读取处随意调整，不需要重建族表。
//
//   ② 整词闸：只有**用户真打的整段词**才折叠，滑窗切出来的 2-gram 碎片不折叠。
//      为什么需要：tokenize 会把长句切成重叠 bigram，「帮我把新来的部属带一遍流程」会切出「的部」「部属」，
//      这两个 bigram 在语料里 df 极低（生词闸拦不住，照折），而同音词「部署」在语料里 df=3 且语义无关——
//      实测会把无关记忆页拉进结果；「帮我配置一键回滚」同理（一键→意见，会把与该主题无关的页拉进来）。
//      整段词（2~4 字，tokenize 会把它整个当 token）才是「用户打错了一个词」的形态：部属/辉度 都属于这一类。
//
// 语料侧同音族的失效信号：索引库文件的 mtime+size（一次 stat，~0.5ms），不再用 quickFingerprint——
// 后者要遍历目录树并按目录采样最新 .md，实测 ~49ms/次，正好把 related 路径的增量顶出 30ms 预算。
// 索引库只有 sqlite-index.sync 一个写者，语料一变必写库 → mtime 必变；而且每次检索的第一遍都会先
// ensure() 同步，所以走到建族时库文件已经是最新的。族表另有一份落盘副本（见下面的惰性持久化），
// 免掉新进程冷建那 1.2s。
//
// 环境变量：
//   OC_MEMORY_PY=0|off|false   整体关闭（默认开）
//   OC_MEMORY_PY_ALWAYS=1|true 恢复旧的无条件注入（逃生口，默认关；连下面两道闸一起绕过）
//   OC_MEMORY_PY_WEIGHT        弱候选 BM25 权重，默认 0.25
//   OC_MEMORY_PY_MAXDF         生词闸阈值：查询词 df ≤ 该值才折叠，默认 2（0/1/2 折叠，≥3 视为已知词）
//   OC_MEMORY_PY_FAMILY_MAX    同音族 token 数上限，超过整族丢弃，默认 12
//   OC_MEMORY_PY_MAXTOKENS     建族扫描上限（按筛后的 2~4 字纯中文 token 计），默认 200000，超限放弃建族
//   OC_MEMORY_PY_TTL           同音索引缓存毫秒，默认 600000（只在库文件暂时读不到时兜底用）
//
// FAMILY_MAX 为什么是 12 而不是更小：上限的作用是挡住成员太多的泛词族被整族折叠扩散（一个错字
// 不该把一大片无关同音词全拉进候选）；而「部属→部署」这类正经用例的族只有个位数成员，取太小会把
// 它们一起丢掉。取 12 时个位数成员的族完整保留，成员过多的泛词族仍被丢弃。

import fs from "node:fs";
import path from "node:path";
import { ensure, dbPath } from "./sqlite-index.js";

export const PINYIN_FILE = "pinyin.tsv";

// 弱候选在 BM25 里的降权系数（同义词是 0.3、原词是 1）
export const PY_WEIGHT = (() => {
  const v = Number(process.env.OC_MEMORY_PY_WEIGHT);
  return Number.isFinite(v) && v >= 0 ? v : 0.25;
})();

const CJK_ONLY = /^[\u4e00-\u9fff]+$/;

function num(name, dflt, min = 0) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= min ? v : dflt;
}

function familyMax() {
  return num("OC_MEMORY_PY_FAMILY_MAX", 12, 1);
}

function famTtl() {
  return num("OC_MEMORY_PY_TTL", 600_000);
}

function maxTokens() {
  return num("OC_MEMORY_PY_MAXTOKENS", 200_000, 1);
}

/** 生词闸阈值：查询词 df ≤ 该值才折叠（默认 2；=0 即回到「只在语料里不存在时折叠」的旧行为） */
function maxDf() {
  return num("OC_MEMORY_PY_MAXDF", 2);
}

/** OC_MEMORY_PY=0/off/false 时整体关闭 */
export function pinyinOff() {
  const v = String(process.env.OC_MEMORY_PY || "").trim().toLowerCase();
  return v === "0" || v === "off" || v === "false";
}

/**
 * 旧行为逃生口：OC_MEMORY_PY_ALWAYS=1/true 时无条件注入同音候选（不管第一遍是不是 direct）。
 * 默认关——按需触发，回执已经是 direct 时省掉建族与第二遍打分。
 */
export function alwaysHomophones() {
  const v = String(process.env.OC_MEMORY_PY_ALWAYS || "").trim().toLowerCase();
  return v === "1" || v === "true";
}

const cache = new Map(); // bookDir → { sig, state }

/**
 * 读取 pinyin.tsv 并缓存（按文件 mtime+size 失效，和 loadSynonyms 同一套签名写法）。
 * @returns {{file:string, enabled:boolean, chars:Map<string,string>, error:string}}
 */
export function loadPinyin(bookDir) {
  const file = bookDir ? path.join(bookDir, PINYIN_FILE) : "";
  let sig = "none";
  if (file) {
    try {
      const st = fs.statSync(file);
      sig = `${Math.round(st.mtimeMs)}:${st.size}`;
    } catch {
      sig = "none";
    }
  }
  const key = bookDir || "";
  const hit = cache.get(key);
  if (hit && hit.sig === sig) return hit.state;

  const chars = new Map();
  let error = "";
  if (sig !== "none") {
    try {
      const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
      for (const line of raw.split(/\r?\n/)) {
        if (!line || line.startsWith("#")) continue;
        const tab = line.indexOf("\t");
        if (tab <= 0) continue;
        const syl = line.slice(0, tab).trim();
        if (!syl || syl === "?") continue; // 末行「多音字名单」不是音节表
        for (const ch of line.slice(tab + 1)) {
          if (!ch.trim() || chars.has(ch)) continue;
          chars.set(ch, syl);
        }
      }
      if (!chars.size) error = "pinyin.tsv 里没有可用的音节行";
    } catch (e) {
      error = "读取失败：" + String((e && e.message) || e).slice(0, 80);
    }
  }
  const state = { file, enabled: chars.size > 0, chars, error };
  cache.set(key, { sig, state });
  return state;
}

/** token → 音节串（2~4 字、全中文、每个字都在表里才给值，否则 null） */
export function pyKey(tok, chars) {
  const t = String(tok ?? "");
  if (t.length < 2 || t.length > 4 || !CJK_ONLY.test(t)) return null;
  let out = "";
  for (const ch of t) {
    const syl = chars.get(ch);
    if (!syl) return null;
    out += syl;
  }
  return out;
}

const famCache = new Map(); // bookDir → { at, sig, state }
const warned = new Set();

/**
 * 语料变更信号：索引库文件的 mtime+size（一次 stat，~0.5ms）。
 * 语料变了 → sqlite-index.sync 写库 → 文件 mtime/size 变；语料没变 → 文件不动。
 * @returns {string} "mtime:size"；库文件还不存在时返回 "none"
 */
function corpusSig(bookDir) {
  try {
    const st = fs.statSync(dbPath(bookDir));
    return `${Math.round(st.mtimeMs)}:${st.size}`;
  } catch {
    return "none";
  }
}

/** 查询里的整段中文（tokenize 只在整段 ≤4 字时才把整段当 token；这里按同样口径切） */
export function queryRuns(query) {
  const out = new Set();
  for (const m of String(query ?? "").toLowerCase().matchAll(/[\u4e00-\u9fff]{2,}/g)) out.add(m[0]);
  return out;
}

// ---- 同音族的惰性持久化 ----
// 为什么需要：建族要 `SELECT tok,count(*) FROM toks GROUP BY tok` 再给 11 万个 token 算拼音串，
// 实测冷建 1.2s。进程内缓存能省，但每开一个新进程都要重来一遍（related 查询进程级增量 +500ms 就是这么来的）。
// 落盘到索引库旁边（与库同生命周期、不进记忆册、不参与 git），按库文件 sig 失效；进程内只读一次。
//
// 格式（TSV，首行是头）：#{"ver":2,"sig":"…","tokens":n,"families":n,"dropped":n}\n pyKey<TAB>tok:df,tok:df,…
// 每行同时存 df，生词闸的阈值因此在读取处生效：改 OC_MEMORY_PY_MAXDF 不需要重建族表。
// ver 变了（或旧族表没有 ver）就整张作废重建一次——旧格式没有 df，判不出闸门，宁可重建一次。
// 读取不做全量 parse：只留原始字符串，get(k) 用 indexOf 定位（约 1.4MB，一次 <1ms），
// 因为一次查询最多问 10 来个 pyKey，全量 JSON.parse 实测要 77ms，正好超预算。
const FAM_HEAD = /^#(\{.*\})\n/;
const FAM_VER = 2;

function famSidecar(bookDir) {
  return dbPath(bookDir).replace(/\.db$/, ".py.tsv");
}

/** 惰性族表：size + get(k)，get 的返回与内存态一致（[{tok,df}]，族内 df 降序） */
class LazyFam {
  constructor(raw, head) {
    this.raw = raw; // 已去掉头行
    this.size = Number(head.families) || 0;
    this.tokens = Number(head.tokens) || 0;
    this.dropped = Number(head.dropped) || 0;
  }
  get(k) {
    const i = this.raw.indexOf("\n" + k + "\t");
    if (i < 0) return undefined;
    const from = i + k.length + 2;
    const to = this.raw.indexOf("\n", from);
    const line = this.raw.slice(from, to < 0 ? undefined : to);
    if (!line) return [];
    return line.split(",").map((s) => {
      const c = s.lastIndexOf(":");
      if (c <= 0) return { tok: s, df: 0 };
      return { tok: s.slice(0, c), df: Number(s.slice(c + 1)) || 0 };
    });
  }
}

/** 读落盘族表；sig 对不上 / 版本不对 / 文件坏了都返回 null（回落到重建） */
function readFamSidecar(bookDir, sig) {
  try {
    const raw = fs.readFileSync(famSidecar(bookDir), "utf8");
    const m = FAM_HEAD.exec(raw);
    if (!m) return null;
    const head = JSON.parse(m[1]);
    if (head.ver !== FAM_VER) return null; // 旧格式没有 df，判不了生词闸，重建一次
    if (head.sig !== sig) return null; // 语料变了，旧族表作废
    const fam = new LazyFam("\n" + raw.slice(m[0].length), head);
    return { enabled: true, fam, tokens: fam.tokens, families: fam.size, dropped: fam.dropped, error: "" };
  } catch {
    return null;
  }
}

/** 落盘（best effort；写失败只影响下次启动要不要重建，不影响本次结果） */
function writeFamSidecar(bookDir, sig, st) {
  try {
    const lines = [`#${JSON.stringify({ ver: FAM_VER, sig, tokens: st.tokens, families: st.families, dropped: st.dropped })}`];
    for (const [k, list] of st.fam) lines.push(`${k}\t${list.map((e) => `${e.tok}:${e.df}`).join(",")}`);
    const file = famSidecar(bookDir);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, lines.join("\n") + "\n");
    fs.renameSync(tmp, file);
  } catch {
    /* ignore */
  }
}

/**
 * 语料侧的同音族：Map<pyKey, [{tok, df}]>（族内按 df 降序，rank 时按此顺序做稳定排序的次序）。
 * df 随族表一起带着走：生词闸要按阈值判 df，但阈值随时可调，所以 df 必须留在数据里而不是凝进族里。
 * 缓存三级：进程内 TTL（零 IO）→ 库文件 sig 未变（一次 stat）→ 落盘族表（一次读文件）→ 全量重建。
 * @returns {{enabled:boolean, fam:Map<string,Array<{tok:string,df:number}>>, tokens:number, families:number, dropped:number, error:string}}
 */
export function buildHomophoneIndex(bookDir, piny) {
  const py = piny || loadPinyin(bookDir);
  const empty = (error) => ({ enabled: false, fam: new Map(), tokens: 0, families: 0, dropped: 0, error });
  if (!py.enabled) return empty(py.error || "没有拼音表");
  if (!bookDir) return empty("没有记忆册目录");

  const hit = famCache.get(bookDir);
  // 先看便宜信号（一次 stat），再看 TTL：语料一变（库 mtime 变）必须立刻作废，
  // 不能拿「TTL 还没过期」当理由沿用旧族——否则新写的记忆页要等最多 10 分钟才可能被同音折叠命中。
  const sig = corpusSig(bookDir);
  if (hit && sig !== "none" && hit.sig === sig) {
    hit.at = Date.now(); // 库没动过 → 族还是那一份，只续 TTL
    return hit.state;
  }
  // 库文件暂时读不到（被锁/正在重建）：TTL 内先沿用旧族，别每查一次都全量重建
  if (hit && sig === "none" && Date.now() - hit.at < famTtl()) return hit.state;
  if (sig !== "none") {
    const saved = readFamSidecar(bookDir, sig);
    if (saved) {
      famCache.set(bookDir, { at: Date.now(), sig, state: saved });
      return saved;
    }
  }

  let db = null;
  try {
    db = ensure(bookDir);
  } catch {
    db = null;
  }
  if (!db) {
    const st = empty("索引不可用");
    famCache.set(bookDir, { at: Date.now(), sig, state: st });
    return st;
  }

  let rows = [];
  try {
    // df 只用于族内排序（同音族里哪个词更常见），不影响任何回执口径
    rows = db.prepare("SELECT tok, count(*) AS df FROM toks GROUP BY tok").all();
  } catch {
    rows = [];
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }

  const cand = rows.filter((r) => r.tok.length >= 2 && r.tok.length <= 4 && CJK_ONLY.test(r.tok));
  const cap = maxTokens();
  if (cand.length > cap) {
    // 太大就别建族，免得每次查询都扫全表；只记一条警告
    const tag = `${bookDir}|${cand.length}`;
    if (!warned.has(tag)) {
      warned.add(tag);
      console.error(`oc-memoir pinyin: token 数 ${cand.length} 超过 OC_MEMORY_PY_MAXTOKENS=${cap}，本次不建同音族`);
    }
    const st = { enabled: false, fam: new Map(), tokens: cand.length, families: 0, dropped: 0, error: "超过 token 上限" };
    famCache.set(bookDir, { at: Date.now(), sig: corpusSig(bookDir), state: st });
    return st;
  }

  const groups = new Map(); // pyKey → [{tok, df}]
  for (const r of cand) {
    const k = pyKey(r.tok, py.chars);
    if (!k) continue;
    let list = groups.get(k);
    if (!list) {
      list = [];
      groups.set(k, list);
    }
    list.push({ tok: r.tok, df: Number(r.df) || 0 });
  }

  const max = familyMax();
  const fam = new Map();
  let dropped = 0;
  for (const [k, list] of groups) {
    // 泛词保护：同音成员太多的族整族丢弃（中国/实验这类折叠出去只会污染候选）
    if (list.length > max) {
      dropped += 1;
      continue;
    }
    list.sort((a, b) => b.df - a.df || (a.tok < b.tok ? -1 : a.tok > b.tok ? 1 : 0));
    fam.set(k, list);
  }

  const st = { enabled: true, fam, tokens: cand.length, families: fam.size, dropped, error: "" };
  // 建完之后再取一次信号：ensure() 若刚做过增量同步，库文件 mtime 已经变了，
  // 用建之前那个 sig 存进缓存会在下一次调用时误判成「语料变了」而白重建一遍。
  const doneSig = corpusSig(bookDir);
  famCache.set(bookDir, { at: Date.now(), sig: doneSig, state: st });
  writeFamSidecar(bookDir, doneSig, st); // 供下一个进程直接读，省掉这 1.2s
  return st;
}

/**
 * 查询侧扩展：只对「原始查询 token」展开（不对同义词扩展结果二次扩散）。
 * 两道闸（见文件头）：① 查询词 df ≤ 阈值（默认 2）才折叠；② 只折叠整段词（2~4 字），不折叠滑窗碎片。
 * 每个 token 最多取 2 个同族词，优先取与原文逐位更接近的（同音不同字，越靠前越像原意）。
 * @param {string[]} rawTokens 原始查询 token（tokenize 结果）
 * @param {string} bookDir 记忆册目录
 * @param {string} [query] 原始查询串；不给就只过生词闸、不过整词闸（直接调 API 的场合）
 * @returns {{extra:string[], weak:Set<string>, pairs:Array<[string,string]>}}
 *          extra = 要并进 tokens 的词；weak = 这些词（打分降权用）；pairs = 展示用 a→b
 */
export function expandHomophones(rawTokens, bookDir, query) {
  const extra = [];
  const weak = new Set();
  const pairs = [];
  const list = Array.isArray(rawTokens) ? rawTokens : [];
  if (pinyinOff() || !list.length || !bookDir) return { extra, weak, pairs };

  const runs = query === undefined || query === null ? null : queryRuns(query);
  // 逃生口 OC_MEMORY_PY_ALWAYS=1：连两道闸一起绕过，回到旧的无条件注入（出问题时用来对比/回退）
  const unconditional = alwaysHomophones();

  const py = loadPinyin(bookDir);
  if (!py.enabled) return { extra, weak, pairs };

  // 闸② 免费（纯字符串），所以先过它：长句里一个整段词都没有时，连族表都不用读。
  // 「帮我看下这段代码为什么要加锁」「服务网格要怎么落地」这类自然语言查询因此零额外开销。
  const pending = [];
  for (const tok of list) {
    const k = pyKey(tok, py.chars);
    if (!k) continue;
    if (!unconditional && runs && !runs.has(tok)) continue;
    pending.push({ tok, k });
  }
  if (!pending.length) return { extra, weak, pairs };

  const idx = buildHomophoneIndex(bookDir, py);
  if (!idx.enabled || !idx.fam.size) return { extra, weak, pairs };

  const perToken = num("OC_MEMORY_PY_PER_TOKEN", 2, 1);
  const maxDfLimit = maxDf();
  const have = new Set(list);
  const share = (a, b) => {
    let same = 0;
    let pos = 0;
    for (let i = 0; i < a.length; i++) {
      if (!b.includes(a[i])) continue;
      same += 1;
      if (b[i] === a[i]) pos += 1;
    }
    return pos * 100 + same;
  };
  for (const { tok, k } of pending) {
    const family = idx.fam.get(k);
    if (!family || !family.length) continue;
    // 闸①：查询词的 df ≤ 阈值才折叠。df 从族表里取（族成员都带 df）；不在族里 ⇔ df=0。
    // df ≥ 3 的才是真·已知词（已在语料里反复出现的原词），字面命中有力得多，折出去只会拉进无关页。
    // df 1~2 仍然按错字处理：语料里出现一两次不足以证明「这是用户想打的那个词」。
    if (!unconditional) {
      const self = family.find((e) => e.tok === tok);
      if ((self ? self.df : 0) > maxDfLimit) continue;
    }
    // 族内先按 df 排好，这里对「与原文的相近度」做稳定排序（V8 的 sort 稳定），同分保持 df 次序
    const ranked = family
      .filter((e) => !have.has(e.tok) && !weak.has(e.tok))
      .sort((a, b) => share(tok, b.tok) - share(tok, a.tok));
    for (const e of ranked.slice(0, perToken)) {
      weak.add(e.tok);
      extra.push(e.tok);
      pairs.push([tok, e.tok]);
    }
  }
  return { extra: [...new Set(extra)], weak, pairs };
}
