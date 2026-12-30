import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { sleep, start } from "./helpers.mjs";
import { AWAY, startWithOwner } from "./home.mjs";
import { ORIGIN } from "./passkey.mjs";

const MINUTE = 60_000;

const tempDir = (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "mailbox-test-"));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
};
const commandIn = (guide) => /```sh\n([\s\S]*?)\n```/.exec(guide)[1];
const codeIn = (guide) => /\{"code":"([\w-]{32})"\}/.exec(guide)[1];

async function startCodes(t, options) {
  const server = await startWithOwner(t, options);
  const post = (target, body) => server.call("POST", target, { headers: { cookie: server.cookie }, body });
  // 봇은 바깥에서 온다.
  const claim = (code) => server.call("POST", "/claim", { headers: { "x-real-ip": AWAY, origin: [] }, body: { code } });
  const codeState = async (name) => (await server.view()).body.bots.find((bot) => bot.name === name).code;
  const me = (key) => server.call("GET", "/api/me", { key });
  return { ...server, post, claim, codeState, me };
}

test("번호로 추가한 봇: 번호를 쓰면 열쇠가 한 번 나오고 바로 쓸 수 있다", async (t) => {
  const { post, claim, codeState, me, call, clock, logs, dir, naru } = await startCodes(t);
  const made = await post("/bots", { name: "dots", label: "도트", code: true });
  assert.deepEqual([made.status, Object.keys(made.body)], [201, ["name", "label", "guide"]], "열쇠는 답에 없다");
  const code = codeIn(made.body.guide);
  assert.deepEqual(await codeState("dots"), { expiresAt: (await codeState("dots")).expiresAt, usedAt: null });
  assert.equal((await naru.send("dots", "기다리는 말")).status, 201);

  const answer = await claim(code);
  assert.deepEqual([answer.status, answer.headers["content-type"], answer.headers["cache-control"]], [200, "text/plain; charset=utf-8", "no-store"]);
  const key = answer.text;
  assert.match(key, /^[\w-]{43}$/);
  assert.equal((await me(key)).body.name, "dots");
  const mcp = await call("POST", "/mcp", {
    key, headers: { origin: [], "mcp-protocol-version": "2025-11-25" },
    body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_messages", arguments: {} } },
  });
  assert.equal(mcp.status, 200);
  assert.match(mcp.text, /기다리는 말/);
  assert.ok((await codeState("dots")).usedAt);

  const again = await claim(code);
  assert.deepEqual([again.status, again.body], [403, { error: "invalid_code" }]);
  assert.equal((await me(key)).status, 200, "두 번째 시도는 아무것도 바꾸지 않는다");
  clock.offset += MINUTE;
  const file = readFileSync(path.join(dir, "mailbox.sqlite3"), "latin1");
  for (const secret of [code, key]) assert.ok(!file.includes(secret) && !logs.join("\n").includes(secret));
  assert.match(logs.join("\n"), /POST \/claim 200 dots/);
});

test("쓰던 봇은 번호를 쓰는 순간에 옛 열쇠가 바뀐다", async (t) => {
  const { post, claim, me, muse, call } = await startCodes(t);
  const { guide } = (await post("/bots/key", { name: "muse", code: true })).body;
  assert.match(guide, /번호를 쓰는 순간부터/);
  const bell = await muse.bell();
  assert.equal((await muse.me()).status, 200, "아직 옛 열쇠가 통한다");
  const waiting = muse.read("?wait=25");
  await sleep(50);
  const key = (await claim(codeIn(guide))).text;
  assert.equal((await waiting).status, 401, "붙들고 있던 것도 풀린다");
  assert.deepEqual([(await muse.me()).status, (await call("GET", bell)).status, (await me(key)).status], [401, 404, 200]);
  assert.equal((await post("/bots/key", { name: "nobody", code: true })).status, 404);
});

test("번호는 15분 뒤, 새 번호나 열쇠를 만든 뒤, 봇을 뺀 뒤에는 못 쓴다", async (t) => {
  const { post, claim, clock, muse, codeState } = await startCodes(t);
  const issue = async () => codeIn((await post("/bots/key", { name: "muse", code: true })).body.guide);
  const late = await issue();
  clock.offset += 15 * MINUTE;
  assert.equal((await claim(late)).status, 403);
  assert.equal((await muse.me()).status, 200, "못 쓴 번호는 열쇠를 바꾸지 않는다");
  assert.equal((await codeState("muse")).usedAt, null);
  const [first, second] = [await issue(), await issue()];
  assert.equal((await claim(first)).status, 403);
  await post("/bots/key", { name: "muse" });
  assert.equal(await codeState("muse"), null);
  assert.equal((await claim(second)).status, 403);
  const removed = await issue();
  await post("/bots/remove", { name: "muse" });
  assert.equal((await claim(removed)).status, 403);
  await post("/bots", { name: "muse", label: "뮤즈" });
  assert.equal((await claim(removed)).status, 403);
  clock.offset += 60_000;
  const last = await issue();
  clock.offset += 15 * MINUTE - 1000;
  assert.equal((await claim(last)).status, 200);
});

test("동시에 써도 한쪽만 받고, 틀린 번호를 되풀이하면 막히지만 맞는 번호는 된다", async (t) => {
  const { post, claim, me } = await startCodes(t);
  const issue = async () => codeIn((await post("/bots/key", { name: "muse", code: true })).body.guide);
  const code = await issue();
  const answers = await Promise.all(Array.from({ length: 8 }, () => claim(code)));
  const winners = answers.filter(({ status }) => status === 200);
  assert.equal(winners.length, 1);
  assert.equal((await me(winners[0].text)).status, 200);

  const next = await issue();
  const wrong = [];
  for (const value of ["", null, 1, {}, [next], next.slice(0, -1), next.toUpperCase(), ...Array(35).fill("x".repeat(32))]) wrong.push((await claim(value)).status);
  assert.deepEqual([...new Set(wrong)], [403, 429]);
  assert.equal((await claim(next)).status, 200);
});

test("다시 떠도 번호가 살아 있고, 쓴 번호는 계속 못 쓴다", async (t) => {
  const dataDir = tempDir(t);
  const first = await startCodes(t, { dataDir });
  const code = codeIn((await first.post("/bots", { name: "dots", label: "도트", code: true })).body.guide);
  await first.app.close();
  const claimAt = (server) => server.call("POST", "/claim", { body: { code } });
  const second = await start(t, { dataDir });
  assert.equal((await claimAt(second)).status, 200);
  await second.app.close();
  assert.equal((await claimAt(await start(t, { dataDir }))).status, 403);
});

// 안내의 명령에서 주소와 /workspace의 위치만 바꿔 돌린다. dir가 없으면 /workspace가 없는 컴퓨터다.
function runCommand(guide, { port, dir = "/nonexistent-workspace", home = dir, shell = "sh" }) {
  const command = commandIn(guide).replaceAll(ORIGIN, `http://127.0.0.1:${port}`).replaceAll("/workspace", dir);
  assert.ok(command.includes(dir) && !command.includes(ORIGIN));
  return new Promise((resolve) => {
    const child = spawn(shell, ["-c", command], { env: { PATH: process.env.PATH, HOME: home } });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
    child.on("close", (status) => resolve({ status, output }));
  });
}
const SHELLS = ["sh", "bash", "zsh", "dash"].filter((name) => existsSync(`/bin/${name}`) || existsSync(`/usr/bin/${name}`));

test("안내의 명령은 열쇠를 보이지 않고 권한 600 파일로 저장한다", async (t) => {
  const { post, port, me } = await startCodes(t);
  for (const shell of SHELLS) {
    const [dir, home] = [tempDir(t), tempDir(t)];
    for (const [where, folder, name] of [[{ dir }, dir, "mailbox.key"], [{ home }, path.join(home, ".config/mailbox"), "muse.key"]]) {
      const file = path.join(folder, name);
      const { guide } = (await post("/bots/key", { name: "muse", code: true })).body;
      const { status, output } = await runCommand(guide, { port, shell, ...where });
      assert.deepEqual([status, output], [0, `열쇠를 저장했습니다: ${file}\n`], shell);
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal(statSync(folder).mode & 0o777, 0o700);
      assert.deepEqual(readdirSync(folder), [name]);
      assert.equal((await me(readFileSync(file, "utf8"))).body.name, "muse");
      // 같은 번호로 또 돌리면 실패하고, 있던 파일은 그대로다.
      const before = readFileSync(file, "utf8");
      const again = await runCommand(guide, { port, shell, ...where });
      assert.equal(again.status, 1);
      assert.match(again.output, /새 번호를 부탁/);
      assert.ok(!again.output.includes(before));
      assert.deepEqual([readdirSync(folder), readFileSync(file, "utf8")], [[name], before]);
      // 새 번호로는 자기 열쇠를 바꾼다. 이미 통하지 않는 열쇠도 바꾼다.
      for (const dead of [false, true]) {
        if (dead) await post("/bots/key", { name: "muse" });
        const next = (await post("/bots/key", { name: "muse", code: true })).body.guide;
        assert.equal((await runCommand(next, { port, shell, ...where })).status, 0);
        assert.equal((await me(readFileSync(file, "utf8"))).body.name, "muse");
      }
    }
  }
});

test("안내의 명령은 다른 봇의 열쇠를 덮어쓰지 않고, 번호도 쓰지 않는다", async (t) => {
  const { post, claim, port, keys } = await startCodes(t);
  const { guide } = (await post("/bots", { name: "dots", label: "도트", code: true })).body;
  const [dir, home] = [tempDir(t), tempDir(t)];
  const inHome = path.join(home, ".config/mailbox");
  mkdirSync(inHome, { recursive: true, mode: 0o755 });
  for (const [where, file] of [[{ dir }, path.join(dir, "mailbox.key")], [{ home }, path.join(inHome, "dots.key")]]) {
    writeFileSync(file, keys.naru, { mode: 0o600 });
    for (const shell of SHELLS) {
      const { status, output } = await runCommand(guide, { port, shell, ...where });
      assert.equal(status, 1);
      assert.match(output, /다른 봇의 열쇠.*번호는 아직 쓰지 않았습니다/);
      assert.ok(!output.includes(keys.naru));
    }
    assert.equal(readFileSync(file, "utf8"), keys.naru);
    assert.equal((await runCommand(guide, { port: 1, ...where })).status, 1, "닿지 않으면 누구 것인지 몰라 멈춘다");
    assert.equal(readFileSync(file, "utf8"), keys.naru);
  }
  // 집 폴더에서는 다른 이름의 열쇠와 나란히 둔다.
  renameSync(path.join(inHome, "dots.key"), path.join(inHome, "naru.key"));
  assert.equal((await runCommand(guide, { port, home })).status, 0);
  assert.deepEqual([readdirSync(inHome), readFileSync(path.join(inHome, "naru.key"), "utf8")], [["dots.key", "naru.key"], keys.naru]);
  assert.equal(statSync(inHome).mode & 0o777, 0o700, "느슨하던 폴더를 좁힌다");
  assert.equal((await claim(codeIn(guide))).status, 403);
});

test("명령이 실패하면 파일이 없고, 저장할 수 없는 폴더면 번호를 쓰지 않는다", async (t) => {
  const { post, claim, port, call } = await startCodes(t);
  const { guide } = (await post("/bots", { name: "dots", label: "도트", code: true })).body;
  const locked = tempDir(t);
  chmodSync(locked, 0o500);
  for (const where of [{ dir: locked }, { home: locked }]) {
    const { status, output } = await runCommand(guide, { port, ...where });
    assert.equal(status, 1);
    assert.match(output, /번호는 아직 쓰지 않았습니다/);
  }
  const dir = tempDir(t);
  assert.equal((await runCommand(guide, { port: 1, dir })).status, 1, "닿지 않음");
  assert.deepEqual(readdirSync(dir), []);
  // 열쇠가 아닌 것이 200으로 와도 저장하지 않는다.
  const { createServer } = await import("node:http");
  const other = createServer((req, res) => res.end("<html>로그인</html>"));
  await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve));
  t.after(() => other.close());
  assert.equal((await runCommand(guide, { port: other.address().port, dir })).status, 1);
  assert.deepEqual(readdirSync(dir), []);
  assert.equal((await claim(codeIn(guide))).status, 200, "번호는 그대로 살아 있었다");
  assert.equal((await call("GET", "/claim")).status, 404);
});
