import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createApp } from "../server/app.mjs";
import { loadConfig } from "../server/config.mjs";
import { sleep, start, testKey } from "./helpers.mjs";
import { startWithOwner } from "./home.mjs";
import { ORIGIN } from "./passkey.mjs";

const tempDir = (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "mailbox-test-"));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
};

// 화면에서 하는 일과, 받은 열쇠로 봇이 하는 일
async function startManaged(t, options) {
  const server = await startWithOwner(t, options);
  const post = (target, body, headers) => server.call("POST", target, { headers: { cookie: server.cookie, ...headers }, body });
  const as = (key) => ({
    me: () => server.call("GET", "/api/me", { key }),
    send: (to, text) => server.call("POST", "/api/messages", { key, body: { to, text } }),
    read: (query = "") => server.call("GET", `/api/messages${query}`, { key }),
  });
  return { ...server, post, as };
}

const NONE = { KEY_NARU: "", KEY_MUSE: "", KEY_PICKLE: "" };

test("봇이 없어도 뜨고, 추가한 열쇠로 바로 왕복한다", async (t) => {
  const { post, as, view, call } = await startManaged(t, { env: NONE });
  assert.deepEqual((await view()).body.bots, []);
  assert.equal((await call("GET", "/healthz")).status, 200);
  const made = await post("/bots", { name: "pickle", label: " 피클 " });
  assert.equal(made.status, 201);
  assert.deepEqual([made.body.name, made.body.label], ["pickle", "피클"]);
  assert.match(made.body.key, /^[\w-]{43}$/);
  const guide = made.body.guide;
  assert.ok(!guide.includes(made.body.key));
  for (const part of [ORIGIN, "https://raw.githubusercontent.com/hurdoo/mailbox/main/docs/bots.md", "MAILBOX_KEY", "커넥터 설정", "my_info", "피클", "pickle"]) assert.ok(guide.includes(part), part);

  const pickle = as(made.body.key);
  assert.deepEqual((await pickle.me()).body.peers, []);
  const other = as((await post("/bots", { name: "bot-2", label: "둘째" })).body.key);
  assert.deepEqual((await pickle.me()).body.peers, ["bot-2"]);
  assert.equal((await pickle.send("bot-2", "안녕")).status, 201);
  assert.equal((await other.read()).body.messages[0].text, "안녕");
  assert.equal((await other.send("pickle", "반가워요")).status, 201);
  assert.equal((await pickle.read()).body.messages[0].from, "bot-2");
  const { bots, names, pairs } = (await view("?pair=bot-2,pickle")).body;
  assert.deepEqual(bots.map(({ name, label }) => [name, label]), [["pickle", "피클"], ["bot-2", "둘째"]]);
  assert.deepEqual([names, pairs[0].bots], [{ pickle: "피클", "bot-2": "둘째" }, ["bot-2", "pickle"]]);
});

test("이름 규칙과 겹치는 이름", async (t) => {
  const { post } = await startManaged(t);
  for (const name of ["", "a", "A1", "Pickle", "1bot", "-bot", "bot_1", "봇이", "a b", "a,b", "a".repeat(21), "owner", "../x", "__proto__", null, 1, ["ab"]]) {
    assert.deepEqual([(await post("/bots", { name, label: "x" })).body.error], ["invalid_name"], String(name));
  }
  for (const label of ["", "  ", "a\nb", "a\u202eb", "\u200b", "가".repeat(21), "\ud800", null, 1]) {
    assert.equal((await post("/bots", { name: "newbot", label })).body.error, "invalid_label", JSON.stringify(label));
  }
  const taken = await post("/bots", { name: "muse", label: "다른 이름" });
  assert.deepEqual([taken.status, taken.body.error], [409, "name_taken"]);
  assert.deepEqual((await post("/bots", { name: "newbot", label: "뮤즈" })).body, { error: "label_taken" });
  assert.equal((await post("/bots", { name: "constructor", label: "가".repeat(20) })).status, 201);
  for (const target of ["/bots/key", "/bots/remove"]) {
    for (const name of ["nobody", "__proto__", null, {}]) assert.equal((await post(target, { name })).status, 404);
  }
});

test("새 열쇠를 만들면 옛 열쇠와 옛 초인종은 바로 안 된다", async (t) => {
  const { post, as, muse, naru, call, view } = await startManaged(t);
  const oldBell = await muse.bell();
  const waits = [call("GET", `${oldBell}?wait=25`), muse.read("?wait=25")];
  await sleep(150);
  const made = await post("/bots/key", { name: "muse" });
  assert.deepEqual([made.status, made.body.label], [200, "뮤즈"]);
  assert.match(made.body.guide, /옛 열쇠와 옛 초인종 주소는 이제 통하지 않습니다/);
  const [ring, read] = await Promise.all(waits);
  assert.deepEqual([ring.status, read.status], [404, 401], "붙들고 있던 것도 풀린다");
  assert.equal((await view()).body.bots.find(({ name }) => name === "muse").waiting, false);
  assert.equal((await muse.me()).status, 401);
  assert.equal((await call("GET", oldBell)).status, 404);
  const renewed = as(made.body.key);
  const { bell } = (await renewed.me()).body;
  assert.notEqual(new URL(bell).pathname, oldBell);
  await naru.send("muse", "새 열쇠로");
  assert.equal((await call("GET", new URL(bell).pathname)).status, 200);
  assert.equal((await renewed.read()).body.messages[0].text, "새 열쇠로");
});

test("뺀 봇은 바로 못 쓰고, 지난 대화는 이름과 함께 남는다", async (t) => {
  const { post, as, muse, naru, call, view } = await startManaged(t);
  await muse.send("naru", "남는 말");
  await naru.send("muse", "못 읽은 말");
  const bell = await muse.bell();
  assert.deepEqual((await post("/bots/remove", { name: "muse" })).body, { ok: true });
  assert.equal((await muse.me()).status, 401);
  assert.equal((await muse.send("naru", "x")).status, 401);
  assert.equal((await call("GET", bell)).status, 404);
  assert.equal((await naru.send("muse", "x")).status, 404);
  assert.deepEqual((await naru.me()).body.peers, ["pickle"]);
  const seen = (await view("?pair=muse,naru")).body;
  assert.deepEqual(seen.messages.map(({ text }) => text), ["남는 말", "못 읽은 말"]);
  assert.equal(seen.names.muse, "뮤즈");
  assert.ok(!seen.bots.some(({ name }) => name === "muse"));
  assert.equal((await post("/bots/remove", { name: "muse" })).status, 404);

  const again = await post("/bots", { name: "muse", label: "뮤즈 2" });
  assert.equal(again.status, 201);
  assert.equal((await muse.me()).status, 401, "옛 열쇠는 되살아나지 않는다");
  assert.equal((await as(again.body.key).read()).body.messages[0].text, "못 읽은 말");
});

test("본문을 받는 사이에 빠진 봇의 말은 받지 않는다", async (t) => {
  const { post, port, keys, app } = await startManaged(t);
  const body = JSON.stringify({ to: "naru", text: "늦은 말" });
  const { request } = await import("node:http");
  const late = new Promise((resolve) => {
    const req = request({ port, method: "POST", path: "/api/messages", headers: { authorization: `Bearer ${keys.muse}`, "content-length": Buffer.byteLength(body) } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.write(body.slice(0, 5));
    setTimeout(async () => {
      await post("/bots/remove", { name: "muse" });
      req.end(body.slice(5));
    }, 100);
  });
  assert.equal(await late, 401);
  assert.equal(app.store.db.prepare("SELECT count(*) AS n FROM messages").get().n, 0);
});

test("환경의 열쇠는 한 번만 옮기고, 초인종 주소는 그대로다", async (t) => {
  const dataDir = tempDir(t);
  const keys = { KEY_NARU: "test-naru-".padEnd(43, "0"), KEY_MUSE: "test-muse-".padEnd(43, "0") };
  const first = await startManaged(t, { dataDir, env: { KEY_PICKLE: "", ...keys } });
  // 첫 버전이 같은 열쇠로 만들던 주소
  const bellOf = async (server, key) => new URL((await server.as(key).me()).body.bell).pathname;
  assert.deepEqual([await bellOf(first, keys.KEY_NARU), await bellOf(first, keys.KEY_MUSE)], ["/bell/Jl_--CaxQsQahTMzEDKsDua2UFcPxLi-", "/bell/fgJ9rdp6yND1IRPlCI5faOMG7h4yRMFO"]);
  const added = (await first.post("/bots", { name: "pickle", label: "피클" })).body.key;
  const renewed = (await first.post("/bots/key", { name: "naru" })).body.key;
  await first.post("/bots/remove", { name: "muse" });
  await first.app.close();

  const other = testKey();
  for (const env of [{ KEY_PICKLE: "", ...keys }, { KEY_NARU: other, KEY_MUSE: other, KEY_DUET: "short" }, NONE]) {
    const again = await startManaged2(t, { dataDir, env }, first.cookie);
    assert.deepEqual((await again.view()).body.bots.map(({ name }) => name), ["naru", "pickle"]);
    for (const key of [added, renewed]) assert.equal((await again.as(key).me()).status, 200);
    for (const key of [keys.KEY_NARU, keys.KEY_MUSE, other]) assert.equal((await again.as(key).me()).status, 401);
    await again.app.close();
  }
});

// 이미 패스키가 있는 자료로 다시 뜰 때는 예전 쿠키를 그대로 쓴다.
async function startManaged2(t, options, cookie) {
  const server = await start(t, { ...options, env: { APP_BASE_URL: ORIGIN, OWNER_NETWORKS: "192.168.0.0/16", ...options.env } });
  return {
    ...server,
    view: () => server.call("GET", "/view", { headers: { cookie, "x-real-ip": "192.168.1.20" } }),
    as: (key) => ({ me: () => server.call("GET", "/api/me", { key }) }),
  };
}

test("모두 뺀 뒤에도 환경의 열쇠로 되살아나지 않는다", async (t) => {
  const dataDir = tempDir(t);
  const env = { KEY_NARU: testKey(), KEY_MUSE: testKey(), KEY_PICKLE: "" };
  const first = await startManaged(t, { dataDir, env });
  for (const name of ["naru", "muse"]) await first.post("/bots/remove", { name });
  await first.app.close();
  const again = await startManaged2(t, { dataDir, env }, first.cookie);
  assert.deepEqual((await again.view()).body.bots, []);
  assert.equal((await again.as(env.KEY_NARU).me()).status, 401);
});

test("옮길 열쇠가 잘못되면 값을 적지 않고 멈추고, 반만 옮기지 않는다", (t) => {
  const good = { KEY_NARU: testKey(), KEY_MUSE: testKey() };
  const bad = [
    [{ ...good, KEY_MUSE: "short-secret-value" }, /KEY_MUSE/],
    [{ ...good, KEY_PICKLE: good.KEY_NARU }, /KEY_PICKLE.*KEY_NARU/],
    [{ ...good, KEY_DUET: `${testKey()} x` }, /KEY_DUET/],
  ];
  for (const [env, pattern] of bad) {
    const dataDir = tempDir(t);
    assert.throws(() => createApp(loadConfig({ ...env, STORAGE_DIR: dataDir })), (error) => {
      assert.match(error.message, pattern);
      for (const value of Object.values(env)) assert.ok(!error.message.includes(value));
      return true;
    });
    assert.equal(new DatabaseSync(path.join(dataDir, "mailbox.sqlite3")).prepare("SELECT count(*) AS n FROM bots").get().n, 0);
  }
});

test("화면의 POST는 우리 Origin에서 온 것만 받는다", async (t) => {
  const { post, call, cookie, view, naru } = await startManaged(t);
  const targets = ["/passkey/start", "/passkey", "/login/start", "/login", "/logout", "/bots", "/bots/key", "/bots/remove", "/bots/mail", "/bots/mail/test"];
  const origins = ["https://other.example", "https://transfer.mailbox.example", "https://mailbox.example.evil.example", "http://mailbox.example",
    "https://mailbox.example:444", "https://mailbox.example/", "HTTPS://MAILBOX.EXAMPLE", "null", "", [ORIGIN, ORIGIN], undefined];
  for (const target of targets) {
    for (const origin of origins) {
      const headers = { cookie, "x-real-ip": "192.168.1.20", ...(origin !== undefined && { origin }) };
      // call은 Origin을 붙이므로, 없는 경우는 null로 지운다.
      const result = await call("POST", target, { headers: origin === undefined ? { ...headers, origin: [] } : headers, body: { name: "muse", label: "x" } });
      assert.deepEqual([result.status, result.body.error, result.headers["set-cookie"]], [403, "forbidden_origin", undefined], `${target} ${origin}`);
    }
  }
  assert.equal((await view()).body.bots.length, 3);
  assert.equal((await naru.send("muse", "봇에게는 Origin이 필요 없다")).status, 201);
  assert.equal((await post("/bots", { name: "newbot", label: "새 봇" })).status, 201);
  for (const target of ["/bots", "/bots/key", "/bots/remove", "/bots/mail", "/bots/mail/test"]) {
    assert.equal((await call("POST", target, { body: { name: "muse" } })).status, 401, "쿠키 없음");
  }
});

test("열쇠는 만든 답에만 한 번 나오고, 자료와 기록에는 없다", async (t) => {
  const { post, as, view, logs, dir, cookie, call, app } = await startManaged(t);
  const keys = [(await post("/bots", { name: "newbot", label: "새 봇" })).body.key, (await post("/bots/key", { name: "newbot" })).body.key];
  const { bell } = (await as(keys[1]).me()).body;
  await as(keys[1]).send("naru", "x");
  const seen = [(await view("?pair=naru,newbot")).text, (await call("GET", "/view/older?pair=naru,newbot&before=99", { headers: { cookie } })).text,
    (await post("/bots", { name: "newbot", label: "y" })).text];
  await sleep(50);
  const file = readFileSync(path.join(dir, "mailbox.sqlite3"), "latin1");
  for (const key of keys) {
    assert.ok(!file.includes(key));
    for (const text of [...seen, logs.join("\n")]) assert.ok(!text.includes(key));
  }
  for (const text of [...seen, logs.join("\n")]) assert.ok(!text.includes(bell.split("/").at(-1)));
  assert.match(logs.join("\n"), /POST \/bots\/key 200 owner/);
  assert.ok(app);
});
