// lib/llm.js — 共享 LLM 客户端（零第三方依赖：只用 node 内建 fetch / AbortController）
//
// 定位：给「增益功能」（查询侧扩展等）调网关用。增益功能失灵不能拖垮检索，
// 所以这里任何失败都只返回 ok:false，不抛异常、不写 stdout、不把 key 落到任何文件。
//
// 配置优先级：环境变量 > <book>/.llm.json > 默认值
//   OC_MEMORY_LLM_BASE / OC_MEMORY_LLM_MODEL / OC_MEMORY_LLM_KEY
//   OC_MEMORY_LLM=0|off|false   全局关断：chatOnce 立即返回，不发请求、不读 auth.json
//   OC_MEMORY_AUTH_FILE         覆盖 auth.json 路径（测试用；设了就只认这一个）
//   OC_MEMORY_DEBUG=1           调用结果追加到 %TEMP%/oc-memoir/llm.log
//
// 熔断：连续 2 次失败 → 10 分钟内直接返回 ok:false,reason:"breaker"。
// 404（模型不存在）按回退链换模型再试；5xx / 429 / 网络错误重试 1 次（300ms 后）。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_BASE = "http://127.0.0.1:3001/v1";
const DEFAULT_MODEL = "example-model";
const DEFAULT_PROVIDER = "example-provider";
const MODEL_CHAIN_TAIL = ["example-model"];

const BREAKER_FAILS = 2;
const BREAKER_MS = 10 * 60 * 1000;
const RETRY_DELAY_MS = 300;

let breakerUntil = 0;
let consecutiveFails = 0;
let resolvedModel = ""; // 回退链成功后记住能用的模型

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function truthyOff(v) {
  const s = String(v ?? "").trim().toLowerCase();
  return s === "0" || s === "off" || s === "false" || s === "no";
}

/** 全局关断：OC_MEMORY_LLM=0|off|false */
export function llmOff() {
  return truthyOff(process.env.OC_MEMORY_LLM);
}

export function breakerOpen() {
  return Date.now() < breakerUntil;
}

/** 测试用：清掉熔断与失败计数（不改配置、不发请求） */
export function resetBreaker() {
  breakerUntil = 0;
  consecutiveFails = 0;
  resolvedModel = "";
}

export function resolvedModelName() {
  return resolvedModel;
}

function normBase(b) {
  const s = String(b || "").trim().replace(/\/+$/, "");
  return s || DEFAULT_BASE;
}

function readLlmFile(bookDir) {
  if (!bookDir) return {};
  const file = path.join(bookDir, ".llm.json");
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    if (j && typeof j === "object") return j;
  } catch {
    /* 缺文件 / 坏 JSON 都按默认值走 */
  }
  return {};
}

function homeDir() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

/** auth.json 候选路径：显式覆盖 > .config/opencode > .local/share/opencode（opencode 2.x 实际位置） */
function authFileCandidates() {
  const explicit = String(process.env.OC_MEMORY_AUTH_FILE || "").trim();
  if (explicit) return [path.resolve(explicit)];
  const home = homeDir();
  return [
    path.join(home, ".config", "opencode", "auth.json"),
    path.join(home, ".local", "share", "opencode", "auth.json"),
  ];
}

/** 从 auth.json 里按 provider 取 key：认 {"p":{"type":"api","key":"sk-.."}} 与 {"p":"sk-.."} */
function keyFromAuth(file, provider) {
  let j;
  try {
    j = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return "";
  }
  if (!j || typeof j !== "object") return "";
  const entry = j[provider];
  const pick = (v) => {
    if (typeof v === "string") return v.trim();
    if (v && typeof v === "object") {
      for (const k of ["key", "apiKey", "api_key", "token"]) {
        if (typeof v[k] === "string" && v[k].trim()) return v[k].trim();
      }
    }
    return "";
  };
  const direct = pick(entry);
  if (direct) return direct;
  // provider 名对不上时（例如 example-provider-gpt），退一步取任意一个能用的 api key
  for (const k of Object.keys(j)) {
    const v = pick(j[k]);
    if (v) return v;
  }
  return "";
}

/**
 * 解析配置。bookDir 可传 ""：那就只吃环境变量 + auth.json。
 * 返回 { ok, base, model, key, provider, source:{base,model,key}, error, reason }
 * 注意：key 只在内存里，不落盘、不写 stdout。
 */
export function llmConfig(bookDir = "") {
  const file = readLlmFile(bookDir);
  const source = { base: "default", model: "default", key: "" };
  let base = DEFAULT_BASE;
  let model = DEFAULT_MODEL;
  const provider = String(
    process.env.OC_MEMORY_LLM_PROVIDER || file.provider || DEFAULT_PROVIDER,
  ).trim() || DEFAULT_PROVIDER;

  if (typeof file.base === "string" && file.base.trim()) {
    base = file.base.trim();
    source.base = "file";
  }
  if (typeof file.model === "string" && file.model.trim()) {
    model = file.model.trim();
    source.model = "file";
  }

  const envBase = String(process.env.OC_MEMORY_LLM_BASE || "").trim();
  if (envBase) {
    base = envBase;
    source.base = "env";
  }
  const envModel = String(process.env.OC_MEMORY_LLM_MODEL || "").trim();
  if (envModel) {
    model = envModel;
    source.model = "env";
  }

  let key = String(process.env.OC_MEMORY_LLM_KEY || "").trim();
  if (key) {
    source.key = "env";
  } else {
    for (const f of authFileCandidates()) {
      const k = keyFromAuth(f, provider);
      if (k) {
        key = k;
        source.key = "auth:" + f;
        break;
      }
    }
  }

  const ok = !!key;
  return {
    ok,
    base: normBase(base),
    model,
    key,
    provider,
    source,
    error: ok ? "" : "no-key",
    reason: ok ? "" : "no-key",
  };
}

function debugLog(line) {
  if (String(process.env.OC_MEMORY_DEBUG || "") !== "1") return;
  try {
    const dir = path.join(os.tmpdir(), "oc-memoir");
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "llm.log"), `${new Date().toISOString()} ${line}\n`, "utf8");
  } catch {
    /* 日志失败不影响调用 */
  }
}

/** 从模型输出里抠第一个 JSON 对象：先剥 ``` 围栏，再按花括号配平截取 */
export function parseJsonLoose(text) {
  const s = String(text || "")
    .replace(/```json/gi, "")
    .replace(/```/g, "");
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== "{") continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = i; j < s.length; j++) {
      const c = s[j];
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(s.slice(i, j + 1));
          } catch {
            break; // 这一段不合法，从下一个 { 重新试
          }
        }
      }
    }
  }
  return null;
}

async function attemptOnce({ cfg, model, messages, temperature, timeoutMs, fetchImpl }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${cfg.base}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${cfg.key}`,
      },
      body: JSON.stringify({ model, messages, temperature }),
      signal: ctrl.signal,
    });
    const status = Number(res && res.status) || 0;
    if (!res || res.ok !== true) {
      try {
        if (res && typeof res.text === "function") await res.text();
      } catch {
        /* 排空 body 失败无所谓 */
      }
      const retryable = status === 429 || status >= 500;
      const reason =
        status === 404
          ? "model-not-found"
          : status === 429
            ? "rate-limited"
            : status > 0
              ? `http-${status}`
              : "unreachable";
      return { ok: false, status, reason, retryable, modelNotFound: status === 404 };
    }
    let j;
    try {
      j = await res.json();
    } catch {
      return { ok: false, status, reason: "bad-json", retryable: false };
    }
    const msg = j && j.choices && j.choices[0] && j.choices[0].message;
    const text = msg && typeof msg.content === "string" ? msg.content : "";
    if (!text.trim()) return { ok: false, status, reason: "empty", retryable: false };
    return { ok: true, text, status, reason: "" };
  } catch (e) {
    const aborted = !!(e && (e.name === "AbortError" || e.code === "ABORT_ERR"));
    return {
      ok: false,
      status: 0,
      reason: aborted ? "timeout" : "unreachable",
      retryable: true,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 单次对话。永不抛异常。
 * 返回 { ok, text, model, status, ms, reason }
 */
export async function chatOnce(opts = {}) {
  const started = Date.now();
  const messages = Array.isArray(opts.messages) ? opts.messages : [];
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 3500;
  const temperature = typeof opts.temperature === "number" ? opts.temperature : 0;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const fail = (reason, model, status = 0) => ({
    ok: false,
    text: "",
    model: model || "",
    status,
    ms: Date.now() - started,
    reason,
  });

  if (llmOff()) return fail("off", "", 0);
  if (breakerOpen()) return fail("breaker", "", 0);

  const cfg = llmConfig(opts.bookDir || "");
  if (!cfg.ok) return fail("no-key", cfg.model, 0);
  if (typeof fetchImpl !== "function") return fail("no-fetch", cfg.model, 0);

  const head = String(opts.model || resolvedModel || cfg.model || "").trim();
  const chain = [...new Set([head, ...MODEL_CHAIN_TAIL].filter(Boolean))];

  let last = { ok: false, reason: "unreachable", status: 0 };
  let lastModel = chain[0] || cfg.model;

  for (const model of chain) {
    lastModel = model;
    let r = await attemptOnce({ cfg, model, messages, temperature, timeoutMs, fetchImpl });
    if (!r.ok && r.retryable) {
      await sleep(RETRY_DELAY_MS);
      r = await attemptOnce({ cfg, model, messages, temperature, timeoutMs, fetchImpl });
    }
    if (r.ok) {
      resolvedModel = model;
      consecutiveFails = 0;
      const out = { ok: true, text: r.text, model, status: r.status, ms: Date.now() - started, reason: "" };
      debugLog(`ok model=${model} status=${r.status} ms=${out.ms}`);
      return out;
    }
    last = r;
    debugLog(`fail model=${model} status=${r.status} reason=${r.reason}`);
    if (!r.modelNotFound) break; // 只有 404 才换模型，其他错误直接收工
  }

  consecutiveFails += 1;
  if (consecutiveFails >= BREAKER_FAILS) {
    breakerUntil = Date.now() + BREAKER_MS;
    consecutiveFails = 0;
    debugLog("breaker open 10min");
  }
  return {
    ok: false,
    text: "",
    model: lastModel,
    status: Number(last.status) || 0,
    ms: Date.now() - started,
    reason: last.reason || "failed",
  };
}

/** chatOnce + 抠 JSON。失败一律 null，不抛。 */
export async function chatJson(opts = {}) {
  const r = await chatOnce(opts);
  if (!r.ok) return null;
  return parseJsonLoose(r.text);
}
