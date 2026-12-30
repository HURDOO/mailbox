#!/usr/bin/env node
// 알림 메일을 보낼 권한(gmail.send)을 Google에서 받아 GMAIL_SEND에 넣을 한 줄로 저장한다.
// 토큰, code, client_secret은 화면에 내보내지 않는다.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SCOPE, isAddress, packSetting } from "../server/gmail.mjs";

const GOOGLE = { auth: "https://accounts.google.com/o/oauth2/v2/auth", token: "https://oauth2.googleapis.com/token" };
const USAGE = "쓰는 법: node scripts/gmail-authorize.mjs <데스크톱 앱 클라이언트 JSON> <보내는 Gmail 주소>";

function readClient(file) {
  let client;
  try {
    client = JSON.parse(readFileSync(file, "utf8")).installed;
  } catch {
    throw new Error("클라이언트 JSON을 읽을 수 없습니다. 경로를 확인해 주세요.");
  }
  if (typeof client?.client_id !== "string" || typeof client.client_secret !== "string") {
    throw new Error("데스크톱 앱 클라이언트의 JSON이 아닙니다. Google Cloud에서 유형을 '데스크톱 앱'으로 만들어 주세요.");
  }
  return client;
}

// 브라우저가 127.0.0.1로 돌아오기를 기다린다. state가 맞는 요청만 받는다.
async function waitForCode({ challenge, client, from, google, print, wait }) {
  const state = randomBytes(24).toString("base64url");
  const server = createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const redirect = `http://127.0.0.1:${server.address().port}`;
  let timer;
  try {
    const answer = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("시간이 지났습니다. 처음부터 다시 해 주세요.")), wait);
      server.on("request", (req, res) => {
        const { pathname, searchParams } = new URL(req.url, redirect);
        const ours = req.method === "GET" && pathname === "/" && searchParams.get("state") === state;
        const code = ours && searchParams.get("code");
        const text = !ours ? "없는 주소입니다." : code ? "돌아왔습니다. 이 창을 닫고 터미널을 확인해 주세요." : "허용하지 않았습니다. 이 창을 닫아도 됩니다.";
        res.writeHead(ours ? 200 : 404, { "content-type": "text/plain; charset=utf-8", "referrer-policy": "no-referrer", connection: "close" });
        res.end(text, () => {
          if (code) resolve(code);
          else if (ours) reject(new Error("Google에서 허용하지 않았습니다. 저장하지 않았습니다."));
        });
      });
    });
    print(`이 컴퓨터의 브라우저에서 아래 주소를 열고, ${from} 계정으로 허용해 주세요.\n`);
    print(`${google.auth}?${new URLSearchParams({
      client_id: client.client_id, redirect_uri: redirect, response_type: "code", scope: SCOPE, state,
      code_challenge: challenge, code_challenge_method: "S256", access_type: "offline", prompt: "consent", login_hint: from,
    })}\n`);
    return { code: await answer, redirect };
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeIdleConnections();
  }
}

async function exchange({ client, code, google, redirect, verifier }) {
  let response, answer;
  try {
    response = await fetch(google.token, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
      body: new URLSearchParams({
        client_id: client.client_id, client_secret: client.client_secret, code,
        code_verifier: verifier, grant_type: "authorization_code", redirect_uri: redirect,
      }),
    });
    answer = await response.json();
  } catch {
    throw new Error("Google에서 토큰을 받지 못했습니다. 처음부터 다시 해 주세요.");
  }
  if (!response.ok) {
    const kind = /^[a-z_]{1,40}$/.test(answer?.error) ? answer.error : response.status;
    throw new Error(`Google이 거절했습니다(${kind}). 처음부터 다시 해 주세요.`);
  }
  if (answer.scope !== SCOPE) throw new Error("받은 권한이 '메일 보내기' 하나가 아닙니다. 저장하지 않았습니다.");
  if (typeof answer.refresh_token !== "string" || !answer.refresh_token) throw new Error("refresh token이 오지 않았습니다. 처음부터 다시 해 주세요.");
  return answer.refresh_token;
}

// 저장한 파일의 경로를 돌려준다. 실패하면 있던 파일은 그대로다.
export async function authorize({ clientFile, from, home = homedir(), google = GOOGLE, print = console.log, wait = 10 * 60_000 }) {
  if (!isAddress(from)) throw new Error("보내는 Gmail 주소가 올바르지 않습니다.");
  const client = readClient(clientFile);
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const { code, redirect } = await waitForCode({ challenge, client, from, google, print, wait });
  const refreshToken = await exchange({ client, code, google, redirect, verifier });

  const file = path.join(home, ".config/mailbox/gmail-send.txt");
  const fresh = `${file}.${process.pid}.new`;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(fresh, packSetting({
      client_id: client.client_id, client_secret: client.client_secret, refresh_token: refreshToken, from,
    }), { mode: 0o600, flag: "wx" });
    renameSync(fresh, file);
  } catch (error) {
    rmSync(fresh, { force: true });
    throw new Error(`저장하지 못했습니다(${error.code}).`);
  }
  return file;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [clientFile, from, ...rest] = process.argv.slice(2);
  try {
    if (!clientFile || !from || rest.length) throw new Error(USAGE);
    const file = await authorize({ clientFile, from });
    console.log(`저장했습니다: ${file}\n복사: pbcopy < ${file}\n대시보드의 Secrets에서 GMAIL_SEND에 붙여 넣어 주세요.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
