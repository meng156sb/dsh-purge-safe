/**
 * 把 lib/redteam/client.js 抽成可嵌入的工厂片段，
 * 写进 client.js 里的 DSH_PURGE_DRILL 标记之间。
 *
 * 用法：node scripts/build-client.mjs
 *       node scripts/build-client.mjs --check   # 只在内存里重建并与 client.js 比对，不落盘（npm test 用）
 *
 * --check 的存在理由：client.js 是入库的生成物，历史上曾有一段 ReportTab（「四、取得的数据」
 * 「五、交付前检查」）只存在于 client.js、lib/redteam/client.js 的任何版本里都没有，
 * 于是"改源码 → 重跑 build"会静默把那段 UI 抹掉。--check 让这种漂移在 npm test 里就炸。
 */
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const argv = process.argv.slice(2);
const CHECK = argv.includes("--check");
const unknownArgs = argv.filter((arg) => arg !== "--check");
if (unknownArgs.length > 0) {
	console.error("build-client: 未知参数 " + unknownArgs.join(" ") + "（只支持 --check）");
	process.exit(2);
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const drillSrc = join(root, "lib", "redteam", "client.js");
const clientPath = join(root, "client.js");

const BEGIN = "/* __DSH_PURGE_DRILL_BEGIN__ */";
const END = "/* __DSH_PURGE_DRILL_END__ */";
const THEME_BEGIN = "/* __DSH_PURGE_THEME_BEGIN__ */";
const THEME_END = "/* __DSH_PURGE_THEME_END__ */";

/** 字面量出现次数（indexOf 家族只给"第一个"，这里要的是"是不是正好一处"）。 */
function countOf(source, needle) {
	return source.split(needle).length - 1;
}

/** 正则命中次数（按需补 g 标志，不改原正则的 lastIndex）。 */
function countMatches(source, regex) {
	const flags = regex.flags.includes("g") ? regex.flags : regex.flags + "g";
	return (source.match(new RegExp(regex.source, flags)) || []).length;
}

/** 片段落盘前必须能被解析：先在内存里编一遍（两种模式都跑，零磁盘写入）。 */
function assertParses(code, label) {
	try {
		new vm.Script(code, { filename: label });
	} catch (error) {
		throw new Error("生成的演练台片段不是合法 JavaScript（" + label + "）：" + (error && error.message ? error.message : error));
	}
}

/** 写盘路径再补一道真 `node --check`（与宿主一致的子进程解析器）；临时文件放系统临时目录，用完即删。 */
function nodeCheck(code) {
	const file = join(tmpdir(), "dsh-purge-drill-" + process.pid + ".cjs");
	try {
		writeFileSync(file, code);
		const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
		if (result.error) throw result.error;
		if (result.status !== 0) {
			throw new Error("node --check 拒绝生成的片段：\n" + String(result.stderr || result.stdout || "").trim());
		}
	} finally {
		try { rmSync(file, { force: true }); } catch { /* 临时文件删不掉不掩盖原始错误 */ }
	}
}

/** 逐行差异块（贪心对齐 + 有限前瞻）：只用于 --check 的差异摘要，不追求最小 diff。 */
function lineDiff(a, b, lookahead = 40) {
	const hunks = [];
	let i = 0;
	let j = 0;
	while (i < a.length || j < b.length) {
		if (i < a.length && j < b.length && a[i] === b[j]) { i += 1; j += 1; continue; }
		let bestI = -1;
		let bestJ = -1;
		let best = Infinity;
		for (let di = 0; di <= lookahead && i + di < a.length; di += 1) {
			for (let dj = 0; dj <= lookahead && j + dj < b.length; dj += 1) {
				if (di + dj >= best) continue;
				if (a[i + di] === b[j + dj]) { best = di + dj; bestI = di; bestJ = dj; }
			}
		}
		if (bestI < 0) {
			hunks.push({ at: [i, j], rebuilt: a.slice(i), committed: b.slice(j) });
			break;
		}
		hunks.push({ at: [i, j], rebuilt: a.slice(i, i + bestI), committed: b.slice(j, j + bestJ) });
		i += bestI;
		j += bestJ;
	}
	return hunks;
}

function reportDiff(rebuilt, committed) {
	const a = rebuilt.split("\n");
	const b = committed.split("\n");
	const hunks = lineDiff(a, b);
	const clip = (line) => (line.length > 160 ? line.slice(0, 160) + " …" : line);
	const out = [];
	out.push("  rebuilt " + a.length + " 行 / committed " + b.length + " 行，差异块 " + hunks.length + " 个（- = 由 lib/redteam/client.js 重建，+ = 仓库里的 client.js）");
	for (const h of hunks.slice(0, 10)) {
		out.push("  @@ rebuilt:" + (h.at[0] + 1) + " committed:" + (h.at[1] + 1) + " @@");
		for (const line of h.rebuilt.slice(0, 6)) out.push("  - " + clip(line));
		if (h.rebuilt.length > 6) out.push("  - … 共 " + h.rebuilt.length + " 行");
		for (const line of h.committed.slice(0, 6)) out.push("  + " + clip(line));
		if (h.committed.length > 6) out.push("  + … 共 " + h.committed.length + " 行");
	}
	if (hunks.length > 10) out.push("  … 还有 " + (hunks.length - 10) + " 个差异块未展开");
	/* 定向提示：被生成物吞掉的那一类 UI（ReportTab 的数据节 / 交付前检查）。 */
	for (const token of ["rt-r2-data", "data_proofs", "deliverable", "四、取得的数据", "五、交付前检查"]) {
		const inRebuilt = rebuilt.includes(token);
		const inCommitted = committed.includes(token);
		if (inRebuilt !== inCommitted) {
			out.push("  ⚠️ " + token + " 只出现在" + (inCommitted ? " 仓库里的 client.js" : " 重建结果") + " 里");
		}
	}
	out.push("  修法：确认 lib/redteam/client.js 是想要的那一版，再跑 node scripts/build-client.mjs（会重写 client.js）");
	return out.join("\n");
}

const drillOnDisk = readFileSync(drillSrc, "utf8");
let raw = drillOnDisk.replace(/\r\n/g, "\n");
const sharedThemeJs = readFileSync(join(root, "lib", "ui-theme.js"), "utf8")
	.replace(/\nexport\s*\{[^}]+\};?\s*$/m, "\n")
	.replace(/\r\n/g, "\n");
const fullscreenJs = readFileSync(join(root, "lib", "ui-fullscreen.js"), "utf8")
  .replace(/\nexport\s*\{[^}]+\};?\s*$/m, "\n")
  .replace(/\bexport\s+(?=function|const|let|class)/g, "")
  .replace(/\r\n/g, "\n");
function embedJavaScript(source, markerBegin, markerEnd, script, factoryMarker) {
	const fragment = markerBegin + "\n" + script.trim() + "\n" + markerEnd;
	const previousStart = source.indexOf(markerBegin);
	if (previousStart >= 0) {
		const previousEnd = source.indexOf(markerEnd, previousStart + markerBegin.length);
		if (previousEnd < 0) throw new Error("theme markers out of order");
		return source.slice(0, previousStart) + fragment + source.slice(previousEnd + markerEnd.length);
	}
	const factoryStart = source.indexOf(factoryMarker);
	if (factoryStart < 0) throw new Error("factory marker missing for shared theme");
	const insertAt = source.indexOf("\n", factoryStart) + 1;
	if (insertAt <= 0) throw new Error("factory line missing for shared theme");
	return source.slice(0, insertAt) + fragment + "\n" + source.slice(insertAt);
}
raw = embedJavaScript(raw, THEME_BEGIN, THEME_END, sharedThemeJs, "factory: (require) => {");
raw = embedJavaScript(raw, "/* __DSH_PURGE_FULLSCREEN_BEGIN__ */", "/* __DSH_PURGE_FULLSCREEN_END__ */", fullscreenJs, "factory: (require) => {");
// Keep authored styles separate while shipping the same dependency-free bundle.
const escapeTemplateCss = (css) => css.replaceAll("\\", "\\\\").replaceAll("`", "\\`").replaceAll("${", "\\${");
function embedStyles(source, declaration, marker, css) {
	const cssStart = source.indexOf(declaration);
	if (cssStart < 0) throw new Error("style declaration missing: " + declaration);
	const cssEnd = source.indexOf("\n`", cssStart + declaration.length);
	if (cssEnd < 0) throw new Error("style terminator missing: " + declaration);
	const begin = `/* __${marker}_BEGIN__ */`;
	const end = `/* __${marker}_END__ */`;
	const fragment = begin + "\n" + escapeTemplateCss(css) + "\n" + end;
	const previousStart = source.indexOf(begin, cssStart);
	if (previousStart >= 0 && previousStart < cssEnd) {
		const previousEnd = source.indexOf(end, previousStart);
		if (previousEnd < 0 || previousEnd > cssEnd) throw new Error("style markers out of order");
		return source.slice(0, previousStart) + fragment + source.slice(previousEnd + end.length);
	}
	return source.slice(0, cssEnd) + "\n" + fragment + source.slice(cssEnd);
}
const styleSources = ["workspace-skin.css", "assets-view.css", "collaboration-view.css", "settings-view.css", "skills-view.css", "sessions-view.css", "unified-layout.css", "unified-components.css", "studio-skin.css", "overview-workbench.css", "responsive-dock.css"];
const sharedTheme = readFileSync(join(root, "lib", "ui-theme.css"), "utf8");
const glassSkin = readFileSync(join(root, "lib", "glass-skin.css"), "utf8");
const detailSurfaces = readFileSync(join(root, "lib", "redteam", "detail-surfaces.css"), "utf8");
const workbenchLayout = readFileSync(join(root, "lib", "redteam", "workbench-layout.css"), "utf8");
const productStyles = sharedTheme + "\n\n" + styleSources.map((name) => readFileSync(join(root, "lib", "redteam", name), "utf8")).join("\n\n") + "\n\n" + glassSkin + "\n\n" + detailSurfaces + "\n\n" + workbenchLayout;
raw = embedStyles(raw, "const CSS = `", "DSH_PRODUCT_SKIN", productStyles);
if (drillOnDisk !== raw) {
	/* --check 不许落盘：源码没归一化只是提示，比对仍按归一化后的内容算。 */
	if (CHECK) console.error("note: lib/redteam/client.js 还没归一化（跑 build 会重写它）；本次比对按归一化后的内容算");
	else writeFileSync(drillSrc, raw);
}

/* ── 抽工厂体：两个标记都要找到、且顺序正确 ─────────────────────────────── */
const startMark = "factory: (require) => {";
const startHits = countOf(raw, startMark);
if (startHits < 1) throw new Error("cannot find ModuleLoader factory in drill client");
const start = raw.indexOf(startMark);
const endMark = "\n    return module.exports\n  },\n})";
const endHits = countOf(raw, endMark);
if (endHits < 1) throw new Error("cannot find factory end in drill client");
const end = raw.lastIndexOf(endMark);
if (end <= start) throw new Error("factory end is before factory start in drill client");
let body = raw.slice(start + startMark.length, end);

/* ── 去掉末尾 exports（return 已在 endMark 外）─────────────────────────────
   两条剥离式都断言命中数，但结论不同：
   · apply —— 必须命中 1 次、替换后 0 次。它下面会被整段切掉，一旦漏剥就留下
     `exports.apply = apply`，运行时 ReferenceError，整台演练台起不来。
   · inject —— 按当前切片边界**永远匹配不到**：body 是 endMark 之前的切片，而 endMark
     以 `\n    return module.exports` 开头，inject 行尾那个换行落在切片之外，正则要求的
     结尾 `\n` 不存在。这一行会原样留在片段里（`inject` 在片段内仍有定义，赋给没人读的
     module.exports，不会报错），所以不强改片段形状，只断言"残留引用必须仍有定义"：
     哪天源里把 `const inject` 删了，这里当场报错，而不是把悬空引用发出去。 */
const EXPORT_STRIPS = [
	{ name: "apply", regex: /\n\s*exports\.apply\s*=\s*apply\s*\n/, required: true },
	{ name: "inject", regex: /\n\s*exports\.inject\s*=\s*inject\s*\n/, required: false },
];
for (const { name, regex, required } of EXPORT_STRIPS) {
	const lineRegex = new RegExp("exports\\." + name + "\\s*=\\s*" + name + "(?![\\w$])", "g");
	const lineHits = (body.match(lineRegex) || []).length;
	if (lineHits !== 1) {
		throw new Error("exports-stripping(" + name + "): 工厂体里应正好有 1 行 exports." + name + " = " + name + "，实际 " + lineHits + " 行");
	}
	const before = countMatches(body, regex);
	const stripped = body.replace(regex, "\n");
	const after = countMatches(stripped, regex);
	if (before > 1 || after !== 0) {
		throw new Error("exports-stripping(" + name + "): 替换前命中 " + before + " 次、替换后仍剩 " + after + " 次，工厂形状变了");
	}
	if (before === 0) {
		if (required) {
			throw new Error("exports-stripping(" + name + "): 剥离式没命中 —— 这一行会跟着 apply(ctx) 一起被切掉，运行时 ReferenceError");
		}
		if (!new RegExp("\\b(?:const|let|var|function)\\s+" + name + "\\b").test(stripped)) {
			throw new Error("exports-stripping(" + name + "): 这一行会留在片段里，但片段内已经没有 " + name + " 的定义 —— 运行时 ReferenceError");
		}
	}
	body = stripped;
}

/* ── 替换 apply(ctx)：不再自己注册槽位，只导出 Panel / CSS / 状态 ────────── */
const applyMark = "function apply(ctx) {";
const applyHits = countOf(body, applyMark);
if (applyHits === 0) throw new Error("apply(ctx) not found in drill client");
if (applyHits > 1) throw new Error("apply(ctx) appears " + applyHits + " times in drill client");
const applyAt = body.lastIndexOf(applyMark);
// apply() 本体没有嵌套函数花括号冲突到 CSS（CSS 在前面），用括号深度即可
let d = 0;
let j = body.indexOf("{", applyAt);
let applyClosed = false;
for (; j < body.length; j += 1) {
	const ch = body[j];
	if (ch === "{") d += 1;
	else if (ch === "}") {
		d -= 1;
		if (d === 0) {
			j += 1;
			applyClosed = true;
			break;
		}
	}
}
/* 深度没回到 0 就说明括号不配对：原来的循环会把 j 停在 body.length，
   body.slice(j) 变成空串 —— apply 之后的内容（含 return module.exports）被静默吞掉。 */
if (!applyClosed) throw new Error("apply(ctx) brace scan never returned to depth 0 (unbalanced braces in drill client)");
const applyParts = `function applyDrillParts() {
      return { CSS: CSS, Panel: Panel, setUI: setUI, useUI: useUI, isFullWindow: isFullWindow, setDockWidth: setDockWidth };
    }
`;
body = body.slice(0, applyAt) + applyParts + body.slice(j);
if (countOf(body, applyMark) !== 0) throw new Error("apply(ctx) still present after the splice");
if (/\bexports\.apply\b/.test(body)) throw new Error("exports.apply survived the apply(ctx) splice — dangling reference to a deleted function");

const fragment = `${BEGIN}
		// 内嵌演练台（源码在 lib/redteam，已并进本插件）
		const __dshPurgeDrill = (() => {
			var module = { exports: {} };
			var exports = module.exports;
${body}
			return applyDrillParts();
		})();
${END}`;

/* 落盘前先过解析器：片段里只要有一个语法错误，client.js 就是整包加载失败。 */
assertParses(fragment, "drill-fragment.js");
if (!CHECK) nodeCheck(fragment);

let client = readFileSync(clientPath, "utf8");
client = embedStyles(client, "const PURGE_CSS = `", "DSH_PRODUCT_SHELL", sharedTheme + "\n\n" + readFileSync(join(root, "lib", "product-shell.css"), "utf8") + "\n\n" + glassSkin + "\n\n" + workbenchLayout);
client = embedJavaScript(client, THEME_BEGIN, THEME_END, sharedThemeJs, "factory: (require) => {");
client = embedJavaScript(client, "/* __DSH_PURGE_FULLSCREEN_BEGIN__ */", "/* __DSH_PURGE_FULLSCREEN_END__ */", fullscreenJs, "factory: (require) => {");
if (!client.includes(BEGIN) || !client.includes(END)) {
	throw new Error("client.js missing drill markers; run patch-client-dock.mjs first");
}
const beginAt = client.indexOf(BEGIN);
const endAt = client.indexOf(END);
if (beginAt < 0 || endAt < 0 || endAt < beginAt) throw new Error("drill markers out of order");
const next = client.slice(0, beginAt) + fragment + client.slice(endAt + END.length);

if (CHECK) {
	const committed = readFileSync(clientPath, "utf8");
	if (next === committed) {
		console.log("check ok: client.js 与 lib/redteam/client.js 的生成结果一致（" + Buffer.byteLength(fragment) + " bytes fragment）");
	} else {
		console.error("check FAILED: client.js 与 lib/redteam/client.js 的生成结果不一致");
		console.error(reportDiff(next, committed));
		process.exitCode = 1;
	}
} else {
	/* 原子替换：写到同目录临时文件再 rename，写到一半被中断也不会留下半个 client.js。 */
	const tmpPath = clientPath + ".tmp";
	try {
		writeFileSync(tmpPath, next);
		renameSync(tmpPath, clientPath);
	} catch (error) {
		try { rmSync(tmpPath, { force: true }); } catch { /* 临时文件删不掉不掩盖原始错误 */ }
		throw error;
	}
	console.log("embedded drill client into client.js (" + Buffer.byteLength(fragment) + " bytes fragment)");
}
