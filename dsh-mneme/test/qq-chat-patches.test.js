import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { collectMessages } from "../src/summarize.js";
import { createStore } from "../src/store.js";
import { createService } from "../src/service.js";
import { createSettings } from "../src/settings.js";
import { createApi } from "../src/api.js";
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
