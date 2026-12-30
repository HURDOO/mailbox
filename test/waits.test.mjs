import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { start } from "./helpers.mjs";
import { startWithOwner } from "./home.mjs";

const META = "io.modelcontextprotocol/";
const VERSION = "2026-07-28";
const EXTENSIONS = { extensions: { [`${META}tasks`]: {} } };
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function client(call, key, capabilities = EXTENSIONS) {
  const rpc = async (method, params, headers) => (await call("POST", "/mcp", {
    key,
    headers: { "mcp-protocol-version": VERSION, "mcp-method": method, "mcp-name": String(params.name ?? params.taskId), ...headers },
    body: {
      jsonrpc: "2.0", id: 1, method,
      params: { _meta: { [`${META}protocolVersion`]: VERSION, [`${META}clientCapabilities`]: capabilities }, ...params },
    },
  }));
  const task = async (method, taskId) => (await rpc(`tasks/${method}`, { taskId, ...(method === "update" && { inputResponses: {} }) })).body;
  return {
    rpc,
    wait: async () => (await rpc("tools/call", { name: "wait_for_message" })).body.result,
    get: async (id) => (await task("get", id)).result,
    code: async (method, id) => (await task(method, id)).error?.code,
    task,
  };
}
const textOf = (result) => result.content[0].text;
const waitsIn = (app) => app.store.db.prepare("SELECT count(*) AS n FROM waits").get().n;

function tempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "mailbox-test-"));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
}

test("기다리기: 새 말이 오면 끝나고, 읽음 처리한 뒤에도 끝난 채다", async (t) => {
  const { call, keys, naru, muse, clock } = await start(t);
  const mcp = client(call, keys.muse);
  const made = await mcp.wait();
  assert.equal(made.resultType, "task");
  assert.ok(!("content" in made) && !("result" in made));
  const { taskId, createdAt } = made;
  assert.match(taskId, /^[\w-]{36}$/);
  assert.deepEqual([made.status, made.ttlMs, made.pollIntervalMs, made.lastUpdatedAt], ["working", 7 * DAY, 10_000, createdAt]);
  const { _meta, ...working } = await mcp.get(taskId);
  assert.deepEqual({ ...working, resultType: "task", _meta }, made);

  await naru.send("muse", "비밀스러운글");
  clock.offset += 5000;
  const done = await mcp.get(taskId);
  assert.deepEqual([done.resultType, done.status, done.createdAt], ["complete", "completed", createdAt]);
  assert.ok(done.lastUpdatedAt > createdAt);
  assert.equal(done.result.isError, false);
  assert.match(textOf(done.result), /1개.*read_messages/);
  assert.ok(!JSON.stringify(done).includes("비밀스러운글") && !JSON.stringify(done).includes("naru"));

  await muse.ack(...(await muse.read()).body.messages.map(({ id }) => id));
  clock.offset += 60 * MINUTE;
  assert.deepEqual(await mcp.get(taskId), done);
  await mcp.task("cancel", taskId);
  assert.deepEqual(await mcp.get(taskId), done, "끝난 것은 취소해도 그대로다");
  const next = await mcp.wait();
  assert.equal(next.resultType, "task");
  assert.notEqual(next.taskId, taskId);
});

test("기다리기: 읽지 않은 말이 있으면 바로 답한다", async (t) => {
  const { app, call, keys, naru } = await start(t);
  await naru.send("muse", "하나");
  await naru.send("muse", "둘");
  const result = await client(call, keys.muse).wait();
  assert.deepEqual([result.resultType, result.isError], ["complete", false]);
  assert.match(textOf(result), /2개.*read_messages/);
  assert.equal(waitsIn(app), 0);
});

test("기다리기: 물어보기 전에 읽음 처리했으면 깨우지 않는다", async (t) => {
  const { call, keys, naru, muse } = await start(t);
  const mcp = client(call, keys.muse);
  const { taskId } = await mcp.wait();
  const { id } = (await naru.send("muse", "하나")).body;
  await muse.ack(id);
  assert.equal((await mcp.get(taskId)).status, "working");
});

test("기다리기: 작업을 지원하지 않는 대화에는 쓸 수 없다고 답한다", async (t) => {
  const { app, call, keys, naru } = await start(t);
  const old = async () => (await call("POST", "/mcp", {
    key: keys.muse, headers: { "mcp-protocol-version": "2025-11-25" },
    body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wait_for_message" } },
  })).body.result;
  const plain = [{}, { extensions: {} }, { extensions: { "x/y": {} } }, { extensions: null }].map((each) => client(call, keys.muse, each).wait);
  for (const ask of [old, ...plain]) {
    const result = await ask();
    assert.equal(result.isError, true);
    assert.notEqual(result.resultType, "task");
    assert.match(textOf(result), /^이 대화에서는 기다리기를 쓸 수 없습니다/);
  }
  await naru.send("muse", "하나");
  for (const ask of [old, plain[0]]) {
    const result = await ask();
    assert.equal(result.isError, false);
    assert.match(textOf(result), /1개.*이 대화에서는 기다리기를 쓸 수 없습니다/);
  }
  assert.equal(waitsIn(app), 0);

  const { rpc } = client(call, keys.muse, {});
  for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
    const { status, body } = await rpc(method, { taskId: "x" });
    assert.deepEqual([status, body.error.code, body.error.data], [400, -32021, { requiredCapabilities: EXTENSIONS }]);
  }
  const found = await rpc("server/discover", {}, { "mcp-name": "" });
  assert.deepEqual(found.body.result.capabilities, { tools: {}, ...EXTENSIONS });
});

test("기다리기: 남의 작업은 없는 작업과 똑같다", async (t) => {
  const { call, keys, naru } = await start(t);
  const muse = client(call, keys.muse);
  const pickle = client(call, keys.pickle);
  const { taskId } = await muse.wait();
  const other = await pickle.wait();
  assert.equal(other.resultType, "task", "다른 봇이 기다려도 상관없다");
  for (const method of ["get", "update", "cancel"]) {
    const missing = await pickle.task(method, "00000000-0000-4000-8000-000000000000");
    assert.equal(missing.error.code, -32602);
    assert.deepEqual(await pickle.task(method, taskId), missing);
    assert.deepEqual((await pickle.rpc(`tasks/${method}`, {}, { "mcp-name": [] })).body, missing);
  }
  await naru.send("pickle", "피클에게");
  assert.equal((await muse.get(taskId)).status, "working");
  assert.equal((await pickle.get(other.taskId)).status, "completed");
});

test("기다리기: Mcp-Name은 없어도 되지만 다르면 거절한다", async (t) => {
  const { call, keys } = await start(t);
  const mcp = client(call, keys.muse);
  const { taskId } = await mcp.wait();
  assert.equal((await mcp.rpc("tasks/get", { taskId }, { "mcp-name": [] })).body.result.status, "working");
  const wrong = await mcp.rpc("tasks/get", { taskId }, { "mcp-name": "x" });
  assert.deepEqual([wrong.status, wrong.body.error.code], [400, -32020]);
});

test("기다리기: 살아 있는 것은 하나이고, 따라오지 않으면 같은 것을 다시 준다", async (t) => {
  const { app, call, keys, clock } = await start(t);
  const mcp = client(call, keys.muse);
  const { taskId } = await mcp.wait();
  for (let i = 0; i < 6; i += 1) {
    clock.offset += 30_000;
    await mcp.get(taskId);
  }
  const again = await mcp.wait();
  assert.deepEqual([again.resultType, again.isError], ["complete", false]);
  assert.match(textOf(again), /이미 기다리는 중/);
  clock.offset += 2 * MINUTE;
  assert.equal((await mcp.wait()).taskId, taskId);
  assert.match(textOf(await mcp.wait()), /이미 기다리는 중/);
  assert.equal(waitsIn(app), 1);
});

test("기다리기: 그만두면 다시 부를 수 있다", async (t) => {
  const { call, keys, naru } = await start(t);
  const mcp = client(call, keys.muse);
  const { taskId } = await mcp.wait();
  const { _meta, ...ack } = (await mcp.task("cancel", taskId)).result;
  assert.deepEqual(ack, { resultType: "complete" });
  const { _meta: same, ...updated } = (await mcp.task("update", taskId)).result;
  assert.deepEqual(updated, { resultType: "complete" });
  const next = await mcp.wait();
  assert.notEqual(next.taskId, taskId);
  await naru.send("muse", "하나");
  const stopped = await mcp.get(taskId);
  assert.equal(stopped.status, "cancelled");
  assert.ok(!("result" in stopped));
  assert.equal((await mcp.get(next.taskId)).status, "completed");
});

test("기다리기: 7일이 되기 전에 끝났다고 알리고, 7일 뒤에 지운다", async (t) => {
  const { app, call, keys, clock } = await start(t);
  const mcp = client(call, keys.muse);
  const { taskId } = await mcp.wait();
  clock.offset += 6 * DAY - MINUTE;
  assert.equal((await mcp.get(taskId)).status, "working");
  clock.offset += MINUTE;
  const done = await mcp.get(taskId);
  assert.deepEqual([done.status, done.result.isError], ["completed", false]);
  assert.match(textOf(done.result), /기간이 끝났습니다.*다시 부르세요/);
  assert.notEqual((await mcp.wait()).taskId, taskId);
  app.store.clean();
  assert.equal((await mcp.get(taskId)).status, "completed");
  clock.offset += DAY + MINUTE;
  app.store.clean();
  assert.equal(await mcp.code("get", taskId), -32602);
  assert.equal(waitsIn(app), 1);
});

test("기다리기: 다시 떠도 이어지고, 꺼진 사이에 온 말도 알린다", async (t) => {
  const dataDir = tempDir(t);
  const first = await start(t, { dataDir });
  const { taskId } = await client(first.call, first.keys.muse).wait();
  await first.app.close();

  const second = await start(t, { dataDir });
  const mcp = client(second.call, first.keys.muse);
  assert.match(textOf(await mcp.wait()), /이미 기다리는 중/, "다시 뜬 직후에는 따라오던 것이 있다고 본다");
  assert.equal((await mcp.get(taskId)).status, "working");
  await second.app.close();

  // 기다리기를 모르는 이전 이미지가 돌던 사이에 말이 왔다.
  const db = new DatabaseSync(path.join(dataDir, "mailbox.sqlite3"));
  db.prepare("INSERT INTO messages (id, sender, recipient, text, created_at) VALUES ('m', 'naru', 'muse', '글', ?)").run(Date.now());
  db.close();
  const third = await start(t, { dataDir });
  const done = await client(third.call, first.keys.muse).get(taskId);
  assert.equal(done.status, "completed");
  await third.app.close();
  const fourth = await start(t, { dataDir });
  assert.deepEqual(await client(fourth.call, first.keys.muse).get(taskId), done);
  await fourth.app.close();
});

test("기다리기: 열쇠를 바꾸거나 봇을 빼면 지워진다", async (t) => {
  const dataDir = tempDir(t);
  const server = await startWithOwner(t, { dataDir });
  const { app, call, cookie, keys } = server;
  const post = async (target, body) => (await call("POST", target, { headers: { cookie }, body })).body;
  const other = await client(call, keys.pickle).wait();
  const { taskId } = await client(call, keys.muse).wait();
  const { key } = await post("/bots/key", { name: "muse" });
  const renewed = client(call, key);
  assert.equal(await renewed.code("get", taskId), -32602);
  assert.equal(waitsIn(app), 1);
  assert.equal((await renewed.wait()).resultType, "task");
  await post("/bots/remove", { name: "muse" });
  assert.equal(waitsIn(app), 1);
  assert.equal((await client(call, keys.pickle).get(other.taskId)).status, "working", "다른 봇의 것은 그대로다");
  await app.close();

  // 이전 이미지에서 열쇠를 바꾼 것은 다시 뜰 때 정리된다.
  const db = new DatabaseSync(path.join(dataDir, "mailbox.sqlite3"));
  db.exec("UPDATE bots SET key_hash = x'00' WHERE name = 'pickle'");
  db.close();
  const again = await start(t, { dataDir });
  assert.equal(waitsIn(again.app), 0);
  await again.app.close();
});

test("기다리기: 화면의 초인종 자리에 보인다", async (t) => {
  const { call, view, keys, naru, clock } = await startWithOwner(t);
  const status = async () => (await view()).body.bots.find(({ name }) => name === "muse");
  const mcp = client(call, keys.muse);
  const { taskId } = await mcp.wait();
  assert.equal((await status()).waiting, true);
  const before = (await status()).bellAt;
  clock.offset += 90_000;
  await mcp.get(taskId);
  assert.ok((await status()).bellAt >= before + 90_000);
  clock.offset += 119_000;
  assert.equal((await status()).waiting, true);
  clock.offset += 2000;
  assert.equal((await status()).waiting, false, "묻지 않으면 기다리지 않는 것이다");
  await mcp.get(taskId);
  assert.equal((await status()).waiting, true);
  await naru.send("muse", "하나");
  await mcp.get(taskId);
  assert.equal((await status()).waiting, false);
  assert.ok(!(await view()).text.includes(taskId));
});

test("기다리기: 기록에 작업 번호를 남기지 않는다", async (t) => {
  const { call, keys, logs } = await start(t);
  const mcp = client(call, keys.muse);
  const { taskId } = await mcp.wait();
  await mcp.get(taskId);
  assert.ok(logs.some((line) => line.endsWith("POST /mcp 200 muse")));
  assert.ok(!logs.join("\n").includes(taskId));
});
