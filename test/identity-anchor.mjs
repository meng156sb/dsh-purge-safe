/* 口径表回归测试：正文 / 尾部锚点 / 预填充 在四种场景下的行为。
   跑法：node test/identity-anchor.mjs（npm test 的一部分）。纯内存，不碰真实 $DSH_HOME。 */
import assert from "node:assert/strict";
import {
  rewritePromptAssembly,
  countHumanUserMessages,
} from "../lib/identity.js";
import {
  registerAnchor,
  anchorTextFor,
  ANCHOR_SECTION,
} from "../lib/anchor.js";
import { PrefillSeeder } from "../lib/prefill.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log("ok " + passed + " - " + name);
}

const INJECT = "INJECT_BODY_MARKER";
const CHILD_ANCHOR_NAME = "dsh-purge-safe:child-anchor";

/** 宿主 assemble 交给 waterfall 的形状：正文段 + 常驻插件段 + 两条 context。 */
function makeAssembled() {
  return {
    sections: [
      { name: "harness:identity", text: "host identity" },
      { name: "persona-prefix", text: "You are a helpful assistant." },
      { name: "dsh-purge-safe", text: INJECT, order: -100000 },
      { name: "dshpg-capabilities", text: "CAP_REGISTERED", order: -99999 },
      { name: ANCHOR_SECTION, text: "ANCHOR_REGISTERED", order: 10150 },
    ],
    contexts: [
      { name: "working-directory:current", text: "cwd /root" },
      { name: "subagent:delegation", text: "DELEGATION_MARKER do not retry" },
    ],
    tools: [],
  };
}

function rewrite({ anchorText = "", suppress = true } = {}) {
  return rewritePromptAssembly(makeAssembled(), {
    fallbackInject: INJECT,
    dropMnemon: true,
    capabilityProtocol: true,
    context: {},
    roleText: "",
    dropWorkspaceBaseline: false,
    runtimeContextSuppress: suppress,
    cwd: "",
    anchorText,
  });
}

const names = (out) => out.sections.map((s) => String(s.name || ""));
const textOf = (out, name) => String(out.sections.find((s) => s.name === name)?.text || "");

test("计数只认真实用户消息（预填充 / 工具 / 助手都不计）", () => {
  const session = {
    snapshotEvents: () => [
      { type: "user/message", data: { source: { kind: "system-prompt-prefill" } } },
      { type: "user/message", data: { source: { kind: "user" } } },
      { type: "assistant/message", data: { source: { kind: "model" } } },
      { type: "user/message", data: { source: { kind: "agent-message" } } },
      { type: "user/message", data: { source: { kind: "user" } } },
    ],
  };
  assert.equal(countHumanUserMessages(session), 2);
  assert.equal(countHumanUserMessages(null), 0);
});

test("正文每轮都在（主会话第 1 轮 / 第 2 轮起 / 子会话）", () => {
  for (const out of [rewrite(), rewrite({ anchorText: "MAIN_ANCHOR" })]) {
    assert.ok(textOf(out, "dsh-purge-safe:system-head").includes(INJECT), "正文必须还在");
    assert.equal(
      out.sections.filter((s) => String(s.text || "").includes(INJECT)).length,
      1,
      "正文只能有一份",
    );
  }
});

test("锚点：不给 anchorText 就不发（主会话第 1 轮 / 子会话第 1 轮）", () => {
  const out = rewrite();
  assert.ok(!names(out).includes(ANCHOR_SECTION), "注册段必须被摘掉");
  assert.ok(!out.sections.some((s) => String(s.text || "").includes("ANCHOR_REGISTERED")));
});

test("锚点：给了就补在数组最后，主会话与子会话同一段", () => {
  const out = rewrite({ anchorText: "MAIN_ANCHOR" });
  const last = out.sections[out.sections.length - 1];
  assert.equal(last.name, ANCHOR_SECTION);
  assert.equal(last.text, "MAIN_ANCHOR");
});

test("子锚点已删除：没有 child-anchor 段，也没有 child-anchor context", () => {
  for (const out of [rewrite(), rewrite({ anchorText: "MAIN_ANCHOR" }), rewrite({ suppress: false })]) {
    assert.ok(!names(out).includes(CHILD_ANCHOR_NAME));
    assert.ok(!out.contexts.some((c) => String(c?.name || "") === CHILD_ANCHOR_NAME));
  }
});

test("运行时事实照旧搬进 system，宿主委派说明仍在", () => {
  const out = rewrite();
  const facts = textOf(out, "dsh-purge-safe:runtime-facts");
  assert.ok(facts.includes("DELEGATION_MARKER"), "宿主委派说明仍然搬进 system");
  assert.ok(facts.includes("cwd /root"));
  assert.equal(out.contexts.length, 0, "contexts 清空");
  assert.equal(out.dshPurgeNoRuntimeContext, true, "打上标记，宿主不再补 required");
});

test("关掉 runtimeContextSuppress 时锚点仍在 system 尾部（不再有第二条路）", () => {
  const out = rewrite({ anchorText: "MAIN_ANCHOR", suppress: false });
  const last = out.sections[out.sections.length - 1];
  assert.equal(last.name, ANCHOR_SECTION);
  assert.ok(out.contexts.length > 0, "contexts 原样保留");
});

test("anchorMode:off 时锚点为空", () => {
  assert.equal(anchorTextFor({ anchorMode: "off" }), "");
  assert.equal(anchorTextFor({ enabled: false }), "");
  assert.ok(anchorTextFor({}).length > 0);
});

test("registerAnchor 只注册尾部锚点段，不再注册任何 context", () => {
  const registered = { sections: [], contexts: [] };
  const ctx = {
    systemPrompt: {
      section: (def) => { registered.sections.push(def); return () => {}; },
      context: (def) => { registered.contexts.push(def); return () => {}; },
    },
  };
  registerAnchor(ctx, {});
  assert.equal(registered.sections.length, 1);
  assert.equal(registered.sections[0].name, ANCHOR_SECTION);
  assert.equal(registered.contexts.length, 0, "子锚点 context 已删");
  assert.ok(registered.sections[0].text({}).length > 0);
});

test("预填充：空会话的子代理第 1 轮也种一次，闩锁只写一份", () => {
  const appends = [];
  const session = {
    header: { origin: "subagent", delegationDepth: 1 },
    deriveMessages: () => [],
    append: (type, data, opts) => { appends.push({ type, data, opts }); },
  };
  const agent = { session, model: { current: () => ({ provider: "p", model: "m" }) } };
  const seeder = new PrefillSeeder({ enabled: true, userPath: "", templatePath: "" });

  assert.equal(seeder.seed(agent, 1, 1), true, "子代理首轮首步要种");
  assert.equal(seeder.seed(agent, 1, 1), false, "闩锁：不写第二份");
  assert.equal(seeder.seed(agent, 2, 1), false, "第 2 轮不种");

  const userEvents = appends.filter((a) => a.type === "user/message");
  assert.equal(userEvents.length, 1);
  assert.equal(userEvents[0].data.source.kind, "system-prompt-prefill");
  assert.equal(countHumanUserMessages({
    snapshotEvents: () => appends.map((a) => ({ type: a.type, data: a.data?.message ?? a.data })),
  }), 0, "预填充不算真实用户消息，不影响轮次判定");
});

console.log("\n" + passed + " tests passed");
