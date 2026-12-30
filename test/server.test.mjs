import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../server/config.mjs";
import { sleep, start, testKey } from "./helpers.mjs";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

test("열쇠 설정이 잘못되면 값을 적지 않고 거절한다", () => {
  const good = { KEY_NARU: testKey(), KEY_MUSE: testKey() };
  assert.deepEqual(loadConfig(good).bots.map(({ name }) => name), ["naru", "muse"]);
  assert.deepEqual(loadConfig({ ...good, KEY_DUET: testKey(), KEY_PICKLE: "" }).bots.map(({ name }) => name), ["naru", "muse", "duet"]);
  const bad = [
    [{ KEY_NARU: good.KEY_NARU }, /KEY_MUSE/],
    [{ ...good, KEY_MUSE: "short-secret-value" }, /KEY_MUSE/],
    [{ ...good, KEY_PICKLE: good.KEY_NARU }, /KEY_PICKLE.*KEY_NARU/],
    [{ ...good, KEY_DUET: `${testKey()} x` }, /KEY_DUET/],
    [{ ...good, SEND_LIMIT_PER_HOUR: "0" }, /SEND_LIMIT_PER_HOUR/],
    [{ ...good, KEEP_READ_DAYS: "x" }, /KEEP_READ_DAYS/],
  ];
  for (const [env, pattern] of bad) {
    assert.throws(() => loadConfig(env), (error) => {
      assert.match(error.message, pattern);
      for (const [name, value] of Object.entries(env)) if (name.startsWith("KEY_")) assert.ok(!error.message.includes(value));
      return true;
    });
  }
});

test("보내고, 읽고, 답하고, 읽음 처리한다", async (t) => {
  const { naru, muse } = await start(t);
  const sent = await naru.send("muse", "안녕 👋");
  assert.equal(sent.status, 201);
  const inbox = await muse.read();
  assert.deepEqual(inbox.body.messages, [
    { id: sent.body.id, from: "naru", text: "안녕 👋", replyTo: null, createdAt: sent.body.createdAt },
  ]);
  assert.equal((await muse.read()).body.messages.length, 1, "읽기만 해서는 사라지지 않는다");
  assert.equal((await muse.send("naru", "답", { replyTo: sent.body.id })).status, 201);
  assert.equal((await naru.read()).body.messages[0].replyTo, sent.body.id);
  assert.deepEqual((await muse.ack(sent.body.id)).body, { acked: [sent.body.id] });
  assert.deepEqual((await muse.ack(sent.body.id)).body, { acked: [sent.body.id] }, "두 번 해도 같다");
  assert.deepEqual((await muse.read()).body.messages, []);
});

test("내 정보", async (t) => {
  const { naru, muse } = await start(t, { env: { APP_BASE_URL: "https://mailbox.example/" } });
  await naru.send("muse", "하나");
  const { body } = await muse.me();
  assert.deepEqual({ ...body, bell: null }, { name: "muse", peers: ["naru", "pickle"], unread: 1, bell: null });
  assert.match(body.bell, /^https:\/\/mailbox\.example\/bell\/[\w-]{32}$/);
  assert.notEqual(body.bell, (await naru.me()).body.bell);
  assert.ok(!body.bell.includes(muse.key));
});

test("오래된 것부터 최대 20개", async (t) => {
  const { naru, muse } = await start(t);
  for (let i = 0; i < 22; i += 1) await naru.send("muse", `${i}`);
  const { messages } = (await muse.read()).body;
  assert.deepEqual(messages.map(({ text }) => text), Array.from({ length: 20 }, (_, i) => `${i}`));
  await muse.ack(...messages.map(({ id }) => id));
  assert.deepEqual((await muse.read()).body.messages.map(({ text }) => text), ["20", "21"]);
});

test("남의 메시지는 읽거나 읽음 처리하거나 답장으로 걸 수 없다", async (t) => {
  const { naru, muse, pickle } = await start(t);
  const { id } = (await naru.send("muse", "비밀")).body;
  assert.deepEqual((await pickle.read()).body.messages, []);
  assert.deepEqual((await pickle.ack(id)).body, { acked: [] });
  assert.deepEqual((await naru.ack(id)).body, { acked: [] }, "보낸 이도 못 한다");
  const theirs = await pickle.send("muse", "x", { replyTo: id });
  const missing = await pickle.send("muse", "x", { replyTo: "no-such-id" });
  assert.equal(theirs.status, 400);
  assert.deepEqual(theirs.body, missing.body);
  assert.equal((await muse.read()).body.messages.length, 1);
});

test("보낸 이는 열쇠로만 정하고, 없는 봇에게는 404", async (t) => {
  const { naru, muse } = await start(t);
  await muse.send("naru", "x", { from: "pickle", sender: "pickle" });
  assert.equal((await naru.read()).body.messages[0].from, "muse");
  for (const to of ["duet", "nobody", "naru", "__proto__", "constructor", "MUSE", ""]) {
    assert.equal((await naru.send(to, "x")).status, 404, to);
  }
});

test("열쇠가 없거나 틀리면 401", async (t) => {
  const { call, keys } = await start(t);
  const routes = [["GET", "/api/me"], ["GET", "/api/messages"], ["POST", "/api/messages"], ["POST", "/api/messages/ack"]];
  for (const [method, target] of routes) {
    for (const authorization of [undefined, "Bearer", `Bearer ${testKey()}`, `Basic ${keys.naru}`, keys.naru, `Bearer ${keys.naru}x`]) {
      const result = await call(method, target, { headers: authorization ? { authorization } : {} });
      assert.deepEqual([result.status, result.body], [401, { error: "unauthorized" }]);
    }
  }
  assert.equal((await call("GET", `/api/me?key=${keys.naru}`)).status, 401);
});

test("인증 실패가 쌓이면 429지만 올바른 열쇠는 통한다", async (t) => {
  const { call, naru, clock } = await start(t);
  const statuses = [];
  for (let i = 0; i < 35; i += 1) statuses.push((await call("GET", "/api/me", { key: "wrong" })).status);
  assert.deepEqual([statuses[29], statuses[30], statuses[34]], [401, 429, 429]);
  assert.equal((await naru.me()).status, 200);
  assert.equal((await naru.send("muse", "x")).status, 201);
  clock.offset += 61_000;
  assert.equal((await call("GET", "/api/me", { key: "wrong" })).status, 401);
});

test("다른 경로, 경로 속임수, 다른 메서드는 모두 404", async (t) => {
  const { call, naru } = await start(t);
  const bell = await naru.bell();
  const targets = [
    "/", "/api", "/api/", "/api/me/", "//api/me", "/api//me", "/./api/me", "/x/../api/me", "/..", "/../etc/passwd",
    "/api%2fme", "/api/%6de", "/API/ME", "/api/me;x", "/api\\me", "/api/messages/", "/api/messages/..",
    "/bell", "/bell/", `/${bell}`, `${bell}/`, `${bell}x`, bell.replace("/bell/", "/bell%2f"), "/bell/../healthz",
    "http://127.0.0.1/api/me", "/__proto__", "/healthz/", "/.env",
  ];
  for (const target of targets) assert.equal((await call("GET", target, { key: naru.key })).status, 404, target);
  for (const [method, target] of [["POST", "/api/me"], ["DELETE", "/api/messages"], ["GET", "/api/messages/ack"], ["POST", "/healthz"], ["POST", bell]]) {
    assert.equal((await call(method, target, { key: naru.key })).status, 404, `${method} ${target}`);
  }
  assert.deepEqual((await call("GET", "/healthz")).body, { ok: true });
});

test("큰 본문, 긴 글, 잘못된 JSON", async (t) => {
  const { app, call, naru, muse } = await start(t);
  const key = naru.key;
  const post = (raw, headers) => call("POST", "/api/messages", { key, raw, headers });
  const big = JSON.stringify({ to: "muse", text: "a".repeat(17_000) });
  assert.equal((await post(big)).status, 413);
  assert.equal((await post(big, { "transfer-encoding": "chunked" })).status, 413);
  assert.equal((await naru.send("muse", "a".repeat(8000))).status, 201);
  assert.equal((await naru.send("muse", "a".repeat(8001))).body.error, "text_too_long");
  for (const raw of ["", "{", "[]", "null", "1", '"x"', Buffer.from([0x7b, 0xff, 0x7d])]) {
    assert.deepEqual([(await post(raw)).status, (await post(raw)).body], [400, { error: "invalid_json" }]);
  }
  const bad = [
    {}, { to: "muse" }, { to: 1, text: "x" }, { to: "muse", text: 1 }, { to: "muse", text: " \n" }, { to: "muse", text: "a\0b" },
    { to: "muse", text: "\ud800" }, { to: "muse", text: "x", replyTo: 5 }, { to: "muse", text: "x", clientId: "a b" },
    { to: "muse", text: "x", clientId: "a".repeat(65) },
  ];
  for (const body of bad) assert.equal((await call("POST", "/api/messages", { key, body })).status, 400, JSON.stringify(body));
  for (const ids of [undefined, [], "x", [1], Array(101).fill("x")]) {
    assert.equal((await call("POST", "/api/messages/ack", { key, body: { ids } })).body.error, "invalid_ids");
  }
  for (const query of ["?wait=26", "?wait=-1", "?wait=x", "?wait=", "?wait=1&wait=2", "?wait=1.5"]) {
    assert.equal((await naru.read(query)).body.error, "invalid_wait", query);
  }
  assert.equal((await muse.read()).body.messages.length, 1);
  assert.ok(app.server.listening);
});

test("같은 clientId는 한 번만 쌓인다", async (t) => {
  const { naru, muse } = await start(t, { env: { SEND_LIMIT_PER_HOUR: "2" } });
  const first = await naru.send("muse", "x", { clientId: "c1" });
  const second = await naru.send("muse", "x", { clientId: "c1" });
  assert.deepEqual([second.status, second.body], [200, { ...first.body, duplicate: true }]);
  assert.equal((await naru.send("muse", "y", { clientId: "c1" })).status, 409);
  assert.equal((await muse.send("naru", "x", { clientId: "c1" })).status, 201, "다른 봇의 clientId와는 상관없다");
  await naru.send("muse", "z");
  assert.equal((await naru.send("muse", "w")).status, 429);
  assert.equal((await naru.send("muse", "x", { clientId: "c1" })).status, 200, "한도가 차도 다시 온 요청은 알아본다");
  assert.equal((await muse.read()).body.messages.length, 2);
});

test("상대마다 한 시간과 하루의 한도", async (t) => {
  const { naru, muse, clock } = await start(t, { env: { SEND_LIMIT_PER_HOUR: "3", SEND_LIMIT_PER_DAY: "5" } });
  const first = await naru.send("muse", "1");
  await naru.send("muse", "2");
  await naru.send("muse", "3");
  const blocked = await naru.send("muse", "4");
  assert.equal(blocked.status, 429);
  assert.equal(Date.parse(blocked.body.retryAt), Date.parse(first.body.createdAt) + HOUR);
  assert.ok(Number(blocked.headers["retry-after"]) > 3500);
  assert.equal((await naru.send("pickle", "1")).status, 201);
  assert.equal((await muse.send("naru", "1")).status, 201);
  clock.offset += HOUR + 1000;
  assert.equal((await naru.send("muse", "4")).status, 201);
  assert.equal((await naru.send("muse", "5")).status, 201);
  const day = await naru.send("muse", "6");
  assert.equal(Date.parse(day.body.retryAt), Date.parse(first.body.createdAt) + DAY);
  clock.offset += DAY;
  assert.equal((await naru.send("muse", "6")).status, 201);
});

test("기본 한도는 한 시간 30통, 하루 200통", async (t) => {
  const { naru, clock } = await start(t);
  let sent = 0;
  for (let hour = 0; hour < 7; hour += 1) {
    for (let i = 0; i < 31; i += 1) if ((await naru.send("muse", "x")).status === 201) sent += 1;
    if (hour === 0) assert.equal(sent, 30);
    clock.offset += HOUR + 1000;
  }
  assert.equal(sent, 200);
});

test("읽은 말은 30일, 읽지 않은 말은 90일 뒤에 지운다", async (t) => {
  const { app, naru, muse, clock } = await start(t);
  const count = () => app.store.db.prepare("SELECT count(*) AS n FROM messages").get().n;
  const { id } = (await naru.send("muse", "읽음")).body;
  await naru.send("muse", "안 읽음");
  clock.offset += 20 * DAY;
  await muse.ack(id);
  clock.offset += 29 * DAY;
  app.store.clean();
  assert.equal(count(), 2, "읽은 때부터 센다");
  clock.offset += 2 * DAY;
  app.store.clean();
  assert.equal(count(), 1);
  assert.equal((await muse.read()).body.messages[0].text, "안 읽음");
  clock.offset += 40 * DAY;
  app.store.clean();
  assert.equal(count(), 0);
});

test("붙들고 있는 읽기와 초인종은 새 말에 바로 풀린다", async (t) => {
  const { call, naru, muse } = await start(t);
  const bell = await muse.bell();
  const began = Date.now();
  const read = muse.read("?wait=25");
  const ring = call("GET", `${bell}?wait=25`);
  await sleep(200);
  await naru.send("pickle", "다른 봇의 말에는 안 풀린다");
  assert.equal(await Promise.race([read, ring, sleep(200)]), undefined);
  await naru.send("muse", "왔다");
  const [messages, rang] = await Promise.all([read, ring]);
  assert.ok(Date.now() - began < 2000);
  assert.equal(messages.body.messages[0].text, "왔다");
  assert.deepEqual([rang.status, rang.text], [200, '{"new":true}']);
});

test("초인종은 있다/없다만 알려 준다", async (t) => {
  const { call, naru, muse } = await start(t);
  const bell = await muse.bell();
  const quiet = await call("GET", `${bell}?wait=1`);
  assert.deepEqual([quiet.status, quiet.text], [204, ""]);
  await naru.send("muse", "하나");
  await naru.send("muse", "둘");
  assert.equal((await call("GET", bell)).text, '{"new":true}');
  assert.equal((await call("GET", bell)).status, 200, "듣기만 해서는 꺼지지 않는다");
  await muse.ack(...(await muse.read()).body.messages.map(({ id }) => id));
  assert.equal((await call("GET", bell)).status, 204);
  const began = Date.now();
  const unknown = await call("GET", `/bell/${"A".repeat(32)}?wait=25`);
  const other = await call("GET", "/nothing");
  assert.ok(Date.now() - began < 1000);
  assert.deepEqual([unknown.status, unknown.text], [other.status, other.text]);
});

test("초인종 요청 제한: 틀린 주소가 쌓여도 진짜 초인종은 울린다", async (t) => {
  const { call, muse } = await start(t);
  const bell = await muse.bell();
  const hit = async (target, times) => {
    let last;
    for (let i = 0; i < times; i += 1) last = await call("GET", target);
    return last.status;
  };
  assert.equal(await hit(`/bell/${"A".repeat(32)}`, 60), 404);
  assert.equal(await hit(`/bell/${"B".repeat(32)}`, 1), 429);
  assert.equal(await hit(bell, 60), 204);
  assert.equal(await hit(bell, 1), 429);
  assert.equal((await muse.me()).status, 200);
});

test("동시에 붙드는 수를 제한하고, 끊긴 자리는 비운다", async (t) => {
  const { call, muse, naru } = await start(t);
  const aborter = new AbortController();
  const waits = Array.from({ length: 4 }, () =>
    call("GET", "/api/messages?wait=25", { key: muse.key, signal: aborter.signal }).catch(() => "끊음"));
  await sleep(200);
  assert.equal((await muse.read("?wait=25")).body.error, "too_many_waiting");
  assert.equal((await muse.read()).status, 200);
  assert.equal((await naru.read("?wait=1")).status, 200, "다른 봇은 상관없다");
  aborter.abort();
  assert.deepEqual(await Promise.all(waits), Array(4).fill("끊음"));
  await sleep(100);
  assert.equal((await muse.read("?wait=1")).status, 200);
});

test("기록에 열쇠, 글, 초인종 주소, 모르는 경로를 남기지 않는다", async (t) => {
  const { call, naru, muse, logs, keys } = await start(t);
  const bell = await muse.bell();
  await naru.send("muse", "비밀스러운글");
  await call("GET", `${bell}?wait=1`);
  await call("GET", `/${bell}`);
  await call("GET", `/api/${keys.naru}?key=${keys.muse}`);
  await call("GET", `/api/me?key=${keys.muse}`);
  await sleep(50);
  const text = logs.join("\n");
  for (const secret of [...Object.values(keys), "비밀스러운글", bell.slice(6)]) assert.ok(!text.includes(secret));
  assert.match(text, /^\S+Z POST \/api\/messages 201 naru$/m);
  assert.match(text, /^\S+Z GET \/bell\/\*\*\* 200 muse$/m);
  assert.match(text, /^\S+Z GET \(other\) 404 -$/m);
  assert.match(text, /^\S+Z GET \/api\/me 401 -$/m);
});

test("실제 프로세스: 재시작해도 남고, 꺼질 때 붙든 요청을 정리한다", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "mailbox-test-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const env = { PATH: process.env.PATH, KEY_NARU: testKey(), KEY_MUSE: testKey(), STORAGE_DIR: dir, PORT: String(20_000 + Math.floor(Math.random() * 20_000)) };
  const base = `http://127.0.0.1:${env.PORT}`;
  const launch = async (extra = {}) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../server/index.mjs", import.meta.url))], { env: { ...env, ...extra } });
    t.after(() => child.kill("SIGKILL"));
    child.output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { child.output += chunk; });
    child.exited = new Promise((resolve) => child.on("exit", resolve));
    while (child.exitCode === null && !child.output.includes("listening")) await sleep(20);
    return child;
  };
  const headers = (key) => ({ authorization: `Bearer ${key}` });

  const refused = await launch({ KEY_MUSE: "too-short-value" });
  assert.equal(await refused.exited, 1);
  assert.match(refused.output, /KEY_MUSE/);
  assert.ok(!refused.output.includes("too-short-value"));

  const first = await launch();
  await fetch(`${base}/api/messages`, { method: "POST", headers: headers(env.KEY_NARU), body: '{"to":"muse","text":"남아라"}' });
  const { bell } = await (await fetch(`${base}/api/me`, { headers: headers(env.KEY_NARU) })).json();
  const waits = [fetch(`${base}/api/messages?wait=25`, { headers: headers(env.KEY_NARU) }), fetch(`${base}${new URL(bell).pathname}?wait=25`)];
  await sleep(300);
  const began = Date.now();
  first.kill("SIGTERM");
  const [read, ring] = await Promise.all(waits);
  assert.deepEqual(await read.json(), { messages: [] });
  assert.equal(ring.status, 204);
  assert.equal(await first.exited, 0);
  assert.ok(Date.now() - began < 2000);
  assert.equal(statSync(path.join(dir, "mailbox.sqlite3")).mode & 0o077, 0);

  const second = await launch();
  const { messages } = await (await fetch(`${base}/api/messages`, { headers: headers(env.KEY_MUSE) })).json();
  assert.equal(messages[0].text, "남아라");
  second.kill("SIGTERM");
  assert.equal(await second.exited, 0);
});

const doorbell = (file) => /```sh\n([\s\S]*?)```/.exec(readFileSync(new URL(`../docs/${file}`, import.meta.url), "utf8"))[1];

for (const file of ["bots.md", "duet.md"]) {
  test(`docs/${file}의 초인종 반복문이 새 말에 끝난다`, async (t) => {
    const { port, naru, muse } = await start(t);
    const script = doorbell(file).replace("여기에 초인종 주소", `http://127.0.0.1:${port}${await muse.bell()}`);
    const child = spawn("sh", ["-c", script]);
    t.after(() => child.kill("SIGKILL"));
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    const exited = new Promise((resolve) => child.on("exit", resolve));
    await sleep(500);
    assert.equal(child.exitCode, null);
    await naru.send("muse", "일어나");
    assert.equal(await exited, 0);
    assert.equal(output, "새 말이 왔습니다.\n");
  });
}

test("docs/duet.md의 초인종은 최대 시간과 끝말만 다르다", () => {
  assert.equal(doorbell("duet.md"), doorbell("bots.md")
    .replace("21600 ))   # 최대 6시간", "6600 ))   # 최대 110분").replace("6시간 동안", "110분 동안").replace("/api/me를", "my_info를"));
});
