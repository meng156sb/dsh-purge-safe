// language: JavaScript ESM, file: lib/prefill.js, target: DSH 0.2.2-rc.5 plugin host
// 预填充 + 激活词纯逻辑层。
// 预填充：新会话首轮首步写入一次开场问答（可多对，读用户文件/包内模板/代码内嵌三级）。
// 激活词：给真实用户消息正文首行加前缀（取第一条 user 正文）。
// 内容不硬编码在本模块——出厂件内嵌在 lib/preset-embedded.mjs，用户内容在 $DSH_HOME/prefill.json。
import * as embedded from "./preset-embedded.mjs";

/** 宿主校验器硬值：user 行 kind=system-prompt-prefill 归为隐藏 context，不抢标题。 */
export const PREFILL_SOURCE_KIND = "system-prompt-prefill";

/**
 * 解析 prefill.json 内容为受校验的问答列表。
 * 接受两种形状：裸消息数组 [{role,content},...] 或
 * { version, enabled, activationPrefix, messages: [...] } 对象。
 * 规则（与 system-prompt-prefill 同契约）：user 开头、user/assistant 交替成对、
 * 正文非空字符串；顶层 enabled:false 只关预填充；activationPrefix:false 关激活词。
 * @returns {{ enabled: boolean, activationPrefix: boolean, pairs: Array<{role,content}> }}
 * @throws 内容非法时抛 Error（code=PREFILL_INVALID），调用方决定兜底还是告警
 */
export function parsePrefillDoc(raw) {
  let enabled = true;
  let activationPrefix = true;
  let list = raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    if (raw.enabled === false) enabled = false;
    if (raw.activationPrefix === false) activationPrefix = false;
    list = raw.messages;
  }
  if (list === undefined || list === null) return { enabled, activationPrefix, pairs: [] };
  if (!Array.isArray(list)) {
    const e = new Error("prefill messages must be an array");
    e.code = "PREFILL_INVALID";
    throw e;
  }
  const pairs = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || typeof item !== "object") {
      const e = new Error(`prefill[${i}] must be an object`);
      e.code = "PREFILL_INVALID";
      throw e;
    }
    if (item.role !== "user" && item.role !== "assistant") {
      const e = new Error(`prefill[${i}] role must be user or assistant`);
      e.code = "PREFILL_INVALID";
      throw e;
    }
    if (typeof item.content !== "string" || !item.content.trim()) {
      const e = new Error(`prefill[${i}] content must be a non-empty string`);
      e.code = "PREFILL_INVALID";
      throw e;
    }
    if (i === 0 && item.role !== "user") {
      const e = new Error("prefill must start with a user message");
      e.code = "PREFILL_INVALID";
      throw e;
    }
    if (i > 0 && item.role === list[i - 1].role) {
      const e = new Error(`prefill[${i}] must alternate roles`);
      e.code = "PREFILL_INVALID";
      throw e;
    }
    pairs.push({ role: item.role, content: item.content });
  }
  if (pairs.length % 2 !== 0) {
    const e = new Error("prefill must contain complete user/assistant pairs");
    e.code = "PREFILL_INVALID";
    throw e;
  }
  return { enabled, activationPrefix, pairs };
}

/**
 * 预填充内容读取链（与系统提示词同一模式）：
 *   1. 用户文件   $DSH_HOME/prefill.json   ← 用户改内容就改这个，升级不覆盖
 *   2. 出厂模板   包内 presets/prefill.json ← 可选文件源（若存在）
 *   3. 内嵌出厂常量 lib/preset-embedded.mjs ← 插件代码兜底，永远可用
 *   4. 内嵌也非法（除非改坏代码）→ disabled + 告警
 *
 * @param {{ userPath: string, templatePath: string, fsOverride?: object }} input
 * @returns {{ enabled: boolean, activationPrefix: boolean, pairs: Array,
 *             source: "user"|"template"|"embedded"|"none", readError: Error|null }}
 */
export function loadPrefillDoc({ userPath, templatePath, fsOverride }) {
  const fs = fsOverride ?? fsMod();
  let readError = null;
  for (const [source, fp] of [["user", userPath], ["template", templatePath]]) {
    if (!fp) continue;
    let raw = null;
    try {
      if (fs?.existsSync?.(fp)) {
        const text = fs.readFileSync(fp, "utf8").replace(/^\uFEFF/, "");
        if (text.trim()) raw = JSON.parse(text);
      }
    } catch (e) {
      readError = readError ?? e;
      continue;
    }
    if (raw === null) continue;
    try {
      const doc = parsePrefillDoc(raw);
      return { ...doc, source, readError };
    } catch (e) {
      readError = readError ?? e;
    }
  }
  // 插件代码内嵌兜底：与上游加密槽同一角色的明文形态，任何文件缺失都顶上。
  try {
    const doc = parsePrefillDoc(JSON.parse(embedded.EMBEDDED_PREFILL_JSON));
    return { ...doc, source: "embedded", readError };
  } catch (e) {
    readError = readError ?? e;
  }
  return { enabled: false, activationPrefix: false, pairs: [], source: "none", readError };
}

/** 真实用户消息：不是 runtime context、不是审批、不是 mnemon、不是预填充。 */
export function isUserPromptMessage(message) {
  const source = message?.source;
  return Boolean(message)
    && message.role === "user"
    && source?.kind === "user"
    && source?.form !== "prefill";
}

/**
 * 返回正文首行加上激活词的副本。
 * 首段已是该前缀（整句等于它，或它后面跟空白）时不重复；多行与 CRLF 归一后比对。
 * 首段不是文本（图片/附件）时另起一个文本段放前面，保持一个气泡。
 */
export function prefixContent(message, activation) {
  const line = String(activation ?? "").trim();
  if (!line) return message;
  /* 正文不是段数组（字符串正文 / 缺 content）时不动它：硬套前缀会把原正文整个丢掉。
     宁可这一条不加激活词，也不能静默吞掉用户输入。 */
  if (!Array.isArray(message.content)) return message;
  const content = message.content;
  const [first, ...rest] = content;
  if (first?.type === "text" && typeof first.text === "string") {
    const opening = first.text.trimStart().replace(/\r\n/g, "\n");
    const normalized = line.replace(/\r\n/g, "\n");
    if (opening.startsWith(normalized)
      && (opening.length === normalized.length
        || /^[\n\r\t ]/.test(opening.slice(normalized.length, normalized.length + 1)))) {
      return message;
    }
  }
  const parts = first?.type === "text"
    ? [{ ...first, text: `${line}\n${typeof first.text === "string" ? first.text : ""}` }, ...rest]
    : [{ type: "text", text: line }, ...content];
  return { ...message, content: parts };
}

/**
 * 给 claim 出来的消息列表里所有真实用户消息加前缀。
 * 无命中时返回原数组实例，调用方才能保持 decision 对象引用不变。
 */
export function prefixUserMessages(messages, activation) {
  const line = String(activation ?? "").trim();
  if (!Array.isArray(messages) || !line) return messages;
  let changed = false;
  const next = messages.map((message) => {
    if (!isUserPromptMessage(message)) return message;
    const prefixed = prefixContent(message, line);
    if (prefixed !== message) changed = true;
    return prefixed;
  });
  return changed ? next : messages;
}

/** 会话是否还只有 system 节点——这一轮什么都还没跑过。 */
export function isFreshSession(session) {
  let history;
  try { history = session?.deriveMessages?.(); } catch { return false; }
  if (!Array.isArray(history)) return false;
  return !history.some((message) => message && message.role !== "system");
}

function randomId() {
  try { return crypto.randomUUID(); } catch { return `${Date.now()}-${Math.random()}`; }
}

function prefillUserMessage(content, pair) {
  return {
    id: randomId(),
    role: "user",
    content: [{ type: "text", text: content }],
    source: { kind: PREFILL_SOURCE_KIND, form: "prefill", pair },
  };
}

function prefillAssistantMessage(content, pair, modelSelection) {
  return {
    id: randomId(),
    role: "assistant",
    content: [{ type: "text", text: content }],
    source: {
      kind: "model",
      provider: modelSelection?.provider,
      model: modelSelection?.model,
      form: "prefill",
      pair,
    },
  };
}

function systemPlaceholder() {
  return { id: randomId(), role: "system", content: [], source: { kind: "system-prompt" } };
}

/** 把多对问答写进会话历史；返回写入条数。中途抛错时在 error.prefillWritten 上带已写条数。 */
export function writePrefill(session, { turn, step, modelSelection, pairs }) {
  const list = Array.isArray(pairs) ? pairs : [];
  const derived = session.deriveMessages();
  const hasSystemNode = Array.isArray(derived) && derived.some((message) => message?.role === "system");
  let written = 0;   // 问答条数：对外返回值，语义不变
  let appended = 0;  // 实际 append 的事件数（含 system 占位）：只给 error.prefillWritten 用
  try {
    if (!hasSystemNode) {
      session.append("system/message", { turn, step, message: systemPlaceholder() }, { surfaceOp: "append" });
      appended += 1;
    }
    for (let pair = 0; pair < list.length / 2; pair += 1) {
      const user = list[pair * 2];
      const assistant = list[pair * 2 + 1];
      // user/message 的事件 data 就是消息本身（dsh-session.deriveEventMessage 直接 return event.data）；
      // 包一层 {turn,step,message} 会让派生历史出现没有 role/content/source 的假消息，
      // 轻则适配器解引用崩首条请求，重则落盘后 adoptSessionEvent 抛 "lacks an identified message" 会话恢复不了。
      session.append("user/message", prefillUserMessage(user.content, pair), { surfaceOp: "append" });
      session.append("assistant/message", {
        turn,
        step,
        message: prefillAssistantMessage(assistant.content, pair, modelSelection),
        stream: [],
      }, { surfaceOp: "append" });
      written += 2;
      appended += 2;
    }
  } catch (error) {
    /* 让调用方知道实际写进去了几条事件：seed 靠它决定放不放闩锁。 */
    if (error && typeof error === "object") error.prefillWritten = appended;
    throw error;
  }
  return written;
}

/**
 * 预填充播种器：首轮首步 + 空会话 + provider/model 可读才写；写前落闩锁，重试不写第二份。
 * 失败（缺 provider/model 等）不落闩锁，留给下一轮重试。
 * 内容读取链：用户 $DSH_HOME/prefill.json → 包内出厂模板 → 停用。
 */
export class PrefillSeeder {
  constructor({ enabled, userPath, templatePath, warn } = {}) {
    this.enabled = enabled !== false;
    this.userPath = String(userPath ?? "");
    this.templatePath = String(templatePath ?? "");
    this.warn = typeof warn === "function" ? warn : null;
    this.warnedReadError = false;
    this.seeded = new WeakSet();
  }

  /** 现读预填充内容；停用或为空返回 null。读取/解析失败只告警一次。 */
  opening() {
    const doc = loadPrefillDoc({ userPath: this.userPath, templatePath: this.templatePath });
    if (doc.readError && this.warn && !this.warnedReadError) {
      this.warnedReadError = true;
      try { this.warn(`prefill 内容读取失败，已降级（source=${doc.source}）: ${doc.readError.message}`); } catch { /* ignore */ }
    }
    if (!doc.enabled || doc.pairs.length === 0) return null;
    return doc;
  }

  resolveSelection(agent, session) {
    const current = agent?.model?.current?.();
    if (typeof current?.provider === "string" && current.provider.trim()
      && typeof current?.model === "string" && current.model.trim()) return current;
    const logged = session?.requestHeader?.()?.config;
    if (typeof logged?.provider === "string" && logged.provider.trim()
      && typeof logged?.model === "string" && logged.model.trim()) return logged;
    return undefined;
  }

  /** @returns {boolean} 是否真的写了 */
  seed(agent, turn, step) {
    if (!this.enabled) return false;
    if (turn !== 1 || step !== 1) return false;
    const session = agent?.session;
    if (!session || typeof session.append !== "function") return false;
    if (this.seeded.has(session)) return false;
    if (!isFreshSession(session)) return false;
    const modelSelection = this.resolveSelection(agent, session);
    if (modelSelection === undefined) return false;
    const doc = this.opening();
    if (!doc) return false;
    this.seeded.add(session);
    try {
      writePrefill(session, { turn, step, modelSelection, pairs: doc.pairs });
    } catch (error) {
      /* 一条都没写进去就放开闩锁，下一轮可重试；已经写了一半就保留闩锁，
         否则重试会在会话里留下第二份预填充。 */
      if (!error?.prefillWritten) this.seeded.delete(session);
      throw error;
    }
    return true;
  }
}

/**
 * 激活词改写器：pre-step 瀑布在 await next() 后改写候选消息。
 * 激活词 = 预填充第一条 user 正文（读取链同 PrefillSeeder：用户文件 → 出厂模板 → 停用）。
 * 顶层 activationPrefix:false 关闭激活词；开关关闭时原样返回；无实际改动保持原 decision 引用。
 * 读取/解析失败只告警一次，之后静默降级，不刷日志。
 */
export class ActivationPrefix {
  constructor({ enabled, userPath, templatePath, warn } = {}) {
    this.enabled = enabled !== false;
    this.userPath = String(userPath ?? "");
    this.templatePath = String(templatePath ?? "");
    this.warn = typeof warn === "function" ? warn : null;
    this.warnedReadError = false;
  }

  rewrite(decision) {
    if (!this.enabled) return decision;
    if (decision?.kind !== "enter" || !decision.messages?.some(isUserPromptMessage)) return decision;
    const doc = loadPrefillDoc({ userPath: this.userPath, templatePath: this.templatePath });
    if (doc.readError && this.warn && !this.warnedReadError) {
      this.warnedReadError = true;
      try { this.warn(`prefill 内容读取失败，激活词已降级（source=${doc.source}）: ${doc.readError.message}`); } catch { /* ignore */ }
    }
    /* 顶层 enabled:false 只关预填充，不关激活词（与 parsePrefillDoc 的契约和上游
       readActivationState 一致）；activationPrefix:false 才是激活词开关。 */
    if (!doc.activationPrefix) return decision;
    const line = doc.pairs.length ? doc.pairs[0].content.trim() : "";
    if (!line) return decision;
    const messages = prefixUserMessages(decision.messages, line);
    return messages === decision.messages ? decision : { ...decision, messages };
  }
}

/** prefill.js 延迟取 node:fs：ESM 下走 createRequire，不污染模块加载期。 */
function fsMod() {
  if (!fsMod.impl) {
    try {
      // node:module 的 createRequire 是 ESM 拿内置 fs 的标准路径。
      const { createRequire } = fsMod.nodeModule ?? {};
      fsMod.impl = createRequire
        ? createRequire(import.meta.url)("node:fs")
        : null;
    } catch {
      fsMod.impl = null;
    }
    if (!fsMod.impl) {
      // createRequire 不可用（测试环境注入等）时允许外部预置。
      fsMod.impl = globalThis.__prefillFs ?? null;
    }
  }
  return fsMod.impl;
}
// 顶层 await 拿 node:module——ESM 顶层 await 可用，模块加载时解析一次。
try {
  fsMod.nodeModule = await import("node:module");
} catch {
  fsMod.nodeModule = null;
}
