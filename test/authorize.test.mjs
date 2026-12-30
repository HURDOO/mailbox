import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { authorize } from "../scripts/gmail-authorize.mjs";
import { SCOPE, readSetting } from "../server/gmail.mjs";

const FROM = "sender@example.com";
const SECRETS = { client_secret: "test-client-secret", code: "test-code-123", refresh: "test-refresh-token", access: "test-access-token" };

// browser(url)은 허용 화면에서 사람이 하는 일을 대신한다.
async function run(t, { answer = {}, status = 200, browser, client, from = FROM, home, wait } = {}) {
  home ??= mkdtempSync(path.join(tmpdir(), "mailbox-auth-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const clientFile = path.join(home, "client.json");
  writeFileSync(clientFile, JSON.stringify(client ?? { installed: { client_id: "test-id.apps.example", client_secret: SECRETS.client_secret } }));
  const asked = [];
  const google = createServer(async (req, res) => {
    asked.push(new URLSearchParams(Buffer.concat(await req.toArray()).toString()));
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ access_token: SECRETS.access, refresh_token: SECRETS.refresh, scope: SCOPE, expires_in: 3599, ...answer }));
  });
  await new Promise((resolve) => google.listen(0, "127.0.0.1", resolve));
  t.after(() => google.close());
  const printed = [];
  let visit;
  const result = await authorize({
    clientFile, from, home, wait,
    google: { auth: "https://accounts.example/auth", token: `http://127.0.0.1:${google.address().port}/token` },
    print: (line) => {
      printed.push(line);
      if (line.startsWith("https://")) visit = browser?.(new URL(line.trim()));
    },
  }).then((file) => ({ file }), (error) => ({ error: error.message }));
  await visit;
  for (const secret of Object.values(SECRETS)) assert.ok(!`${printed.join("\n")}${result.error}`.includes(secret));
  return { ...result, asked, home, saved: path.join(home, ".config/mailbox/gmail-send.txt") };
}

const back = (url, query) => fetch(`${url.searchParams.get("redirect_uri")}/?${new URLSearchParams(query)}`);
const allow = (url) => back(url, { state: url.searchParams.get("state"), code: SECRETS.code });

test("허용하면 PKCE로 토큰을 받아 권한 600 파일에 한 줄로 저장한다", async (t) => {
  let opened;
  const { file, saved, asked, home } = await run(t, {
    async browser(url) {
      opened = url.searchParams;
      assert.match(opened.get("redirect_uri"), /^http:\/\/127\.0\.0\.1:\d+$/);
      // 다른 요청과 틀린 state는 무시하고 계속 기다린다.
      assert.equal((await fetch(`${opened.get("redirect_uri")}/favicon.ico`)).status, 404);
      assert.equal((await back(url, { state: "x", code: "stolen" })).status, 404);
      assert.equal((await back(url, { state: "x", error: "access_denied" })).status, 404);
      const page = await allow(url);
      assert.equal(page.status, 200);
      assert.ok(!(await page.text()).includes(SECRETS.code));
    },
  });
  assert.equal(file, saved);
  assert.deepEqual([opened.get("scope"), opened.get("access_type"), opened.get("prompt"), opened.get("code_challenge_method")], [SCOPE, "offline", "consent", "S256"]);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].get("code"), SECRETS.code);
  assert.equal(asked[0].get("redirect_uri"), opened.get("redirect_uri"));
  assert.equal(createHash("sha256").update(asked[0].get("code_verifier")).digest("base64url"), opened.get("code_challenge"));
  assert.equal(statSync(saved).mode & 0o777, 0o600);
  const line = readFileSync(saved, "utf8");
  assert.match(line, /^[\w-]+$/);
  assert.deepEqual(readSetting(line).setting, {
    client_id: "test-id.apps.example", client_secret: SECRETS.client_secret, refresh_token: SECRETS.refresh, from: FROM,
  });
  await assert.rejects(fetch(opened.get("redirect_uri")), "기다리던 포트는 닫힌다");

  // 다시 받다가 실패하면 있던 파일이 그대로 남는다.
  const failed = await run(t, { home, browser: allow, status: 400, answer: { error: "invalid_grant" } });
  assert.match(failed.error, /invalid_grant/);
  assert.equal(readFileSync(saved, "utf8"), line);
  assert.deepEqual(readdirSync(path.dirname(saved)), ["gmail-send.txt"]);
});

test("허용하지 않거나 답이 이상하면 저장하지 않는다", async (t) => {
  const deny = (url) => back(url, { state: url.searchParams.get("state"), error: "access_denied" });
  for (const [options, pattern] of [
    [{ browser: deny }, /허용하지 않았습니다/],
    [{ wait: 50 }, /시간이 지났습니다/],
    [{ browser: allow, answer: { scope: `${SCOPE} openid` } }, /하나가 아닙니다/],
    [{ browser: allow, answer: { scope: undefined } }, /하나가 아닙니다/],
    [{ browser: allow, answer: { refresh_token: undefined } }, /refresh token/],
    [{ browser: allow, status: 500, answer: { error: { secret: SECRETS.refresh } } }, /\(500\)/],
    [{ client: { web: { client_id: "x", client_secret: "y" } } }, /데스크톱 앱/],
    [{ from: "a@example.com\r\nBcc: b@example.com" }, /주소/],
  ]) {
    const { error, saved } = await run(t, options);
    assert.match(error, pattern);
    assert.ok(!existsSync(saved));
  }
});

test("인자가 없으면 쓰는 법을 알려 준다", () => {
  const script = fileURLToPath(new URL("../scripts/gmail-authorize.mjs", import.meta.url));
  const { status, stderr } = spawnSync(process.execPath, [script], { encoding: "utf8" });
  assert.equal(status, 1);
  assert.match(stderr, /쓰는 법/);
});
