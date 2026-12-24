// lib/file-lock.js — 跨进程写锁（双 Harness 并发写同一本记忆册用）与原子文件写入
//
// 设计纪律：
//   - 锁文件走 'wx' 原子创建（O_CREAT|O_EXCL），天然跨进程互斥，零第三方依赖。
//   - 进程内可重入（锁深度存 globalThis，模块热重载后依然共享同一张重入表），防止 write → appendAutoRule 自锁死。
//   - 死锁兜底：锁文件 mtime 超过 staleMs（默认 20s）视为属主已死，自动接管；最长等待 timeoutMs（默认 2500ms）
//     超时后降级为无锁执行并交由调用方返回，绝不把用户写记忆卡死。
//   - 原子写：先写同目录临时文件再 rename 覆盖，读者永远读到完整旧版本或完整新版本，读不到半截 JSON。

import fs from "node:fs";
import path from "node:path";

const DEPTH_KEY = Symbol.for("oc-memoir.fileLockDepth");
const SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));
let tmpCounter = 0;

function depthMap() {
  return globalThis[DEPTH_KEY] || (globalThis[DEPTH_KEY] = new Map());
}

export function sleepSync(ms) {
  try { Atomics.wait(SLEEP_VIEW, 0, 0, Math.max(1, Math.round(ms))); } catch { /* ignore */ }
}

export function atomicWriteFileSync(file, content) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, "." + path.basename(file) + "." + process.pid + "." + (++tmpCounter) + ".tmp");
  try {
    fs.writeFileSync(tmp, content, "utf8");
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, file);
        return;
      } catch (e) {
        if (attempt >= 3) {
          // rename 仍失败（极端占用）退回直写，同时尽量清掉临时文件
          try { fs.unlinkSync(tmp); } catch { /* ignore */ }
          fs.writeFileSync(file, content, "utf8");
          return;
        }
        sleepSync(10 * (attempt + 1));
      }
    }
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

export function withFileLock(lockFile, fn, { timeoutMs = 2500, staleMs = 20_000, pollMs = 25 } = {}) {
  const key = process.platform === "win32" ? path.resolve(lockFile).toLowerCase() : path.resolve(lockFile);
  const depths = depthMap();
  const curDepth = depths.get(key) || 0;
  if (curDepth > 0) {
    depths.set(key, curDepth + 1);
    try { return fn(); } finally { depths.set(key, curDepth); }
  }

  const lockDir = path.dirname(lockFile);
  try { fs.mkdirSync(lockDir, { recursive: true }); } catch { /* 降级无锁 */ }

  const deadline = Date.now() + Math.max(100, timeoutMs);
  let fd = null;
  while (Date.now() <= deadline) {
    try {
      fd = fs.openSync(lockFile, "wx");
      try { fs.writeFileSync(fd, String(process.pid) + "\n" + String(Date.now()), "utf8"); } catch { /* ignore */ }
      break;
    } catch (e) {
      if (e && e.code === "EEXIST") {
        try {
          const st = fs.statSync(lockFile);
          if (Date.now() - st.mtimeMs > staleMs) {
            try { fs.unlinkSync(lockFile); } catch { /* 别的进程已删 */ }
            continue;
          }
        } catch { /* stat 失败说明刚好被删，直接重试 */ continue; }
        sleepSync(pollMs);
        continue;
      }
      // 权限等异常 → 不阻塞业务，降级无锁
      fd = null;
      break;
    }
  }

  if (fd === null) return fn(); // 超时或锁不可用 → 降级执行，保证可用性

  depths.set(key, 1);
  try {
    return fn();
  } finally {
    depths.delete(key);
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
  }
}

export function withBookLock(bookDir, fn, opts) {
  if (!bookDir) return fn();
  return withFileLock(path.join(bookDir, ".state", "write.lock"), fn, opts);
}
