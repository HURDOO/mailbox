import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { GMAIL_SEND, startGoogle } from "./google.mjs";
import { sleep, start } from "./helpers.mjs";
import { startWithOwner } from "./home.mjs";

const MINUTE = 60_000;
const CLI = fileURLToPath(new URL("../cli/mailbox.mjs", import.meta.url));
const tempDir = (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "mailbox-test-"));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
};
const sentOf = async (bot) => (await bot.me()).body.sent;
const stateOf = ({ seenAt, ackedAt }) => [Boolean(seenAt), Boolean(ackedAt)];

const tool = async (call, key, name, args = {}) => {
  const { body } = await call("POST", "/mcp", {
    key, headers: { "mcp-protocol-version": "2025-11-25", origin: [] },
    body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  });
  return body.result.content[0].text;
};

function cli(t, port, key) {
  const home = tempDir(t);
  mkdirSync(path.join(home, ".config/mailbox"), { recursive: true });
  writeFileSync(path.join(home, ".config/mailbox/naru.key"), key, { mode: 0o600 });
  return (...args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { HOME: home, MAILBOX_URL: `http://127.0.0.1:${port}` } });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
    child.on("close", (code) => resolve({ code, output }));
  });
}

test("읽음 확인: 읽기 전, 읽은 뒤, 처리한 뒤가 REST, MCP, CLI에서 같다", async (t) => {
  const { port, call, clock, keys, naru, muse } = await start(t);
  const run = cli(t, port, keys.naru);
  const { id, createdAt } = (await naru.send("muse", "비밀글")).body;
  const everywhere = async () => {
    const sent = await sentOf(naru);
    assert.deepEqual(JSON.parse(await tool(call, keys.naru, "my_info")).sent, sent);
    const printed = await run("sent");
    assert.deepEqual([printed.code, JSON.parse(printed.output)], [0, { sent }]);
    assert.ok(!printed.output.includes("비밀글"));
    assert.equal(sent.length, 1);
    return sent[0];
  };
  assert.deepEqual(await everywhere(), { id, to: "muse", createdAt, seenAt: null, ackedAt: null });
  clock.offset += MINUTE;
  await muse.read();
  const seen = await everywhere();
  assert.deepEqual(stateOf(seen), [true, false]);
  assert.ok(Date.parse(seen.seenAt) - Date.parse(createdAt) >= MINUTE);
  clock.offset += MINUTE;
  await muse.read();
  await tool(call, keys.muse, "read_messages");
  assert.deepEqual(await everywhere(), seen, "다시 읽어도 첫 시각 그대로다");
  await muse.ack(id);
  const done = await everywhere();
  assert.equal(done.seenAt, seen.seenAt);
  assert.ok(Date.parse(done.ackedAt) - Date.parse(done.seenAt) >= MINUTE);
  await muse.ack(id);
  assert.deepEqual(await everywhere(), done);
});

test("읽음 확인: 글이 나간 것만 봄이다", async (t) => {
  const { call, cookie, view, app, keys, naru, muse } = await startWithOwner(t);
  await naru.send("muse", "글");
  const state = async () => stateOf((await sentOf(naru))[0]);
  const bell = await muse.bell();
  await muse.me();
  assert.equal((await call("GET", bell)).status, 200);
  assert.match(await tool(call, keys.muse, "wait_for_message"), /1개/);
  await view("?pair=muse,naru");
  await call("GET", "/view/older?pair=muse,naru&before=99", { headers: { cookie } });
  assert.deepEqual(await state(), [false, false]);
  await tool(call, keys.muse, "read_messages");
  assert.deepEqual(await state(), [true, false]);
  const writes = () => app.store.db.prepare("SELECT total_changes() AS n").get().n;
  const before = writes();
  await muse.read();
  await muse.me();
  await naru.read("?wait=1");
  assert.equal(writes(), before, "처음 나가는 말이 없으면 쓰지 않는다");

  // 기다리던 읽기로 나간 것, 20개를 넘어 아직 나가지 않은 것
  const held = naru.read("?wait=20");
  await sleep(50);
  await muse.send("naru", "기다리던 말");
  assert.equal((await held).body.messages.length, 1);
  assert.deepEqual(stateOf((await sentOf(muse))[0]), [true, false]);
  for (let i = 0; i < 20; i += 1) await naru.send("muse", `${i}`);
  assert.equal((await muse.read()).body.messages.length, 20);
  assert.deepEqual((await sentOf(naru)).slice(0, 2).map(stateOf), [[false, false], [true, false]]);
});

test("읽음 확인: 읽지 않고 처리한 말은 봄 시각을 지어내지 않는다", async (t) => {
  const { naru, muse, view } = await startWithOwner(t);
  const { id } = (await naru.send("muse", "글")).body;
  await muse.ack(id);
  await muse.read();
  assert.deepEqual(stateOf((await sentOf(naru))[0]), [false, true]);
  const [message] = (await view("?pair=muse,naru")).body.messages;
  assert.equal(message.seenAt, null);
  assert.ok(message.readAt);
});

test("읽음 확인: 봄을 적지 못해도 글은 나가고, 다음에 읽을 때 적는다", async (t) => {
  const { app, call, keys, logs, naru, muse } = await start(t);
  await naru.send("muse", "비밀글");
  app.store.db.exec("PRAGMA query_only = ON");
  const { status, body } = await muse.read();
  assert.deepEqual([status, body.messages[0].text], [200, "비밀글"]);
  assert.match(await tool(call, keys.muse, "read_messages"), /비밀글/);
  assert.deepEqual(stateOf((await sentOf(naru))[0]), [false, false]);
  assert.equal(logs.filter((line) => / error seen ERR_SQLITE_ERROR$/.test(line)).length, 2, "한 번에 한 줄");
  for (const secret of ["비밀글", ...Object.values(keys)]) assert.ok(!logs.join().includes(secret));
  app.store.db.exec("PRAGMA query_only = OFF");
  await muse.read();
  assert.deepEqual(stateOf((await sentOf(naru))[0]), [true, false]);
});

test("읽음 확인: 최근에 보낸 10개만, 내가 보낸 것만", async (t) => {
  const { naru, muse, pickle } = await start(t);
  const ids = [];
  for (let i = 0; i < 12; i += 1) ids.unshift((await naru.send(i % 2 ? "muse" : "pickle", `${i}`)).body.id);
  await muse.send("pickle", "남의 말");
  assert.deepEqual((await sentOf(naru)).map(({ id }) => id), ids.slice(0, 10));
  assert.deepEqual((await sentOf(muse)).map(({ to }) => to), ["pickle"]);
  assert.deepEqual(await sentOf(pickle), []);
});

test("읽음 확인: 다른 사람의 봇도 같고, 끊기거나 빠진 상대는 드러나지 않는다", async (t) => {
  const { call, cookie, naru, muse, pickle } = await startWithOwner(t);
  const post = (target, body) => call("POST", target, { headers: { cookie }, body });
  const { key } = (await post("/bots", { name: "guest", label: "손님", person: "어떤 이", links: ["naru", "muse"] })).body;
  const guest = { me: () => call("GET", "/api/me", { key }), send: (to) => call("POST", "/api/messages", { key, body: { to, text: "글" } }) };
  const { id } = (await guest.send("naru")).body;
  await naru.read();
  assert.deepEqual((await sentOf(guest)).map((each) => [each.id, ...stateOf(each)]), [[id, true, false]]);
  await naru.send("guest", "답");
  await call("GET", "/api/messages", { key });
  assert.deepEqual((await sentOf(naru)).map(stateOf), [[true, false]]);

  // 보이지 않게 된 상대에게 보낸 말이 많아도 보이는 상대의 것이 밀려나지 않는다.
  for (let i = 0; i < 12; i += 1) await guest.send("muse");
  await post("/bots/links", { name: "guest", links: ["naru"] });
  const { text, body } = await guest.me();
  assert.deepEqual(body.sent.map((each) => each.id), [id]);
  assert.ok(!text.includes("muse"));
  await post("/bots/links", { name: "guest", links: [] });
  assert.deepEqual([await sentOf(guest), await sentOf(naru)], [[], []]);
  await pickle.send("muse", "글");
  await post("/bots/remove", { name: "muse" });
  assert.ok(!(await pickle.me()).text.includes("muse"));
});

test("읽음 확인: 상태가 바뀌어도 보낸 봇은 깨어나지 않는다", async (t) => {
  const google = await startGoogle(t);
  const { call, cookie, logs, naru, muse, app, view } = await startWithOwner(t, {
    env: { GMAIL_SEND }, options: { google: { google: google.urls }, mailPauses: [5] },
  });
  await call("POST", "/bots/mail", { headers: { cookie }, body: { name: "naru", mail: "bot@example.com" } });
  const { id } = (await naru.send("muse", "글")).body;
  const bell = call("GET", `${await naru.bell()}?wait=1`);
  const read = naru.read("?wait=1");
  await sleep(50);
  const { rev } = (await view()).body;
  const screen = view(`?pair=muse,naru&wait=25&rev=${rev}`);
  await muse.read();
  assert.ok((await screen).body.messages[0].seenAt, "화면에는 바로 알린다");
  await muse.ack(id);
  app.mailer.check();
  assert.equal((await bell).status, 204);
  assert.deepEqual((await read).body.messages, []);
  await sleep(100);
  assert.ok(!logs.some((line) => line.includes(" mail ")));
});

test("읽음 확인: 이미 그린 말의 상태도 화면 자료에 온다", async (t) => {
  const { naru, muse, pickle, view } = await startWithOwner(t);
  const ids = [];
  for (let i = 0; i < 3; i += 1) ids.push((await naru.send("muse", `${i}`)).body.id);
  await pickle.send("muse", "다른 대화");
  const { messages } = (await view("?pair=muse,naru")).body;
  const [first, , last] = messages.map(({ seq }) => seq);
  await muse.read();
  await muse.ack(ids[1]);
  const { body } = await view(`?pair=muse,naru&from=${first}&after=${last}`);
  assert.deepEqual(body.messages, []);
  assert.deepEqual(body.states.map(({ seenAt, readAt }) => [Boolean(seenAt), Boolean(readAt)]), [[true, false], [true, true], [true, false]]);
  assert.equal((await view("?pair=muse,naru&from=x")).status, 400);
});

test("읽음 확인: 이 기능 전의 자료에서 그대로 올라간다", async (t) => {
  const dataDir = tempDir(t);
  const first = await start(t, { dataDir });
  const { id } = (await first.naru.send("muse", "처리한 말")).body;
  await first.muse.read();
  await first.muse.ack(id);
  await first.naru.send("muse", "쌓인 말");
  await first.app.close();
  const db = new DatabaseSync(path.join(dataDir, "mailbox.sqlite3"));
  db.exec("ALTER TABLE messages DROP COLUMN seen_at");
  db.close();
  const second = await start(t, { dataDir });
  const me = async () => (await second.call("GET", "/api/me", { key: first.keys.naru })).body.sent.map(stateOf);
  assert.deepEqual(await me(), [[false, false], [false, true]]);
  await second.call("GET", "/api/messages", { key: first.keys.muse });
  assert.deepEqual(await me(), [[true, false], [false, true]]);
  await second.app.close();
});
