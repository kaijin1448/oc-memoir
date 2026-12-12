// lib/backup.js — 记忆册备份：tar → 可选 gzip → 可选 AES-256-GCM 加密，附 sha256
//
// 为什么自己写 tar：Windows 的 bsdtar 对 UTF-8 文件名/符号链接不可靠（见工程教训）。
// 这里只打普通文件，ustar 头 + 512 对齐，够用且跨平台。
//
// 加密：口令从环境变量读（不落命令历史），scrypt 派生密钥，AES-256-GCM。
// 文件布局 V1：magic "OCMB1" + salt(16) + iv(12) + tag(16) + ciphertext
// 文件布局 V2：magic "OCMB2" + hint_len(2-BE) + hint(UTF-8) + salt(16) + iv(12) + tag(16) + ciphertext

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";

const SKIP = new Set([".git", ".state", "node_modules", "dist", "build", ".svn", ".hg"]);

function walk(dir, base, out) {
  let items = [];
  try {
    items = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const it of items) {
    if (it.name.startsWith(".") && it.name !== ".gitignore") continue;
    if (SKIP.has(it.name)) continue;
    const p = path.join(dir, it.name);
    if (it.isDirectory()) walk(p, base, out);
    else if (it.isFile()) out.push(path.relative(base, p).replace(/\\/g, "/"));
  }
}

function pad512(buf) {
  const rem = buf.length % 512;
  return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(512 - rem)]);
}

function tarHeader(name, size, mtimeSec) {
  const h = Buffer.alloc(512, 0);
  let n = name;
  let prefix = "";
  if (Buffer.byteLength(n) > 100) {
    const i = n.lastIndexOf("/", 155);
    if (i > 0) {
      prefix = n.slice(0, i);
      n = n.slice(i + 1);
    }
  }
  h.write(n, 0, 100, "utf8");
  h.write("000644 \0", 100, 8, "ascii"); // mode
  h.write("000000 \0", 108, 8, "ascii"); // uid
  h.write("000000 \0", 116, 8, "ascii"); // gid
  h.write(size.toString(8).padStart(11, "0") + " ", 124, 12, "ascii");
  h.write(mtimeSec.toString(8).padStart(11, "0") + " ", 136, 12, "ascii");
  h.write("        ", 148, 8, "ascii"); // chksum placeholder
  h.write("0", 156, 1, "ascii"); // typeflag
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  if (prefix) h.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i];
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return h;
}

function makeTar(bookDir) {
  const files = [];
  walk(bookDir, bookDir, files);
  files.sort();
  const chunks = [];
  for (const rel of files) {
    const abs = path.join(bookDir, rel);
    let st;
    let data;
    try {
      st = fs.statSync(abs);
      data = fs.readFileSync(abs);
    } catch {
      continue;
    }
    chunks.push(tarHeader(rel, data.length, Math.floor(st.mtimeMs / 1000)));
    chunks.push(pad512(data));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return { tar: Buffer.concat(chunks), files: files.length };
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function encrypt(buf, passphrase, hint = "") {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(buf), c.final()]);
  const tag = c.getAuthTag();
  
  // V2 格式：支持口令提示
  const hintBuf = hint ? Buffer.from(String(hint).slice(0, 1024), "utf8") : Buffer.alloc(0);
  const hintLen = Buffer.allocUnsafe(2);
  hintLen.writeUInt16BE(hintBuf.length, 0);
  
  return Buffer.concat([Buffer.from("OCMB2", "ascii"), hintLen, hintBuf, salt, iv, tag, ct]);
}

export function decrypt(buf, passphrase) {
  const magic = buf.slice(0, 5).toString("ascii");
  
  // V1 格式（OCMB1）
  if (magic === "OCMB1") {
    const salt = buf.slice(5, 21);
    const iv = buf.slice(21, 33);
    const tag = buf.slice(33, 49);
    const ct = buf.slice(49);
    const key = crypto.scryptSync(passphrase, salt, 32);
    const d = crypto.createDecipheriv("aes-256-gcm", key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]);
  }
  
  // V2 格式（OCMB2）：跳过提示，解析加密数据
  if (magic === "OCMB2") {
    const hintLen = buf.readUInt16BE(5);
    const offset = 7 + hintLen; // magic(5) + len(2) + hint
    const salt = buf.slice(offset, offset + 16);
    const iv = buf.slice(offset + 16, offset + 28);
    const tag = buf.slice(offset + 28, offset + 44);
    const ct = buf.slice(offset + 44);
    const key = crypto.scryptSync(passphrase, salt, 32);
    const d = crypto.createDecipheriv("aes-256-gcm", key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]);
  }
  
  throw new Error("not-encrypted-archive");
}

/**
 * 生成备份。
 * @param {string} bookDir
 * @param {{outDir?:string, passphrase?:string, hint?:string, gzip?:boolean, keep?:number}} opts
 */
export function backup(bookDir, { outDir, passphrase = "", hint = "", gzip = true, keep = 0 } = {}) {
  if (!bookDir || !fs.existsSync(bookDir)) return { ok: false, reason: "no-book" };
  const dir = outDir || path.join(bookDir, "..", "oc-memoir-backups");
  fs.mkdirSync(dir, { recursive: true });
  const { tar, files } = makeTar(bookDir);
  let payload = gzip ? zlib.gzipSync(tar) : tar;
  let ext = gzip ? ".tar.gz" : ".tar";
  if (passphrase) {
    payload = encrypt(payload, passphrase, hint);
    ext += ".enc";
  }
  const file = path.join(dir, `oc-memoir-${stamp()}${ext}`);
  const sha = crypto.createHash("sha256").update(payload).digest("hex");
  fs.writeFileSync(file, payload);
  fs.writeFileSync(file + ".sha256", sha + "  " + path.basename(file) + "\n", "utf8");
  const pruned = keep > 0 ? prune(dir, keep) : [];
  return { ok: true, file, bytes: payload.length, files, sha256: sha, encrypted: !!passphrase, hint: hint || undefined, pruned };
}

/** 只保留最新 keep 个备份（连带 .sha256） */
export function prune(dir, keep) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((f) => /^oc-memoir-\d{8}-\d{6}\.tar(\.gz)?(\.enc)?$/.test(f));
  } catch {
    return [];
  }
  names.sort(); // 文件名含时间戳，字典序=时间序
  const drop = names.slice(0, Math.max(0, names.length - keep));
  for (const f of drop) {
    try {
      fs.rmSync(path.join(dir, f), { force: true });
      fs.rmSync(path.join(dir, f + ".sha256"), { force: true });
    } catch {
      /* ignore */
    }
  }
  return drop;
}

function readTar(buf) {
  const out = [];
  let off = 0;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (h[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;
    const name = h.toString("utf8", 0, 100).replace(/\0.*$/, "");
    const prefix = h.toString("utf8", 345, 500).replace(/\0.*$/, "");
    const sizeRaw = h.toString("ascii", 124, 136).replace(/\0.*$/, "").trim();
    const size = parseInt(sizeRaw || "0", 8) || 0;
    const type = h[156] === 0 ? "0" : String.fromCharCode(h[156]);
    off += 512;
    const data = buf.subarray(off, off + size);
    off += Math.ceil(size / 512) * 512;
    if (type === "0") {
      out.push({ name: prefix ? prefix + "/" + name : name, data });
    }
  }
  return out;
}

function safeRel(name) {
  const n = String(name).replace(/\\/g, "/").replace(/^\/+/, "");
  if (!n || n.split("/").some((p) => p === "..")) return "";
  return n;
}

/**
 * 一键还原：解密（如需）→ 解压 → 解 tar → 写到目标目录。
 * 默认写到 book 同级的 oc-memoir-restore-<时间>，不覆盖原书。
 */
export function restore(bookDir, file, { outDir, passphrase = "" } = {}) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return { ok: false, reason: "not-found" };
  }
  
  // 检查是否加密，提取提示
  const magic = buf.subarray(0, 5).toString("ascii");
  let hint = "";
  
  // V2 格式：立即提取 hint（无论是否提供口令）
  if (magic === "OCMB2") {
    const hintLen = buf.readUInt16BE(5);
    if (hintLen > 0) {
      hint = buf.slice(7, 7 + hintLen).toString("utf8");
    }
  }
  
  // 检查是否需要口令
  if (magic === "OCMB1" || magic === "OCMB2") {
    if (!passphrase) {
      return { ok: false, reason: "need-passphrase", hint: hint || undefined };
    }
  }
  
  try {
    if (magic === "OCMB1" || magic === "OCMB2") {
      buf = decrypt(buf, passphrase);
    }
    if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
  } catch (e) {
    return { 
      ok: false, 
      reason: "bad-archive", 
      error: String((e && e.message) || e).slice(0, 120),
      hint: hint || undefined
    };
  }
  const entries = readTar(buf);
  if (!entries.length) return { ok: false, reason: "empty-archive" };
  const target = outDir
    ? path.resolve(String(outDir))
    : path.join(bookDir, "..", `oc-memoir-restore-${stamp()}`);
  let written = 0;
  for (const e of entries) {
    const rel = safeRel(e.name);
    if (!rel) continue;
    const dest = path.join(target, rel);
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, e.data);
      written++;
    } catch {
      /* skip bad entry */
    }
  }
  return { ok: true, outDir: target, files: written };
}

export function defaultOutDir(bookDir) {
  return path.join(bookDir, "..", "oc-memoir-backups");
}

/**
 * 读取加密文件的口令提示（无需解密）。
 * @param {string} file
 * @returns {{ ok: boolean, hint?: string, encrypted?: boolean, version?: string }}
 */
export function getHint(file) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return { ok: false };
  }
  const magic = buf.subarray(0, 5).toString("ascii");
  if (magic === "OCMB1") {
    return { ok: true, encrypted: true, version: "V1", hint: undefined };
  }
  if (magic === "OCMB2") {
    const hintLen = buf.readUInt16BE(5);
    const hint = hintLen > 0 ? buf.slice(7, 7 + hintLen).toString("utf8") : "";
    return { ok: true, encrypted: true, version: "V2", hint: hint || undefined };
  }
  return { ok: true, encrypted: false };
}

const WEAK_PASSWORDS = new Set([
  "123456", "password", "12345678", "qwerty", "123456789", "12345",
  "1234", "111111", "1234567", "dragon", "123123", "baseball", "iloveyou",
  "trustno1", "1234567890", "sunshine", "master", "welcome", "shadow",
  "ashley", "football", "jesus", "michael", "ninja", "mustang", "password1"
]);

/**
 * 检查口令强度。
 * @param {string} pass
 * @returns {{ ok: boolean, score: number, checks: object, advice: string }}
 */
export function checkPasswordStrength(pass) {
  const checks = {
    length: pass.length >= 12,
    entropy: estimateEntropy(pass) >= 60,
    charset: countCharsets(pass) >= 3,
    common: !WEAK_PASSWORDS.has(pass.toLowerCase())
  };
  const score = Object.values(checks).filter(Boolean).length;
  const advice = [];
  if (!checks.length) advice.push("至少12字符");
  if (!checks.charset) advice.push("包含大小写字母+数字+特殊符号至少3类");
  if (!checks.entropy) advice.push("避免简单重复模式");
  if (!checks.common) advice.push("不要使用常见弱口令");
  
  return {
    ok: score >= 3,
    score,
    checks,
    advice: advice.length ? advice.join("；") : "强度良好"
  };
}

function estimateEntropy(s) {
  const pools = [
    /[a-z]/.test(s) ? 26 : 0,
    /[A-Z]/.test(s) ? 26 : 0,
    /[0-9]/.test(s) ? 10 : 0,
    /[^a-zA-Z0-9]/.test(s) ? 32 : 0
  ];
  const poolSize = pools.reduce((a, b) => a + b, 0);
  if (poolSize === 0) return 0;
  return s.length * Math.log2(poolSize);
}

function countCharsets(s) {
  let count = 0;
  if (/[a-z]/.test(s)) count++;
  if (/[A-Z]/.test(s)) count++;
  if (/[0-9]/.test(s)) count++;
  if (/[^a-zA-Z0-9]/.test(s)) count++;
  return count;
}

/** 校验备份完整性（重算 sha256 对比 sidecar） */
export function verify(file) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return { ok: false, reason: "not-found" };
  }
  let want = "";
  try {
    want = fs.readFileSync(file + ".sha256", "utf8").trim().split(/\s+/)[0];
  } catch {
    return { ok: false, reason: "no-sha256" };
  }
  const got = crypto.createHash("sha256").update(buf).digest("hex");
  return { ok: got === want, sha256: got, expected: want };
}

