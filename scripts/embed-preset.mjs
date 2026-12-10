/**
 * 把 presets/ 的出厂内容生成 lib/preset-embedded.mjs（模板字符串形态，直观可读）。
 * 用法：node scripts/embed-preset.mjs
 * 源：presets/system-prompt.md + presets/prefill.json → 目标：lib/preset-embedded.mjs
 * 转义规则：模板字符串内 ` → \` ，${ → \${ ，反斜杠保持原样（内容不含裸反斜杠时无影响，
 * 现内容中的 \n 是 code fence 示例里的字面反斜杠+n，模板串里原样保留即为字面量，与 JSON 形态一致）。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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

writeFileSync(join(root, "lib", "preset-embedded.mjs"), out, "utf8");
console.log("written lib/preset-embedded.mjs bytes:", Buffer.byteLength(out));
