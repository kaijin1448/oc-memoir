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
 * Shared memory book: ~/memory (e.g. <user-home>\memory).
 * Both OpenCode and DSH resolve this exact path regardless of where the plugin
 * code itself is installed (plugins/ dir, source checkout, npm link, bundle).
 * Override with OC_MEMORY_SHARED_DIR.
 */
export function sharedMemoryDir(home = defaultHome()) {
  const override = String(process.env.OC_MEMORY_SHARED_DIR || "").trim();
  if (override) return path.resolve(expandHomeDir(override, home));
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
  legacy = legacyOpenCodeMemoryDir(home),
  log = () => {},
} = {}) {
  if (!target || !legacy || path.resolve(target) === path.resolve(legacy)) {
    return { migrated: false, reason: "same-or-empty-path", target, legacy };
  }
  try {
    if (!fs.statSync(legacy).isDirectory()) return { migrated: false, reason: "legacy-missing", target, legacy };
  } catch {
    return { migrated: false, reason: "legacy-missing", target, legacy };
  }
  if (fs.existsSync(target)) {
    return { migrated: false, reason: "target-exists", target, legacy };
  }

  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      fs.renameSync(legacy, target);
      log(`migrated memory book: ${legacy} -> ${target}`);
      return { migrated: true, reason: "migrated", target, legacy };
    } catch (renameError) {
      // Fallback for cross-device links or transient directory handles.
      const before = dirStats(legacy);
      fs.cpSync(legacy, target, { recursive: true, force: false, errorOnExist: true });
      const after = dirStats(target);
      if (after.files !== before.files || after.bytes !== before.bytes) {
        throw new Error(`copy verification mismatch: ${before.files}/${before.bytes} vs ${after.files}/${after.bytes}`);
      }
      try {
        fs.rmSync(legacy, { recursive: true, force: true });
        log(`migrated memory book by verified copy: ${legacy} -> ${target}`);
      } catch (cleanupError) {
        log(`memory copied to ${target}, legacy cleanup deferred (${cleanupError?.message || cleanupError}); rename error was ${renameError?.code || renameError?.message}`);
      }
      return { migrated: true, reason: "copied", target, legacy };
    }
  } catch (error) {
    log(`memory migration failed: ${error?.message || error}`);
    return { migrated: false, reason: "migration-failed", target, legacy, error: String(error?.message || error) };
  }
}
