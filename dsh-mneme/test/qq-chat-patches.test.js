import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { collectMessages } from "../src/summarize.js";
import { createStore } from "../src/store.js";
import { createService } from "../src/service.js";
import { createSettings } from "../src/settings.js";
import { createApi } from "../src/api.js";
import { createDreamScheduler, hasHardWallIsolation, partitionHardWallBuckets } from "../src/dream.js";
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
