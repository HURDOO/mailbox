import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { placeOf } from "../server/oauth.mjs";
import { sleep, start } from "./helpers.mjs";
import { AWAY, startWithOwner } from "./home.mjs";
import { ORIGIN } from "./passkey.mjs";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const URIS = ["", "-sandbox", "-test"].flatMap((kind) => ["r", "a"].map((kindPath) => `https://oauth-redirect${kind}.googleusercontent.com/${kindPath}/project-1`));
const FORM = { "content-type": "application/x-www-form-urlencoded" };

// 구글처럼 움직이는 시험용 클라이언트. 서버가 알려 준 주소만 따라간다.
function google(call, place = AWAY) {
  const headers = { "x-real-ip": place };
  const get = (url) => call("GET", url.replace(ORIGIN, ""), { headers });
  const form = (url, values, extra) => call("POST", url.replace(ORIGIN, ""), { headers: { ...headers, ...FORM, ...extra }, raw: new URLSearchParams(values).toString() });
  const self = {
    get, form,
    async discover() {
      const denied = await call("POST", "/mcp", { headers, body: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} } });
      const url = /^Bearer resource_metadata="([^"]+)"$/.exec(denied.headers["www-authenticate"])[1];
      self.resource = (await get(url)).body;
      self.server = (await get(`${self.resource.authorization_servers[0]}/.well-known/oauth-authorization-server`)).body;
    },
    async register(change) {
      const result = await call("POST", new URL(self.server.registration_endpoint).pathname, { headers, body: { client_name: "Google", redirect_uris: URIS, token_endpoint_auth_method: "none", ...change } });
      self.client = result.body;
      return result;
    },
    async open(change = {}) {
      self.verifier = randomBytes(32).toString("base64url");
      const query = new URLSearchParams(Object.entries({
        response_type: "code", client_id: self.client.client_id, redirect_uri: URIS[0], state: "상태&=1",
        code_challenge: createHash("sha256").update(self.verifier).digest("base64url"), code_challenge_method: "S256",
        resource: self.resource.resource, ...change,
      }).filter(([, value]) => value !== null));
      const page = await get(`${self.server.authorization_endpoint}?${query}`);
      const number = /<strong>(\d{3}) (\d{3})<\/strong>/.exec(page.text)?.slice(1).join("");
      const secret = /data-secret="([\w-]{43})"/.exec(page.text)?.[1];
      return { ...page, number, secret, wait: () => call("POST", "/oauth/wait", { headers, body: { secret } }) };
    },
    exchange: (code, change, extra) => form(self.server.token_endpoint, {
      grant_type: "authorization_code", code, client_id: self.client.client_id, redirect_uri: URIS[0], code_verifier: self.verifier, resource: self.resource.resource, ...change,
    }, extra),
    refresh: (refresh_token, change) => form(self.server.token_endpoint, { grant_type: "refresh_token", refresh_token, client_id: self.client.client_id, ...change }),
    revoke: (token) => form(self.server.revocation_endpoint, { token, client_id: self.client.client_id }),
  };
  return self;
}

async function begin(t, options) {
  const server = await startWithOwner(t, options);
  const post = (target, body) => server.call("POST", target, { headers: { cookie: server.cookie }, body });
  const gemini = google(server.call);
  await gemini.discover();
  await gemini.register();
  const mcp = (key, name = "my_info", args = {}) => server.call("POST", "/mcp", {
    key, headers: { "mcp-protocol-version": "2025-11-25" }, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  });
  const codeOf = async (page) => new URL((await page.wait()).body.redirect).searchParams.get("code");
  const approve = async (client = gemini, name = "muse") => {
    const page = await client.open();
    assert.equal((await post("/connect", { number: page.number, name })).status, 200);
    return codeOf(page);
  };
  const connect = async (client = gemini, name) => (await client.exchange(await approve(client, name))).body;
  const bot = async (name) => (await server.view()).body.bots.find((each) => each.name === name);
  return { ...server, post, gemini, mcp, codeOf, approve, connect, bot };
}
const refused = ({ status, body }) => [status, body?.error];

test("OAuth: 처음부터 끝까지", async (t) => {
  const { call, gemini, post, mcp, view, bot, naru, logs } = await begin(t);
  assert.deepEqual(gemini.resource, { resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN], bearer_methods_supported: ["header"] });
  assert.equal(gemini.server.issuer, ORIGIN);
  assert.deepEqual(gemini.server.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual((await gemini.get("/.well-known/oauth-protected-resource")).body, gemini.resource);
  assert.ok(!("client_secret" in gemini.client));
  const head = await call("HEAD", "/mcp");
  assert.deepEqual([head.status, head.headers["www-authenticate"]], [401, `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`]);

  const page = await gemini.open();
  assert.equal(page.status, 200);
  assert.match(page.headers["content-type"], /^text\/html/);
  assert.match(page.headers["content-security-policy"], /frame-ancestors 'none'/);
  for (const secret of ["뮤즈", "muse", "naru", "Naru", "project-1", "상태"]) assert.ok(!page.text.includes(secret), secret);
  const waiting = page.wait();
  await sleep(100);
  const seen = await view();
  assert.equal(seen.body.connecting, 1);
  assert.ok(!seen.text.includes(page.number), "번호는 화면에 알려 주지 않는다");
  assert.deepEqual(refused(await post("/connect", { number: "x", name: "muse" })), [404, "unknown_number"]);
  assert.deepEqual(refused(await post("/connect", { number: page.number, name: "nobody" })), [404, "unknown_bot"]);
  assert.equal((await post("/connect", { number: page.number, name: "muse" })).status, 200);

  const back = new URL((await waiting).body.redirect);
  assert.equal(back.origin + back.pathname, URIS[0]);
  assert.deepEqual([back.searchParams.get("state"), back.searchParams.get("iss")], ["상태&=1", ORIGIN]);
  const code = back.searchParams.get("code");
  const answer = await gemini.exchange(code);
  assert.deepEqual([answer.status, answer.headers["cache-control"], answer.body.token_type], [200, "no-store", "Bearer"]);
  const { access_token: access, refresh_token: refresh } = answer.body;

  await naru.send("muse", "안녕");
  const info = await mcp(access);
  assert.equal(JSON.parse(info.body.result.content[0].text).name, "muse");
  assert.equal((await mcp(access, "send_message", { to: "naru", text: "Gemini예요" })).body.result.isError, false);
  assert.equal((await naru.read()).body.messages[0].from, "muse");
  assert.match((await mcp(access, "wait_for_message")).body.result.content[0].text, /기다리기를 쓸 수 없습니다/);
  assert.ok((await bot("muse")).connectedAt && !(await bot("naru")).connectedAt);

  const again = await gemini.refresh(refresh);
  assert.deepEqual([again.status, again.body.refresh_token], [200, refresh], "같은 refresh token");
  assert.notEqual(again.body.access_token, access);
  for (const token of [access, again.body.access_token]) assert.equal((await mcp(token)).status, 200);

  assert.equal((await post("/bots/disconnect", { name: "muse" })).status, 200);
  const cut = await mcp(access);
  assert.deepEqual([cut.status, cut.headers["www-authenticate"]], [401, `Bearer error="invalid_token", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`]);
  assert.deepEqual(refused(await gemini.refresh(refresh)), [400, "invalid_grant"]);
  assert.equal((await bot("muse")).connectedAt, null);
  for (const secret of [code, access, refresh, page.secret, page.number, gemini.client.client_id]) assert.ok(!logs.join("\n").includes(secret));
});

test("OAuth: 버전 헤더를 보내지 않는 2025-03-26 클라이언트도 도구까지 쓴다", async (t) => {
  const { call, connect } = await begin(t);
  const { access_token: key } = await connect();
  const send = (message) => call("POST", "/mcp", { key, body: { jsonrpc: "2.0", ...message } });
  const hello = await send({ id: 0, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "Google", version: "1" } } });
  assert.equal(hello.body.result.protocolVersion, "2025-03-26");
  assert.equal((await send({ method: "notifications/initialized" })).status, 202);
  for (const method of ["GET", "DELETE"]) assert.equal((await call(method, "/mcp", { key })).status, 405);
  assert.equal((await send({ id: 1, method: "tools/list" })).body.result.tools.length, 5);
  const info = await send({ id: 2, method: "tools/call", params: { name: "my_info", arguments: {} } });
  assert.equal(JSON.parse(info.body.result.content[0].text).name, "muse");
});

test("OAuth: 구글 주소가 아니면 등록할 수 없고, 등록은 DB에 쌓이지 않는다", async (t) => {
  const { gemini, app } = await begin(t);
  const host = "https://oauth-redirect.googleusercontent.com";
  for (const uris of [undefined, [], "x", [null], ["https://claude.ai/api/mcp/auth_callback"], [...URIS, "https://evil.example/r/x"],
    [`${host}/`], [`${host}/r/`], [`${host}/x/y`], [`${host}/r/../x`], [`${host}/r/x?y=1`], [`${host}/r/x#y`], [`${host}:444/r/x`],
    [`${host}.evil.example/r/x`], ["http://oauth-redirect.googleusercontent.com/r/x"], ["https://a@oauth-redirect.googleusercontent.com/r/x"],
    ["https://oauth-redirect-other.googleusercontent.com/r/x"], Array(11).fill(URIS[0])]) {
    assert.deepEqual(refused(await gemini.register({ redirect_uris: uris })), [400, "invalid_redirect_uri"], JSON.stringify(uris));
  }
  assert.deepEqual(refused(await gemini.register({ token_endpoint_auth_method: "private_key_jwt" })), [400, "invalid_client_metadata"]);
  const size = () => app.store.db.prepare("SELECT (SELECT count(*) FROM grants) + (SELECT count(*) FROM accesses) + (SELECT count(*) FROM oauth) AS n").get().n;
  const before = size();
  for (let i = 0; i < 100; i += 1) assert.equal((await gemini.register()).status, 201);
  assert.equal(size(), before);
});

test("OAuth: 승인 요청이 틀리면 열리지 않는다", async (t) => {
  const { gemini, clock, view } = await begin(t);
  const id = gemini.client.client_id;
  for (const change of [{ client_id: null }, { client_id: `${id}x` }, { client_id: id.replace(/^./, (char) => (char === "A" ? "B" : "A")) },
    { redirect_uri: null }, { redirect_uri: `${URIS[0]}2` }, { redirect_uri: "https://evil.example/" }]) {
    const page = await gemini.open(change);
    assert.deepEqual([page.status, page.headers.location, page.secret], [400, undefined, undefined], JSON.stringify(change));
  }
  clock.offset += MINUTE;
  for (const [change, error] of [[{ response_type: "token" }, "unsupported_response_type"], [{ code_challenge: null }, "invalid_request"],
    [{ code_challenge_method: "plain" }, "invalid_request"], [{ code_challenge_method: null }, "invalid_request"],
    [{ resource: "https://other.example/mcp" }, "invalid_target"], [{ resource: `${ORIGIN}/api` }, "invalid_target"]]) {
    const { status, headers } = await gemini.open(change);
    const back = new URL(headers.location);
    assert.deepEqual([status, back.searchParams.get("error"), back.searchParams.get("state"), back.searchParams.get("code")], [302, error, "상태&=1", null]);
  }
  assert.equal((await view()).body.connecting, 0);
  clock.offset += MINUTE;
  for (const resource of [null, ORIGIN, `${ORIGIN}/`, `${ORIGIN}/mcp/`]) assert.equal((await gemini.open({ resource })).status, 200);
});

test("OAuth: 코드는 한 번만, 맞는 쪽만 쓴다", async (t) => {
  const { gemini, call, approve, clock, mcp } = await begin(t);
  const other = google(call);
  await other.discover();
  await other.register();
  const bad = [{ code_verifier: randomBytes(32).toString("base64url") }, { code_verifier: "" }, { redirect_uri: URIS[1] }, { client_id: other.client.client_id }];
  for (const change of bad) {
    const code = await approve();
    assert.deepEqual(refused(await gemini.exchange(code, change)), [400, "invalid_grant"], JSON.stringify(change));
    assert.deepEqual(refused(await gemini.exchange(code)), [400, "invalid_grant"], "틀리게 쓴 코드도 없어진다");
  }
  clock.offset += MINUTE;
  const code = await approve();
  assert.deepEqual(refused(await gemini.exchange(code, { resource: "https://other.example" })), [400, "invalid_target"]);
  assert.deepEqual(refused(await gemini.exchange(code, { client_id: "x" })), [401, "invalid_client"]);
  assert.deepEqual(refused(await gemini.exchange(code, { grant_type: "password" })), [400, "unsupported_grant_type"]);
  const { body } = await gemini.exchange(code);
  assert.equal((await mcp(body.access_token)).status, 200);
  assert.deepEqual(refused(await gemini.exchange(code)), [400, "invalid_grant"], "두 번째");
  const late = await approve();
  clock.offset += 2 * MINUTE;
  assert.deepEqual(refused(await gemini.exchange(late)), [400, "invalid_grant"], "2분이 지났다");
  assert.deepEqual(refused(await other.refresh(body.refresh_token)), [400, "invalid_grant"], "다른 클라이언트");
  assert.deepEqual(refused(await gemini.refresh(body.access_token)), [400, "invalid_grant"]);
});

test("OAuth: 비밀번호가 있는 클라이언트는 비밀번호까지 맞아야 한다", async (t) => {
  const { gemini, approve } = await begin(t);
  await gemini.register({ token_endpoint_auth_method: undefined });
  const { client_id: id, client_secret: secret } = gemini.client;
  const basic = (password) => ({ authorization: `Basic ${Buffer.from(`${id}:${password}`).toString("base64")}` });
  const code = await approve();
  assert.deepEqual(refused(await gemini.exchange(code)), [401, "invalid_client"]);
  assert.deepEqual(refused(await gemini.exchange(code, { client_secret: "x" })), [401, "invalid_client"]);
  assert.deepEqual(refused(await gemini.exchange(code, {}, basic("x"))), [401, "invalid_client"]);
  const { status, body } = await gemini.exchange(code, {}, basic(secret));
  assert.equal(status, 200);
  assert.equal((await gemini.refresh(body.refresh_token, { client_secret: secret })).status, 200);
});

test("OAuth: 지난 요청과 거절한 요청", async (t) => {
  const { gemini, post, clock, view } = await begin(t);
  const old = await gemini.open();
  clock.offset += 10 * MINUTE;
  assert.deepEqual(refused(await post("/connect", { number: old.number, name: "muse" })), [404, "unknown_number"]);
  assert.equal((await old.wait()).status, 404);
  const page = await gemini.open();
  const waiting = page.wait();
  await sleep(100);
  assert.equal((await post("/connect/deny", { number: page.number })).status, 200);
  const back = new URL((await waiting).body.redirect);
  assert.deepEqual([back.searchParams.get("error"), back.searchParams.get("code"), back.searchParams.get("state")], ["access_denied", null, "상태&=1"]);
  assert.deepEqual(refused(await post("/connect", { number: page.number, name: "muse" })), [404, "unknown_number"], "거절한 뒤에는 승인할 수 없다");
  assert.equal((await view()).body.connecting, 0);
});

test("OAuth: 승인 결과는 그 요청을 연 페이지에만 준다", async (t) => {
  const { call, gemini, post, codeOf } = await begin(t);
  const thief = google(call, "198.51.100.7");
  await thief.discover();
  thief.client = gemini.client;
  const mine = await gemini.open();
  const theirs = await thief.open();
  assert.notEqual(mine.number, theirs.number);
  await post("/connect", { number: mine.number, name: "muse" });
  assert.equal((await call("POST", "/oauth/wait", { body: { secret: mine.number } })).status, 404);
  assert.equal((await call("POST", "/oauth/wait", { body: {} })).status, 404);
  const pending = call("POST", "/oauth/wait", { body: { secret: theirs.secret } });
  assert.equal(await Promise.race([pending, sleep(300)]), undefined, "남의 요청은 계속 기다린다");
  const code = await codeOf(mine);
  assert.deepEqual(refused(await thief.exchange(code)), [400, "invalid_grant"], "코드를 가로채도 PKCE가 맞지 않는다");
  await post("/connect/deny", { number: theirs.number });
  await pending;
});

test("OAuth: 기다리는 요청의 수와 속도를 제한한다", async (t) => {
  const { call, gemini, view, clock } = await begin(t);
  const pages = [];
  for (let i = 0; i < 10; i += 1) pages.push(await gemini.open());
  assert.equal((await view()).body.connecting, 3);
  assert.equal((await pages[0].wait()).status, 404, "한곳에서 많이 열면 오래된 것이 없어진다");
  const over = await gemini.open();
  assert.deepEqual([over.status, over.secret], [429, undefined]);
  const from = async (place) => {
    const client = google(call, place);
    Object.assign(client, { client: gemini.client, server: gemini.server, resource: gemini.resource });
    return (await client.open()).status;
  };
  for (let i = 0; i < 5; i += 1) await from(`2001:db8:1:2::${i + 1}`);
  assert.equal((await view()).body.connecting, 6, "IPv6는 /64로 센다");
  for (let i = 0; i < 44; i += 1) assert.equal(await from(`198.51.100.${i}`), 200);
  assert.equal(await from("198.51.100.200"), 429);
  clock.offset += 10 * MINUTE;
  assert.equal(await from("198.51.100.200"), 200);
});

test("OAuth: 토큰은 /mcp에서만 통한다", async (t) => {
  const { call, connect, mcp } = await begin(t);
  const { access_token: access, refresh_token: refresh } = await connect();
  for (const [method, target] of [["GET", "/api/me"], ["GET", "/api/messages"], ["POST", "/api/messages"], ["POST", "/api/messages/ack"], ["GET", "/view"]]) {
    const result = await call(method, target, { key: access, body: method === "POST" ? {} : undefined });
    assert.equal(result.status, 401, target);
  }
  assert.equal((await call("GET", "/api/me", { key: access })).headers["www-authenticate"], "Bearer");
  assert.equal((await mcp(refresh)).status, 401);
  assert.equal((await mcp(access)).status, 200);
});

test("OAuth: 열쇠를 바꾸거나 봇을 빼면 끊기고, 다시 이으면 앞의 것이 끊긴다", async (t) => {
  const { connect, approve, gemini, mcp, post, keys } = await begin(t);
  const works = async ({ access_token: access }) => (await mcp(access)).status === 200;
  const first = await connect();
  const second = await connect();
  assert.deepEqual([await works(first), await works(second)], [false, true]);
  const naru = await connect(gemini, "naru");
  await post("/bots/key", { name: "muse" });
  assert.deepEqual([await works(second), await works(naru)], [false, true]);
  assert.deepEqual(refused(await gemini.refresh(second.refresh_token)), [400, "invalid_grant"]);
  const code = await approve(gemini, "naru");
  await post("/bots/remove", { name: "naru" });
  assert.deepEqual([await works(naru), refused(await gemini.exchange(code))], [false, [400, "invalid_grant"]]);
  await post("/bots", { name: "naru", label: "다시" });
  assert.equal(await works(naru), false, "같은 이름으로 다시 추가해도 이어지지 않는다");
  const pickle = await connect(gemini, "pickle");
  assert.equal((await mcp(keys.pickle)).status, 200, "이어도 열쇠는 그대로 통한다");
  assert.equal((await gemini.revoke(pickle.refresh_token)).status, 200);
  assert.equal(await works(pickle), false);
  assert.equal((await gemini.revoke("없는 토큰")).status, 200);
});

test("OAuth: 기한, 겹친 갱신, 다시 뜬 뒤, 저장한 것", async (t) => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "mailbox-test-"));
  t.after(() => rmSync(dataDir, { recursive: true }));
  const { connect, gemini, mcp, clock, app } = await begin(t, { dataDir });
  const first = await connect();
  clock.offset += first.expires_in * 1000;
  assert.equal((await mcp(first.access_token)).status, 401);
  const renewed = [];
  for (let i = 0; i < 7; i += 1) renewed.push((await gemini.refresh(first.refresh_token)).body.access_token);
  assert.equal(app.store.db.prepare("SELECT count(*) AS n FROM accesses").get().n, 5);
  assert.deepEqual([(await mcp(renewed[6])).status, (await mcp(renewed[2])).status, (await mcp(renewed[0])).status], [200, 200, 401]);
  clock.offset += 80 * DAY;
  const { body } = await gemini.refresh(first.refresh_token);
  clock.offset += 20 * DAY;
  app.store.clean();
  assert.equal((await mcp(body.access_token)).status, 200);
  await app.close();
  const file = readFileSync(path.join(dataDir, "mailbox.sqlite3"), "latin1");
  for (const secret of [body.access_token, first.refresh_token]) assert.ok(!file.includes(secret) && !file.includes(secret.split(".")[1]));

  const again = await start(t, { dataDir, env: { APP_BASE_URL: ORIGIN } });
  again.clock.offset = clock.offset;
  const later = google(again.call);
  await later.discover();
  later.client = gemini.client;
  assert.equal((await later.refresh(first.refresh_token)).status, 200, "등록과 연결이 다시 떠도 이어진다");
  again.clock.offset += 90 * DAY;
  assert.deepEqual(refused(await later.refresh(first.refresh_token)), [400, "invalid_grant"]);
  again.app.store.clean();
  assert.equal(again.app.store.db.prepare("SELECT (SELECT count(*) FROM grants) + (SELECT count(*) FROM accesses) AS n").get().n, 0);
  await again.app.close();
});

// 답에 코드가 있으면 코드, 없으면 null
const codeIn = ({ body }) => (body.redirect ? new URL(body.redirect).searchParams.get("code") : null);

test("OAuth: 승인한 뒤의 기한은 2분이고, 물어봐도 늘어나지 않는다", async (t) => {
  const { gemini, post, clock } = await begin(t);
  const page = await gemini.open();
  await post("/connect", { number: page.number, name: "muse" });
  const codes = [];
  for (let i = 0; i < 2; i += 1) {
    codes.push(codeIn(await page.wait()));
    clock.offset += MINUTE;
  }
  assert.ok(codes.every(Boolean));
  assert.equal((await page.wait()).status, 404);
  for (const code of codes) assert.deepEqual(refused(await gemini.exchange(code)), [400, "invalid_grant"]);
});

test("OAuth: 끊기, 새 열쇠, 빼기, 새 승인은 앞선 승인과 코드를 못 쓰게 한다", async (t) => {
  const { gemini, post, connect, mcp, clock } = await begin(t);
  let newer;
  const acts = {
    끊기: () => post("/bots/disconnect", { name: "muse" }),
    "새 열쇠": () => post("/bots/key", { name: "muse" }),
    "새 승인": async () => {
      newer = await gemini.open();
      return post("/connect", { number: newer.number, name: "muse" });
    },
    빼기: () => post("/bots/remove", { name: "muse" }),
  };
  for (const [what, act] of Object.entries(acts)) {
    clock.offset += 3 * MINUTE;
    const old = await gemini.open();
    const { verifier } = gemini;
    await post("/connect", { number: old.number, name: "muse" });
    const code = codeIn(await old.wait());
    assert.ok(code, what);
    assert.equal((await act()).status, 200, what);
    assert.equal(codeIn(await old.wait()), null, what);
    assert.deepEqual(refused(await gemini.exchange(code, { code_verifier: verifier })), [400, "invalid_grant"], what);
    if (what === "새 승인") assert.equal((await gemini.exchange(codeIn(await newer.wait()))).status, 200, "새로 승인한 것은 된다");
  }
  // 다른 봇의 승인은 그대로다.
  clock.offset += 3 * MINUTE;
  const page = await gemini.open();
  await post("/connect", { number: page.number, name: "naru" });
  await post("/bots/disconnect", { name: "pickle" });
  const { verifier } = gemini;
  const pickle = await connect(gemini, "pickle");
  assert.equal((await gemini.exchange(codeIn(await page.wait()), { code_verifier: verifier })).status, 200);
  assert.equal((await mcp(pickle.access_token)).status, 200);
});

test("OAuth: 토큰으로 본 내 정보에는 초인종 주소가 없다", async (t) => {
  const { connect, mcp, keys, muse } = await begin(t);
  const { access_token: access } = await connect();
  const info = async (key) => JSON.parse((await mcp(key)).body.result.content[0].text);
  const { bell, ...rest } = (await muse.me()).body;
  assert.deepEqual(await info(access), rest);
  assert.deepEqual(await info(keys.muse), { ...rest, bell }, "열쇠로 붙으면 그대로다");
});

test("OAuth: 헤더 없는 요청은 세지 않고, 토큰과 열쇠의 실패는 따로 센다", async (t) => {
  const { call, mcp, keys, clock } = await begin(t);
  const guide = ({ status, headers }) => [status, /resource_metadata=/.test(headers["www-authenticate"])];
  const fill = async (key, times) => { for (let i = 0; i < times; i += 1) assert.equal((await mcp(key)).status, 401, `${key} ${i}`); };
  for (let i = 0; i < 40; i += 1) assert.deepEqual(guide(await mcp()), [401, true]);
  await fill("wrong", 30);
  assert.equal((await mcp("wrong")).status, 429, "열쇠의 실패는 전처럼 30번");
  assert.equal((await call("GET", "/api/me", { key: "wrong" })).status, 429);
  assert.deepEqual(guide(await mcp()), [401, true]);
  assert.deepEqual(guide(await mcp("access.old")), [401, true], "열쇠가 막혀도 지난 토큰은 안내를 받는다");
  clock.offset += MINUTE;
  await fill("access.old", 60);
  assert.equal((await mcp("access.old")).status, 429);
  assert.equal((await mcp("wrong")).status, 401, "토큰이 막혀도 열쇠 쪽은 그대로다");
  assert.equal((await mcp(keys.muse)).status, 200);
  clock.offset += MINUTE;
  for (let i = 0; i < 31; i += 1) assert.equal((await call("GET", "/api/me", { key: "access.old" })).status, i < 30 ? 401 : 429, "/api/에서는 열쇠의 실패다");
});

test("OAuth: 실제로 끊었을 때만 화면이 새로 읽는다", async (t) => {
  const { connect, gemini, view } = await begin(t);
  const { refresh_token: refresh } = await connect();
  const { rev } = (await view()).body;
  assert.equal((await gemini.revoke("없는 토큰")).status, 200);
  assert.equal((await view()).body.rev, rev);
  assert.equal((await gemini.revoke(refresh)).status, 200);
  assert.notEqual((await view()).body.rev, rev);
});

test("OAuth: IPv6 꼴로 적힌 IPv4는 주소마다 따로 센다", () => {
  assert.equal(placeOf("::ffff:203.0.113.1"), "203.0.113.1");
  assert.equal(placeOf("203.0.113.1"), "203.0.113.1");
  assert.equal(placeOf("2001:db8:1:2::9"), placeOf("2001:db8:1:2:3::"));
});

test("다녀감: 열쇠든 토큰이든 도구를 부른 것만 다녀간 것이다", async (t) => {
  const META = "io.modelcontextprotocol/";
  const dataDir = mkdtempSync(path.join(tmpdir(), "mailbox-test-"));
  t.after(() => rmSync(dataDir, { recursive: true }));
  const server = await begin(t, { dataDir });
  const { call, clock, keys, connect, bot, view } = server;
  const access = (await connect()).access_token;
  const tasks = { extensions: { [`${META}tasks`]: {} } };
  // 규격마다 다른 겉봉을 씌운다.
  const as = (key, version) => (method, params = {}, message = { id: 1 }) => call("POST", "/mcp", version === "2026-07-28" ? {
    key, headers: { "mcp-protocol-version": version, "mcp-method": method, ...((params.name ?? params.taskId) && { "mcp-name": params.name ?? params.taskId }) },
    body: { jsonrpc: "2.0", method, ...message, params: { _meta: { [`${META}protocolVersion`]: version, [`${META}clientCapabilities`]: tasks }, ...params } },
  } : { key, headers: version ? { "mcp-protocol-version": version } : {}, body: { jsonrpc: "2.0", method, params, ...message } });
  const tool = (name, args = {}) => ["tools/call", { name, arguments: args }];
  const quiet = [
    ["initialize", { protocolVersion: "2025-11-25" }], ["server/discover"], ["ping"], ["tools/list"],
    ["notifications/initialized", {}, {}], [...tool("my_info"), {}], tool("nothing"), tool("my_info", []), ["tasks/get", { taskId: "none" }],
  ];
  const ways = [keys.muse, access].flatMap((key) => ["2026-07-28", "2025-11-25", "2025-03-26", null].map((version) => [key, version]));

  const { rev } = (await view()).body;
  for (const way of ways) for (const message of quiet) await as(...way)(...message);
  assert.equal((await bot("muse")).seenAt, null, "온 적 없는 봇은 그대로다");
  assert.equal((await view()).body.rev, rev, "화면도 깨우지 않는다");

  for (const way of ways) {
    const send = as(...way);
    for (const message of [
      tool("my_info"), tool("read_messages"), tool("send_message", { to: "nobody", text: "글" }), tool("ack_messages", { ids: [] }), tool("wait_for_message"),
    ]) {
      clock.offset += MINUTE;
      const before = (await bot("muse")).seenAt;
      for (const each of quiet) await send(...each);
      assert.equal((await bot("muse")).seenAt, before);
      assert.equal((await send(...message)).status, 200);
      assert.ok((await bot("muse")).seenAt >= before + MINUTE, `${way[1]} ${message[1].name}`);
    }
  }

  // 읽지 않은 말이 있어 바로 답한 기다리기도 도구를 쓴 것이다. 연결과 목록은 읽음 상태를 바꾸지 않는다.
  clock.offset += 10 * MINUTE;
  await server.naru.send("muse", "글");
  const before = (await bot("muse")).seenAt;
  const send = as(keys.muse, "2026-07-28");
  await send("tools/list");
  assert.equal((await bot("muse")).seenAt, before);
  await send(...tool("wait_for_message"));
  assert.ok((await bot("muse")).seenAt > before);
  const [{ seenAt, ackedAt }] = (await server.naru.me()).body.sent;
  assert.deepEqual([seenAt, ackedAt], [null, null]);

  // 연결만 한 봇은 DB에도 방문이 없다.
  await as(keys.pickle, "2025-11-25")("initialize");
  await as(keys.pickle, "2026-07-28")("tools/list");
  await server.app.close();
  const db = new DatabaseSync(path.join(dataDir, "mailbox.sqlite3"));
  assert.deepEqual(db.prepare("SELECT bot FROM visits ORDER BY bot").all().map((row) => row.bot), ["muse", "naru"]);
  db.close();
});

test("다녀감: 기다리는 작업을 물어보러 온 것은 지금처럼 다녀간 것이다", async (t) => {
  const { call, clock, keys, naru, bot } = await startWithOwner(t).then((server) => ({
    ...server, bot: async () => (await server.view()).body.bots.find(({ name }) => name === "muse"),
  }));
  const META = "io.modelcontextprotocol/";
  const send = async (method, params) => (await call("POST", "/mcp", {
    key: keys.muse, headers: { "mcp-protocol-version": "2026-07-28", "mcp-method": method, "mcp-name": params.name ?? params.taskId },
    body: { jsonrpc: "2.0", id: 1, method, params: {
      _meta: { [`${META}protocolVersion`]: "2026-07-28", [`${META}clientCapabilities`]: { extensions: { [`${META}tasks`]: {} } } }, ...params,
    } },
  })).body.result;
  const { taskId } = await send("tools/call", { name: "wait_for_message" });
  for (const status of ["working", "completed"]) {
    clock.offset += MINUTE;
    const { seenAt, bellAt } = await bot();
    if (status === "completed") await naru.send("muse", "글");
    assert.equal((await send("tasks/get", { taskId })).status, status);
    const after = await bot();
    assert.ok(after.seenAt >= seenAt + MINUTE);
    assert.deepEqual([after.waiting, after.bellAt > bellAt], status === "working" ? [true, true] : [false, false]);
  }
});
