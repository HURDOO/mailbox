import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { start } from "./helpers.mjs";

const CLI = fileURLToPath(new URL("../cli/mailbox", import.meta.url));

function sandbox(t, { key, bot = "naru", env = {}, url = "http://127.0.0.1:1" } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "mailbox-cli-"));
  t.after(() => rmSync(home, { recursive: true }));
  const bin = path.join(home, "bin");
  mkdirSync(bin);
  symlinkSync(process.execPath, path.join(bin, "node"));
  const keyFile = path.join(home, `.config/mailbox/${bot}.key`);
  if (key) {
    mkdirSync(path.dirname(keyFile), { recursive: true });
    writeFileSync(keyFile, `${key}\n`, { mode: 0o600 });
  }
  const run = (...args) => new Promise((resolve) => {
    const child = spawn(CLI, args, { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, MAILBOX_URL: url, ...env } });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("close", (code) => resolve({ code, output }));
  });
  return { home, keyFile, run };
}

test("check, read, ack, send", async (t) => {
  const { port, keys, muse } = await start(t);
  const { home, keyFile, run } = sandbox(t, { key: keys.naru, url: `http://127.0.0.1:${port}` });
  assert.equal((await run("check")).code, 1);
  const { id } = (await muse.send("naru", "안녕")).body;
  assert.deepEqual(await run("check"), { code: 0, output: "" });
  const read = await run("read");
  assert.equal(JSON.parse(read.output).messages[0].text, "안녕");
  assert.deepEqual(JSON.parse((await run("ack", id)).output), { acked: [id] });
  assert.equal((await run("check")).code, 1);

  writeFileSync(path.join(home, "글.txt"), "파일로 보낸 글");
  assert.equal((await run("send", "muse", "--file", path.join(home, "글.txt"))).code, 0);
  assert.equal((await muse.read()).body.messages[0].text, "파일로 보낸 글");
  const file = path.join(home, "글.txt");
  assert.equal((await run("send", "muse", "--file", file, "--reply-to", id)).code, 0);
  assert.equal((await muse.read()).body.messages[1].replyTo, id);
  const missing = await run("send", "muse", "--file", file, "--reply-to", "no-such-id");
  assert.equal(missing.code, 1);
  assert.match(missing.output, /unknown_reply_to/);
  for (const extra of [["--reply-to"], ["--reply-to", ""], ["--nothing"], ["pickle"]]) {
    assert.match((await run("send", "muse", "--file", file, ...extra)).output, /^사용법/, extra.join(" "));
  }
  assert.equal((await muse.read()).body.messages.length, 2);
  assert.equal((await run("send", "nobody", "--file", path.join(home, "글.txt"))).code, 1);
  assert.equal((await run("send", "muse")).code, 1);
  assert.equal((await run("nothing")).code, 1);

  chmodSync(keyFile, 0o644);
  const open = await run("read");
  assert.equal(open.code, 1);
  assert.match(open.output, /600/);
  assert.ok(!(read.output + open.output).includes(keys.naru));
});

test("check는 닿지 않거나 답이 없어도 10초 안에 1로 끝난다", async (t) => {
  assert.equal((await sandbox(t, { key: "k".repeat(40) }).run("check")).code, 1);
  assert.equal((await sandbox(t).run("check")).code, 1, "열쇠가 없을 때");
  assert.equal((await sandbox(t, { key: "k".repeat(40), url: "http://example.com" }).run("check")).code, 1, "https가 아닐 때");
  const silent = createServer(() => {});
  await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
  t.after(() => silent.close());
  const began = Date.now();
  assert.equal((await sandbox(t, { key: "k".repeat(40), url: `http://127.0.0.1:${silent.address().port}` }).run("check")).code, 1);
  assert.ok(Date.now() - began < 10_000);
});

test("--as와 MAILBOX_BOT으로 다른 봇의 열쇠를 쓴다", async (t) => {
  const { port, keys } = await start(t);
  const url = `http://127.0.0.1:${port}`;
  const muse = sandbox(t, { key: keys.muse, bot: "muse", url });
  const file = path.join(muse.home, "글.txt");
  writeFileSync(file, "뮤즈가");
  assert.equal((await muse.run("--as", "muse", "send", "naru", "--file", file)).code, 0);
  assert.equal((await muse.run("send", "naru", "--file", file, "--as", "muse")).code, 0);
  assert.match((await muse.run("read")).output, /열쇠가 없습니다.*naru\.key/, "안 주면 naru다");
  assert.equal((await sandbox(t, { key: keys.muse, bot: "muse", url, env: { MAILBOX_BOT: "muse" } }).run("send", "naru", "--file", file)).code, 0);
  const naru = sandbox(t, { key: keys.naru, url, env: { MAILBOX_BOT: "muse" } });
  const { messages } = JSON.parse((await naru.run("--as", "naru", "read")).output);
  assert.deepEqual(messages.map(({ from }) => from), ["muse", "muse", "muse"]);
  for (const bad of [["--as"], ["--as", "../naru", "read"], ["--as", "", "read"]]) assert.match((await naru.run(...bad)).output, /^사용법/);
});

test("wait: 새 말이 오면 바로 0, 없으면 시간이 지나 1. 아무것도 출력하지 않는다", async (t) => {
  const { port, keys, naru, call } = await start(t);
  const { run } = sandbox(t, { key: keys.muse, bot: "muse", url: `http://127.0.0.1:${port}` });
  const timed = async (...args) => {
    const began = Date.now();
    return { ...(await run(...args)), took: Date.now() - began };
  };
  const none = await timed("wait", "2", "--as", "muse");
  assert.deepEqual([none.code, none.output], [1, ""]);
  assert.ok(none.took >= 1000 && none.took < 5000);
  const waiting = timed("--as", "muse", "wait", "20");
  setTimeout(() => naru.send("muse", "일어나"), 1000);
  const woken = await waiting;
  assert.deepEqual([woken.code, woken.output], [0, ""]);
  assert.ok(woken.took < 5000);
  assert.equal((await call("GET", "/api/messages", { key: keys.muse })).body.messages.length, 1, "읽지는 않는다");
  assert.deepEqual([(await run("wait", "5", "--as", "muse")).code, (await run("wait", "--as", "muse")).code, (await run("wait", "x", "--as", "muse")).code], [0, 1, 1]);
  const dead = await sandbox(t, { key: "k".repeat(40), url: `http://127.0.0.1:${port}` }).run("wait", "20");
  assert.equal(dead.code, 1);
  assert.ok(!dead.output.includes("k".repeat(40)));
  assert.equal((await sandbox(t, { key: "k".repeat(40) }).run("wait", "2")).code, 1, "닿지 않음");
});
