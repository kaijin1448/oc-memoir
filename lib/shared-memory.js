import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function defaultHome() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir() || "";
}

export function expandHomeDir(value, home = defaultHome()) {
  const input = String(value || "").trim();
  if (!home) return input;
  if (input === "~") return home;
  if (input.startsWith("~/") || input.startsWith("~\\")) return path.join(home, input.slice(2));
  return input;
}

/** OpenCode configuration directory (~/.config/opencode or OPENCODE_CONFIG_DIR). */
export function openCodeConfigDir(home = defaultHome()) {
  const envDir = String(process.env.OPENCODE_CONFIG_DIR || "").trim();
  if (envDir) return path.resolve(expandHomeDir(envDir, home));
  const xdg = String(process.env.XDG_CONFIG_HOME || "").trim();
  if (xdg) return path.resolve(expandHomeDir(xdg, home), "opencode");
  return home ? path.join(home, ".config", "opencode") : "";
}

/**
 * Shared memory book: ~/.agents/memory (e.g. %USERPROFILE%\.agents\memory).
 * Both OpenCode and DSH resolve this exact path regardless of where the plugin
 * code itself is installed (plugins/ dir, source checkout, npm link, bundle).
 * Override with OC_MEMORY_SHARED_DIR.
 */
export function sharedMemoryDir(home = defaultHome()) {
  const override = String(process.env.OC_MEMORY_SHARED_DIR || "").trim();
  if (override) return path.resolve(expandHomeDir(override, home));
  return home ? path.resolve(home, ".agents", "memory") : "";
}

/** Previous shared default (v1.11.0–v1.11.1): ~/memory. */
export function previousSharedMemoryDir(home = defaultHome()) {
  return home ? path.resolve(home, "memory") : "";
}

/** Previous OpenCode-only default: ~/.config/opencode/memory. */
export function legacyOpenCodeMemoryDir(home = defaultHome()) {
  const configDir = openCodeConfigDir(home);
  return configDir ? path.join(configDir, "memory") : "";
}

function dirStats(root) {
  let files = 0;
  let bytes = 0;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile()) {
        files += 1;
        bytes += fs.statSync(p).size;
      }
    }
  };
  walk(root);
  return { files, bytes };
}

/**
 * Move the legacy OpenCode-only memory book to the shared location.
 * Never overwrites an existing destination: if target already exists, both are kept.
 * Prefers an atomic directory rename; falls back to verified copy on cross-volume or lock errors.
 */
export function migrateLegacyMemory({
  home = defaultHome(),
  target = sharedMemoryDir(home),
  legacy = null,
  log = () => {},
} = {}) {
  const rawList = Array.isArray(legacy) ? legacy : legacy ? [legacy] : [previousSharedMemoryDir(home), legacyOpenCodeMemoryDir(home)];
  const candidates = rawList.filter(Boolean).map((p) => path.resolve(expandHomeDir(String(p), home)));
  const targetResolved = target ? path.resolve(expandHomeDir(String(target), home)) : "";
  if (!targetResolved || candidates.length === 0) return { migrated: false, reason: "same-or-empty-path", target: targetResolved, legacy: candidates[0] || "" };
  if (fs.existsSync(targetResolved)) return { migrated: false, reason: "target-exists", target: targetResolved, legacy: candidates[0] };

  const found = candidates.find((c) => {
    if (c === targetResolved) return false;
    try { return fs.statSync(c).isDirectory(); } catch { return false; }
  });
  if (!found) return { migrated: false, reason: "legacy-missing", target: targetResolved, legacy: candidates[0] };

  try {
    fs.mkdirSync(path.dirname(targetResolved), { recursive: true });
    try {
      fs.renameSync(found, targetResolved);
      log("migrated memory book: " + found + " -> " + targetResolved);
      return { migrated: true, reason: "migrated", target: targetResolved, legacy: found };
    } catch (renameError) {
      const before = dirStats(found);
      fs.cpSync(found, targetResolved, { recursive: true, force: false, errorOnExist: true });
      const after = dirStats(targetResolved);
      if (after.files !== before.files || after.bytes !== before.bytes) {
        throw new Error("copy verification mismatch: " + before.files + "/" + before.bytes + " vs " + after.files + "/" + after.bytes);
      }
      try {
        fs.rmSync(found, { recursive: true, force: true });
        log("migrated memory book by verified copy: " + found + " -> " + targetResolved);
      } catch (cleanupError) {
        log("memory copied to " + targetResolved + ", legacy cleanup deferred; rename error was " + (renameError?.code || renameError?.message));
      }
      return { migrated: true, reason: "copied", target: targetResolved, legacy: found };
    }
  } catch (error) {
    log("memory migration failed: " + (error?.message || error));
    return { migrated: false, reason: "migration-failed", target: targetResolved, legacy: found, error: String(error?.message || error) };
  }
}
