/**
 * 把 presets/ 的出厂内容生成 lib/preset-embedded.mjs（模板字符串形态，直观可读）。
 * 用法：node scripts/embed-preset.mjs
 *       node scripts/embed-preset.mjs --check   # 只在内存里重新生成并与 lib/preset-embedded.mjs 比对，不落盘（npm test 用）
 * 源：presets/system-prompt.md + presets/prefill.json → 目标：lib/preset-embedded.mjs
 * 转义规则（顺序不能换）：先 反斜杠 → \\ ，再 ` → \` ，最后 ${ → \${ 。
 *   反斜杠必须第一个转：后两步自己转出来的 \ 若先转就会被再转一次；
 *   反斜杠不转的话，内容里的字面 \n（code fence 示例里的反斜杠+n）在模板串里会变成真换行，与 JSON 形态对不上。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const CHECK = argv.includes("--check");
const unknownArgs = argv.filter((arg) => arg !== "--check");
if (unknownArgs.length > 0) {
	console.error("embed-preset: 未知参数 " + unknownArgs.join(" ") + "（只支持 --check）");
	process.exit(2);
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const md = readFileSync(join(root, "presets", "system-prompt.md"), "utf8");
const pf = readFileSync(join(root, "presets", "prefill.json"), "utf8");

// 模板字符串安全化：反斜杠 → \\（保住内容里的字面 \n 序例），再转 ` 和 ${。
const esc = (s) => s.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");

const header = [
  "// language: JavaScript ESM, file: lib/preset-embedded.mjs",
  "// 出厂内容内嵌层（明文模板字符串，直观可读，与 lib/anchor.js 同一形态）。",
  "// 系统提示词与预填充模板内嵌在插件代码里——不依赖包内文件，",
  "// 安装缺文件、用户文件缺失都从这里兜底；启动时播种到用户目录（DSH_HOME）。",
  "// 改内容：直接编辑下面两个常量的正文（或改 presets/ 后跑 node scripts/embed-preset.mjs）。",
  "",
].join("\n");

const out = header
  + "/** 出厂默认系统提示词（原加密槽内容的明文形态）。 */\n"
  + "export const EMBEDDED_SYSTEM_PROMPT = `" + esc(md) + "`;\n\n"
  + "/** 出厂预填充模板（prefill.json 原文）。 */\n"
  + "export const EMBEDDED_PREFILL_JSON = `" + esc(pf) + "`;\n";

const target = join(root, "lib", "preset-embedded.mjs");

/** --check 的差异摘要：只列前几处不同的行，够定位是哪一版漂了。 */
function diffSummary(expected, actual) {
	const a = expected.split("\n");
	const b = actual.split("\n");
	const clip = (line) => (line.length > 160 ? line.slice(0, 160) + " …" : line);
	const lines = ["  重新生成 " + a.length + " 行 / 仓库里 " + b.length + " 行（- = 由 presets/ 重新生成，+ = 仓库里的 lib/preset-embedded.mjs）"];
	let shown = 0;
	for (let i = 0; i < Math.max(a.length, b.length) && shown < 8; i += 1) {
		if (a[i] === b[i]) continue;
		shown += 1;
		lines.push("  @@ 第 " + (i + 1) + " 行 @@");
		lines.push("  - " + clip(a[i] === undefined ? "" : a[i]));
		lines.push("  + " + clip(b[i] === undefined ? "" : b[i]));
	}
	lines.push("  修法：确认 presets/ 是想要的那一版，再跑 node scripts/embed-preset.mjs（会重写 lib/preset-embedded.mjs）");
	return lines.join("\n");
}

if (CHECK) {
	let current;
	try {
		current = readFileSync(target, "utf8");
	} catch (error) {
		console.error("check FAILED: 读不到 " + target + "（" + (error && error.message ? error.message : error) + "）");
		process.exit(1);
	}
	if (current === out) {
		console.log("check ok: lib/preset-embedded.mjs 与 presets/ 一致（" + Buffer.byteLength(out) + " bytes）");
	} else {
		console.error("check FAILED: lib/preset-embedded.mjs 与 presets/ 不一致");
		console.error(diffSummary(out, current));
		process.exitCode = 1;
	}
} else {
	writeFileSync(target, out, "utf8");
	console.log("written lib/preset-embedded.mjs bytes:", Buffer.byteLength(out));
}
