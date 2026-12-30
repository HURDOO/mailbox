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

function sandbox(t, { key, url = "http://127.0.0.1:1" } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "mailbox-cli-"));
  t.after(() => rmSync(home, { recursive: true }));
  const bin = path.join(home, "bin");
  mkdirSync(bin);
  // 진짜 클립보드는 건드리지 않는다.
  writeFileSync(path.join(bin, "pbcopy"), `#!/bin/sh\ncat > '${home}/clipboard'\n`, { mode: 0o755 });
  symlinkSync(process.execPath, path.join(bin, "node"));
  const keyFile = path.join(home, ".config/mailbox/naru.key");
  if (key) {
    mkdirSync(path.dirname(keyFile), { recursive: true });
    writeFileSync(keyFile, `${key}\n`, { mode: 0o600 });
  }
  const run = (...args) => new Promise((resolve) => {
    const child = spawn(CLI, args, { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, MAILBOX_URL: url } });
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

test("new-key는 열쇠를 화면에 보이고, naru만 저장한다", async (t) => {
  const { home, keyFile, run } = sandbox(t);
  const shown = ({ output }) => /^[\w-]{43}$/m.exec(output)?.[0];
  const keys = new Set();
  for (const name of ["muse", "pickle", "duet", "dots"]) {
    const result = await run("new-key", name);
    assert.equal(result.code, 0);
    assert.match(result.output, new RegExp(`KEY_${name.toUpperCase()}`));
    keys.add(shown(result));
    assert.ok(!existsSync(keyFile));
  }
  const naru = await run("new-key", "naru");
  assert.equal(naru.code, 0);
  assert.equal(readFileSync(keyFile, "utf8"), shown(naru));
  assert.equal(statSync(keyFile).mode & 0o777, 0o600);
  keys.add(shown(naru));
  assert.equal(keys.size, 5);
  assert.ok(!keys.has(undefined));

  const again = await run("new-key", "naru");
  assert.equal(again.code, 1, "있는 열쇠를 덮어쓰지 않는다");
  assert.equal(shown(again), undefined);
  assert.equal(readFileSync(keyFile, "utf8"), shown(naru));
  assert.equal((await run("new-key", "nobody")).code, 1);
  assert.equal((await run("new-key", "owner")).code, 1, "owner는 패스키로 들어간다");
  assert.ok(!existsSync(path.join(home, "clipboard")), "클립보드는 쓰지 않는다");
});
