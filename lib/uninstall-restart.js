import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const encoded = process.env.DSH_PURGE_RESTART;
if (!encoded) process.exit(1);

let info;
try {
  info = JSON.parse(encoded);
} catch {
  process.exit(1);
}

const port = Number(info.port) || 3080;
const host = typeof info.host === "string" && info.host ? info.host : "127.0.0.1";
const cleanup = Array.isArray(info.cleanup) ? info.cleanup : [];

function spawnEnv() {
  const env = { ...process.env };
  delete env.DSH_PERMISSION_MODE;
  delete env.DSH_PURGE_RESTART;
  return env;
}

function portFree() {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port }, () => {
      socket.destroy();
      resolve(false);
    });
    socket.on("error", () => resolve(true));
  });
}

async function waitFree() {
  for (let i = 0; i < 80; i++) {
    if (await portFree()) return true;
    await new Promise((r) => setTimeout(r, 120));
  }
  return false;
}

function rmTree(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
  } catch {
    // 锁着就留下
  }
}

/**
 * 路径策略本来只活在父进程里；助手是 detached 的，env JSON 一旦被改写就是任意 rm -rf。
 * 这里按 lib/uninstall.js 的 shouldDeletePluginTree 复核每一个目录，父进程说删不算数。
 */
function normPath(p) {
  const n = String(p || "").replace(/[/\\]+/g, "/").toLowerCase();
  return n.length > 1 ? n.replace(/\/+$/, "") : n;
}

function realOrResolved(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function dshHomeForPolicy() {
  const fromInfo = typeof info.dshHome === "string" && info.dshHome.trim() ? info.dshHome.trim() : "";
  const fromEnv = typeof process.env.DSH_HOME === "string" && process.env.DSH_HOME.trim() ? process.env.DSH_HOME.trim() : "";
  const home = fromInfo || fromEnv || path.join(os.homedir(), ".dsh");
  return home ? normPath(realOrResolved(home)) : "";
}

const POLICY_HOME = dshHomeForPolicy();

function shouldDeletePluginTree(dir) {
  if (typeof dir !== "string" || !dir.trim()) return false;
  if (!path.isAbsolute(dir)) return false;
  const n = normPath(realOrResolved(dir));
  if (!n || n === "/") return false;
  // 插件本体：只认 node_modules/dsh-purge-safe 这一个目录名，不吃 dsh-purge-safe-evil 之类的邻居。
  if (n.endsWith("/node_modules/dsh-purge-safe")) return true;
  if (!POLICY_HOME) return false;
  // profile 下的插件树 / 数据目录（父进程 collectCleanupDirs 会把这两个也列进来）。
  if (n.startsWith(`${POLICY_HOME}/profiles/`)) return true;
  return n === `${POLICY_HOME}/dsh-purge-safe`;
}

// 端口没腾出来不代表可以收工：宿主已经退出，清理和拉起都还要做。
// 以前这里超时直接 exit(1)，面板已经报成功，插件树却留着没人删，dsh 也没人拉起来。
await waitFree();

for (const dir of cleanup) {
  if (!shouldDeletePluginTree(dir)) continue;
  rmTree(dir);
}
if (info.helper) {
  try {
    fs.unlinkSync(info.helper);
  } catch {
    // ignore
  }
}

let child = null;
try {
  child = spawn(info.execPath, info.argv, {
    detached: true,
    stdio: "ignore",
    cwd: info.cwd || process.cwd(),
    env: spawnEnv(),
    windowsHide: true,
    shell: false,
  });
} catch {
  process.exit(1);
}
child.on("error", () => process.exit(1));
child.unref();
await new Promise((r) => setTimeout(r, 400));
process.exit(0);
