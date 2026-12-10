#!/usr/bin/env node
/**
 * 把一个靶标的得分报告导出成可移动的交付包：`<outDir>/<靶标>-红队成果复现报告.md` + `<outDir>/shots/`。
 *
 * 面板下载的 markdown 里，证据截图走绝对路径，发给别人会碎图。
 * 这里把 shots/ 一并拷到输出目录，markdown 用相对路径。
 *
 * 跑法：
 *   node scripts/export-engagement-report.mjs
 *   node scripts/export-engagement-report.mjs --out ~/交付/靶标名
 *   node scripts/export-engagement-report.mjs --engagement <id>
 *
 * ⚠️ 输出目录里的 shots/ **永远不会被删**：它可能是上一次导出的产物，也可能是一棵与本次无关的
 * 目录（用户把 --out 指到了一个已经放了别的东西的地方）。所以只分三种情况：
 *   ① 不存在 → 整棵拷过去；
 *   ② 已存在且已经包含本次全部截图（内容逐字节一致）→ 只补拷，不删任何文件；
 *   ③ 已存在但对不上 → 一棵都不动，本次截图另放 `shots-<时间戳>/`，报告里的图片链接同步改写。
 */
import { mkdirSync, writeFileSync, cpSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { RedteamStore } from "../lib/redteam/store-core.js";

const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = argv.indexOf("--" + name);
  return i === -1 || argv[i + 1] === undefined ? fallback : argv[i + 1];
};

const root = process.env.REDTEAM_HOME || join(process.env.DSH_HOME || join(homedir(), ".dsh"), "redteam");
const store = new RedteamStore(root);
const id = argOf("engagement", store.activeEngagementId());
if (!id) {
  console.error("没有可用靶标：先用面板创建，或用 --engagement <id> 指定");
  process.exit(1);
}
const outDir = resolve(argOf("out", process.cwd()));
mkdirSync(outDir, { recursive: true });

/** 目录下的全部相对路径（递归）。 */
function listFiles(dir, base = "") {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = base === "" ? entry.name : base + "/" + entry.name;
    if (entry.isDirectory()) out.push(...listFiles(join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out;
}

/** 两个文件是否逐字节相同（读不到 / 不是普通文件 / 大小不同一律算不同）。 */
function sameFile(a, b) {
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    if (!sa.isFile() || !sb.isFile() || sa.size !== sb.size) return false;
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

/** dst 是否已经包含 src 的每一个文件（且内容一致）——只补拷也不会覆盖掉别的东西。 */
function covers(dst, src) {
  try {
    return listFiles(src).every((rel) => sameFile(join(src, rel), join(dst, rel)));
  } catch {
    return false;
  }
}

/** 一个还没被占用的 shots-<时间戳> 目录名。 */
function freeShotsName(dir) {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  let name = "shots-" + stamp;
  let n = 2;
  while (existsSync(join(dir, name))) {
    name = "shots-" + stamp + "-" + n;
    n += 1;
  }
  return name;
}

const shotsSrc = join(root, "engagements", id, "shots");
let shotsDirName = "shots";
let shotsDst = join(outDir, shotsDirName);
let shotsNote = "";
if (existsSync(shotsSrc)) {
  if (!existsSync(shotsDst)) {
    cpSync(shotsSrc, shotsDst, { recursive: true });
  } else if (covers(shotsDst, shotsSrc)) {
    /* 上一次导出留下的同一棵：只补拷（同名文件内容一致，覆盖了也不丢东西），不删。 */
    cpSync(shotsSrc, shotsDst, { recursive: true, force: true });
  } else {
    shotsDirName = freeShotsName(outDir);
    shotsDst = join(outDir, shotsDirName);
    cpSync(shotsSrc, shotsDst, { recursive: true });
    shotsNote = "\n  注意：输出目录里已有一棵对不上的 shots/，未做任何改动；本次截图放在 " + shotsDirName + "/，报告里的图片链接已同步改写";
  }
}

const rep = store.scoreReport(id, { shotRef: "relative" });
const name = String(rep.target || id).replace(/[/\\:*?"<>|]/g, "_");
const outFile = join(outDir, name + "-红队成果复现报告.md");
/* scoreReport 的相对引用固定是 `shots/<文件>`；换了目录名就得同步改写，否则交付包里全是碎图。 */
const markdown = shotsDirName === "shots" ? rep.markdown : rep.markdown.replaceAll("](shots/", "](" + shotsDirName + "/");
writeFileSync(outFile, markdown, "utf8");
store.close();

const imgs = (markdown.match(/!\[[^\]]*\]\([^)]+\)/g) || []).length;
console.log("✓ 报告：" + outFile);
console.log("  合计 " + rep.summary.points + " 分 · " + rep.items.length + " 条正文 · 嵌入截图 " + imgs + " 张"
  + (existsSync(shotsDst) ? "（" + shotsDirName + "/ " + readdirSync(shotsDst).length + " 个文件，随报告一起拷走即可）" : "") + shotsNote);
