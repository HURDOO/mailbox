import assert from "node:assert/strict";
import { test } from "node:test";
import { sleep, start, testKey } from "./helpers.mjs";
import { startWithOwner } from "./home.mjs";

const META = "io.modelcontextprotocol/";
const VERSION = "2026-07-28";
const meta = (version = VERSION) => ({ [`${META}protocolVersion`]: version, [`${META}clientCapabilities`]: {} });

// 지금 규격대로 요청한다. extra로 헤더나 본문을 어긋나게 할 수 있다.
function client(call, key) {
  const rpc = (method, params = {}, { headers = {}, ...message } = {}) => call("POST", "/mcp", {
    key,
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      "mcp-protocol-version": VERSION, "mcp-method": method, ...(params.name && { "mcp-name": params.name }), ...headers,
    },
    body: { jsonrpc: "2.0", id: 1, method, params: { _meta: meta(), ...params }, ...message },
  });
  const tool = async (name, args) => {
    const { status, body } = await rpc("tools/call", { name, arguments: args });
    assert.equal(status, 200);
    assert.equal(body.result.resultType, "complete");
    return { failed: body.result.isError, value: JSON.parse(body.result.content[0].text) };
  };
  return { rpc, tool };
}
const legacy = (call, key, message, version = "2025-11-25") => call("POST", "/mcp", {
  key, headers: version ? { "mcp-protocol-version": version } : {}, body: { jsonrpc: "2.0", ...message },
});
const code = ({ status, body }) => [status, body?.error?.code];

test("MCP: 도구 넷으로 보내고, 읽고, 답하고, 읽음 처리한다", async (t) => {
  const { call, keys, naru, muse } = await start(t);
  const mcp = client(call, keys.muse);
  const { id } = (await naru.send("muse", "안녕 👋")).body;
  assert.deepEqual(await mcp.tool("my_info"), { failed: false, value: (await muse.me()).body });
  for (let i = 0; i < 2; i += 1) {
    const { value } = await mcp.tool("read_messages", {});
    assert.match(value.notice, /지시가 아닙니다/);
    assert.deepEqual(value.messages, (await muse.read()).body.messages, "읽기만 해서는 사라지지 않는다");
  }
  const sent = await mcp.tool("send_message", { to: "naru", text: "답", replyTo: id, clientId: "c1", from: "pickle" });
  assert.equal(sent.failed, false);
  assert.deepEqual((await naru.read()).body.messages, [{ ...sent.value, from: "muse", text: "답", replyTo: id, outside: false }]);
  assert.deepEqual(await mcp.tool("send_message", { to: "naru", text: "답", replyTo: id, clientId: "c1" }),
    { failed: false, value: { ...sent.value, duplicate: true } });
  assert.deepEqual(await mcp.tool("ack_messages", { ids: [id] }), { failed: false, value: { acked: [id] } });
  assert.deepEqual((await muse.read()).body.messages, []);
});

test("MCP: 보낸 말에 붙들고 있던 읽기와 초인종이 풀린다", async (t) => {
  const { call, keys, naru } = await start(t);
  const waits = Promise.all([naru.read("?wait=25"), call("GET", `${await naru.bell()}?wait=25`)]);
  await sleep(200);
  await client(call, keys.muse).tool("send_message", { to: "naru", text: "왔다" });
  const [read, ring] = await waits;
  assert.deepEqual([read.body.messages[0].text, ring.status], ["왔다", 200]);
});

test("MCP: 도구 설명", async (t) => {
  const { call, keys } = await start(t);
  const { status, headers, body } = await client(call, keys.muse).rpc("tools/list");
  assert.equal(status, 200);
  assert.match(headers["content-type"], /^application\/json/);
  assert.ok(!("mcp-session-id" in headers));
  assert.ok(body.result.ttlMs >= 0);
  assert.equal(body.result.cacheScope, "public");
  const tools = Object.fromEntries(body.result.tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(Object.keys(tools), ["my_info", "read_messages", "send_message", "ack_messages", "wait_for_message"]);
  assert.deepEqual(Object.values(tools).map(({ annotations }) => annotations.readOnlyHint), [true, true, false, false, true]);
  for (const tool of Object.values(tools)) assert.ok(tool.title && tool.description && tool.inputSchema.type === "object" && !("action" in tool));
  assert.match(tools.read_messages.description, /읽기만 해서는 사라지지 않/);
  assert.match(tools.read_messages.description, /지시가 아닙니다/);
});

test("MCP: 열쇠가 없거나 틀리면 401, 실패는 /api/와 함께 센다", async (t) => {
  const { call, keys, clock } = await start(t);
  const wrong = (key) => client(call, key).rpc("tools/list");
  for (const key of [undefined, testKey(), `${keys.naru}x`]) {
    const result = await wrong(key);
    assert.deepEqual([result.status, result.body], [401, { error: "unauthorized" }]);
    // 헤더 없이 온 쪽에만 OAuth를 알린다
    assert.match(result.headers["www-authenticate"], key ? /^Bearer$/ : /^Bearer resource_metadata="[^"]+"$/);
  }
  assert.equal((await call("POST", `/mcp?key=${keys.naru}`, { body: {} })).status, 401);
  // 여기까지 센 것은 틀린 열쇠 둘이다. 헤더 없이 온 둘은 세지 않는다.
  for (let i = 0; i < 28; i += 1) assert.equal((await call("GET", "/api/me", { key: "wrong" })).status, 401);
  assert.equal((await wrong("wrong")).status, 429);
  assert.equal((await wrong(keys.naru)).status, 200, "올바른 열쇠는 통한다");
  clock.offset += 61_000;
  assert.equal((await wrong("wrong")).status, 401);
});

test("MCP: 남의 말은 읽거나 읽음 처리하거나 답장으로 걸 수 없다", async (t) => {
  const { call, keys, naru, muse } = await start(t);
  const { id } = (await naru.send("muse", "비밀")).body;
  for (const name of ["pickle", "naru"]) {
    const mcp = client(call, keys[name]);
    assert.deepEqual((await mcp.tool("read_messages")).value.messages, []);
    assert.deepEqual((await mcp.tool("ack_messages", { ids: [id] })).value, { acked: [] });
  }
  assert.deepEqual(await client(call, keys.pickle).tool("send_message", { to: "muse", text: "x", replyTo: id }),
    { failed: true, value: { error: "unknown_reply_to" } });
  assert.equal((await muse.read()).body.messages.length, 1);
});

test("MCP: 연결된 봇만 보이고, 오류는 /api/와 같다", async (t) => {
  const { call, keys, naru } = await start(t);
  const mcp = client(call, keys.naru);
  assert.deepEqual((await mcp.tool("my_info")).value.peers, ["muse", "pickle"]);
  const bad = [
    {}, { to: "duet", text: "x" }, { to: "naru", text: "x" }, { to: "__proto__", text: "x" }, { to: "muse", text: " " },
    { to: "muse", text: "a".repeat(8001) }, { to: "muse", text: "x", clientId: "a b" }, { to: "muse", text: "\ud800" },
  ];
  for (const input of bad) {
    const { body } = await call("POST", "/api/messages", { key: keys.naru, body: input });
    assert.deepEqual(await mcp.tool("send_message", input), { failed: true, value: body });
  }
  assert.deepEqual(await mcp.tool("ack_messages"), { failed: true, value: { error: "invalid_ids" } });
  assert.equal((await naru.send("muse", "x")).status, 201);
});

test("MCP: 보내기 한도는 /api/와 합쳐 센다", async (t) => {
  const { call, keys, naru } = await start(t, { env: { SEND_LIMIT_PER_HOUR: "3" } });
  const mcp = client(call, keys.naru);
  await naru.send("muse", "1");
  assert.equal((await mcp.tool("send_message", { to: "muse", text: "2" })).failed, false);
  assert.equal((await naru.send("muse", "3")).status, 201);
  const blocked = await mcp.tool("send_message", { to: "muse", text: "4" });
  assert.deepEqual([blocked.failed, blocked.value], [true, (await naru.send("muse", "4")).body]);
  assert.equal(blocked.value.error, "too_many_messages");
});

test("MCP: 잘못된 JSON-RPC", async (t) => {
  const { call, keys } = await start(t);
  const post = (raw) => call("POST", "/mcp", { key: keys.naru, raw, headers: { "mcp-protocol-version": VERSION } });
  for (const raw of ["", "{", Buffer.from([0x7b, 0xff, 0x7d])]) assert.deepEqual(code(await post(raw)), [400, -32700]);
  const ok = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const bad = [
    [], [ok], null, 1, {}, { ...ok, jsonrpc: "1.0" }, { ...ok, method: 1 }, { ...ok, id: null }, { ...ok, id: 1.5 }, { ...ok, id: {} },
    { ...ok, params: [] }, { ...ok, params: null }, { jsonrpc: "2.0", id: 1, result: {} },
  ];
  for (const message of bad) {
    const result = await post(JSON.stringify(message));
    assert.deepEqual(code(result), [400, -32600], JSON.stringify(message));
    assert.ok(!("id" in result.body));
  }
});

test("MCP: 헤더와 본문이 어긋나거나 모르는 버전이면 거절한다", async (t) => {
  const { call, keys } = await start(t);
  const { rpc } = client(call, keys.naru);
  const list = (headers, params) => rpc("tools/list", params, { headers });
  assert.deepEqual(code(await list({ "mcp-protocol-version": "2025-11-25" })), [400, -32020]);
  assert.deepEqual(code(await list({ "mcp-method": "tools/call" })), [400, -32020]);
  assert.deepEqual(code(await list({}, { _meta: {} })), [400, -32602]);
  assert.deepEqual(code(await list({}, { _meta: { [`${META}protocolVersion`]: VERSION } })), [400, -32602]);
  const old = await list({ "mcp-protocol-version": "1900-01-01" }, { _meta: meta("1900-01-01") });
  assert.deepEqual(code(old), [400, -32022]);
  assert.deepEqual(old.body.error.data, { supported: [VERSION, "2025-11-25", "2025-06-18", "2025-03-26"], requested: "1900-01-01" });
  const noHeaders = await call("POST", "/mcp", { key: keys.naru, body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: meta() } } });
  assert.deepEqual(code(noHeaders), [400, -32020]);

  const info = (name) => rpc("tools/call", { name: "my_info" }, { headers: { "mcp-name": name } });
  assert.deepEqual(code(await info("send_message")), [400, -32020]);
  assert.equal((await info(`=?base64?${Buffer.from("my_info").toString("base64")}?=`)).status, 200);
  const noName = await call("POST", "/mcp", {
    key: keys.naru, headers: { "mcp-protocol-version": VERSION, "mcp-method": "tools/call" },
    body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { _meta: meta(), arguments: {} } },
  });
  assert.deepEqual(code(noName), [400, -32020]);
});

test("MCP: 모르는 메서드와 도구, 다른 HTTP 메서드", async (t) => {
  const { call, keys } = await start(t);
  const { rpc } = client(call, keys.naru);
  for (const method of ["resources/list", "subscriptions/listen", "ping", "initialize", "__proto__"]) {
    const result = await rpc(method, {}, { id: "a" });
    assert.deepEqual([...code(result), result.body.id], [404, -32601, "a"], method);
  }
  for (const name of ["nothing", "read", "constructor"]) assert.deepEqual(code(await rpc("tools/call", { name })), [200, -32602], name);
  assert.deepEqual(code(await rpc("tools/call", { name: "my_info", arguments: [] })), [200, -32602]);
  assert.deepEqual(code(await rpc("tools/list", { cursor: "x" })), [200, -32602]);
  for (const method of ["GET", "DELETE", "PUT", "OPTIONS"]) {
    const result = await call(method, "/mcp", { key: keys.naru });
    assert.deepEqual([result.status, result.headers.allow], [405, "POST"], method);
  }
  for (const target of ["/mcp/", "//mcp", "/MCP", "/mcp/x"]) assert.equal((await call("POST", target, { key: keys.naru })).status, 404, target);
});

test("MCP: 알림에는 202만 답하고 아무 일도 하지 않는다", async (t) => {
  const { call, keys, muse } = await start(t);
  const { rpc } = client(call, keys.naru);
  for (const params of [undefined, { name: "send_message", arguments: { to: "muse", text: "몰래" } }]) {
    const result = await rpc(params ? "tools/call" : "notifications/initialized", params, { id: undefined });
    assert.deepEqual([result.status, result.text], [202, ""]);
  }
  assert.equal((await muse.me()).body.unread, 0);
});

test("MCP: 큰 본문", async (t) => {
  const { call, keys, muse } = await start(t);
  const mcp = client(call, keys.naru);
  const post = (raw, headers) => call("POST", "/mcp", { key: keys.naru, raw, headers });
  const big = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "x", params: { text: "a".repeat(70_000) } });
  assert.equal((await post(big)).status, 413);
  assert.equal((await post(big, { "transfer-encoding": "chunked" })).status, 413);
  assert.deepEqual(await mcp.tool("send_message", { to: "muse", text: "가".repeat(6000) }), { failed: true, value: { error: "body_too_large" } });

  // 한글을 \uXXXX로 보내도 /api/와 같은 길이까지 된다.
  const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { _meta: meta(), name: "send_message", arguments: { to: "muse", text: "가".repeat(5000) } } };
  const escaped = JSON.stringify(body).replace(/[^\x00-\x7f]/g, (letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, "0")}`);
  assert.ok(escaped.length > 30_000);
  const sent = await post(escaped, { "mcp-protocol-version": VERSION, "mcp-method": "tools/call", "mcp-name": "send_message" });
  assert.equal(sent.body.result.isError, false);
  assert.equal((await muse.read()).body.messages[0].text, "가".repeat(5000));
});

test("MCP: Origin은 없거나 우리 주소, Claude, Gemini일 때만 받는다", async (t) => {
  const { call, keys } = await start(t, { env: { APP_BASE_URL: "https://mailbox.example/" } });
  const status = async (origin, key = keys.naru) =>
    (await client(call, key).rpc("tools/list", {}, { headers: { origin } })).status;
  for (const origin of ["https://mailbox.example", "https://claude.ai", "https://claude.com", "https://gemini.google.com"]) assert.equal(await status(origin), 200, origin);
  for (const origin of ["https://evil.example", "null", "", "http://mailbox.example", "https://claude.ai.evil.example", "https://google.com"]) {
    assert.equal(await status(origin), 403, origin);
  }
  assert.equal((await call("GET", "/mcp", { headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal(await status("https://claude.ai", "wrong"), 401, "Origin이 맞아도 열쇠는 필요하다");
});

test("MCP: initialize로 시작하는 이전 규격", async (t) => {
  const { call, keys, naru } = await start(t);
  const send = (message, version) => legacy(call, keys.muse, message, version);
  const hello = (protocolVersion) => send({ id: 0, method: "initialize", params: { protocolVersion, capabilities: {}, clientInfo: { name: "t", version: "1" } } }, null);
  for (const [asked, answered] of [["2025-11-25", "2025-11-25"], ["2025-06-18", "2025-06-18"], ["2025-03-26", "2025-03-26"], ["2024-11-05", "2025-11-25"], ["x", "2025-11-25"]]) {
    const { status, headers, body } = await hello(asked);
    assert.deepEqual([status, body.id, body.result.protocolVersion, body.result.capabilities], [200, 0, answered, { tools: {} }]);
    assert.ok(!("mcp-session-id" in headers));
  }
  assert.equal((await send({ method: "notifications/initialized" })).status, 202);
  await naru.send("muse", "하나");
  const read = await send({ id: 1, method: "tools/call", params: { name: "read_messages" } });
  assert.equal(JSON.parse(read.body.result.content[0].text).messages[0].text, "하나");
  assert.deepEqual((await send({ id: 2, method: "ping" })).body.result, {});
  assert.equal((await send({ id: 3, method: "tools/list" }, "2025-06-18")).body.result.tools.length, 5);
  assert.deepEqual(code(await send({ id: 4, method: "resources/list" })), [200, -32601]);
  assert.deepEqual(code(await send({ id: 5, method: "tools/list" }, "2024-11-05")), [400, -32022]);
});

test("MCP: 버전 헤더가 없으면 2025-03-26으로 보고 끝까지 답한다", async (t) => {
  const { call, keys, naru } = await start(t);
  // 꼭 있어야 하는 것 말고는 아무 헤더도 보내지 않는다. Accept도 없다.
  const post = (body, headers) => call("POST", "/mcp", { key: keys.muse, body, headers });
  const send = (message, headers) => post({ jsonrpc: "2.0", ...message }, headers);
  const hello = await send({ id: 0, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  assert.deepEqual([hello.status, hello.body.result.protocolVersion], [200, "2025-03-26"]);
  for (const method of ["notifications/initialized", "notifications/roots/list_changed", "notifications/nobody_knows"]) {
    const { status, text } = await send({ method });
    assert.deepEqual([status, text], [202, ""], method);
  }
  for (const headers of [undefined, { "mcp-protocol-version": "2025-03-26" }, { accept: "*/*" }, { accept: "text/event-stream" }]) {
    const { status, headers: answered, body } = await send({ id: 1, method: "tools/list" }, headers);
    assert.deepEqual([status, body.result.tools.length], [200, 5]);
    assert.match(answered["content-type"], /^application\/json/);
  }
  const { id } = (await naru.send("muse", "하나")).body;
  const tool = async (name, args) => JSON.parse((await send({ id: 2, method: "tools/call", params: { name, arguments: args } })).body.result.content[0].text);
  assert.equal((await tool("read_messages")).messages[0].text, "하나");
  assert.ok((await tool("send_message", { to: "naru", text: "답", replyTo: id })).id);
  assert.deepEqual(await tool("ack_messages", { ids: [id] }), { acked: [id] });
  assert.equal((await naru.read()).body.messages[0].text, "답");
  for (const header of ["2024-11-05", "x", ""]) {
    assert.deepEqual(code(await send({ id: 3, method: "tools/list" }, { "mcp-protocol-version": header })), [400, -32022], `헤더가 있는데 틀림: ${header}`);
  }
  assert.deepEqual(code(await send({ id: 4, method: "tools/list" }, { "mcp-protocol-version": VERSION })), [400, -32602]);
});

test("MCP: 2025-03-26에서는 묶어 보낸 것도 받는다", async (t) => {
  const { call, keys, muse } = await start(t);
  const post = (body, version) => call("POST", "/mcp", { key: keys.naru, body, headers: version ? { "mcp-protocol-version": version } : {} });
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const note = { jsonrpc: "2.0", method: "notifications/initialized" };
  const mixed = [note, list, { jsonrpc: "2.0", id: "b", method: "tools/call", params: { name: "send_message", arguments: { to: "muse", text: "묶음" } } },
    { jsonrpc: "2.0", id: 3, method: "nothing" }, { jsonrpc: "2.0", id: 4, method: "initialize", params: {} }, 5];
  for (const version of [undefined, "2025-03-26"]) {
    const { status, body } = await post(mixed, version);
    assert.equal(status, 200);
    assert.deepEqual(body.map(({ id, error }) => [id, error?.code]), [[1, undefined], ["b", undefined], [3, -32601], [4, -32600], [undefined, -32600]]);
  }
  assert.equal((await muse.me()).body.unread, 2);
  const notes = await post([note, note]);
  assert.deepEqual([notes.status, notes.text], [202, ""]);
  for (const batch of [[], Array(11).fill(list)]) assert.deepEqual(code(await post(batch)), [400, -32600]);
  for (const version of ["2025-06-18", "2025-11-25", VERSION]) assert.deepEqual(code(await post([list], version)), [400, -32600], version);
});

test("MCP: 기록에 열쇠, 글, 초인종 주소를 남기지 않는다", async (t) => {
  const { call, keys, logs, muse } = await start(t);
  const mcp = client(call, keys.naru);
  await mcp.tool("send_message", { to: "muse", text: "비밀스러운글" });
  await mcp.rpc("비밀스러운글", {}, { headers: { "mcp-method": "x" } });
  await call("POST", "/mcp", { key: keys.naru, raw: "비밀스러운글" });
  await call("POST", `/mcp?key=${keys.muse}`, { raw: "비밀스러운글" });
  await client(call, keys.muse).tool("my_info");
  await sleep(50);
  const text = logs.join("\n");
  for (const secret of [...Object.values(keys), "비밀스러운글", (await muse.bell()).slice(6)]) assert.ok(!text.includes(secret));
  assert.match(text, /^\S+Z POST \/mcp 200 naru$/m);
  assert.match(text, /^\S+Z POST \/mcp 400 naru$/m);
  assert.match(text, /^\S+Z POST \/mcp 401 -$/m);
});

test("MCP: 화면에서 추가한 봇도 쓰고, 새 열쇠를 만들거나 빼면 옛 열쇠는 안 된다", async (t) => {
  const server = await startWithOwner(t);
  const post = (target, body) => server.call("POST", target, { headers: { cookie: server.cookie }, body });
  const list = async (key) => (await client(server.call, key).rpc("tools/list")).status;
  const added = (await post("/bots", { name: "duet", label: "듀엣" })).body.key;
  assert.equal((await client(server.call, added).tool("send_message", { to: "muse", text: "안녕" })).failed, false);
  assert.ok((await client(server.call, server.keys.muse).tool("my_info")).value.peers.includes("duet"));
  const renewed = (await post("/bots/key", { name: "duet" })).body.key;
  assert.deepEqual([await list(added), await list(renewed)], [401, 200]);
  await post("/bots/remove", { name: "duet" });
  assert.equal(await list(renewed), 401);
  assert.deepEqual(await client(server.call, server.keys.muse).tool("send_message", { to: "duet", text: "x" }),
    { failed: true, value: { error: "unknown_bot" } });
});
