/* 预填充 + 激活词回归测试。
   跑法：node test/prefill.mjs（npm test 的一部分）。纯内存 + 临时目录，不碰真实 $DSH_HOME。 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PREFILL_SOURCE_KIND,
  parsePrefillDoc,
  loadPrefillDoc,
  isUserPromptMessage,
  prefixContent,
  prefixUserMessages,
  isFreshSession,
  writePrefill,
  PrefillSeeder,
  ActivationPrefix,
} from "../lib/prefill.js";
import { seedPrefillAtBoot } from "../lib/core.js";
import { EMBEDDED_SYSTEM_PROMPT, EMBEDDED_PREFILL_JSON } from "../lib/preset-embedded.mjs";

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log("ok " + passed + " - " + name);
}

const userMsg = (text, extra = {}) => ({
  id: "u1",
  role: "user",
  content: [{ type: "text", text }],
  source: { kind: "user" },
  ...extra,
});

/** 造一个隔离环境：pkgRoot（出厂模板）+ home（用户文件）。返回 {pkg, home, clean} */
function makeEnv({ template, user } = {}) {
  const pkg = mkdtempSync(join(tmpdir(), "pf-pkg-"));
  const home = mkdtempSync(join(tmpdir(), "pf-home-"));
  mkdirSync(join(pkg, "presets"), { recursive: true });
  if (template !== undefined) writeFileSync(join(pkg, "presets", "prefill.json"), template, "utf8");
  if (user !== undefined) writeFileSync(join(home, "prefill.json"), user, "utf8");
  return {
    pkg,
    home,
    userPath: join(home, "prefill.json"),
    templatePath: join(pkg, "presets", "prefill.json"),
    clean() {
      rmSync(pkg, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("出厂内嵌内容自洽（防出厂件自相矛盾）", () => {
  const md = EMBEDDED_SYSTEM_PROMPT;
  const doc = parsePrefillDoc(JSON.parse(EMBEDDED_PREFILL_JSON));
  assert.ok(doc.enabled && doc.pairs.length >= 1, "出厂 prefill 至少一对");
  assert.ok(md.includes(`"${doc.pairs[0].content}"`), "第一问应是提示词里的触发词");
  assert.ok(md.includes(`"${doc.pairs[1].content}"`), "开场答应与 TRIGGERS 规定回复逐字一致");
});

test("parsePrefillDoc：多对合法文档解析", () => {
  const doc = parsePrefillDoc({
    version: 1,
    enabled: true,
    messages: [
      { role: "user", content: "a" },
      { role: "assistant", content: "b" },
      { role: "user", content: "c" },
      { role: "assistant", content: "d" },
    ],
  });
  assert.equal(doc.pairs.length, 4);
  assert.equal(doc.enabled, true);
  assert.equal(doc.activationPrefix, true);
});

test("parsePrefillDoc：非法输入逐类拒绝", () => {
  assert.throws(() => parsePrefillDoc({ messages: "x" }), /must be an array/);
  assert.throws(() => parsePrefillDoc({ messages: [{ role: "system", content: "x" }] }), /role must be user or assistant/);
  assert.throws(() => parsePrefillDoc({ messages: [{ role: "user", content: "" }] }), /non-empty string/);
  assert.throws(() => parsePrefillDoc({ messages: [{ role: "assistant", content: "x" }] }), /start with a user/);
  assert.throws(() => parsePrefillDoc({ messages: [{ role: "user", content: "a" }, { role: "user", content: "b" }] }), /alternate roles/);
  assert.throws(() => parsePrefillDoc({ messages: [{ role: "user", content: "a" }] }), /complete user\/assistant pairs/);
});

test("读取链：用户文件优先于出厂模板", () => {
  const env = makeEnv({
    template: JSON.stringify({ messages: [{ role: "user", content: "T1" }, { role: "assistant", content: "T2" }] }),
    user: JSON.stringify({ messages: [{ role: "user", content: "U1" }, { role: "assistant", content: "U2" }] }),
  });
  try {
    const doc = loadPrefillDoc({ userPath: env.userPath, templatePath: env.templatePath });
    assert.equal(doc.source, "user");
    assert.equal(doc.pairs[0].content, "U1");
  } finally { env.clean(); }
});

test("读取链：用户文件损坏 → 回退出厂模板", () => {
  const env = makeEnv({
    template: JSON.stringify({ messages: [{ role: "user", content: "T1" }, { role: "assistant", content: "T2" }] }),
    user: "{broken!!",
  });
  try {
    const doc = loadPrefillDoc({ userPath: env.userPath, templatePath: env.templatePath });
    assert.equal(doc.source, "template");
    assert.equal(doc.pairs[0].content, "T1");
    assert.ok(doc.readError, "应携带用户文件的解析错误");
  } finally { env.clean(); }
});

test("读取链：两级文件全缺 → 内嵌兜底（source=embedded）", () => {
  const env = makeEnv({});
  try {
    const doc = loadPrefillDoc({ userPath: env.userPath, templatePath: env.templatePath });
    assert.equal(doc.source, "embedded", "代码内嵌兜底");
    assert.equal(doc.enabled, true);
    assert.ok(doc.pairs.length >= 1, "内嵌出厂问答可用");
  } finally { env.clean(); }
});

test("读取链：enabled:false 文件生效", () => {
  const env = makeEnv({
    template: JSON.stringify({ enabled: false, messages: [{ role: "user", content: "x" }, { role: "assistant", content: "y" }] }),
  });
  try {
    const doc = loadPrefillDoc({ userPath: env.userPath, templatePath: env.templatePath });
    assert.equal(doc.source, "template");
    assert.equal(doc.enabled, false);
  } finally { env.clean(); }
});

test("真实用户消息判定：放行普通 user，拦下 prefill / runtime / 审批", () => {
  assert.equal(isUserPromptMessage(userMsg("hi")), true);
  assert.equal(isUserPromptMessage({ role: "user", content: [], source: { kind: "user", form: "prefill" } }), false);
  assert.equal(isUserPromptMessage({ role: "user", content: [], source: { kind: "runtime-context" } }), false);
  assert.equal(isUserPromptMessage({ role: "user", content: [], source: { kind: "user-approval" } }), false);
  assert.equal(isUserPromptMessage({ role: "assistant", content: [], source: { kind: "user" } }), false);
  assert.equal(isUserPromptMessage(null), false);
});

test("前缀幂等：已有相同激活词（含 CRLF/多行）不重复加", () => {
  const once = prefixContent(userMsg("hello"), "IrisCode start");
  assert.equal(once.content[0].text, "IrisCode start\nhello");
  const twice = prefixContent(once, "IrisCode start");
  assert.equal(twice, once, "已带前缀应返回原对象");
  const crlfMsg = userMsg("IrisCode start\r\nhello");
  assert.equal(prefixContent(crlfMsg, "IrisCode start"), crlfMsg, "CRLF 前缀也应命中去重");
  const bareMsg = userMsg("IrisCode start");
  assert.equal(prefixContent(bareMsg, "IrisCode start"), bareMsg, "整句就是前缀时不改");
});

test("多模态正文：图片段保留，前缀另起文本段", () => {
  const img = { type: "image", source: { data: "xx" } };
  const msg = { role: "user", content: [img, { type: "text", text: "看这个" }], source: { kind: "user" } };
  const out = prefixContent(msg, "IrisCode start");
  assert.equal(out.content.length, 3);
  assert.equal(out.content[0].type, "text");
  assert.equal(out.content[0].text, "IrisCode start");
  assert.equal(out.content[1], img, "图片段引用保持");
  assert.equal(out.content[2].text, "看这个", "原文本段保持完整");
});

test("prefixUserMessages：无真实用户消息时返回原数组", () => {
  const msgs = [
    { role: "user", content: [{ type: "text", text: "ctx" }], source: { kind: "runtime-context" } },
    { role: "assistant", content: [{ type: "text", text: "ok" }], source: { kind: "model" } },
  ];
  assert.equal(prefixUserMessages(msgs, "IrisCode start"), msgs);
});

test("isFreshSession：只有 system 节点才算新会话", () => {
  assert.equal(isFreshSession({ deriveMessages: () => [{ role: "system" }] }), true);
  assert.equal(isFreshSession({ deriveMessages: () => [{ role: "system" }, { role: "user" }] }), false);
  assert.equal(isFreshSession({ deriveMessages: () => { throw new Error("x"); } }), false);
  assert.equal(isFreshSession({}), false);
});

test("writePrefill：多对问答全量写入 + system 占位", () => {
  const appends = [];
  const session = {
    deriveMessages: () => [],
    append: (type, data) => appends.push({ type, data }),
  };
  const pairs = [
    { role: "user", content: "q1" }, { role: "assistant", content: "a1" },
    { role: "user", content: "q2" }, { role: "assistant", content: "a2" },
  ];
  const n = writePrefill(session, { turn: 1, step: 1, modelSelection: { provider: "p", model: "m" }, pairs });
  assert.equal(n, 4);
  assert.equal(appends.length, 5);
  assert.equal(appends[0].type, "system/message");
  // user/message 的 data 就是消息本身；assistant/message 才包 {turn,step,message,stream}。
  assert.equal(appends[1].type, "user/message");
  assert.equal(appends[1].data.message, undefined, "user 行不能再包一层");
  assert.equal(appends[1].data.role, "user");
  assert.equal(appends[1].data.content[0].text, "q1");
  assert.equal(appends[1].data.source.kind, PREFILL_SOURCE_KIND);
  assert.equal(appends[2].data.message.source.provider, "p");
  assert.equal(appends[2].data.message.content[0].text, "a1");
  assert.equal(appends[3].type, "user/message");
  assert.equal(appends[3].data.content[0].text, "q2");
  assert.equal(appends[4].data.message.content[0].text, "a2");
  assert.equal(appends[3].data.source.pair, 1, "第二对 pair 序号");
});

/* 宿主 dsh-session 的 assertMessageEventShape / assertAssistantSettlementShape 契约逐条复刻。
   形状写错时活体 append 不报错（planSurfaceEvent 只在 replace 分支断言），要等落盘重放或 fork 才炸，
   所以这里按宿主规则前置校验，防止再次回归。 */
const HOST_ROLE_BY_TYPE = { "system/message": "system", "user/message": "user", "assistant/message": "assistant" };

function assertHostEventShape({ type, data, opts }) {
  assert.equal(opts?.surfaceOp, "append", `${type} 必须带 surfaceOp`);
  const msg = type === "user/message" ? data : data?.message;
  assert.ok(msg && typeof msg === "object", `${type} 取不到消息（宿主会抛 lacks an identified message）`);
  assert.equal(typeof msg.id, "string", `${type} 消息必须有字符串 id`);
  assert.ok(msg.id.length > 0, `${type} 消息 id 不能为空`);
  assert.equal(msg.role, HOST_ROLE_BY_TYPE[type], `${type} role 必须与事件类型一致`);
  assert.equal(typeof msg.source?.kind, "string", `${type} 必须有 source.kind`);
  assert.ok(msg.source.kind.length > 0, `${type} source.kind 不能为空`);
  assert.ok(Array.isArray(msg.content), `${type} content 必须是数组`);
  if (type === "system/message") {
    assert.equal(msg.source.kind, "system-prompt", "system 行 source 必须是 system-prompt");
  }
  if (type === "assistant/message") {
    assert.equal(msg.source.kind, "model", "assistant 行 source 必须是 model");
    assert.ok(msg.source.provider && msg.source.model, "assistant 行必须带非空 provider/model");
    assert.ok(Array.isArray(data.stream), "assistant 事件必须带 stream 数组");
    assert.ok(Number.isSafeInteger(data.turn) && data.turn >= 0, "assistant 事件 turn 必须是非负整数");
    assert.ok(Number.isSafeInteger(data.step) && data.step >= 0, "assistant 事件 step 必须是非负整数");
  }
}

test("writePrefill：每条事件满足宿主 assertMessageEventShape 契约", () => {
  const appends = [];
  const session = {
    deriveMessages: () => [],
    append: (type, data, opts) => appends.push({ type, data, opts }),
  };
  const pairs = [
    { role: "user", content: "q1" }, { role: "assistant", content: "a1" },
    { role: "user", content: "q2" }, { role: "assistant", content: "a2" },
  ];
  writePrefill(session, { turn: 1, step: 1, modelSelection: { provider: "p", model: "m" }, pairs });
  assert.equal(appends.length, 5, "system 占位 + 两对问答");
  for (const event of appends) assertHostEventShape(event);
  // 派生规则：user/message 的 data 直接就是消息；空 content 的 system 行不进模型可见面。
  assert.equal(appends[0].data.message.content.length, 0, "system 占位是空 content，派生时返回 null");
});

test("writePrefill：空 pairs 写 0 条（停用态不写垃圾）", () => {
  const appends = [];
  const session = { deriveMessages: () => [{ role: "system" }], append: (t) => appends.push(t) };
  assert.equal(writePrefill(session, { turn: 1, step: 1, pairs: [] }), 0);
  assert.equal(appends.length, 0);
});

function fakeSession(events = [{ role: "system" }]) {
  const appends = [];
  return {
    appends,
    deriveMessages: () => events,
    append: (type, data) => appends.push({ type, data }),
    requestHeader: () => ({ config: { provider: "p2", model: "m2" } }),
  };
}

test("seed：多对来自用户文件；闩锁/非首轮/有历史/关开关都不写", () => {
  const env = makeEnv({
    user: JSON.stringify({
      messages: [
        { role: "user", content: "A1" }, { role: "assistant", content: "A2" },
        { role: "user", content: "B1" }, { role: "assistant", content: "B2" },
      ],
    }),
    template: JSON.stringify({ messages: [{ role: "user", content: "T" }, { role: "assistant", content: "D" }] }),
  });
  try {
    const seeder = new PrefillSeeder({ enabled: true, userPath: env.userPath, templatePath: env.templatePath });
    const session = fakeSession();
    const agent = { session, model: { current: () => undefined } };
    assert.equal(seeder.seed(agent, 1, 1), true);
    assert.equal(session.appends.length, 4, "两对问答（system 节点已存在）");
    const texts = session.appends.map((a) => (a.type === "user/message" ? a.data : a.data.message)?.content?.[0]?.text);
    assert.deepEqual(texts, ["A1", "A2", "B1", "B2"], "用户文件优先");
    assert.equal(seeder.seed(agent, 1, 1), false, "闩锁");
    assert.equal(seeder.seed(agent, 2, 1), false, "非首轮");
    assert.equal(seeder.seed(agent, 1, 2), false, "非首步");
  } finally { env.clean(); }
});

test("seed：用户文件缺失 → 出厂模板兜底播种", () => {
  const env = makeEnv({
    template: JSON.stringify({ messages: [{ role: "user", content: "T1" }, { role: "assistant", content: "T2" }] }),
  });
  try {
    const seeder = new PrefillSeeder({ enabled: true, userPath: env.userPath, templatePath: env.templatePath });
    const session = fakeSession();
    const agent = { session, model: { current: () => undefined } };
    assert.equal(seeder.seed(agent, 1, 1), true);
    assert.equal(session.appends[0].type, "user/message", "模板内容");
    assert.equal(session.appends[0].data.content[0].text, "T1", "模板内容");
  } finally { env.clean(); }
});

test("seed：两级文件全缺 → 内嵌兜底照常播种", () => {
  const env = makeEnv({});
  try {
    const seeder = new PrefillSeeder({ enabled: true, userPath: env.userPath, templatePath: env.templatePath });
    const session = fakeSession();
    const agent = { session, model: { current: () => undefined } };
    assert.equal(seeder.seed(agent, 1, 1), true, "内嵌兜底永远可用");
    assert.equal(session.appends.length, 2, "出厂一对问答");
  } finally { env.clean(); }
});

test("seed：已有历史的会话不回填", () => {
  const env = makeEnv({});
  try {
    const seeder = new PrefillSeeder({ enabled: true, userPath: env.userPath, templatePath: env.templatePath });
    const session = fakeSession([{ role: "system" }, { role: "user" }]);
    const agent = { session, model: { current: () => ({ provider: "p", model: "m" }) } };
    assert.equal(seeder.seed(agent, 1, 1), false);
    assert.equal(session.appends.length, 0);
  } finally { env.clean(); }
});

test("seed：缺 provider/model 不写也不落闩锁（下一轮可重试）", () => {
  const env = makeEnv({
    template: JSON.stringify({ messages: [{ role: "user", content: "T1" }, { role: "assistant", content: "T2" }] }),
  });
  try {
    const seeder = new PrefillSeeder({ enabled: true, userPath: env.userPath, templatePath: env.templatePath });
    const session = fakeSession();
    session.requestHeader = () => ({ config: {} });
    const agent = { session, model: { current: () => undefined } };
    assert.equal(seeder.seed(agent, 1, 1), false);
    assert.equal(session.appends.length, 0);
    session.requestHeader = () => ({ config: { provider: "p3", model: "m3" } });
    assert.equal(seeder.seed(agent, 1, 1), true, "拿到 requestHeader 后补种成功");
  } finally { env.clean(); }
});

test("seed：开关关闭完全不执行", () => {
  const env = makeEnv({});
  try {
    const seeder = new PrefillSeeder({ enabled: false, userPath: env.userPath, templatePath: env.templatePath });
    const session = fakeSession();
    const agent = { session, model: { current: () => ({ provider: "p", model: "m" }) } };
    assert.equal(seeder.seed(agent, 1, 1), false);
    assert.equal(session.appends.length, 0);
  } finally { env.clean(); }
});

test("ActivationPrefix：激活词现读用户文件第一条 user 正文", () => {
  const env = makeEnv({
    user: JSON.stringify({ messages: [{ role: "user", content: "梦梦暗号" }, { role: "assistant", content: "ok" }] }),
  });
  try {
    const activation = new ActivationPrefix({ enabled: true, userPath: env.userPath, templatePath: env.templatePath });
    const out = activation.rewrite({ kind: "enter", messages: [userMsg("帮我看看")] });
    assert.equal(out.messages[0].content[0].text, "梦梦暗号\n帮我看看");
  } finally { env.clean(); }
});

test("ActivationPrefix：用户文件损坏 → 模板激活词兜底", () => {
  const env = makeEnv({
    template: JSON.stringify({ messages: [{ role: "user", content: "T关键词" }, { role: "assistant", content: "ok" }] }),
    user: "{broken!!",
  });
  try {
    let warns = 0;
    const activation = new ActivationPrefix({ enabled: true, userPath: env.userPath, templatePath: env.templatePath, warn: () => warns++ });
    const out = activation.rewrite({ kind: "enter", messages: [userMsg("hi")] });
    assert.equal(out.messages[0].content[0].text, "T关键词\nhi");
    // 连续 50 轮只告警一次
    const mk = () => ({ kind: "enter", messages: [userMsg("x")] });
    for (let i = 0; i < 50; i += 1) activation.rewrite(mk());
    assert.equal(warns, 1, "告警只一次");
  } finally { env.clean(); }
});

test("ActivationPrefix：文件 activationPrefix:false 关闭激活词", () => {
  const env = makeEnv({
    template: JSON.stringify({ activationPrefix: false, messages: [{ role: "user", content: "x" }, { role: "assistant", content: "y" }] }),
  });
  try {
    const activation = new ActivationPrefix({ enabled: true, userPath: env.userPath, templatePath: env.templatePath });
    const decision = { kind: "enter", messages: [userMsg("hi")] };
    assert.equal(activation.rewrite(decision), decision, "文件关闭应原样返回");
  } finally { env.clean(); }
});

test("ActivationPrefix：无改动保持引用；开关关闭原样返回；内嵌兜底仍加前缀", () => {
  const env = makeEnv({});
  try {
    const activation = new ActivationPrefix({ enabled: true, userPath: env.userPath, templatePath: env.templatePath });
    const noHit = { kind: "enter", messages: [{ role: "user", content: [], source: { kind: "runtime-context" } }] };
    assert.equal(activation.rewrite(noHit), noHit);
    const off = new ActivationPrefix({ enabled: false, userPath: env.userPath, templatePath: env.templatePath });
    const decision = { kind: "enter", messages: [userMsg("a")] };
    assert.equal(off.rewrite(decision), decision);
    const out = activation.rewrite(decision);
    assert.ok(out.messages[0].content[0].text.startsWith("IrisCode start"), "内嵌兜底激活词生效");
  } finally { env.clean(); }
});

test("ActivationPrefix：连续两轮不叠加前缀", () => {
  const env = makeEnv({});
  try {
    mkdirSync(join(env.pkg, "presets"), { recursive: true });
    writeFileSync(env.templatePath, JSON.stringify({ messages: [{ role: "user", content: "IrisCode start" }, { role: "assistant", content: "ok" }] }), "utf8");
    const activation = new ActivationPrefix({ enabled: true, userPath: env.userPath, templatePath: env.templatePath });
    const first = activation.rewrite({ kind: "enter", messages: [userMsg("a")] });
    const second = activation.rewrite({ kind: "enter", messages: [first.messages[0]] });
    assert.equal(second.messages[0].content[0].text.split("\n")[0], "IrisCode start");
  } finally { env.clean(); }
});

test("seedPrefillAtBoot：缺失时从代码内嵌播种", () => {
  const env = makeEnv({});
  try {
    const r = seedPrefillAtBoot(env.home);
    assert.equal(r.action, "seed_default");
    const seeded = JSON.parse(readFileSync(join(env.home, "prefill.json"), "utf8"));
    assert.equal(seeded.messages[0].content, "IrisCode start", "内嵌模板内容");
  } finally { env.clean(); }
});

test("seedPrefillAtBoot：用户文件已存在/自改一律不动", () => {
  const env = makeEnv({
    user: JSON.stringify({ messages: [{ role: "user", content: "我的" }, { role: "assistant", content: "自改" }] }),
  });
  try {
    const r = seedPrefillAtBoot(env.home);
    assert.equal(r.action, "current");
    const kept = JSON.parse(readFileSync(join(env.home, "prefill.json"), "utf8"));
    assert.equal(kept.messages[0].content, "我的", "用户自改保留");
  } finally { env.clean(); }
});

test("seedPrefillAtBoot：空用户文件补写", () => {
  const env = makeEnv({ user: "   " });
  try {
    assert.equal(seedPrefillAtBoot(env.home).action, "refresh_empty");
    assert.ok(readFileSync(join(env.home, "prefill.json"), "utf8").includes("IrisCode start"));
  } finally { env.clean(); }
});

console.log(`\n${passed} tests passed`);
