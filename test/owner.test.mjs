import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadConfig } from "../server/config.mjs";
import { sleep, start, testKey } from "./helpers.mjs";
import { ORIGIN, newDevice } from "./passkey.mjs";

const DAY = 86_400_000;

const HOME = "192.168.1.20";
const AWAY = "203.0.113.9";
const cookieOf = (response) => response.headers["set-cookie"][0].split(";")[0];

// call은 집 안에서 온 것처럼 보낸다. headers로 덮어쓸 수 있다.
async function startAtHome(t, { env = {}, ...options } = {}) {
  const server = await start(t, { env: { APP_BASE_URL: ORIGIN, OWNER_NETWORKS: "192.168.0.0/16,10.0.0.0/8", ...env }, ...options });
  const call = (method, target, { headers, ...rest } = {}) =>
    server.call(method, target, { headers: { "x-real-ip": HOME, ...headers }, ...rest });
  const challenge = async (target, headers) => (await call("POST", target, { headers })).body.challenge;
  const add = async (device, { headers, ...change } = {}) =>
    call("POST", "/passkey", { headers, body: device.create(await challenge("/passkey/start", headers), change) });
  const login = async (device, change) => call("POST", "/login", { body: device.get(await challenge("/login/start"), change) });
  return { ...server, call, challenge, add, login };
}

async function startWithOwner(t, options) {
  const server = await startAtHome(t, options);
  const device = newDevice();
  const cookie = cookieOf(await server.add(device));
  const view = (query = "", extra) => server.call("GET", `/view${query}`, { headers: { cookie }, ...extra });
  return { ...server, device, cookie, view };
}

const SCREENS = [["GET", "/"], ["GET", "/app.js"], ["GET", "/app.css"], ["GET", "/view"], ["GET", "/view/older"],
  ["POST", "/passkey/start"], ["POST", "/passkey"], ["POST", "/login/start"], ["POST", "/login"], ["POST", "/logout"]];

test("바깥에서는 화면이 모두 404이고, 봇의 기능은 된다", async (t) => {
  const { call, cookie, keys, naru, muse } = await startWithOwner(t);
  const missing = await call("GET", "/nothing");
  const outside = [
    { "x-real-ip": AWAY }, { "x-real-ip": "" }, { "x-real-ip": "x" }, { "x-real-ip": "192.168.1.999" }, { "x-real-ip": "192.169.1.1" },
    { "x-real-ip": ["192.168.1.20", AWAY] }, { "x-real-ip": [AWAY, "192.168.1.20"] }, { "x-real-ip": ["192.168.1.20", "192.168.1.20"] },
    { "x-real-ip": "192.168.1.20, 203.0.113.9" }, { "x-real-ip": "192.168.1.20:80" }, { "x-real-ip": "0xc0a80114" }, { "x-real-ip": "::1" },
    { "x-real-ip": AWAY, "x-forwarded-for": "192.168.1.20", forwarded: "for=192.168.1.20", "x-client-ip": "192.168.1.20" },
  ];
  for (const headers of outside) {
    for (const [method, target] of SCREENS) {
      const result = await call(method, target, { headers: { cookie, ...headers }, body: method === "POST" ? {} : undefined });
      assert.deepEqual([result.status, result.text], [404, missing.text], `${target} ${JSON.stringify(headers)}`);
      assert.deepEqual(Object.keys(result.headers), Object.keys(missing.headers));
    }
  }
  // helpers의 봇 요청에는 X-Real-IP가 없다. 바깥 주소로도 된다.
  assert.equal((await naru.send("muse", "x")).status, 201);
  assert.equal((await call("GET", "/api/me", { key: keys.muse, headers: { "x-real-ip": AWAY } })).status, 200);
  assert.equal((await call("GET", await muse.bell(), { headers: { "x-real-ip": AWAY } })).status, 200);
  assert.equal((await call("GET", "/healthz", { headers: { "x-real-ip": AWAY } })).status, 200);
  assert.equal((await call("GET", "/view", { headers: { cookie, "x-real-ip": "10.20.30.4" } })).status, 200, "WireGuard");
});

test("X-Real-IP 헤더가 아예 없거나 대역을 정하지 않으면 바깥이다", async (t) => {
  const server = await start(t, { env: { OWNER_NETWORKS: "192.168.0.0/16" } });
  const none = await start(t);
  for (const [method, target] of SCREENS) {
    assert.equal((await server.call(method, target)).status, 404, target);
    assert.equal((await none.call(method, target, { headers: { "x-real-ip": HOME } })).status, 404, target);
  }
});

test("설정: 대역, 재설정 숫자, KEY_DOTS", () => {
  const good = { KEY_NARU: testKey(), KEY_MUSE: testKey() };
  for (const value of ["192.168.0.0", "192.168.0.0/33", "x/24", "10.0.0.0/8;x", "::/129"]) {
    assert.throws(() => loadConfig({ ...good, OWNER_NETWORKS: value }), /OWNER_NETWORKS/, value);
  }
  assert.throws(() => loadConfig({ ...good, OWNER_PASSKEY_RESET: "x" }), /OWNER_PASSKEY_RESET/);
  assert.throws(() => loadConfig({ ...good, KEY_DOTS: good.KEY_MUSE }), /KEY_DOTS.*KEY_MUSE/);
  assert.deepEqual(loadConfig({ ...good, KEY_DOTS: testKey() }).bots.map(({ name }) => name), ["naru", "muse", "dots"]);
});

test("첫 패스키를 만들고, 나가고, 다시 들어간다", async (t) => {
  const { call, add, login, clock } = await startAtHome(t);
  assert.deepEqual((await call("GET", "/view")).body, { error: "unauthorized", registered: false });
  const device = newDevice();
  const made = await add(device);
  assert.equal(made.status, 200);
  const [header] = made.headers["set-cookie"];
  assert.match(header, /^__Host-mailbox=\d+\.[\w-]{43}; Max-Age=7776000; Path=\/; HttpOnly; Secure; SameSite=Strict$/);
  assert.equal((await call("GET", "/view", { headers: { cookie: cookieOf(made) } })).status, 200);
  assert.deepEqual((await call("GET", "/view")).body, { error: "unauthorized", registered: true });
  const out = await call("POST", "/logout", { headers: { cookie: cookieOf(made) } });
  assert.match(out.headers["set-cookie"][0], /^__Host-mailbox=; Max-Age=0; Path=\/; HttpOnly; Secure; SameSite=Strict$/);
  assert.equal((await call("POST", "/logout")).status, 401);

  const again = await login(device);
  assert.equal(again.status, 200);
  const cookie = cookieOf(again);
  clock.offset += 89 * DAY;
  assert.equal((await call("GET", "/view", { headers: { cookie } })).status, 200);
  clock.offset += 2 * DAY;
  assert.equal((await call("GET", "/view", { headers: { cookie } })).status, 401);
});

test("첫 등록 뒤에는 들어온 기기에서만 더할 수 있다", async (t) => {
  const { call, add, login, challenge, app } = await startAtHome(t);
  // 둘이 함께 시작해도 먼저 끝낸 쪽만 된다.
  const early = await challenge("/passkey/start");
  const [mine, other] = [newDevice(), newDevice()];
  const cookie = cookieOf(await add(mine));
  const late = await call("POST", "/passkey", { body: other.create(early) });
  assert.deepEqual([late.status, late.body.error, late.headers["set-cookie"]], [403, "passkey_exists", undefined]);
  assert.equal((await call("POST", "/passkey/start")).status, 403);
  assert.equal((await login(other)).status, 401);
  assert.equal(app.store.passkeys().length, 1);

  const second = newDevice({ rsa: true });
  assert.equal((await add(second, { headers: { cookie } })).status, 200);
  assert.equal((await add(second, { headers: { cookie } })).status, 401, "같은 패스키는 두 번 넣지 않는다");
  assert.equal((await login(second)).status, 200);
  assert.equal((await login(mine)).status, 200);
});

test("둘이 같은 순간에 첫 패스키를 보내도 하나만 된다", async (t) => {
  const { call, challenge, app } = await startAtHome(t);
  const answers = [];
  for (let i = 0; i < 5; i += 1) answers.push(newDevice().create(await challenge("/passkey/start")));
  const statuses = (await Promise.all(answers.map((body) => call("POST", "/passkey", { body })))).map(({ status }) => status);
  assert.deepEqual(statuses.sort(), [200, 403, 403, 403, 403]);
  assert.equal(app.store.passkeys().length, 1);
});

test("등록할 때 틀린 답은 모두 거절한다", async (t) => {
  const { add, challenge, call, app, clock } = await startAtHome(t);
  const weak = generateKeyPairSync("ec", { namedCurve: "P-384" }).publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  const bad = {
    "다른 origin": { client: { origin: "https://evil.example" } }, "http": { client: { origin: "http://mailbox.example" } },
    "다른 종류": { client: { type: "webauthn.get" } }, "다른 틀 안": { client: { crossOrigin: true } }, "모르는 challenge": { client: { challenge: "AAAA" } },
    "다른 RP": { rpId: "evil.example" }, "UV 없음": { flags: 0x41 }, "UP 없음": { flags: 0x44 }, "등록 자료 없음": { flags: 0x05 },
    "백업 표시 어긋남": { flags: 0x55 }, "id 다름": { id: "AAAA" }, "열쇠 이상": { publicKey: "AAAA" }, "다른 곡선": { publicKey: weak },
    "열쇠 없음": { publicKey: undefined }, "짧은 자료": { authData: "AAAA" }, "이상한 글": { clientData: "%%%" }, "빈 글": { clientData: "bnVsbA" },
  };
  for (const [name, change] of Object.entries(bad)) {
    const result = await add(newDevice(), change);
    assert.deepEqual([result.status, result.body.error, result.headers["set-cookie"]], [401, "passkey_rejected", undefined], name);
  }
  clock.offset += 61_000;
  const old = await challenge("/passkey/start");
  clock.offset += 3 * 60_000;
  assert.equal((await call("POST", "/passkey", { body: newDevice().create(old) })).status, 401, "늦은 답");
  const login = await challenge("/login/start");
  assert.equal((await call("POST", "/passkey", { body: newDevice().create(login) })).status, 401, "로그인용 challenge");
  assert.equal(app.store.passkeys().length, 0);
});

test("들어갈 때 틀린 답과 다시 쓴 challenge는 모두 거절한다", async (t) => {
  const { login, challenge, call, device, clock } = await startWithOwner(t);
  const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
  const bad = {
    "다른 origin": { client: { origin: "https://mailbox.example.evil.example" } }, "다른 종류": { client: { type: "webauthn.create" } },
    "다른 틀 안": { client: { topOrigin: "https://evil.example" } }, "다른 RP": { rpId: "example" }, "UV 없음": { flags: 0x01 }, "UP 없음": { flags: 0x04 },
    "틀린 서명": { key: other }, "서명 없음": { signature: undefined }, "이상한 서명": { signature: "AAAA" }, "모르는 id": { id: "AAAA" },
    "id 없음": { id: null }, "다른 사람": { userHandle: "AAAA" },
  };
  for (const [name, change] of Object.entries(bad)) {
    const result = await login(device, change);
    assert.deepEqual([result.status, result.body.error, result.headers["set-cookie"]], [401, "passkey_rejected", undefined], name);
  }
  const value = await challenge("/login/start");
  const wrong = await call("POST", "/login", { body: device.get(value, { key: other }) });
  assert.deepEqual([wrong.status, (await call("POST", "/login", { body: device.get(value) })).status], [401, 401], "틀린 뒤에도 다시 못 쓴다");
  const answer = device.get(await challenge("/login/start"));
  assert.equal((await call("POST", "/login", { body: answer })).status, 200);
  assert.equal((await call("POST", "/login", { body: answer })).status, 401, "그대로 다시 보내기");
  clock.offset += 61_000;
  const old = await challenge("/login/start");
  clock.offset += 3 * 60_000;
  assert.equal((await call("POST", "/login", { body: device.get(old) })).status, 401, "늦은 답");
  const adding = await challenge("/passkey/start");
  assert.equal(adding, undefined);
  assert.equal((await login(device)).status, 200);
});

test("카운터를 쓰는 패스키는 매번 커져야 한다", async (t) => {
  const { login, device } = await startWithOwner(t);
  const statuses = [];
  for (const counter of [0, 5, 5, 4, 0, 6]) statuses.push((await login(device, { counter })).status);
  assert.deepEqual(statuses, [200, 200, 401, 401, 401, 200]);
});

test("틀린 답과 시작 요청에 제한이 있고, 봇의 인증과는 따로 센다", async (t) => {
  const { call, challenge, device, naru, clock } = await startWithOwner(t);
  const ready = device.get(await challenge("/login/start"));
  const failures = [];
  for (let i = 0; i < 31; i += 1) failures.push((await call("POST", "/login", { body: {} })).status);
  assert.deepEqual([failures[29], failures[30]], [401, 429]);
  assert.equal((await call("GET", "/api/me", { key: "wrong" })).status, 401);
  assert.equal((await naru.me()).status, 200);
  assert.equal((await call("POST", "/login", { body: ready })).status, 200, "맞는 답은 통한다");
  let last;
  for (let i = 0; i < 31; i += 1) last = await call("POST", "/login/start");
  assert.equal(last.status, 429);
  clock.offset += 61_000;
  assert.equal((await call("POST", "/login/start")).status, 200);
});

test("쿠키와 봇 열쇠를 섞어 쓰거나 쿠키를 위조할 수 없다", async (t) => {
  const { call, cookie, keys, naru, view } = await startWithOwner(t);
  for (const [method, target] of [["GET", "/api/me"], ["GET", "/api/messages"], ["POST", "/api/messages"], ["POST", "/api/messages/ack"]]) {
    assert.equal((await call(method, target, { headers: { cookie } })).status, 401, target);
  }
  assert.equal((await call("GET", "/view", { key: keys.naru })).status, 401);
  assert.equal((await naru.send("owner", "x")).status, 404);
  const [name, value] = cookie.split("=");
  const [expires, signature] = value.split(".");
  const later = String(Number(expires) + DAY);
  const signed = (key) => createHmac("sha256", key).update(later).digest("base64url");
  const forged = [
    "", "x", `.${signature}`, `${expires}.`, expires, `${later}.${signature}`, `${expires}.${"A".repeat(43)}`,
    `${expires}.${signature}x`, `${later}.${signed(keys.naru)}`, `${later}.${signed("")}`,
  ];
  for (const bad of forged) assert.equal((await call("GET", "/view", { headers: { cookie: `${name}=${bad}` } })).status, 401, bad);
  assert.equal((await call("GET", "/view", { headers: { cookie: `mailbox=${value}` } })).status, 401);
  assert.equal((await call("GET", "/view", { headers: { cookie: `a=1; ${cookie}; b=2` } })).status, 200);
  assert.equal((await view()).status, 200);
  const elsewhere = await startWithOwner(t);
  assert.equal((await elsewhere.call("GET", "/view", { headers: { cookie } })).status, 401);
});

test("재설정 숫자가 커질 때만 패스키와 로그인을 지운다", async (t) => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "mailbox-test-"));
  t.after(() => rmSync(dataDir, { recursive: true }));
  const boot = (reset) => startAtHome(t, { dataDir, env: { OWNER_PASSKEY_RESET: reset } });
  let server = await boot("1");
  const device = newDevice();
  const cookie = cookieOf(await server.add(device));
  await server.naru.send("muse", "남는 말");
  const works = async () => [(await server.call("GET", "/view", { headers: { cookie } })).status, (await server.login(device)).status];
  const restart = async (reset) => {
    await server.app.close();
    server = await boot(reset);
  };
  await restart("1");
  assert.deepEqual(await works(), [200, 200], "그대로");
  await restart("2");
  assert.deepEqual(await works(), [401, 401], "커짐");
  assert.match(server.logs.join("\n"), /passkeys reset/);
  assert.equal((await server.call("GET", "/view")).body.registered, false);
  assert.equal((await server.muse.read()).body.messages.length, 1, "말은 그대로");
  const next = newDevice();
  assert.equal((await server.add(next)).status, 200);
  await restart("2");
  assert.equal((await server.login(next)).status, 200);
  await restart("1");
  assert.equal((await server.login(next)).status, 200, "예전 설정으로 배포해도 지우지 않는다");
  await restart("2");
  assert.equal((await server.login(next)).status, 401, "그 뒤에 다시 올리면 지운다");
});

test("화면 파일: 엄격한 CSP, 바깥 주소와 HTML 삽입 없음", async (t) => {
  const { call } = await startAtHome(t);
  for (const [target, type] of [["/", "text/html"], ["/app.js", "text/javascript"], ["/app.css", "text/css"]]) {
    const { status, headers, text } = await call("GET", target);
    assert.equal(status, 200);
    assert.equal(headers["content-type"], `${type}; charset=utf-8`);
    assert.equal(headers["x-content-type-options"], "nosniff");
    assert.match(headers["content-security-policy"], /default-src 'none'; script-src 'self'; style-src 'self'/);
    assert.ok(!headers["content-security-policy"].includes("unsafe"));
    assert.doesNotMatch(text, /https?:\/\/|innerHTML|outerHTML|insertAdjacentHTML|document\.write|\son\w+="|style="/);
  }
});

test("대화: 스크립트가 든 글도 글자 그대로, 답장, 읽음, 볼 뿐 바꾸지 않음", async (t) => {
  const { naru, muse, pickle, view, call, cookie } = await startWithOwner(t);
  const text = '<script>alert(1)</script><img src=x onerror="alert(2)">';
  const { id } = (await muse.send("naru", text)).body;
  await naru.send("muse", "답", { replyTo: id });
  await pickle.send("naru", "다른 대화");
  const seen = await view("?pair=muse,naru");
  assert.match(seen.headers["content-type"], /^application\/json/);
  const [first, second] = seen.body.messages;
  assert.deepEqual([first.from, first.text, first.reply], ["muse", text, undefined]);
  assert.deepEqual([second.from, second.text, second.reply], ["naru", "답", { from: "muse", text }]);
  assert.equal(seen.body.messages.length, 2);
  assert.deepEqual(new Set(seen.body.unread), new Set([first.seq, second.seq]));
  assert.deepEqual(seen.body.pairs.map(({ bots }) => bots.join()), ["naru,pickle", "muse,naru"]);

  await call("GET", `/view/older?pair=muse,naru&before=${second.seq}`, { headers: { cookie } });
  assert.equal((await naru.me()).body.unread, 2, "봐도 읽음이 되지 않는다");
  assert.equal((await naru.read()).body.messages.length, 2);
  await naru.ack(id);
  assert.deepEqual((await view("?pair=muse,naru")).body.unread, [second.seq]);
});

test("초인종 주소, 열쇠, 메시지 id는 화면 자료와 기록에 없다", async (t) => {
  const { naru, muse, view, logs, keys, cookie, login, device } = await startWithOwner(t);
  const bells = [await naru.bell(), await muse.bell()].map((bell) => bell.slice(6));
  const { id } = (await naru.send("muse", "비밀글")).body;
  await login(device);
  const { text } = await view("?pair=muse,naru");
  await sleep(50);
  const log = logs.join("\n");
  for (const secret of [...bells, ...Object.values(keys), device.id, cookie.split("=")[1]]) {
    assert.ok(!text.includes(secret));
    assert.ok(!log.includes(secret));
  }
  assert.ok(!text.includes(id));
  assert.ok(!log.includes("비밀글") && !log.includes("pair="));
  assert.match(log, /^\S+Z GET \/view 200 owner$/m);
});

test("긴 대화는 최근 것부터, 위로 더 본다", async (t) => {
  const { naru, muse, view, call, cookie } = await startWithOwner(t, { env: { SEND_LIMIT_PER_HOUR: "100" } });
  for (let i = 0; i < 70; i += 1) await (i % 2 ? naru.send("muse", `${i}`) : muse.send("naru", `${i}`));
  const older = async (before) => (await call("GET", `/view/older?pair=muse,naru&before=${before}`, { headers: { cookie } })).body;
  const pages = [(await view("?pair=muse,naru")).body];
  while (pages[0].more) pages.unshift(await older(pages[0].messages[0].seq));
  assert.deepEqual(pages.map(({ messages }) => messages.length), [10, 30, 30]);
  assert.deepEqual(pages.flatMap(({ messages }) => messages.map(({ text }) => text)), Array.from({ length: 70 }, (_, i) => `${i}`));
  const last = pages.at(-1).messages.at(-1).seq;
  assert.deepEqual((await view(`?pair=muse,naru&after=${last - 1}`)).body.messages.map(({ text }) => text), ["69"]);
  for (const query of ["?pair=x", "?pair=a,b,c", "?pair=muse,naru&after=-1", "?wait=99"]) assert.equal((await view(query)).status, 400, query);
  assert.equal((await call("GET", "/view/older?pair=muse,naru", { headers: { cookie } })).status, 400);
});

test("붙들고 있는 화면은 새 말, 읽음, 초인종에 바로 풀린다", async (t) => {
  const { naru, muse, view, call } = await startWithOwner(t);
  const bell = await muse.bell();
  const next = async (act) => {
    const { rev } = (await view()).body;
    const waiting = view(`?pair=muse,naru&wait=25&rev=${rev}`);
    assert.equal(await Promise.race([waiting, sleep(150)]), undefined);
    const began = Date.now();
    act();
    const { body } = await waiting;
    assert.ok(Date.now() - began < 1000);
    return body;
  };
  const museOf = ({ bots }) => bots.find(({ name }) => name === "muse");
  let ring;
  assert.equal(museOf(await next(() => { ring = call("GET", `${bell}?wait=25`); })).waiting, true);
  const id = new Promise((resolve) => { next(() => naru.send("muse", "왔다").then(({ body }) => resolve(body.id))); });
  await ring;
  await id;
  const { body } = await view("?pair=muse,naru");
  assert.deepEqual([museOf(body).waiting, museOf(body).unread, body.messages[0].text], [false, 1, "왔다"]);
  await sleep(50);
  let acked;
  await next(() => { acked = id.then((value) => muse.ack(value)); });
  await acked;
  assert.deepEqual((await view("?pair=muse,naru")).body.unread, []);
  assert.equal((await view("?wait=25&rev=old")).status, 200, "모르는 rev에는 바로 답한다");
});

test("봇 상태: 마지막으로 온 때와 초인종", async (t) => {
  const { muse, view, call, clock } = await startWithOwner(t);
  const status = async () => (await view()).body.bots.find(({ name }) => name === "muse");
  assert.deepEqual(await status(), { name: "muse", seenAt: null, bellAt: null, waiting: false, unread: 0 });
  const bell = await muse.bell();
  assert.ok(Math.abs((await status()).seenAt - Date.now()) < 2000);
  assert.equal((await status()).bellAt, null);
  await call("GET", `${bell}?wait=1`);
  assert.equal((await status()).waiting, true, "다시 누르러 오는 짧은 사이는 기다리는 것으로 본다");
  clock.offset += 11_000;
  assert.equal((await status()).waiting, false);
  assert.ok((await status()).bellAt);
  const aborter = new AbortController();
  const cut = call("GET", `${bell}?wait=25`, { signal: aborter.signal }).catch(() => {});
  await sleep(100);
  assert.equal((await status()).waiting, true);
  aborter.abort();
  await cut;
  await sleep(100);
  assert.equal((await status()).waiting, false, "끊기면 기다리지 않는 것이다");
});

test("첫 버전의 자료에서 그대로 올라가고, 마지막 접속은 재시작해도 남는다", async (t) => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "mailbox-test-"));
  t.after(() => rmSync(dataDir, { recursive: true }));
  const db = new DatabaseSync(path.join(dataDir, "mailbox.sqlite3"));
  db.exec(`CREATE TABLE messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, sender TEXT NOT NULL,
      recipient TEXT NOT NULL, text TEXT NOT NULL, reply_to TEXT, client_id TEXT, created_at INTEGER NOT NULL, read_at INTEGER,
      UNIQUE (sender, client_id)) STRICT;
    INSERT INTO messages (id, sender, recipient, text, created_at) VALUES ('old', 'muse', 'naru', '옛 말', ${Date.now()});`);
  db.close();
  const first = await startWithOwner(t, { dataDir });
  assert.equal((await first.view("?pair=muse,naru")).body.messages[0].text, "옛 말");
  const before = (await first.view()).body.bots[0].seenAt;
  assert.equal(before, null);
  assert.equal((await first.naru.read()).body.messages[0].id, "old");
  await first.app.close();
  const second = await startAtHome(t, { dataDir });
  assert.ok((await second.call("GET", "/view", { headers: { cookie: first.cookie } })).body.bots[0].seenAt > 0, "로그인도 남는다");
});
