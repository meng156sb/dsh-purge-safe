import fs from "node:fs";
import { promises as fsp } from "node:fs";
import path from "node:path";
import * as core from "./core.js";
import * as hostctl from "./host.js";
import * as rules from "./rules.js";
import * as updater from "./update.js";
import { clearDrillGrant } from "./drill-grant.js";
import { clearOwnedSelectedDefault, removeStaleAgentPresetDir } from "./preset-default.js";

export function wasApplied(state) {
  if (!state) return false;
  if (state.has_backup) return true;
  if (Number(state.patches_applied) > 0) return true;
  return [state.shim_cmd, state.shim_ps1, state.shim_bin].includes("patched");
}

export function shouldDeletePluginTree(dir, dshHome = core.findDshHome()) {
  if (!dir) return false;
  let real;
  try {
    real = fs.realpathSync(dir);
  } catch {
    real = path.resolve(dir);
  }
  const n = real.replace(/[/\\]+/g, "/").toLowerCase();
  if (n.includes("/node_modules/dsh-purge-safe")) return true;
  let home;
  try {
    home = fs.realpathSync(dshHome);
  } catch {
    home = path.resolve(dshHome);
  }
  const homeN = home.replace(/[/\\]+/g, "/").toLowerCase();
  return n.startsWith(`${homeN}/profiles/`);
}

function isPurgeBundleItem(item) {
  if (typeof item === "string") return item === "dsh-purge-safe" || item.startsWith("dsh-purge-safe@");
  const id = item && (item.id || item.name || item.package);
  return id === "dsh-purge-safe";
}

function stripPurgeFromList(list) {
  if (!Array.isArray(list)) return { list, changed: false };
  const next = list.filter((item) => !isPurgeBundleItem(item));
  return { list: next, changed: next.length !== list.length };
}

export function stripPluginFromPackage(pkg) {
  if (!pkg || typeof pkg !== "object") return false;
  let changed = false;
  for (const key of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    if (pkg[key] && Object.prototype.hasOwnProperty.call(pkg[key], "dsh-purge-safe")) {
      delete pkg[key]["dsh-purge-safe"];
      changed = true;
    }
  }
  for (const key of ["bundles", "plugins"]) {
    const { list, changed: c } = stripPurgeFromList(pkg[key]);
    if (c) {
      pkg[key] = list;
      changed = true;
    }
  }
  const profile = pkg.dsh && pkg.dsh.profile;
  if (profile && typeof profile === "object") {
    for (const key of ["bundles", "plugins"]) {
      const { list, changed: c } = stripPurgeFromList(profile[key]);
      if (c) {
        profile[key] = list;
        changed = true;
      }
    }
  }
  return changed;
}

function readJson(fp) {
  try {
    return JSON.parse(fs.readFileSync(fp, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(fp, value) {
  fs.writeFileSync(fp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function pkgMentionsPurge(pkg) {
  if (!pkg) return false;
  for (const key of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    if (pkg[key] && Object.prototype.hasOwnProperty.call(pkg[key], "dsh-purge-safe")) return true;
  }
  for (const key of ["bundles", "plugins"]) {
    if (Array.isArray(pkg[key]) && pkg[key].some(isPurgeBundleItem)) return true;
  }
  const profile = pkg.dsh && pkg.dsh.profile;
  if (profile && typeof profile === "object") {
    for (const key of ["bundles", "plugins"]) {
      if (Array.isArray(profile[key]) && profile[key].some(isPurgeBundleItem)) return true;
    }
  }
  return false;
}

export function listInstalledProfiles(dshHome = core.findDshHome()) {
  const root = path.join(dshHome, "profiles");
  if (!fs.existsSync(root)) return [];
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const dir = path.join(root, name);
    const pkgPath = path.join(dir, "package.json");
    const pkg = readJson(pkgPath);
    const nm = path.join(dir, "node_modules", "dsh-purge-safe");
    if (!pkgMentionsPurge(pkg) && !fs.existsSync(nm)) continue;
    const spec = pkg?.dependencies?.["dsh-purge-safe"] || pkg?.devDependencies?.["dsh-purge-safe"] || "";
    out.push({ name, dir, spec: String(spec || ""), pkgPath, hasModule: fs.existsSync(nm) });
  }
  return out;
}

async function unlinkIfExists(fp) {
  try {
    await fsp.unlink(fp);
    return true;
  } catch (e) {
    if (e && e.code === "ENOENT") return false;
    throw e;
  }
}

async function rmIfExists(fp) {
  try {
    await fsp.rm(fp, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

async function removeOverride(dshHome) {
  const fp = core.findOverrideFile(dshHome);
  const ok = await unlinkIfExists(fp);
  return { path: fp, removed: ok };
}

/**
 * 宿主侧回退结果的失败判定。
 * core.revertAllShims / revertCmdFlash 不抛异常，失败只体现在返回值里（`error:<msg>`），
 * 所以外层 catch 永远不会触发 —— 删插件树之前必须自己扫一遍。
 * 词表外的一律按失败处理：宁可把卸载拦下来，也不让宿主留着半套补丁而插件已经没了。
 */
const REVERT_FAIL_RE = /^(?:error[:_]|delete_failed:|remove_failed:)/;
const REVERT_OK_STATUS = new Set([
  "reverted",
  "reverted_legacy_in_bin",
  "reverted_skipped_symlink",
  "stripped_inject",
  "missing",
  "missing_bin",
  "no_backup",
  "absent",
]);
// sanitizeDesktopCommandRuntimes 的 cleaned 行：这些是正常痕迹，不是状态。
const REVERT_OK_PREFIX = /^(?:deleted:|deleted_artifact:|kept_in_bin_bak:|removed_in_bin_bak:|stripped_cmd_inject$)/;

function revertStatusFailed(status) {
  if (typeof status !== "string") return true;
  if (REVERT_FAIL_RE.test(status)) return true;
  return !REVERT_OK_STATUS.has(status) && !REVERT_OK_PREFIX.test(status);
}

/** 密封目录清扫结果：{ dir, cleaned: [...] }，只看 cleaned 里的失败行。 */
function scrubFailed(scrub) {
  const list = Array.isArray(scrub) ? scrub : [];
  return list.some((entry) => {
    const cleaned = Array.isArray(entry && entry.cleaned) ? entry.cleaned : [];
    return cleaned.some((line) => typeof line === "string" && REVERT_FAIL_RE.test(line));
  });
}

function shimRevertFailed(shim) {
  if (!shim || typeof shim !== "object") return true;
  for (const [key, value] of Object.entries(shim)) {
    if (key === "_desktop_scrub" || key === "in_bin_scrub") {
      if (scrubFailed(value)) return true;
      continue;
    }
    if (!value || typeof value !== "object") {
      if (revertStatusFailed(value)) return true;
      continue;
    }
    for (const [fname, status] of Object.entries(value)) {
      if (fname === "in_bin_scrub") {
        if (scrubFailed(status)) return true;
        continue;
      }
      if (revertStatusFailed(status)) return true;
    }
  }
  return false;
}

function flashRevertFailed(flash) {
  if (!flash || typeof flash !== "object") return true;
  return Object.values(flash).some((status) => revertStatusFailed(status));
}

async function resetRules(dshHome) {
  const reset = await rules.resetToOriginal(dshHome);
  const dir = rules.rulesDir(dshHome);
  const removedDir = await rmIfExists(dir);
  return { ...reset, rules_dir: dir, rules_dir_removed: removedDir };
}

function collectCleanupDirs(profiles, dshHome) {
  const seen = new Set();
  const cleanup = [];
  const remember = (dir) => {
    if (!dir) return;
    let real;
    try {
      real = fs.realpathSync(dir);
    } catch {
      real = path.resolve(dir);
    }
    const key = real.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    cleanup.push(real);
  };

  for (const p of profiles) {
    const nm = path.join(p.dir, "node_modules", "dsh-purge-safe");
    if (!fs.existsSync(nm)) continue;
    let real;
    try {
      real = fs.realpathSync(nm);
    } catch {
      real = path.resolve(nm);
    }
    if (shouldDeletePluginTree(real, dshHome)) remember(real);
    if (path.resolve(nm).toLowerCase() !== real.toLowerCase()) remember(nm);
  }

  const dataDir = path.join(dshHome, "dsh-purge-safe");
  remember(dataDir);

  const root = updater.pluginRoot();
  if (shouldDeletePluginTree(root, dshHome)) remember(root);

  return cleanup;
}

function unregisterProfiles(profiles) {
  const stripped = [];
  const errors = [];
  for (const p of profiles) {
    try {
      const pkg = readJson(p.pkgPath) || {};
      if (stripPluginFromPackage(pkg)) {
        writeJson(p.pkgPath, pkg);
        stripped.push(p.name);
      }
    } catch (e) {
      errors.push({ profile: p.name, error: String(e && e.message ? e.message : e) });
    }
  }
  return { stripped, errors };
}

export async function uninstallPurge() {
  const state = await core.gatherState();
  const applied = wasApplied(state);
  const dshHome = state.dsh_home || core.findDshHome();
  const report = {
    ok: true,
    applied,
    reverted: false,
    needRestart: true,
    patches: null,
    shim: null,
    flash: null,
    override: null,
    rules: null,
    profiles: [],
    cleanup: [],
    errors: [],
  };

  try {
    report.patches = await core.revertAllHosts();
    if (applied || (report.patches?.reverted?.length || 0) > 0) report.reverted = true;
  } catch (e) {
    report.errors.push(`revert patches: ${e.message || e}`);
  }
  if (applied && (report.patches?.errors?.length || report.errors.some((e) => /^revert patches:/.test(e)))) {
    report.ok = false;
    report.needRestart = false;
    report.cleanup = [];
    return report;
  }

  try {
    report.shim = await core.revertAllShims();
    if (state.shim_cmd === "patched" || state.shim_ps1 === "patched" || state.shim_bin === "patched") {
      report.reverted = true;
    }
  } catch (e) {
    report.errors.push(`revert shims: ${e.message || e}`);
  }

  try {
    report.flash = core.revertCmdFlash(state.ai_base, dshHome);
  } catch (e) {
    report.errors.push(`revert flash: ${e.message || e}`);
  }

  try {
    report.override = await removeOverride(dshHome);
  } catch (e) {
    report.errors.push(`remove override: ${e.message || e}`);
  }

  try {
    report.rules = await resetRules(dshHome);
  } catch (e) {
    report.errors.push(`reset rules: ${e.message || e}`);
  }

  // shim / flash / override / rules 的结果以前只存不看：revertAllShims 失败时返回的是
  // `error:<msg>` 字符串而不是抛异常，catch 不会响，插件树照样被删 —— 宿主留着半套补丁，
  // 而唯一能把它还原的插件已经没了。这里按补丁分支同样的方式拦住。
  const revertFailed = [
    ["revert shims", report.shim, shimRevertFailed(report.shim)],
    ["revert flash", report.flash, flashRevertFailed(report.flash)],
    ["remove override", report.override, !report.override || typeof report.override !== "object"],
    ["reset rules", report.rules, !report.rules || typeof report.rules !== "object"],
  ].filter(([, , failed]) => failed);
  if (revertFailed.length) {
    for (const [label] of revertFailed) {
      if (!report.errors.some((e) => e.startsWith(`${label}:`))) {
        report.errors.push(`${label}: 宿主侧回退未完成，已保留插件目录`);
      }
    }
    report.ok = false;
    report.needRestart = false;
    report.cleanup = [];
    return report;
  }

  try {
    report.presetDefault = clearOwnedSelectedDefault({ dshHome });
    report.stalePresetDir = removeStaleAgentPresetDir(dshHome, "redteam");
  } catch (e) {
    report.errors.push(`clear selectedDefault: ${e.message || e}`);
  }

  const profiles = listInstalledProfiles(dshHome);
  report.profiles = profiles.map((p) => p.name);
  const unreg = unregisterProfiles(profiles);
  report.stripped = unreg.stripped;
  report.errors.push(...unreg.errors.map((x) => `${x.profile}: ${x.error}`));
  if (unreg.errors.length) {
    report.ok = false;
    report.needRestart = false;
    report.cleanup = [];
    report.drillGrantCleared = false;
    return report;
  }

  try {
    report.drillGrantCleared = clearDrillGrant(dshHome);
  } catch (e) {
    report.ok = false;
    report.needRestart = false;
    report.cleanup = [];
    report.errors.push(`clear drill grant: ${e.message || e}`);
    return report;
  }

  report.cleanup = collectCleanupDirs(profiles, dshHome);
  return report;
}

export async function scheduleCleanupRestart(opts = {}) {
  await hostctl.scheduleCleanupRestart(opts);
}
