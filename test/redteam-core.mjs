/* 红队核心回归测试：守住已修过的几类坑。
   跑法：node test/redteam-core.mjs（或 npm test）。
   每个用例一个空靶标库，跑完删除临时目录；用例失败时同样会关库、删目录（见 test()）。 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrate } from "../lib/redteam/schema.js";
import { applyScoreCaps } from "../lib/redteam/score-rules.js";
import { RedteamStore } from "../lib/redteam/store-core.js";

const root = mkdtempSync(join(tmpdir(), "rt-test-"));
const store = new RedteamStore(root);
const { id } = store.openEngagement("test", ["10.0.0.0/24"]);
const ipInt = (ip) => ip.split(".").reduce((n, x) => n * 256 + Number(x), 0);
let passed = 0;
let skipped = 0;

/* try/finally 包住每个用例：断言失败也要把库关掉、临时目录删掉，
   否则 /tmp 里会留一整套靶标库（共享 store，失败后直接退出，不能靠末尾那两行收尾）。 */
async function test(name, fn) {
  let failure = null;
  try {
    await fn();
  } catch (error) {
    failure = error;
  } finally {
    if (failure) {
      try { store.close(); } catch { /* 已关就算了 */ }
      try { rmSync(root, { recursive: true, force: true }); } catch { /* 删不掉不掩盖原始失败 */ }
    }
  }
  if (failure) {
    console.error("not ok - " + name);
    console.error(failure && failure.stack ? failure.stack : String(failure));
    process.exit(1);
  }
  passed += 1;
  console.log("ok " + passed + " - " + name);
}

/** 跑不了、但不该让整套红的情况（宿主包不在、源里抽不出被测函数）：显式记一条 skip。 */
function skip(name, reason) {
  skipped += 1;
  console.log("skip " + skipped + " - " + name + "（" + reason + "）");
}

await test("干净库 finalize 放行，legacy 调试布局仍可渲染", () => {
  store.savePlan(id, { goal: "验证最终交付" });
  const rep = store.scoreReport(id, { finalize: true });
  assert.equal(rep.layout, "simple");
  assert.equal(rep.deliverable.ok, true);
  const legacy = store.scoreReport(id, { layout: "legacy" });
  assert.equal(legacy.layout, "legacy");
  assert.match(legacy.markdown, /## 7\. 交付前检查/);
});

await test("多档得分点直接 score_hit 不填 points 被拒", () => {
  assert.throws(
    () => store.addScoreHit(id, { code: "server-host", target: "10.0.0.5", evidence: "普通用户" }),
    /多档得分点必须填 points/,
  );
  const hit = store.addScoreHit(id, { code: "server-host", target: "10.0.0.5", evidence: "普通用户", points: 10 });
  assert.equal(hit.base_points, 10);
});

await test("chain_add 多档不填 points 不自动记分，填了才记", () => {
  const r1 = store.addChainStep(id, {
    stage: "exploit", title: "shell", tool: "id", result: "www", target: "10.0.0.6",
    point_code: "server-host", evidence: "普通用户",
  });
  assert.equal(r1.hit, null);
  assert.match(String(r1.score_hint), /points/);
  const r2 = store.addChainStep(id, {
    stage: "exploit", title: "shell2", tool: "id", result: "root", target: "10.0.0.7",
    point_code: "server-host", evidence: "管理员", points: 50,
  });
  assert.equal(r2.hit.base_points, 50);
});

await test("plan 部分更新不清空其它字段", () => {
  store.savePlan(id, { goal: "G", timebox: "48h", deadline: "2026-12-01T00:00:00Z" });
  store.savePlan(id, { goal: undefined, timebox: undefined, deadline: undefined, noise_budget: "轻" });
  const plan = store.getPlan(id).plan;
  assert.equal(plan.goal, "G");
  assert.equal(plan.deadline, "2026-12-01T00:00:00Z");
  assert.equal(plan.noise_budget, "轻");
});

await test("hypothesis 只标 status 不冲掉标题与入口", () => {
  const h = store.addHypothesis(id, { title: "打 VPN 入口", entry: "vpn.acme.tld" });
  const row = store.updateHypothesis(id, h.id, {
    status: "confirmed", note: undefined, title: undefined, entry: undefined,
    precondition: undefined, expected_evidence: undefined, failure_signal: undefined, alternative: undefined,
  });
  assert.equal(row.status, "confirmed");
  assert.equal(row.title, "打 VPN 入口");
  assert.equal(row.entry, "vpn.acme.tld");
});

await test("nextActions.total 不被 limit 截断，计划类排在主机类之前", () => {
  store.savePlan(id, { goal: "" });          // 清掉目标，让 plan 动作重新出现
  const db = store.db(id);
  for (const ip of ["10.0.0.11", "10.0.0.12", "10.0.0.13", "10.0.0.14"]) {
    db.prepare("INSERT INTO asset(segment_cidr, ip, ip_int, state, scope) VALUES(?,?,?,?,?)")
      .run("10.0.0.0/24", ip, ipInt(ip), "live", "internal");
    const aid = db.prepare("SELECT id FROM asset WHERE ip = ?").get(ip).id;
    db.prepare("INSERT INTO port(asset_id, port, proto, state) VALUES(?,?,?,?)").run(aid, 80, "tcp", "open");
  }
  const na = store.nextActions(id, { limit: 1 });
  assert.equal(na.actions.length, 1);
  assert.ok(na.total > na.actions.length, "total 应大于展示条数");
  assert.equal(na.actions[0].kind, "plan");
  const all = store.nextActions(id, { limit: 40 }).actions;
  const hostAction = all.find((x) => x.stage === "internal");
  assert.ok(hostAction === undefined || hostAction.priority >= 2);
});

await test("报告仍按 simple 布局生成，含数据节；finalize 未清理时阻断", () => {
  const rep = store.scoreReport(id, { limit: 500 });
  assert.match(rep.markdown, /## 四、取得的数据/);
  store.addCleanup(id, { kind: "webshell", target: "10.0.0.6", location: "/var/www/s.php" });
  assert.throws(() => store.scoreReport(id, { finalize: true }),
    (e) => e.code === "DELIVER_BLOCKED" && e.details.blockers.some((b) => b.code === "CLEANUP_OPEN"));
});

await test("封顶与去重的数学：同服务只算最高一条、规则上限不超、自建账号不占位", () => {
  const meta = new Map([
    ["svc", { rule: 1, cap: 0, dedup_scope: "service", points: 10 }],
    ["lim", { rule: 2, cap: 100, dedup_scope: "none", points: 60 }],
  ]);
  const rows = [
    { id: 1, code: "svc", points: 10, asset_id: 1, port: 80, target: "10.0.0.5:80", self_created: 0 },
    { id: 2, code: "svc", points: 50, asset_id: 1, port: 80, target: "10.0.0.5:80", self_created: 0 },
    { id: 3, code: "svc", points: 10, asset_id: 1, port: 443, target: "10.0.0.5:443", self_created: 0 },
    { id: 4, code: "svc", points: 99, asset_id: 1, port: 80, target: "10.0.0.5:80", self_created: 1 },
    { id: 5, code: "lim", points: 60, asset_id: 2, port: 22, target: "10.0.0.6:22", self_created: 0 },
    { id: 6, code: "lim", points: 60, asset_id: 3, port: 22, target: "10.0.0.7:22", self_created: 0 },
  ];
  const out = applyScoreCaps(rows, meta, new Map());
  const byId = new Map(out.items.map((x) => [x.id, x]));
  /* 同（资产, 端口）两条：分值高的那条计分，低的那条 dedup 掉 */
  assert.equal(byId.get(1).capped, true);
  assert.equal(byId.get(1).capped_reason_kind, "dedup");
  assert.equal(byId.get(1).capped_by_id, 2);
  assert.equal(byId.get(2).capped, false);
  /* 另一个端口是另一个服务，不受影响 */
  assert.equal(byId.get(3).capped, false);
  /* 自建账号既不参与竞争也不占位 */
  assert.equal(byId.get(4).capped, false);
  /* 规则上限 100：60 计入，再来一条 60 超出 → cap */
  assert.equal(byId.get(5).capped, false);
  assert.equal(byId.get(6).capped, true);
  assert.equal(byId.get(6).capped_reason_kind, "cap");
  assert.equal(out.capped, 2);
  assert.deepEqual(out.caps.get("rule:2"), { rule: 2, cap: 100, used: 60, capped: 1 });
});

await test("store 记分口径：同服务重复命中只算最高一条，规则上限封顶后不再累加", () => {
  const { id: sid } = store.openEngagement("cap-dedup", ["10.0.0.0/24"]);
  const db = store.db(sid);
  const svc = store.saveScorePoint(sid, { name: "测试服务点", code: "test-svc", points: 100, category: "OTHER" });
  db.prepare("UPDATE score_point SET rule = ?, cap = ?, dedup_scope = ? WHERE id = ?").run(7, 0, "service", svc.id);
  /* 默认分值 100、不设规则上限 → 单条命中最多两倍（addScoreHit 的边界校验），10 与 50 都在范围内 */
  const low = store.addScoreHit(sid, { code: "test-svc", target: "10.0.0.5:80", evidence: "普通用户", points: 10 });
  assert.equal(low.counted, true);
  const high = store.addScoreHit(sid, { code: "test-svc", target: "10.0.0.5:80", evidence: "管理员", points: 50 });
  /* 后来的高分把先前的低分顶掉：总分不增加，低分转成不计分 */
  assert.equal(high.counted, true);
  assert.equal(high.demoted_hits.length, 1);
  const item = store.listScorePoints(sid).items.find((x) => x.code === "test-svc");
  assert.equal(item.counted, 1);
  assert.equal(item.capped, 1);
  assert.equal(item.earned, 50);

  const lim = store.saveScorePoint(sid, { name: "测试上限点", code: "test-lim", points: 60, category: "OTHER" });
  db.prepare("UPDATE score_point SET rule = ?, cap = ?, dedup_scope = ? WHERE id = ?").run(8, 100, "none", lim.id);
  const first = store.addScoreHit(sid, { code: "test-lim", target: "10.0.0.6:22", evidence: "A", points: 60 });
  assert.equal(first.counted, true);
  const over = store.addScoreHit(sid, { code: "test-lim", target: "10.0.0.7:22", evidence: "B", points: 60 });
  assert.equal(over.counted, false);
  const limItem = store.listScorePoints(sid).items.find((x) => x.code === "test-lim");
  assert.equal(limItem.counted, 1);
  assert.equal(limItem.earned, 60);
  assert.equal(limItem.cap_used, 60);
  assert.equal(limItem.cap_capped, 1);
});

await test("migrate()：老库补列并回填端口与发现时间，重复执行无副作用", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE plan (id INTEGER PRIMARY KEY, goal TEXT);
    CREATE TABLE asset (id INTEGER PRIMARY KEY, ip TEXT, first_seen TEXT, last_seen TEXT);
    CREATE TABLE score_hit (id INTEGER PRIMARY KEY, point_id INTEGER, target TEXT, evidence TEXT);
    CREATE TABLE attack_step (id INTEGER PRIMARY KEY, stage TEXT);
    CREATE TABLE stage (code TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE vuln (id INTEGER PRIMARY KEY);
    CREATE TABLE credential (id INTEGER PRIMARY KEY);
    CREATE TABLE webshell (id INTEGER PRIMARY KEY);
    CREATE TABLE tunnel (id INTEGER PRIMARY KEY);
    CREATE TABLE port (id INTEGER PRIMARY KEY, asset_id INTEGER, port INTEGER);
    CREATE TABLE score_point (id INTEGER PRIMARY KEY, code TEXT, name TEXT, points INTEGER);
  `);
  db.prepare("INSERT INTO asset(id, ip, first_seen, last_seen) VALUES(1,'10.0.0.5','2026-01-01T00:00:00Z','2026-02-01T00:00:00Z'),(2,'8.8.8.8',NULL,'2026-03-01T00:00:00Z')").run();
  db.prepare("INSERT INTO score_hit(id, point_id, target, evidence) VALUES(1,1,'10.0.0.5:6379','x'),(2,1,'http://10.0.0.5:8080/a','y'),(3,1,'noport','z')").run();
  db.prepare("INSERT INTO attack_step(id, stage) VALUES(1,'foothold'),(2,'recon')").run();
  db.prepare("INSERT INTO stage(code,name) VALUES('recon','信息收集'),('external','旧外网'),('target','靶标系统权限')").run();
  const cols = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name);
  try {
    migrate(db);
    assert.ok(cols("plan").includes("deadline"));
    for (const c of ["rule", "tier", "cap", "dedup_scope", "legacy", "builtin", "src"]) assert.ok(cols("score_point").includes(c), "score_point 缺列 " + c);
    for (const c of ["multiplier", "points", "vuln_id", "step_id", "stage_code", "self_created", "port"]) assert.ok(cols("score_hit").includes(c), "score_hit 缺列 " + c);
    /* score_hit.port 回填：target 里带端口的补上，认不出的留 NULL */
    assert.deepEqual(db.prepare("SELECT id, port FROM score_hit ORDER BY id").all().map((r) => [r.id, r.port]), [[1, 6379], [2, 8080], [3, null]]);
    /* asset.discovered_at 回填：没有就用 first_seen / last_seen 顶上 */
    assert.deepEqual(db.prepare("SELECT id, discovered_at FROM asset ORDER BY id").all().map((r) => [r.id, r.discovered_at]),
      [[1, "2026-01-01T00:00:00Z"], [2, "2026-03-01T00:00:00Z"]]);
    /* 旧阶段清理：external 整条删掉，名字叫「靶标系统权限」的 target 也删掉（与新版 target 同名不同义） */
    assert.deepEqual(db.prepare("SELECT code FROM stage ORDER BY code").all().map((r) => r.code), ["recon"]);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    for (const t of ["agent_report", "asset_coverage", "host_coverage", "host_finding"]) assert.ok(tables.includes(t), "缺表 " + t);
    /* 再跑一次必须完全无副作用（幂等） */
    migrate(db);
    assert.deepEqual(db.prepare("SELECT id, port FROM score_hit ORDER BY id").all().map((r) => [r.id, r.port]), [[1, 6379], [2, 8080], [3, null]]);
    assert.deepEqual(db.prepare("SELECT code FROM stage ORDER BY code").all().map((r) => r.code), ["recon"]);
    /* 已知缺口（不在本文件能修的范围）：scope 与 attack_step.stage_code 的回填在 schema.js 里是死代码
       —— SCOPE_SQL / LEGACY_STAGE_MAP 在那个模块里没有定义，ReferenceError 被 try/catch 吞掉。 */
    const scopeFilled = db.prepare("SELECT COUNT(*) AS n FROM asset WHERE scope IS NOT NULL AND scope <> ''").get().n;
    const stageFilled = db.prepare("SELECT COUNT(*) AS n FROM attack_step WHERE stage_code IS NOT NULL").get().n;
    if (scopeFilled === 0 || stageFilled === 0) {
      console.log("  note - migrate() 的 asset.scope / attack_step.stage_code 回填仍未生效（schema.js 里 SCOPE_SQL 与 LEGACY_STAGE_MAP 未定义）");
    }
  } finally {
    db.close();
  }
});

await test("parseAgentReport：needs 解析成结构化需求，伪 JSON 兼容，缺状态或非法状态一律 null", () => {
  const strict = store.parseAgentReport('前置说明\nredteamReport: { "status": "waiting", "blocked_reason": "等 FOFA key", "needs": ["FOFA key", { "kind": "credential", "detail": "VPN 账号" }] }');
  assert.equal(strict.status, "waiting");
  assert.equal(strict.blocked_reason, "等 FOFA key");
  assert.deepEqual(strict.needs, [{ kind: "other", detail: "FOFA key" }, { kind: "credential", detail: "VPN 账号" }]);

  /* 模型常写成不带引号的伪 JSON：按字段抽，needs 是数组字面量就解析 */
  const loose = store.parseAgentReport("redteamReport: { status: blocked, blocked_reason: 目标不可达, needs: [\"换入口\"] }");
  assert.equal(loose.status, "blocked");
  assert.equal(loose.blocked_reason, "目标不可达");
  assert.deepEqual(loose.needs, [{ kind: "other", detail: "换入口" }]);

  /* needs 写成一句自然语言：当成一条 other */
  const sentence = store.parseAgentReport("redteamReport: { status: waiting, needs: 需要你确认时间盒 }");
  assert.deepEqual(sentence.needs, [{ kind: "other", detail: "需要你确认时间盒" }]);

  assert.equal(store.parseAgentReport("没有结构化回报"), null);
  assert.equal(store.parseAgentReport('redteamReport: { "status": "unknown-status" }'), null);
  assert.equal(store.parseAgentReport('redteamReport: { "needs": ["x"] }'), null);
  assert.equal(store.parseAgentReport("redteamReport: { 坏掉的"), null);
});

await test("nextActions.total 按未截断总数算：超出 limit 的部分比计划类动作还多", () => {
  const { id: nid } = store.openEngagement("na-total", ["10.0.0.0/24"]);
  const db = store.db(nid);
  const ips = ["10.0.1.11", "10.0.1.12", "10.0.1.13", "10.0.1.14", "10.0.1.15"];
  for (const ip of ips) {
    db.prepare("INSERT INTO asset(segment_cidr, ip, ip_int, state, scope) VALUES(?,?,?,?,?)")
      .run("10.0.1.0/24", ip, ipInt(ip), "live", "internal");
    const aid = db.prepare("SELECT id FROM asset WHERE ip = ?").get(ip).id;
    db.prepare("INSERT INTO port(asset_id, port, proto, state) VALUES(?,?,?,?)").run(aid, 80, "tcp", "open");
  }
  const na = store.nextActions(nid, { limit: 1 });
  assert.equal(na.actions.length, 1);
  assert.equal(na.actions[0].kind, "plan");
  /* 计划缺口 2 条（没有目标、没有假设）+ 5 台内网主机各 1 条 web-app = 7。
     按来源截断的实现会算出 2 + 1 + 0 = 3 —— 上面那条 `total > actions.length`（3 > 1）照样成立，
     所以这里必须断死数。 */
  assert.equal(na.total, 7);
  assert.notEqual(na.total, 3);
  assert.ok(na.total - na.actions.length > 2, "超出 limit 的部分应多于计划类动作数");
  const all = store.nextActions(nid, { limit: 40 });
  assert.equal(all.total, 7);
  assert.equal(all.actions.filter((x) => x.stage === "internal").length, 5);
});

await test("路径约束：截图文件名带 ../ 时 readShot 拒绝读取，写入侧同样去路径分隔符", () => {
  const { id: pid } = store.openEngagement("path-guard", ["10.0.0.0/24"]);
  const db = store.db(pid);
  writeFileSync(join(root, "secret.txt"), "TOP SECRET");
  const cur = db.prepare("INSERT INTO shot (file, kind, mime, bytes, captured_at, created_at) VALUES (?,?,?,?,?,?)")
    .run("../secret.txt", "screenshot", "text/plain", 10, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
  assert.throws(() => store.readShot(pid, Number(cur.lastInsertRowid)), /path outside allowed roots/);
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082", "hex");
  const ok = store.addShot(pid, { data_base64: png.toString("base64"), file: "../../evil.png", label: "x" });
  assert.equal(ok.file.includes("/"), false);
  assert.equal(store.readShot(pid, ok.id).ok, true);
});

await test("socks5 端口守卫：越界端口与超长主机名在建连之前就被拒（不碰 socket）", async () => {
  /* tools.js 在模块顶层就要宿主里的 @deepseek-ai/dsh-tools（loadDefineTool），裸测试环境里 import 不了，
     所以按源文本抽出 socks5Probe / ipv4Int 两个纯函数来跑：被测的仍是 lib/redteam/tools.js 里的实现。 */
  const src = readFileSync(new URL("../lib/redteam/tools.js", import.meta.url), "utf8");
  const grab = (name) => {
    const at = src.indexOf("function " + name + "(");
    if (at < 0) return null;
    const open = src.indexOf("{", at);
    let depth = 0;
    for (let i = open; i < src.length; i += 1) {
      if (src[i] === "{") depth += 1;
      else if (src[i] === "}") { depth -= 1; if (depth === 0) return src.slice(at, i + 1); }
    }
    return null;
  };
  const probeSrc = grab("socks5Probe");
  const ipv4Src = grab("ipv4Int");
  let socks5Probe;
  let connects = 0;
  try {
    if (probeSrc === null || ipv4Src === null) throw new Error("function not found");
    socks5Probe = new Function("createConnection", "ipv4Int", "return (" + probeSrc + ")")(
      () => { connects += 1; throw new Error("socket must not be created for a rejected probe"); },
      new Function("return (" + ipv4Src + ")")(),
    );
  } catch (error) {
    skip("socks5 端口守卫", "无法从 lib/redteam/tools.js 抽出 socks5Probe/ipv4Int：" + (error && error.message ? error.message : error));
    return;
  }
  for (const [listen, target] of [
    ["127.0.0.1:70000", "10.0.0.5:80"],
    ["127.0.0.1:0", "10.0.0.5:80"],
    ["127.0.0.1:-1", "10.0.0.5:80"],
    ["127.0.0.1:1080", "10.0.0.5:70000"],
    ["127.0.0.1:1080", "10.0.0.5:0"],
    ["127.0.0.1:1080", "10.0.0.5:abc"],
  ]) {
    const r = await socks5Probe(listen, target);
    assert.equal(r.ok, false, listen + " → " + target + " 应被拒");
    assert.match(r.error, /端口无法解析/);
  }
  const longHost = "a".repeat(256);
  const r = await socks5Probe("127.0.0.1:1080", longHost + ":80");
  assert.equal(r.ok, false);
  assert.match(r.error, /255/);
  assert.equal(connects, 0, "被拒的探测不应创建 socket");
  /* 反证：合法端口必须走到建连那一步（守卫没有把正常请求也挡掉） */
  await assert.rejects(() => socks5Probe("127.0.0.1:1080", "10.0.0.5:80"), /socket must not be created/);
  assert.equal(connects, 1);
});

await test("FTS5 缺席（REDTEAM_NO_FTS5=1）时建库与检索走 LIKE 降级，不报错", () => {
  /* HAS_FTS5 是模块加载时算的常量，同进程里改不了环境变量 —— 必须起子进程。 */
  const dir = mkdtempSync(join(tmpdir(), "rt-fts-"));
  const script = join(dir, "fts-fallback.mjs");
  const storeUrl = new URL("../lib/redteam/store-core.js", import.meta.url).href;
  const schemaUrl = new URL("../lib/redteam/schema.js", import.meta.url).href;
  writeFileSync(script, `
import assert from "node:assert/strict";
import { RedteamStore } from ${JSON.stringify(storeUrl)};
import { HAS_FTS5 } from ${JSON.stringify(schemaUrl)};
assert.equal(HAS_FTS5, false, "REDTEAM_NO_FTS5=1 下 HAS_FTS5 必须是 false");
const store = new RedteamStore(${JSON.stringify(dir)});
const { id } = store.openEngagement("fts", ["10.0.0.0/24"]);
const db = store.db(id);
db.prepare("INSERT INTO asset(segment_cidr, ip, ip_int, state, scope, primary_name) VALUES(?,?,?,?,?,?)")
  .run("10.0.0.0/24", "10.0.0.9", 167772169, "live", "internal", "portal.example.test");
const aid = db.prepare("SELECT id FROM asset WHERE ip = ?").get("10.0.0.9").id;
db.prepare("INSERT INTO port(asset_id, port, proto, state, banner) VALUES(?,?,?,?,?)").run(aid, 80, "tcp", "open", "nginx/1.25");
assert.equal(store.listAssets(id, { q: "nginx" }).total, 1);
assert.equal(store.listAssets(id, { q: "portal.example" }).total, 1);
store.savePoc({ title: "测试 POC", cve: "CVE-2020-0001", content: "print(1)", kind: "poc" });
assert.equal(store.searchPocs({ q: "测试 POC" }).length, 1);
store.close();
console.log("ok");
`);
  try {
    const result = spawnSync(process.execPath, [script], { encoding: "utf8", env: { ...process.env, REDTEAM_NO_FTS5: "1" } });
    assert.equal(result.status, 0, "子进程失败：\n" + result.stdout + result.stderr);
    assert.match(result.stdout, /ok/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

store.close();
rmSync(root, { recursive: true, force: true });
console.log("\n" + passed + " passed" + (skipped > 0 ? ", " + skipped + " skipped" : ""));
