import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { collectMessages } from "../src/summarize.js";
import { createStore } from "../src/store.js";
import { createService } from "../src/service.js";
import { createSettings } from "../src/settings.js";
import { createApi } from "../src/api.js";
import { createDreamScheduler, hasHardWallIsolation, partitionHardWallBuckets } from "../src/dream.js";
import { createInjector } from "../src/inject.js";
import { runSleep } from "../src/dream/sleep.js";
import { FAKE_API_TOKEN } from "./helpers/fake-auth-values.js";
import { testConfig } from "./helpers/test-config.js";

class FakeRes extends EventEmitter {
  constructor() { super(); this.statusCode = 200; this.body = ""; }
  writeHead(code, headers) { this.statusCode = code; this.headers = headers; return this; }
  end(text) { this.body = text ?? ""; this.emit("end"); return this; }
}

function makeReq(path, method = "POST", body = null, headers = {}) {
  const r = new EventEmitter();
  r.url = path;
  r.method = method;
  r.headers = headers;
  if (body !== null) {
    process.nextTick(() => {
      r.emit("data", Buffer.from(typeof body === "string" ? body : JSON.stringify(body)));
      r.emit("end");
    });
  } else {
    process.nextTick(() => r.emit("end"));
  }
  return r;
}

test("[qq-chat batch 1] collectMessages(includeTools=false) skips non-speech tools and extracts qq_send/qq_reply text", async () => {
  const session = {
    id: "qq-chat-s1",
    events: [
      {
        seq: 1,
        type: "user/message",
        data: { source: { kind: "user" }, content: [{ type: "text", text: "晚安呀" }] }
      },
      {
        seq: 2,
        type: "tool/call",
        data: { name: "qq_tts_speak", arguments: JSON.stringify({ text: "不应该走 TTS 工具名提取" }) }
      },
      {
        seq: 3,
        type: "tool/call",
        data: { name: "qq_fetch_comfy_image", arguments: JSON.stringify({ prompt: "comfyui noise" }) }
      },
      {
        seq: 4,
        type: "tool/result",
        data: { message: { role: "tool", content: [{ type: "text", text: "COMFY_RESULT_NOISE" }], isError: false } }
      },
      {
        seq: 5,
        type: "tool/code-dispatch",
        data: { isError: false, content: [{ type: "text", text: "CODE_DISPATCH_NOISE" }] }
      },
      {
        seq: 6,
        type: "tool/call",
        data: { name: "qq_send", arguments: JSON.stringify({ text: "  晚安，早点睡～  " }) }
      },
      {
        seq: 7,
        type: "tool/call",
        data: { name: "qq_reply", arguments: { text: "明天见！" } }
      },
      {
        seq: 8,
        type: "tool/call",
        data: { name: "qq_send", arguments: "{invalid-json" }
      },
      {
        seq: 9,
        type: "tool/call",
        data: { name: "qq_reply", input: { text: "   " } }
      }
    ]
  };

  const chatOnly = await collectMessages(session, 8000, "zh", undefined, undefined, undefined, false, false);
  const chatText = chatOnly.messages[0].content[0].text;
  assert.ok(chatText.includes("用户：晚安呀"));
  assert.ok(chatText.includes("助手：晚安，早点睡～"));
  assert.ok(chatText.includes("助手：明天见！"));
  assert.ok(!chatText.includes("不应该走 TTS 工具名提取"));
  assert.ok(!chatText.includes("comfyui noise"));
  assert.ok(!chatText.includes("COMFY_RESULT_NOISE"));
  assert.ok(!chatText.includes("CODE_DISPATCH_NOISE"));

  const withTools = await collectMessages(session, 8000, "zh", undefined, undefined, undefined, false, true);
  const toolsText = withTools.messages[0].content[0].text;
  assert.ok(toolsText.includes("qq_fetch_comfy_image"));
  assert.ok(toolsText.includes("COMFY_RESULT_NOISE"));
  assert.ok(toolsText.includes("CODE_DISPATCH_NOISE"));
});

test("[qq-chat batch 2] store.remove cascades entity_attrs/entity_relations and prunes only orphaned entities", () => {
  const store = createStore(":memory:");
  try {
    const m1 = store.save({ type: "project", title: "m1", content: "only in m1", importance: 3 });
    const m2 = store.save({ type: "project", title: "m2", content: "shared in m2", importance: 3 });

    const orphanEnt = store.createEntity({ name: "OrphanOnly", type: "thing" });
    const sharedEnt = store.createEntity({ name: "SharedEntity", type: "person" });
    const manualEnt = store.createEntity({ name: "ManualEntity", type: "thing" });

    store.saveAttr({ entity_id: orphanEnt.id, attr_key: "role", attr_value: "temp", memory_id: m1.id });
    store.saveAttr({ entity_id: sharedEnt.id, attr_key: "role", attr_value: "from-m1", memory_id: m1.id });
    store.saveAttr({ entity_id: sharedEnt.id, attr_key: "city", attr_value: "from-m2", memory_id: m2.id });
    store.saveAttr({ entity_id: manualEnt.id, attr_key: "note", attr_value: "manual", memory_id: null });
    store.saveRelation({
      from_entity: orphanEnt.id,
      to_entity: manualEnt.id,
      relation_type: "mentions",
      memory_id: m1.id
    });

    store.remove(m1.id);

    assert.equal(store.getById(m1.id), undefined, "deleted memory is gone");
    assert.equal(store.findEntityById(orphanEnt.id), undefined, "orphaned entity is pruned");
    assert.ok(store.findEntityById(sharedEnt.id), "entity still referenced by m2 is preserved");
    assert.ok(store.findEntityById(manualEnt.id), "entity still referenced by manual attr is preserved");
    assert.equal(store.getAttrsByMemory(m1.id).length, 0, "attrs for m1 are deleted");
    const rels = store.db.prepare("SELECT * FROM entity_relations WHERE memory_id = ?").all(m1.id);
    assert.equal(rels.length, 0, "relations for m1 are deleted");
  } finally {
    store.close();
  }
});

test("[qq-chat batch 2] store.deleteEntity and POST /api/dsh-mneme/entities/delete delete entity without touching memories", async () => {
  const store = createStore(":memory:");
  try {
    const service = createService({ store, mirror: null, config: testConfig({}) });
    const settings = createSettings(store.db);
    const routes = [];
    const ctx = {
      webServer: {
        register(route) {
          routes.push(route);
          return () => {};
        }
      }
    };
    createApi(ctx, service, settings, { add() {}, remove() {}, list: () => [] }, null, undefined, FAKE_API_TOKEN);

    const route = routes.find((r) => r.kind === "exact" && r.path === "/api/dsh-mneme/entities/delete");
    assert.ok(route, "/api/dsh-mneme/entities/delete route is registered");
    assert.equal(route.policy, "token", "route uses token policy");

    const mem = store.save({ type: "project", title: "keep-mem", content: "memory survives entity delete" });
    const e1 = store.createEntity({ name: "TargetEnt", type: "thing" });
    const e2 = store.createEntity({ name: "NeighborEnt", type: "thing" });
    store.saveAttr({ entity_id: e1.id, attr_key: "k", attr_value: "v", memory_id: mem.id });
    store.saveRelation({ from_entity: e1.id, to_entity: e2.id, relation_type: "rel", memory_id: mem.id });

    // Non-existent / empty id via service
    assert.equal(service.deleteEntity(""), false);
    assert.equal(service.deleteEntity("non-existent-id"), false);

    // Unauthorized request rejected with 401
    {
      const res = new FakeRes();
      await route.handler(makeReq("/api/dsh-mneme/entities/delete", "POST", { id: e1.id }), res);
      assert.equal(res.statusCode, 401);
    }

    const authHeaders = { authorization: `Bearer ${FAKE_API_TOKEN}` };

    // Non-POST rejected with 404
    {
      const res = new FakeRes();
      await route.handler(makeReq("/api/dsh-mneme/entities/delete", "GET", null, authHeaders), res);
      assert.equal(res.statusCode, 404);
    }

    // Missing id rejected with 400
    {
      const res = new FakeRes();
      await route.handler(makeReq("/api/dsh-mneme/entities/delete", "POST", { id: "   " }, authHeaders), res);
      assert.equal(res.statusCode, 400);
      assert.equal(JSON.parse(res.body).error, "missing-id");
    }

    // Unknown id rejected with 404
    {
      const res = new FakeRes();
      await route.handler(makeReq("/api/dsh-mneme/entities/delete", "POST", { id: "missing-ent" }, authHeaders), res);
      assert.equal(res.statusCode, 404);
      assert.equal(JSON.parse(res.body).error, "not-found");
    }

    // Valid delete succeeds with 200 and preserves memories + neighbor entity
    {
      const res = new FakeRes();
      await route.handler(makeReq("/api/dsh-mneme/entities/delete", "POST", { id: e1.id }, authHeaders), res);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(JSON.parse(res.body), { ok: true });
    }

    assert.equal(store.findEntityById(e1.id), undefined, "target entity removed");
    assert.ok(store.findEntityById(e2.id), "neighbor entity preserved");
    assert.ok(store.getById(mem.id), "memory row preserved");
    assert.equal(
      store.db.prepare("SELECT count(*) AS c FROM entity_attrs WHERE entity_id = ?").get(e1.id).c,
      0
    );
    assert.equal(
      store.db.prepare("SELECT count(*) AS c FROM entity_relations WHERE from_entity = ? OR to_entity = ?").get(e1.id, e1.id).c,
      0
    );
  } finally {
    store.close();
  }
});

// ---------------------------------------------------------------------------
// [qq-chat batch 3 / P3] autoDream hard-wall workspace isolation
// ---------------------------------------------------------------------------

function streamOfText(text) {
  return (async function* () {
    yield { type: "text-delta", index: 0, text };
    yield { type: "finish", reason: { kind: "stop" } };
  })();
}

function makeRecordingDreamCtx(responder) {
  const calls = [];
  const ctx = {
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    llm: {
      stream(options) {
        const userText = options.messages?.find((m) => m.role === "user")?.content?.[0]?.text ?? "";
        const systemText = options.messages?.find((m) => m.role === "system")?.content?.[0]?.text ?? "";
        const call = { userText, systemText, options };
        calls.push(call);
        return streamOfText(responder(call, calls.length - 1));
      }
    }
  };
  return { ctx, calls };
}

test("[qq-chat batch 3 / P3] autoDream isolates consolidation & summaries per hard-wall workspace", async () => {
  const PRIVATE_WS = "D:\\QQrobot\\Robot\\workspace\\private\\u10001";
  const GROUP_WS = "D:\\QQrobot\\Robot\\workspace\\group\\g20002";
  const config = testConfig({
    scopeEnabled: true,
    strictScope: true,
    scopeHardWallWorkspaces: [PRIVATE_WS, GROUP_WS],
    dreamProvider: "mock",
    dreamModel: "mock-model",
    dreamMinExplicitCoverage: 0
  });
  const store = createStore(":memory:");
  try {
    const service = createService({ store, mirror: null, config });
    const p1 = store.save({
      type: "preference",
      title: "私聊秘密偏好",
      content: "私聊对象喜欢冰美式不加糖 PRIVATE_SECRET_ALPHA",
      importance: 4,
      workspace_scope: PRIVATE_WS,
      workspace_scope_source: "explicit"
    });
    const p2 = store.save({
      type: "project",
      title: "私聊旧别名大小写",
      content: "私聊约定周末去看展 PRIVATE_SECRET_BETA",
      importance: 4,
      workspace_scope: `${PRIVATE_WS.toLowerCase()}\\`,
      workspace_scope_source: "auto"
    });
    const g1 = store.save({
      type: "project",
      title: "群聊游戏约战",
      content: "群友今晚八点开黑打副本 GROUP_SECRET_GAMMA",
      importance: 4,
      workspace_scope: GROUP_WS,
      workspace_scope_source: "explicit"
    });

    const { ctx, calls } = makeRecordingDreamCtx((call) => {
      // Consolidation calls include `id=` lines; summary calls do not.
      if (call.userText.includes("id=")) {
        const ids = [...call.userText.matchAll(/id=([^\s|]+)/g)].map((m) => m[1]);
        return JSON.stringify(ids.map((id) => ({ action: "keep", ids: [id], reason: "ok" })));
      }
      if (call.userText.includes("PRIVATE_SECRET_ALPHA")) {
        return "私聊专属总览：包含冰美式偏好与周末看展约定。";
      }
      if (call.userText.includes("GROUP_SECRET_GAMMA")) {
        return "群聊专属总览：群友今晚八点开黑打副本。";
      }
      return "UNEXPECTED_MIXED_SUMMARY";
    });

    const dream = createDreamScheduler({ logger: ctx.logger });
    const res = await dream.runDream(ctx, service, config);
    assert.equal(res.ok, true);
    assert.equal(res.status, "ok");
    assert.equal(res.summary, true);
    assert.equal(res.buckets.length, 2, "two hard-wall buckets processed independently");

    // Verify zero cross-zone prompt mixing on every single LLM call (both consolidation and summary).
    for (const call of calls) {
      const hasPrivate = call.userText.includes("PRIVATE_SECRET_ALPHA") || call.userText.includes("PRIVATE_SECRET_BETA");
      const hasGroup = call.userText.includes("GROUP_SECRET_GAMMA");
      assert.equal(hasPrivate && hasGroup, false, "no LLM call may ever see both hard-wall workspaces");
    }

    const summaries = service.all().filter((m) => !m.archived && m.type === "summary" && m.source === "dream");
    assert.equal(summaries.length, 2, "each hard-wall workspace gets its own active dream summary");
    assert.equal(summaries.some((s) => !s.workspace_scope), false, "no global workspace_scope=NULL summary created");

    const privSum = summaries.find((s) => s.workspace_scope === PRIVATE_WS);
    const grpSum = summaries.find((s) => s.workspace_scope === GROUP_WS);
    assert.ok(privSum, "private workspace has dedicated summary");
    assert.ok(grpSum, "group workspace has dedicated summary");
    assert.equal(privSum.workspace_scope_source, "explicit");
    assert.equal(grpSum.workspace_scope_source, "explicit");
    assert.ok(privSum.content.includes("私聊专属总览"));
    assert.ok(!privSum.content.includes("群聊专属总览"));
    assert.ok(grpSum.content.includes("群聊专属总览"));
    assert.ok(!grpSum.content.includes("私聊专属总览"));

    // Cross-zone invisibility on predicate, search, and injection faces.
    const privateScope = { agent_scope: "qq-chat", workspace_scope: PRIVATE_WS };
    const groupScope = { agent_scope: "qq-chat", workspace_scope: GROUP_WS };
    assert.equal(service.isVisibleInScope(privSum, privateScope), true);
    assert.equal(service.isVisibleInScope(privSum, groupScope), false);
    assert.equal(service.isVisibleInScope(grpSum, groupScope), true);
    assert.equal(service.isVisibleInScope(grpSum, privateScope), false);

    const privInject = service.injectCandidates({ query: "开黑 冰美式", maxItems: 10, threshold: 0, scope: privateScope });
    const privInjectRows = privInject.items ?? privInject;
    assert.ok(privInjectRows.some((m) => m.id === privSum.id), "private sees its own summary");
    assert.ok(!privInjectRows.some((m) => m.id === grpSum.id || m.id === g1.id), "private never sees group summary or memory");

    const grpInject = service.injectCandidates({ query: "开黑 冰美式", maxItems: 10, threshold: 0, scope: groupScope });
    const grpInjectRows = grpInject.items ?? grpInject;
    assert.ok(grpInjectRows.some((m) => m.id === grpSum.id), "group sees its own summary");
    assert.ok(!grpInjectRows.some((m) => m.id === privSum.id || m.id === p1.id), "group never sees private explicit summary or explicit memory");
    // p2 was deliberately seeded as legacy auto with lowercase+trailing-slash path; verify dream
    // still bucketed it into PRIVATE_WS (never into group summary or a global NULL summary).
    assert.equal(calls.some((c) => c.userText.includes("PRIVATE_SECRET_BETA") && c.userText.includes("GROUP_SECRET_GAMMA")), false);

    const privSearch = await service.searchMemories("群聊专属总览", { mode: "keyword", scope: privateScope });
    assert.equal(privSearch.length, 0, "private search cannot see group summary");

    // Second run updates each workspace summary in place without clobbering the other workspace.
    const { ctx: ctx2 } = makeRecordingDreamCtx((call) => {
      if (call.userText.includes("id=")) {
        const ids = [...call.userText.matchAll(/id=([^\s|]+)/g)].map((m) => m[1]);
        return JSON.stringify(ids.map((id) => ({ action: "keep", ids: [id], reason: "ok" })));
      }
      if (call.userText.includes("PRIVATE_SECRET_ALPHA")) return "私聊专属总览 v2";
      if (call.userText.includes("GROUP_SECRET_GAMMA")) return "群聊专属总览 v2";
      return "UNEXPECTED";
    });
    const res2 = await dream.runDream(ctx2, service, config);
    assert.equal(res2.ok, true);
    const summariesAfter = service.all().filter((m) => !m.archived && m.type === "summary" && m.source === "dream");
    assert.equal(summariesAfter.length, 2, "overwrite replaces per-workspace summary in place without duplicates");
    const privSum2 = summariesAfter.find((s) => s.workspace_scope === PRIVATE_WS);
    const grpSum2 = summariesAfter.find((s) => s.workspace_scope === GROUP_WS);
    assert.equal(privSum2.id, privSum.id, "private summary updated in place");
    assert.equal(grpSum2.id, grpSum.id, "group summary updated in place");
    assert.ok(privSum2.content.includes("私聊专属总览 v2"));
    assert.ok(grpSum2.content.includes("群聊专属总览 v2"));
  } finally {
    store.close();
  }
});

test("[qq-chat batch 3 / P3] consolidation cannot merge or supersede across hard-wall workspaces", async () => {
  const PRIVATE_WS = "D:\\QQrobot\\Robot\\workspace\\private\\u10001";
  const GROUP_WS = "D:\\QQrobot\\Robot\\workspace\\group\\g20002";
  const config = testConfig({
    scopeEnabled: true,
    strictScope: true,
    scopeHardWallWorkspaces: [PRIVATE_WS, GROUP_WS],
    dreamProvider: "mock",
    dreamModel: "mock-model",
    dreamMinExplicitCoverage: 0,
    dreamMergeGuard: false
  });
  const store = createStore(":memory:");
  try {
    const service = createService({ store, mirror: null, config });
    const p1 = store.save({
      type: "project",
      title: "私聊条目 A",
      content: "私聊内容 A",
      importance: 4,
      workspace_scope: PRIVATE_WS,
      workspace_scope_source: "explicit"
    });
    const p2 = store.save({
      type: "project",
      title: "私聊条目 B",
      content: "私聊内容 B（与 A 重复）",
      importance: 3,
      workspace_scope: PRIVATE_WS,
      workspace_scope_source: "explicit"
    });
    const g1 = store.save({
      type: "project",
      title: "群聊条目 C",
      content: "群聊内容 C",
      importance: 4,
      workspace_scope: GROUP_WS,
      workspace_scope_source: "explicit"
    });

    // Simulate a hallucinating LLM attempting cross-zone merge & supersede targeting g1 while inside PRIVATE_WS,
    // plus a legitimate same-zone merge (p1 + p2).
    const { ctx } = makeRecordingDreamCtx((call) => {
      if (call.userText.includes("id=")) {
        if (call.userText.includes(p1.id)) {
          return JSON.stringify([
            { action: "merge", ids: [p1.id, g1.id], keepSource: p1.id, title: "跨区非法合并", content: "非法", reason: "重复" },
            { action: "supersede", winner: p1.id, loser: g1.id, reason: "跨区非法取代" },
            { action: "merge", ids: [p1.id, p2.id], keepSource: p1.id, title: "私聊合并条目", content: "私聊内容 A+B", reason: "重复" }
          ]);
        }
        return JSON.stringify([{ action: "keep", ids: [g1.id], reason: "ok" }]);
      }
      if (call.userText.includes("私聊内容")) return "私聊总览";
      return "群聊总览";
    });

    const dream = createDreamScheduler({ logger: ctx.logger });
    const res = await dream.runDream(ctx, service, config);
    assert.equal(res.ok, true, "valid same-zone subset still applies (degraded)");

    // Group memory must be completely untouched and active.
    const g1After = store.getById(g1.id);
    assert.equal(g1After.archived, false, "group memory was not archived by cross-zone merge/supersede");
    assert.equal(g1After.content, "群聊内容 C", "group memory content untouched");
    assert.equal(g1After.workspace_scope, GROUP_WS);

    // Same-zone merge succeeded and preserved explicit hard-wall scope.
    const p1After = store.getById(p1.id);
    const p2After = store.getById(p2.id);
    assert.equal(p1After.archived, false);
    assert.equal(p1After.content, "私聊内容 A+B");
    assert.equal(p1After.workspace_scope, PRIVATE_WS);
    assert.equal(p1After.workspace_scope_source, "explicit");
    assert.equal(p2After.archived, true);
  } finally {
    store.close();
  }
});

test("[qq-chat batch 3 / P3] backward compatibility: upstream single global overview when strictScope is false or hardWall list is empty", async () => {
  const PRIVATE_WS = "D:\\QQrobot\\Robot\\workspace\\private\\u10001";
  const GROUP_WS = "D:\\QQrobot\\Robot\\workspace\\group\\g20002";

  assert.equal(hasHardWallIsolation({ strictScope: false, scopeHardWallWorkspaces: [PRIVATE_WS] }), false);
  assert.equal(hasHardWallIsolation({ strictScope: true, scopeHardWallWorkspaces: [] }), false);
  assert.equal(hasHardWallIsolation({ strictScope: true, scopeHardWallWorkspaces: ["  "] }), false);
  assert.equal(hasHardWallIsolation({ strictScope: true, scopeHardWallWorkspaces: [PRIVATE_WS] }), true);

  for (const cfgPatch of [
    { strictScope: false, scopeHardWallWorkspaces: [PRIVATE_WS, GROUP_WS] },
    { strictScope: true, scopeHardWallWorkspaces: [] }
  ]) {
    const config = testConfig({
      scopeEnabled: true,
      ...cfgPatch,
      dreamProvider: "mock",
      dreamModel: "mock-model",
      dreamMinExplicitCoverage: 0
    });
    const store = createStore(":memory:");
    try {
      const service = createService({ store, mirror: null, config });
      const p1 = store.save({ type: "project", title: "P", content: "P_BODY", importance: 4, workspace_scope: PRIVATE_WS, workspace_scope_source: "explicit" });
      const g1 = store.save({ type: "project", title: "G", content: "G_BODY", importance: 4, workspace_scope: GROUP_WS, workspace_scope_source: "explicit" });

      const { ctx, calls } = makeRecordingDreamCtx((call) => {
        if (call.userText.includes("id=")) {
          return JSON.stringify([
            { action: "keep", ids: [p1.id], reason: "ok" },
            { action: "keep", ids: [g1.id], reason: "ok" }
          ]);
        }
        return "UPSTREAM_GLOBAL_SUMMARY";
      });

      const dream = createDreamScheduler({ logger: ctx.logger });
      const res = await dream.runDream(ctx, service, config);
      assert.equal(res.ok, true);
      assert.equal(calls.length, 2, "upstream path runs 1 consolidation + 1 summary call");
      const summaries = service.all().filter((m) => !m.archived && m.type === "summary" && m.source === "dream");
      assert.equal(summaries.length, 1);
      assert.equal(summaries[0].workspace_scope, undefined, "upstream summary stays global (NULL)");
      assert.ok(summaries[0].content.includes("UPSTREAM_GLOBAL_SUMMARY"));
    } finally {
      store.close();
    }
  }
});

test("[qq-chat batch 3 / P3] narrative phase stays scoped per hard-wall bucket when dreamNarrativeEnabled is true", async () => {
  const PRIVATE_WS = "D:\\QQrobot\\Robot\\workspace\\private\\u10001";
  const GROUP_WS = "D:\\QQrobot\\Robot\\workspace\\group\\g20002";
  const config = testConfig({
    scopeEnabled: true,
    strictScope: true,
    scopeHardWallWorkspaces: [PRIVATE_WS, GROUP_WS],
    dreamProvider: "mock",
    dreamModel: "mock-model",
    dreamMinExplicitCoverage: 0,
    dreamNarrativeEnabled: true,
    dreamNarrativeMinCluster: 2
  });
  const store = createStore(":memory:");
  try {
    const service = createService({ store, mirror: null, config });
    const p1 = store.save({ type: "project", title: "P1", content: "私聊旅行计划1", tags: ["travel"], importance: 4, workspace_scope: PRIVATE_WS, workspace_scope_source: "explicit" });
    const p2 = store.save({ type: "project", title: "P2", content: "私聊旅行计划2", tags: ["travel"], importance: 4, workspace_scope: PRIVATE_WS, workspace_scope_source: "explicit" });
    // Group only has 1 memory with tag "travel" — must NOT cross-cluster with Private's 2 memories!
    const g1 = store.save({ type: "project", title: "G1", content: "群聊旅行闲聊", tags: ["travel"], importance: 4, workspace_scope: GROUP_WS, workspace_scope_source: "explicit" });

    const { ctx } = makeRecordingDreamCtx((call) => {
      if (call.userText.includes("id=") && call.userText.includes("importance=")) {
        const ids = [...call.userText.matchAll(/id=([^\s|]+)/g)].map((m) => m[1]);
        return JSON.stringify(ids.map((id) => ({ action: "keep", ids: [id], reason: "ok" })));
      }
      if (call.userText.includes("# travel")) {
        assert.ok(!call.userText.includes(g1.id), "narrative cluster must never include cross-zone memory");
        return JSON.stringify([{ tag: "travel", content: "私聊专属旅行叙述", evidence: [p1.id, p2.id] }]);
      }
      return "区域总览";
    });

    const dream = createDreamScheduler({ logger: ctx.logger });
    const res = await dream.runDream(ctx, service, config);
    assert.equal(res.ok, true);
    const narratives = service.all().filter((m) => !m.archived && m.type === "summary" && m.source === "narrative");
    assert.equal(narratives.length, 1);
    assert.equal(narratives[0].workspace_scope, PRIVATE_WS);
    assert.equal(narratives[0].workspace_scope_source, "explicit");

    // Bucket helper sanity check
    const buckets = partitionHardWallBuckets([p1, g1, p2], [PRIVATE_WS, GROUP_WS]);
    assert.equal(buckets.length, 2);
    assert.equal(buckets[0].workspaceScope, PRIVATE_WS);
    assert.equal(buckets[1].workspaceScope, GROUP_WS);
  } finally {
    store.close();
  }
});

// ---------------------------------------------------------------------------
// [qq-chat batch 4] pinnedInSystemSection: system prompt layering & cache stability
// ---------------------------------------------------------------------------

function makePromptCtx(workspace, sessionId = "s-qq-1", queryText = "今天聊点什么") {
  return {
    agent: {
      session: {
        id: sessionId,
        header: { agentPreset: "qq-chat", cwd: workspace },
        events: queryText
          ? [{ seq: 1, type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: queryText }] } }]
          : []
      }
    }
  };
}

function createHarnessCtx() {
  const sections = [];
  const contexts = [];
  const ctx = {
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    systemPrompt: {
      section(def) { sections.push(def); return () => {}; },
      context(def) { contexts.push(def); return () => {}; }
    }
  };
  return { ctx, sections, contexts };
}

test("[qq-chat batch 4] pinnedInSystemSection=true routes pinned to order-155 system section without relative age and strips pinned from memory context", () => {
  const PRIVATE_WS = "D:\\QQrobot\\Robot\\workspace\\private\\u10001";
  const GROUP_WS = "D:\\QQrobot\\Robot\\workspace\\group\\g20002";
  const config = testConfig({
    autoInject: true,
    pinnedInjectBudget: 2,
    pinnedInSystemSection: true,
    maxInjectedItems: 2,
    importanceThreshold: 3,
    hotMemoryEnabled: false,
    injectRotationTurns: 3,
    scopeEnabled: true,
    strictScope: true,
    scopeHardWallWorkspaces: [PRIVATE_WS, GROUP_WS],
    sleepAffectiveEnabled: true,
    affectiveInjectEnabled: true,
    escapePromptVariables: true,
    scopeState: { enabled: true, enforce: true }
  });
  const store = createStore(":memory:");
  try {
    const service = createService({ store, mirror: null, config });
    const settings = createSettings(store.db);

    const pPin1 = store.save({
      type: "preference",
      title: "称呼与语气",
      content: "叫我主人，模板测试 {{var}} 保留原义",
      importance: 5,
      workspace_scope: PRIVATE_WS,
      workspace_scope_source: "explicit"
    });
    const pPin2 = store.save({
      type: "pattern",
      title: "晚安习惯",
      content: "每晚十一点半提醒早点休息",
      importance: 4,
      workspace_scope: PRIVATE_WS,
      workspace_scope_source: "explicit"
    });
    const pPin3 = store.save({
      type: "preference",
      title: "溢出第三条置顶",
      content: "第三条超出 budget=2 的置顶",
      importance: 4,
      workspace_scope: PRIVATE_WS,
      workspace_scope_source: "explicit"
    });
    const gPin = store.save({
      type: "preference",
      title: "群聊禁止刷屏",
      content: "群聊绝不能把私聊秘密说出去 GROUP_PIN_ONLY",
      importance: 5,
      workspace_scope: GROUP_WS,
      workspace_scope_source: "explicit"
    });
    const pDyn1 = store.save({
      type: "project",
      title: "周末看展计划",
      content: "周六去美术馆看动漫展",
      importance: 4,
      workspace_scope: PRIVATE_WS,
      workspace_scope_source: "explicit"
    });
    const pDyn2 = store.save({
      type: "decision",
      title: "咖啡口味记录",
      content: "最近改喝燕麦拿铁",
      importance: 4,
      workspace_scope: PRIVATE_WS,
      workspace_scope_source: "explicit"
    });

    // Attach an occasion affective relation to pPin1 to verify affectiveNote is preserved.
    const eUser = store.createEntity({ name: "主人", type: "person" });
    const eTopic = store.createEntity({ name: "加班", type: "thing" });
    store.saveRelation({
      from_entity: eUser.id,
      to_entity: eTopic.id,
      relation_type: "affective_context",
      memory_id: pPin1.id,
      source: "llm",
      metadata: { emotion: "疲惫", attribution: "occasion", sessionCount: 1, why: "连续加班三天" }
    });

    store.pinMemory(pPin1.id);
    store.pinMemory(pPin2.id);
    store.pinMemory(pPin3.id);
    store.pinMemory(gPin.id);

    let fakeNow = Date.parse(pPin1.created_at) + 3 * 86400000;
    const { ctx, sections, contexts } = createHarnessCtx();
    let muted = false;
    const sessionGate = { isOff: () => muted };
    const dispose = createInjector(ctx, service, settings, config, null, sessionGate, null, null, () => fakeNow);
    try {
      const pinnedSec = sections.find((s) => s.name === "memory-pinned");
      const memCtx = contexts.find((c) => c.name === "memory");
      assert.ok(pinnedSec, "memory-pinned section is registered");
      assert.equal(pinnedSec.order, 155, "memory-pinned section uses order 155");
      assert.ok(memCtx, "memory context is registered");

      const privPromptCtx = makePromptCtx(PRIVATE_WS, "s-priv", "周末看展 咖啡");
      const grpPromptCtx = makePromptCtx(GROUP_WS, "s-grp", "群聊消息");

      const pinnedTextDay3 = pinnedSec.text(privPromptCtx);
      assert.ok(pinnedTextDay3.includes("称呼与语气"), "first private pin included");
      assert.ok(pinnedTextDay3.includes("晚安习惯"), "second private pin included");
      assert.ok(!pinnedTextDay3.includes("溢出第三条置顶"), "third pin suppressed by budget=2");
      assert.ok(pinnedTextDay3.includes("另有 1 条未展示"), "pinnedOverflow notice preserved");
      assert.ok(pinnedTextDay3.includes("{\\{var}\\}"), "escapePromptVars applied on pinned section");
      assert.ok(pinnedTextDay3.includes("情绪记录·单次场合"), "affectiveNote preserved on pinned section");
      assert.ok(!pinnedTextDay3.includes("GROUP_PIN_ONLY"), "cross-zone group pin invisible in private session");
      assert.ok(!pinnedTextDay3.includes("天前") && !pinnedTextDay3.includes("小时前") && !pinnedTextDay3.includes("刚刚"),
        `pinned section must omit relative age for prompt-cache stability: ${pinnedTextDay3}`);
      assert.ok(pinnedTextDay3.includes("- [preference] 称呼与语气（重要性 5）："),
        `pinned line renders without age prefix: ${pinnedTextDay3}`);

      // Crossing midnight (+7 days) must keep pinned section byte-identical (cache stability!).
      fakeNow += 7 * 86400000;
      const pinnedTextDay10 = pinnedSec.text(privPromptCtx);
      assert.equal(pinnedTextDay10, pinnedTextDay3, "pinned section stays byte-identical across midnight");

      // Group session only sees its own pinned memory.
      const grpPinnedText = pinnedSec.text(grpPromptCtx);
      assert.ok(grpPinnedText.includes("GROUP_PIN_ONLY"), "group session sees its own pinned memory");
      assert.ok(!grpPinnedText.includes("称呼与语气"), "group session never sees private pinned memory");

      // <system-reminder> memory context must NOT duplicate pinned entries or pinnedOverflow,
      // and must keep full maxItems=2 dynamic entries!
      const reminderText = memCtx.text(privPromptCtx);
      assert.ok(reminderText.includes(pDyn1.title), "dynamic memory 1 rendered in memory context");
      assert.ok(reminderText.includes(pDyn2.title), "dynamic memory 2 rendered in memory context");
      assert.ok(!reminderText.includes("称呼与语气"), "pinned entry 1 stripped from memory context");
      assert.ok(!reminderText.includes("晚安习惯"), "pinned entry 2 stripped from memory context");
      assert.ok(!reminderText.includes("另有 1 条未展示"), "pinnedOverflow not duplicated in memory context");

      // Live DB updates reflect immediately on next render (update & unpin).
      service.update(pPin1.id, { content: "改叫我老大" });
      assert.ok(pinnedSec.text(privPromptCtx).includes("改叫我老大"), "updated pinned content reflects immediately");
      service.unpinMemory(pPin1.id);
      const afterUnpin = pinnedSec.text(privPromptCtx);
      assert.ok(!afterUnpin.includes("称呼与语气"), "unpinned entry removed immediately");
      assert.ok(afterUnpin.includes("晚安习惯") && afterUnpin.includes("溢出第三条置顶"), "next pinned entry promoted into budget");

      // scopeState pause hides paused workspace's pinned memories.
      service.setScopeState({ dimension: "workspace", scope_value: PRIVATE_WS, state: "paused" });
      assert.equal(pinnedSec.text(privPromptCtx), "", "paused workspace yields empty pinned section");
      service.setScopeState({ dimension: "workspace", scope_value: PRIVATE_WS, state: "active" });
      assert.ok(pinnedSec.text(privPromptCtx).includes("晚安习惯"), "restoring scopeState resumes pinned section");

      // Muted session (sessionGate.isOff) returns empty string.
      muted = true;
      assert.equal(pinnedSec.text(privPromptCtx), "", "muted session yields empty pinned section");
      muted = false;
    } finally {
      dispose();
    }
  } finally {
    store.close();
  }
});

test("[qq-chat batch 4] pinnedInSystemSection=false (default) preserves upstream behavior verbatim", () => {
  const config = testConfig({
    autoInject: true,
    pinnedInjectBudget: 2,
    pinnedInSystemSection: false,
    maxInjectedItems: 2,
    importanceThreshold: 3,
    hotMemoryEnabled: false
  });
  const store = createStore(":memory:");
  try {
    const service = createService({ store, mirror: null, config });
    const settings = createSettings(store.db);
    const pin = store.save({ type: "preference", title: "旧模式置顶", content: "默认仍在 memory 块中渲染", importance: 5 });
    const dyn = store.save({ type: "project", title: "普通项目", content: "普通项目正文", importance: 4 });
    store.pinMemory(pin.id);

    const { ctx, sections, contexts } = createHarnessCtx();
    const dispose = createInjector(ctx, service, settings, config);
    try {
      assert.equal(sections.some((s) => s.name === "memory-pinned"), false, "no memory-pinned section when flag is false");
      const memCtx = contexts.find((c) => c.name === "memory");
      const text = memCtx.text(makePromptCtx(undefined, "s-legacy", "普通项目"));
      assert.ok(text.includes("旧模式置顶"), "pinned stays inside memory context when flag is false");
      assert.ok(text.includes(dyn.title), "dynamic memory also rendered");
    } finally {
      dispose();
    }
  } finally {
    store.close();
  }
});

test("[qq-chat batch 4] pinnedInSystemSection=true excludes by exact ID in type-fallback, handles superseded pins, and returns empty string when 0 dynamic candidates remain", () => {
  // Case A: type-fallback query hit must neither duplicate Pref2 nor silently drop Pref3.
  {
    const config = testConfig({
      autoInject: true,
      pinnedInjectBudget: 2,
      pinnedInSystemSection: true,
      maxInjectedItems: 2,
      importanceThreshold: 3,
      hotMemoryEnabled: false,
      bm25SearchEnabled: true,
      hybridInject: true
    });
    const store = createStore(":memory:");
    try {
      const service = createService({ store, mirror: null, config });
      const settings = createSettings(store.db);
      store.save({ type: "preference", title: "Pref1", content: "最高优先通用偏好一", importance: 5 });
      store.save({ type: "preference", title: "Pref2", content: "次高优先通用偏好二", importance: 4 });
      store.save({ type: "preference", title: "Pref3", content: "喜欢喝冰美式咖啡不加糖", importance: 3 });
      store.save({ type: "project", title: "Dyn1", content: "周末去咖啡店打卡计划", importance: 4 });

      const { ctx, sections, contexts } = createHarnessCtx();
      const dispose = createInjector(ctx, service, settings, config);
      try {
        const pinnedSec = sections.find((s) => s.name === "memory-pinned");
        const memCtx = contexts.find((c) => c.name === "memory");
        const pCtx = makePromptCtx(undefined, "s-fallback", "冰美式 咖啡");

        const sysText = pinnedSec.text(pCtx);
        const remText = memCtx.text(pCtx);

        assert.ok(sysText.includes("Pref1") && sysText.includes("Pref2"), "system section holds top-2 static preferences");
        assert.ok(!sysText.includes("Pref3"), "Pref3 is outside static pinned budget=2");
        assert.ok(remText.includes("Pref3"), "BM25-matched Pref3 is NOT silently dropped");
        assert.ok(remText.includes("Dyn1"), "dynamic project Dyn1 is preserved");
        assert.ok(!remText.includes("Pref1") && !remText.includes("Pref2"), "no duplicate Pref1/Pref2 in reminder");
      } finally {
        dispose();
      }
    } finally {
      store.close();
    }
  }

  // Case B: only pinned entries exist in scope -> memory context returns "" (no empty header shell).
  {
    const config = testConfig({
      autoInject: true,
      pinnedInjectBudget: 2,
      pinnedInSystemSection: true,
      maxInjectedItems: 2,
      importanceThreshold: 3,
      hotMemoryEnabled: false
    });
    const store = createStore(":memory:");
    try {
      const service = createService({ store, mirror: null, config });
      const settings = createSettings(store.db);
      const onlyPin = store.save({ type: "preference", title: "唯一置顶", content: "库里只有这一条置顶", importance: 5 });
      store.pinMemory(onlyPin.id);

      const { ctx, sections, contexts } = createHarnessCtx();
      const dispose = createInjector(ctx, service, settings, config);
      try {
        const pinnedSec = sections.find((s) => s.name === "memory-pinned");
        const memCtx = contexts.find((c) => c.name === "memory");
        const pCtx = makePromptCtx(undefined, "s-empty-dyn", "随便聊聊");

        assert.ok(pinnedSec.text(pCtx).includes("唯一置顶"), "system section renders sole pinned entry");
        assert.equal(memCtx.text(pCtx), "", "memory context returns empty string with 0 dynamic candidates");
      } finally {
        dispose();
      }
    } finally {
      store.close();
    }
  }

  // Case C: explicit pin filtered out by T3 superseded_by must NOT cause over-slicing of dynamic memories.
  {
    const config = testConfig({
      autoInject: true,
      pinnedInjectBudget: 2,
      pinnedInSystemSection: true,
      maxInjectedItems: 2,
      importanceThreshold: 3,
      hotMemoryEnabled: false
    });
    const store = createStore(":memory:");
    try {
      const service = createService({ store, mirror: null, config });
      const settings = createSettings(store.db);
      const oldPin = store.save({ type: "preference", title: "旧置顶OLD_PIN", content: "已被替代的旧偏好内容", importance: 5 });
      const newRule = store.save({ type: "preference", title: "新规则NEW_RULE", content: "全新生效的替代规则内容", importance: 5 });
      const dynA = store.save({ type: "project", title: "动态条目A", content: "动态项目内容A", importance: 4 });
      store.pinMemory(oldPin.id);
      store.supersedeChain(oldPin.id, newRule.id);

      const { ctx, sections, contexts } = createHarnessCtx();
      const dispose = createInjector(ctx, service, settings, config);
      try {
        const pinnedSec = sections.find((s) => s.name === "memory-pinned");
        const memCtx = contexts.find((c) => c.name === "memory");
        const pCtx = makePromptCtx(undefined, "s-superseded", "动态项目");

        const sysText = pinnedSec.text(pCtx);
        const remText = memCtx.text(pCtx);
        assert.equal(sysText, "", "superseded sole explicit pin produces empty system section without falling back to unpinned rows");
        assert.ok(remText.includes(dynA.title), "dynamic entry is NOT over-sliced when a pin was superseded");
      } finally {
        dispose();
      }
    } finally {
      store.close();
    }
  }
});

// ---------------------------------------------------------------------------
// [qq-chat batch 4] sleep Phase 4 (patterns) & Phase 5 (affective) hard-wall isolation
// ---------------------------------------------------------------------------

test("[qq-chat batch 4] runSleep isolates Phase 4 patterns and Phase 5 affective traits per hard-wall workspace", async () => {
  const PRIVATE_WS = "D:\\QQrobot\\Robot\\workspace\\私聊_3312774877";
  const GROUP_WS = "D:\\QQrobot\\Robot\\workspace\\群_1109256978";
  const config = testConfig({
    scopeEnabled: true,
    strictScope: true,
    scopeHardWallWorkspaces: [PRIVATE_WS, GROUP_WS],
    sleepModeEnabled: true,
    sleepAffectiveEnabled: true,
    sleepAffectiveTraitMinSessions: 2,
    sleepProvider: "mock",
    sleepModel: "mock-model",
    sleepMaxPatternPerRun: 3,
    sleepPatternMinMemories: 50
  });
  const store = createStore(":memory:");
  try {
    const service = createService({ store, mirror: null, config });

    // Private memories across 2 distinct sessions (eligible for affective trait + pattern).
    const p1 = store.save({
      type: "project",
      title: "私聊深夜画图1",
      content: "小云昨晚熬夜画画时感到焦虑 PRIV_SLEEP_1",
      importance: 4,
      workspace_scope: PRIVATE_WS,
      workspace_scope_source: "explicit"
    });
    const p2 = store.save({
      type: "project",
      title: "私聊深夜画图2",
      content: "小云今天画画卡壳又感到焦虑 PRIV_SLEEP_2",
      importance: 4,
      workspace_scope: PRIVATE_WS,
      workspace_scope_source: "explicit"
    });
    // Group memories across 2 distinct sessions (eligible for affective trait + pattern).
    const g1 = store.save({
      type: "project",
      title: "群聊开黑1",
      content: "群友阿明打团本赢了很开心 GRP_SLEEP_1",
      importance: 4,
      workspace_scope: GROUP_WS,
      workspace_scope_source: "explicit"
    });
    const g2 = store.save({
      type: "project",
      title: "群聊开黑2",
      content: "群友阿明周末开黑又很开心 GRP_SLEEP_2",
      importance: 4,
      workspace_scope: GROUP_WS,
      workspace_scope_source: "explicit"
    });

    // Provenance spans 2 independent sessions in each workspace so trait guardrail passes.
    const nowIso = new Date().toISOString();
    store.saveMemoryProvenance({ memoryId: p1.id, sessionId: "sess-p1", seqStart: 1, seqEnd: 2, createdAt: nowIso });
    store.saveMemoryProvenance({ memoryId: p2.id, sessionId: "sess-p2", seqStart: 1, seqEnd: 2, createdAt: nowIso });
    store.saveMemoryProvenance({ memoryId: g1.id, sessionId: "sess-g1", seqStart: 1, seqEnd: 2, createdAt: nowIso });
    store.saveMemoryProvenance({ memoryId: g2.id, sessionId: "sess-g2", seqStart: 1, seqEnd: 2, createdAt: nowIso });

    // Entities per workspace.
    const ePrivPerson = store.createEntity({ name: "小云", type: "person" });
    const ePrivTarget = store.createEntity({ name: "画画", type: "thing" });
    const eGrpPerson = store.createEntity({ name: "阿明", type: "person" });
    const eGrpTarget = store.createEntity({ name: "团本", type: "thing" });
    store.saveAttr({ entity_id: ePrivPerson.id, attr_key: "mood", attr_value: "anxious", memory_id: p1.id });
    store.saveAttr({ entity_id: ePrivTarget.id, attr_key: "activity", attr_value: "art", memory_id: p2.id });
    store.saveAttr({ entity_id: eGrpPerson.id, attr_key: "mood", attr_value: "happy", memory_id: g1.id });
    store.saveAttr({ entity_id: eGrpTarget.id, attr_key: "activity", attr_value: "raid", memory_id: g2.id });

    const { ctx, calls } = makeRecordingDreamCtx((call) => {
      if (call.options.purpose === "sleep-pattern") {
        if (call.userText.includes("PRIV_SLEEP_1")) {
          return JSON.stringify([{
            action: "create",
            type: "pattern",
            title: "私聊夜间创作规律",
            content: "小云习惯在深夜创作画图",
            importance: 4,
            evidence: [p1.id, p2.id]
          }]);
        }
        if (call.userText.includes("GRP_SLEEP_1")) {
          return JSON.stringify([{
            action: "create",
            type: "pattern",
            title: "群聊周末开黑规律",
            content: "群友阿明习惯周末一起打团本",
            importance: 4,
            evidence: [g1.id, g2.id]
          }]);
        }
        return "[]";
      }
      if (call.options.purpose === "sleep-affective") {
        if (call.userText.includes("PRIV_SLEEP_1")) {
          return JSON.stringify([{
            person: "小云",
            target: "画画",
            emotion: "焦虑",
            attribution: "trait",
            evidence: [p1.id, p2.id],
            why: "两次独立会话画画都提到焦虑"
          }]);
        }
        if (call.userText.includes("GRP_SLEEP_1")) {
          return JSON.stringify([{
            person: "阿明",
            target: "团本",
            emotion: "开心",
            attribution: "trait",
            evidence: [g1.id, g2.id],
            why: "两次独立会话打团本都很开心"
          }]);
        }
        return "[]";
      }
      return "[]";
    });

    const result = await runSleep(ctx, service, config, ctx.logger);
    assert.equal(result.ok, true);
    assert.equal(result.phases.patterns.status, "ok");
    assert.equal(result.phases.patterns.applied, 2);
    assert.equal(result.phases.affective.status, "ok");
    assert.equal(result.phases.affective.applied, 2);

    // Zero cross-zone prompt mixing across every pattern and affective LLM call!
    const patternCalls = calls.filter((c) => c.options.purpose === "sleep-pattern");
    const affectiveCalls = calls.filter((c) => c.options.purpose === "sleep-affective");
    assert.equal(patternCalls.length, 2, "one sleep-pattern call per hard-wall bucket");
    assert.equal(affectiveCalls.length, 2, "one sleep-affective call per hard-wall bucket");
    for (const call of [...patternCalls, ...affectiveCalls]) {
      const hasPriv = call.userText.includes("PRIV_SLEEP") || call.userText.includes("小云");
      const hasGrp = call.userText.includes("GRP_SLEEP") || call.userText.includes("阿明");
      assert.equal(hasPriv && hasGrp, false, "sleep LLM call must never mix private and group buckets");
    }

    // Every minted pattern (from both Phase 4 and Phase 5) MUST carry explicit workspace_scope (zero NULLs!).
    const patterns = service.all().filter((m) => !m.archived && m.type === "pattern" && m.source === "sleep");
    assert.equal(patterns.length, 4, "2 general patterns + 2 affective trait patterns");
    assert.equal(patterns.some((m) => !m.workspace_scope), false, "zero workspace_scope=NULL patterns minted");
    assert.equal(patterns.every((m) => m.workspace_scope_source === "explicit"), true, "all patterns carry explicit scope");

    const privPatterns = patterns.filter((m) => m.workspace_scope === PRIVATE_WS);
    const grpPatterns = patterns.filter((m) => m.workspace_scope === GROUP_WS);
    assert.equal(privPatterns.length, 2, "private workspace owns its 2 patterns");
    assert.equal(grpPatterns.length, 2, "group workspace owns its 2 patterns");

    // Cross-zone visibility enforcement.
    const privScope = { agent_scope: "qq-chat", workspace_scope: PRIVATE_WS };
    const grpScope = { agent_scope: "qq-chat", workspace_scope: GROUP_WS };
    for (const m of privPatterns) {
      assert.equal(service.isVisibleInScope(m, privScope), true);
      assert.equal(service.isVisibleInScope(m, grpScope), false);
    }
    for (const m of grpPatterns) {
      assert.equal(service.isVisibleInScope(m, grpScope), true);
      assert.equal(service.isVisibleInScope(m, privScope), false);
    }
  } finally {
    store.close();
  }
});

test("[qq-chat batch 4] runSleep preserves upstream unscoped behavior when strictScope=false or hardWall list is empty", async () => {
  const PRIVATE_WS = "D:\\QQrobot\\Robot\\workspace\\私聊_3312774877";
  const GROUP_WS = "D:\\QQrobot\\Robot\\workspace\\群_1109256978";
  const config = testConfig({
    scopeEnabled: true,
    strictScope: false,
    scopeHardWallWorkspaces: [PRIVATE_WS, GROUP_WS],
    sleepModeEnabled: true,
    sleepProvider: "mock",
    sleepModel: "mock-model"
  });
  const store = createStore(":memory:");
  try {
    const service = createService({ store, mirror: null, config });
    const p1 = store.save({ type: "project", title: "P", content: "P_ITEM", importance: 4, workspace_scope: PRIVATE_WS, workspace_scope_source: "explicit" });
    const g1 = store.save({ type: "project", title: "G", content: "G_ITEM", importance: 4, workspace_scope: GROUP_WS, workspace_scope_source: "explicit" });

    const { ctx, calls } = makeRecordingDreamCtx((call) => {
      if (call.options.purpose === "sleep-pattern") {
        return JSON.stringify([{
          action: "create",
          type: "pattern",
          title: "上游全局模式",
          content: "未开硬墙时保持单一全局扫描",
          importance: 3,
          evidence: [p1.id, g1.id]
        }]);
      }
      return "[]";
    });

    const result = await runSleep(ctx, service, config, ctx.logger);
    assert.equal(result.ok, true);
    const patternCalls = calls.filter((c) => c.options.purpose === "sleep-pattern");
    assert.equal(patternCalls.length, 1, "upstream mode runs a single global pattern pass");
    const patterns = service.all().filter((m) => !m.archived && m.type === "pattern" && m.source === "sleep");
    assert.equal(patterns.length, 1);
    assert.equal(patterns[0].workspace_scope, undefined, "upstream pattern stays unscoped (NULL)");
  } finally {
    store.close();
  }
});
