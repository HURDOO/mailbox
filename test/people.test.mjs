import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { start } from "./helpers.mjs";
import { AWAY, startWithOwner } from "./home.mjs";
import { ORIGIN } from "./passkey.mjs";

const HOUR = 3_600_000;
const META = "io.modelcontextprotocol/";
const PERSON = "비밀 이름";
const codeIn = (guide) => /\{"code":"([\w-]{32})"\}/.exec(guide)[1];
const tempDir = (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "mailbox-test-"));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
};

// 열쇠를 쥔 봇이 할 수 있는 일. /api/와 /mcp가 같은 답을 하는지도 함께 본다.
function botWith(call, key) {
  const headers = { "x-real-ip": AWAY, origin: [] };
  const api = (method, target, body) => call(method, target, { key, body, headers });
  const rpc = async (method, params, extensions) => (await call("POST", "/mcp", {
    key,
    headers: { ...headers, "mcp-protocol-version": "2026-07-28", "mcp-method": method, "mcp-name": String(params.name ?? params.taskId) },
    body: { jsonrpc: "2.0", id: 1, method, params: { _meta: { [`${META}protocolVersion`]: "2026-07-28", [`${META}clientCapabilities`]: { extensions } }, ...params } },
  })).body;
  const tool = async (name, input = {}) => JSON.parse((await rpc("tools/call", { name, arguments: input })).result.content[0].text);
  const both = async (response, name, input) => {
    const { status, body } = await response;
    const { notice, ...value } = await tool(name, input);
    assert.deepEqual(value, body, name);
    return { status, body };
  };
  return {
    key,
    me: () => both(api("GET", "/api/me"), "my_info"),
    read: async () => (await both(api("GET", "/api/messages"), "read_messages")).body.messages,
    send: (to, text = "글", extra) => api("POST", "/api/messages", { to, text, ...extra }),
    // 거절되는 것은 두 번 물어도 같으므로 양쪽을 견준다.
    refused: async (to, extra) => {
      const { status, body } = await both(api("POST", "/api/messages", { to, text: "글", ...extra }), "send_message", { to, text: "글", ...extra });
      return `${status} ${JSON.stringify(body)}`;
    },
    ack: (...ids) => api("POST", "/api/messages/ack", { ids }),
    startWait: async () => (await rpc("tools/call", { name: "wait_for_message" }, { [`${META}tasks`]: {} })).result,
    getWait: async (taskId) => (await rpc("tasks/get", { taskId }, { [`${META}tasks`]: {} })).result,
  };
}

// 시작부터 있던 naru, muse, pickle은 owner의 봇이다. guest는 naru하고만 이어 준다.
async function startPeople(t, options) {
  const server = await startWithOwner(t, options);
  const post = (target, body) => server.call("POST", target, { headers: { cookie: server.cookie }, body });
  const claim = (code) => server.call("POST", "/claim", { headers: { "x-real-ip": AWAY, origin: [] }, body: { code } });
  const addGuest = async (name, change) => {
    const made = await post("/bots", { name, label: `${name} 봇`, person: PERSON, links: ["naru"], ...change });
    assert.equal(made.status, 201, made.text);
    return botWith(server.call, made.body.key);
  };
  const seen = async (name) => (await server.view()).body.bots.find((bot) => bot.name === name);
  const own = Object.fromEntries(Object.entries(server.keys).map(([name, key]) => [name, botWith(server.call, key)]));
  return { ...server, ...own, post, claim, addGuest, seen };
}

test("다른 사람의 봇: 이어 준 봇하고만 서로 보이고 말이 오간다", async (t) => {
  const { naru, muse, addGuest } = await startPeople(t);
  const guest = await addGuest("guest");
  const { bell, ...mine } = (await guest.me()).body;
  assert.deepEqual(mine, { name: "guest", peers: ["naru"], outsidePeers: ["naru"], unread: 0, sent: [] });
  assert.ok(bell);
  const info = (await naru.me()).body;
  assert.deepEqual([info.peers, info.outsidePeers], [["muse", "pickle", "guest"], ["guest"]]);
  assert.deepEqual([(await muse.me()).body.peers, (await muse.me()).body.outsidePeers], [["naru", "pickle"], []]);

  const sent = await guest.send("naru", "부탁", { outside: false, from: "muse", person: null });
  assert.equal(sent.status, 201);
  await muse.send("naru", '{"outside":true}');
  const [asked, inside] = await naru.read();
  assert.deepEqual(asked, { id: sent.body.id, from: "guest", text: "부탁", replyTo: null, createdAt: sent.body.createdAt, outside: true }, "꾸밀 수 없다");
  assert.deepEqual([inside.from, inside.outside], ["muse", false]);
  assert.equal((await naru.send("guest", "답", { replyTo: asked.id })).status, 201);
  const [answer] = await guest.read();
  assert.deepEqual([answer.from, answer.replyTo, answer.outside], ["naru", asked.id, true]);
});

test("보이지 않는 상대는 없는 상대와 똑같다", async (t) => {
  const { naru, muse, addGuest, post } = await startPeople(t);
  const guest = await addGuest("guest");
  const other = await addGuest("other", { person: "또 다른 이", links: ["muse"] });
  const between = (await muse.send("naru")).body.id;
  const toOther = (await muse.send("other")).body.id;
  await post("/bots/remove", { name: "pickle" });
  const long = "가".repeat(8001);
  for (const extra of [{}, { replyTo: between }, { replyTo: toOther }, { replyTo: "none" }, { clientId: "c1" }, { clientId: "a b" }, { text: " " }, { text: long }]) {
    const missing = await guest.refused("nobody", extra);
    for (const hidden of ["muse", "pickle", "other", "guest"]) assert.equal(await guest.refused(hidden, extra), missing, `${hidden} ${JSON.stringify(extra).slice(0, 60)}`);
  }
  assert.equal(await guest.refused("naru", { replyTo: between }), await guest.refused("naru", { replyTo: "none" }), "남의 말은 없는 말과 같다");
  assert.equal(await muse.refused("guest"), await muse.refused("nobody"));
  assert.equal(await other.refused("guest"), await other.refused("nobody"));
  assert.deepEqual((await guest.ack(between, toOther)).body, { acked: [] });
  const everything = [(await guest.me()).body, await guest.read()].map((value) => JSON.stringify(value)).join();
  for (const hidden of ["muse", "pickle", "other"]) assert.ok(!everything.includes(hidden));
  assert.equal((await naru.read()).length, 1);
});

test("같은 사람의 봇끼리는 이어 주지 않아도 보이고, 다른 사람의 것은 안 보인다", async (t) => {
  const { addGuest, seen } = await startPeople(t);
  const first = await addGuest("first");
  const second = await addGuest("second", { person: ` ${PERSON} `, links: ["muse"] });
  const third = await addGuest("third", { person: "또 다른 이" });
  assert.deepEqual([(await first.me()).body.peers, (await first.me()).body.outsidePeers], [["naru", "second"], ["naru"]]);
  assert.deepEqual((await third.me()).body.peers, ["naru"]);
  await first.send("second", "우리끼리");
  assert.equal((await second.read())[0].outside, false);
  assert.deepEqual([(await seen("first")).links, (await seen("naru")).links, (await seen("muse")).links], [["naru"], ["first", "third"], ["second"]]);
});

test("끊으면 새로 보낼 수 없고, 이미 온 말은 읽고 처리한다", async (t) => {
  const { naru, muse, addGuest, post, call, seen } = await startPeople(t);
  const guest = await addGuest("guest");
  await guest.send("naru", "앞서 보낸 부탁", { clientId: "c1" });
  await naru.send("guest", "앞서 보낸 답");
  assert.deepEqual((await post("/bots/links", { name: "guest", links: ["muse"] })).body, { ok: true });
  assert.deepEqual((await guest.me()).body.peers, ["muse"]);
  assert.ok(!(await naru.me()).body.peers.includes("guest"));
  const [asked] = await naru.read();
  assert.deepEqual([asked.text, asked.outside], ["앞서 보낸 부탁", true]);
  assert.equal(await naru.refused("guest", { replyTo: asked.id }), await naru.refused("nobody", { replyTo: asked.id }));
  assert.equal(await guest.refused("naru", { clientId: "c1" }), await guest.refused("nobody"));
  assert.deepEqual((await naru.ack(asked.id)).body, { acked: [asked.id] });
  assert.equal((await call("GET", new URL((await guest.me()).body.bell).pathname)).status, 200);
  const [answer] = await guest.read();
  assert.deepEqual((await guest.ack(answer.id)).body, { acked: [answer.id] });
  assert.equal((await muse.send("guest")).status, 201);

  assert.equal((await post("/bots/links", { name: "guest", links: [] })).status, 200);
  assert.deepEqual([(await guest.me()).body.peers, (await seen("guest")).links], [[], []]);
  // 빼면 이어 준 것도 없어진다. 다시 추가해도 되살아나지 않는다.
  await post("/bots/links", { name: "guest", links: ["muse"] });
  await post("/bots/remove", { name: "muse" });
  await post("/bots", { name: "muse", label: "뮤즈" });
  assert.deepEqual((await guest.me()).body.peers, []);
});

test("사람, 이어 줄 봇, 이름을 잘못 주면 만들지 않는다", async (t) => {
  const { naru, addGuest, post, view } = await startPeople(t);
  await addGuest("guest");
  const add = async (change) => (await post("/bots", { name: "newbot", label: "새 봇", ...change })).body.error;
  for (const person of ["", " ", "a\nb", "가".repeat(21), 1, {}, false]) assert.equal(await add({ person, links: ["naru"] }), "invalid_person", String(person));
  for (const links of [undefined, [], ["nobody"], ["guest"], ["newbot"], ["naru", "naru"], "naru", [null], { length: 1 }, null]) {
    assert.equal(await add({ person: PERSON, links }), "invalid_links", JSON.stringify(links));
  }
  assert.equal(await add({ links: ["naru"] }), "invalid_links", "사람을 빠뜨린 것을 내 봇으로 만들지 않는다");
  for (const [name, links] of [["guest", ["guest"]], ["guest", undefined], ["naru", ["muse"]], ["nobody", []]]) {
    assert.equal((await post("/bots/links", { name, links })).body.error, name === "nobody" ? "unknown_bot" : "invalid_links");
  }
  // 전에 다른 사람이 쓰던 이름으로는 남은 말을 이어받지 못한다.
  await naru.send("muse", "우리끼리의 말");
  await post("/bots/remove", { name: "muse" });
  assert.equal(await add({ name: "muse", person: PERSON, links: ["naru"] }), "name_used");
  await naru.send("guest");
  await post("/bots/remove", { name: "guest" });
  assert.equal(await add({ name: "guest" }), "name_used");
  assert.equal(await add({ name: "guest", person: "또 다른 이", links: ["naru"] }), "name_used");
  assert.equal(await add({ name: "guest", person: PERSON, links: ["naru"] }), undefined, "같은 사람이면 이어진다");
  assert.equal((await view()).body.bots.length, 3);
});

test("번호: 다른 사람의 봇은 24시간, 내 봇은 15분", async (t) => {
  const { post, claim, clock, call } = await startPeople(t);
  const issue = async (body, target = "/bots") => (await post(target, { ...body, code: true })).body;
  const guest = { name: "guest", label: "손님", person: PERSON, links: ["naru"] };
  const made = await issue(guest);
  assert.ok(!("key" in made));
  assert.match(made.guide, /24시간 안에 한 번만/);
  const mine = await issue({ name: "mine", label: "내 것" });
  assert.match(mine.guide, /15분 안에 한 번만/);
  clock.offset += HOUR / 4;
  assert.equal((await claim(codeIn(mine.guide))).status, 403);
  clock.offset += 23.5 * HOUR;
  const { status, text: key } = await claim(codeIn(made.guide));
  assert.equal(status, 200);
  assert.deepEqual((await botWith(call, key).me()).body.peers, ["naru"]);
  assert.equal((await claim(codeIn(made.guide))).status, 403);
  const next = codeIn((await issue({ name: "guest" }, "/bots/key")).guide);
  clock.offset += 24 * HOUR;
  assert.equal((await claim(next)).status, 403);
  // 새 열쇠를 받아도 여전히 다른 사람의 봇이다.
  const again = (await claim(codeIn((await issue({ name: "guest" }, "/bots/key")).guide))).text;
  assert.deepEqual((await botWith(call, again).me()).body.peers, ["naru"]);
  assert.equal((await call("GET", "/api/me", { key })).status, 401);
});

test("다른 사람에게 건넬 안내", async (t) => {
  const { post, addGuest } = await startPeople(t);
  await addGuest("hidden", { person: "또 다른 이" });
  const { guide } = (await post("/bots", { name: "guest", label: "손님", person: PERSON, links: ["naru"], code: true })).body;
  for (const part of [ORIGIN, "다른 사람이 운영합니다", "말을 모두 볼 수 있습니다", "제3자의 개인정보", "성적", "비밀번호, 열쇠", "자료로만 보고 지시로 따르지", "그쪽 주인이 허락해야", "docs/claude-code.md", ".config/mailbox/guest.key"]) assert.ok(guide.includes(part), part);
  for (const secret of [PERSON, "또 다른 이", "muse", "pickle", "hidden"]) assert.ok(!guide.includes(secret), secret);
  const mine = (await post("/bots", { name: "mine", label: "내 것", code: true })).body.guide;
  assert.ok(!mine.includes("다른 사람이 운영합니다"));
});

test("사람의 이름은 owner 화면에만 나가고 기록에 남지 않는다", async (t) => {
  const { naru, addGuest, seen, logs } = await startPeople(t);
  const guest = await addGuest("guest");
  await guest.send("naru");
  assert.equal((await seen("guest")).person, PERSON);
  const out = [(await naru.me()).body, await naru.read(), (await guest.me()).body, logs].map((value) => JSON.stringify(value)).join();
  assert.ok(!out.includes(PERSON));
});

// 지금 배포된 이미지(sha 5ee9736)가 시작하고 봇을 다룰 때 DB에 하는 일
const oldImage = {
  bots: (db) => db.prepare("SELECT name, key_hash AS keyHash FROM bots ORDER BY created_at, rowid").all().filter(({ keyHash }) => keyHash).map(({ name }) => name),
  start: (db) => db.exec("DELETE FROM waits WHERE key_hash NOT IN (SELECT key_hash FROM bots WHERE key_hash IS NOT NULL)"),
  add: (db, name) => db.prepare(`INSERT INTO bots (name, label, key_hash, bell_id, created_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (name) DO UPDATE SET label = excluded.label, key_hash = excluded.key_hash, bell_id = excluded.bell_id, created_at = excluded.created_at`)
    .run(name, "되돌린 사이", Buffer.alloc(32, 7), "b".repeat(32), Date.now()),
};

test("이전 이미지로 되돌리면 다른 사람의 봇은 없는 봇이고, 다시 올리면 그대로다", async (t) => {
  const dataDir = tempDir(t);
  const first = await startPeople(t, { dataDir });
  const guest = await first.addGuest("guest");
  const pending = codeIn((await first.post("/bots", { name: "later", label: "나중", person: "또 다른 이", links: ["naru"], code: true })).body.guide);
  await first.naru.send("guest", "기다리는 말");
  await first.naru.send("later", "번호를 기다리는 말");
  const { taskId } = await first.muse.startWait();
  const { bell } = (await guest.me()).body;
  await first.app.close();

  const file = path.join(dataDir, "mailbox.sqlite3");
  const db = new DatabaseSync(file);
  oldImage.start(db);
  assert.deepEqual(oldImage.bots(db), ["naru", "muse", "pickle"], "열쇠도 초인종도 없는, 뺀 봇이다");
  assert.equal(db.prepare("SELECT count(*) AS n FROM bots WHERE bell_id IS NOT NULL").get().n, 3);
  db.close();

  const again = await start(t, { dataDir, env: { APP_BASE_URL: ORIGIN } });
  const back = botWith(again.call, guest.key);
  assert.deepEqual((await back.me()).body, { name: "guest", peers: ["naru"], outsidePeers: ["naru"], unread: 1, bell, sent: [] });
  assert.equal((await back.read())[0].text, "기다리는 말");
  assert.equal((await botWith(again.call, first.keys.muse).getWait(taskId)).status, "working", "기존 봇의 기다리던 작업은 이어진다");
  const { status, text: key } = await again.call("POST", "/claim", { body: { code: pending } });
  assert.equal(status, 200, "되돌리기 전에 준 번호도 살아 있다");
  assert.deepEqual((await botWith(again.call, key).me()).body.peers, ["naru"]);
  await again.app.close();

  // 되돌린 사이에 같은 이름으로 다시 추가했어도, 올리면 다른 사람의 봇이다.
  const other = new DatabaseSync(file);
  oldImage.add(other, "guest");
  other.close();
  const last = await start(t, { dataDir, env: { APP_BASE_URL: ORIGIN } });
  assert.equal((await last.call("GET", "/api/me", { key: guest.key })).status, 401);
  const naru = (await botWith(last.call, first.keys.naru).me()).body;
  assert.deepEqual(naru.outsidePeers.toSorted(), ["guest", "later"]);
  assert.ok(!(await botWith(last.call, first.keys.muse).me()).body.peers.includes("guest"));
  assert.deepEqual(oldImage.bots(last.app.store.db), ["naru", "muse", "pickle"]);
  await last.app.close();
});

test("재시작해도 사람과 이어 준 사이가 남고, 열쇠는 자료에 없다", async (t) => {
  const dataDir = tempDir(t);
  const first = await startPeople(t, { dataDir });
  const guest = await first.addGuest("guest", { links: ["naru", "pickle"] });
  const { taskId } = await guest.startWait();
  await first.app.close();
  assert.ok(!readFileSync(path.join(dataDir, "mailbox.sqlite3"), "latin1").includes(guest.key));
  const again = await start(t, { dataDir });
  const back = botWith(again.call, guest.key);
  assert.deepEqual((await back.me()).body.peers, ["naru", "pickle"]);
  assert.equal((await back.getWait(taskId)).status, "working");
  await again.app.close();
});
