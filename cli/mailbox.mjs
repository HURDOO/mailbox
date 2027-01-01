import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

const USAGE = `사용법:
  mailbox check                      읽지 않은 말이 있으면 0, 없거나 닿지 않으면 1
  mailbox read                       읽지 않은 말을 JSON으로 출력
  mailbox ack <id...>                읽음 처리
  mailbox sent                       최근에 보낸 말을 상대가 봤는지(seenAt), 처리했는지(ackedAt) JSON으로 출력
  mailbox send <봇> --file <파일> [--reply-to <id>]
                                     보내기 (--reply-to는 받은 메시지에 답할 때)
  mailbox wait <초>                  새 말이 오면 바로 0, 그때까지 없으면 1. 아무것도 출력하지 않음

어디에나 --as <봇>을 붙이면 그 봇으로 합니다(환경변수 MAILBOX_BOT도 됨, 없으면 naru).
열쇠는 ~/.config/mailbox/<봇>.key에서 읽습니다.
주소는 환경변수 MAILBOX_URL로 바꿀 수 있습니다.`;
let keyFile;

class Failure extends Error {}

// 어느 봇으로 할지 정하고, 남은 인자를 돌려준다.
function chooseBot(args) {
  const at = args.indexOf("--as");
  const [, given] = at < 0 ? [] : args.splice(at, 2);
  const bot = at < 0 ? process.env.MAILBOX_BOT || "naru" : given;
  if (!/^[a-z][a-z0-9-]{1,19}$/.test(bot ?? "")) throw new Failure(USAGE);
  keyFile = path.join(homedir(), ".config", "mailbox", `${bot}.key`);
  return args;
}

function baseUrl() {
  const url = new URL(process.env.MAILBOX_URL || "https://mailbox.app.hurdoo.kr");
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !local) throw new Failure("MAILBOX_URL은 https여야 합니다.");
  return url;
}

function readKey() {
  if (!existsSync(keyFile)) throw new Failure(`열쇠가 없습니다: ${keyFile}`);
  if (statSync(keyFile).mode & 0o077) throw new Failure(`열쇠 파일의 권한을 600으로 바꾸세요: ${keyFile}`);
  const key = readFileSync(keyFile, "utf8").trim();
  if (!/^[\x21-\x7e]+$/.test(key)) throw new Failure(`열쇠 파일의 내용이 올바르지 않습니다: ${keyFile}`);
  return key;
}

async function call(method, route, body) {
  let response;
  try {
    response = await fetch(new URL(route, baseUrl()), {
      method,
      headers: { authorization: `Bearer ${readKey()}`, ...(body && { "content-type": "application/json" }) },
      body: body && JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    const result = await response.json();
    if (response.ok) return result;
    throw Object.assign(new Failure(`${response.status} ${JSON.stringify(result)}`), { status: response.status });
  } catch (error) {
    if (error instanceof Failure) throw error;
    throw Object.assign(new Failure("우체통에 닿지 않습니다."), { unreachable: true });
  }
}

function sendOptions(args) {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: { file: { type: "string" }, "reply-to": { type: "string" } } });
  } catch {
    throw new Failure(USAGE);
  }
  const { positionals: [to, ...rest], values: { file, "reply-to": replyTo } } = parsed;
  if (!to || rest.length || !file || replyTo === "") throw new Failure(USAGE);
  return { to, file, replyTo };
}

const print = (value) => console.log(JSON.stringify(value, null, 2));

const commands = {
  async check() {
    if (!(await call("GET", "/api/me")).unread) process.exitCode = 1;
  },

  async read() {
    print(await call("GET", "/api/messages"));
  },

  async ack(...ids) {
    if (!ids.length) throw new Failure(USAGE);
    print(await call("POST", "/api/messages/ack", { ids }));
  },

  async sent() {
    const { sent } = await call("GET", "/api/me");
    if (!sent) throw new Failure("이 우체통은 아직 보낸 말의 상태를 알려 주지 않습니다.");
    print({ sent });
  },

  // 초인종을 이어서 붙든다. 잠깐 끊긴 것은 시간이 다 될 때까지 다시 해 본다. 초인종 주소는 어디에도 출력하지 않는다.
  async wait(...args) {
    if (args.length !== 1 || !/^[1-9]\d{0,5}$/.test(args[0])) throw new Failure(USAGE);
    const end = Date.now() + Number(args[0]) * 1000;
    const left = () => Math.max(0, end - Date.now());
    baseUrl();
    readKey(); // 열쇠가 없거나 잘못됐으면 기다리지 않고 바로 알린다
    let bell = null;
    while (left() >= 1000) {
      try {
        // 주소의 앞부분은 답이 아니라 설정에서 정한다.
        bell ??= new URL(new URL((await call("GET", "/api/me")).bell).pathname, baseUrl());
        const seconds = Math.min(25, Math.floor(left() / 1000));
        bell.search = `?wait=${seconds}`;
        const { status } = await fetch(bell, { redirect: "error", signal: AbortSignal.timeout((seconds + 10) * 1000) });
        if (status === 200) return;
        if (status === 404) bell = null; // 열쇠가 바뀌었다. 새 주소를 받아 본다.
        if (status !== 204) throw new Error();
      } catch (error) {
        if (error.status === 401) throw error; // 열쇠가 통하지 않는다. 되풀이하지 않는다.
        await delay(Math.min(5000, left()));
      }
    }
    process.exitCode = 1;
  },

  async send(...args) {
    const { to, file, replyTo } = sendOptions(args);
    // 답을 못 받아 다시 보내도 같은 clientId라 두 번 쌓이지 않는다.
    const message = { to, text: readFileSync(file, "utf8"), replyTo, clientId: randomUUID() };
    for (let attempt = 1; ; attempt += 1) {
      try {
        return print(await call("POST", "/api/messages", message));
      } catch (error) {
        if (!error.unreachable || attempt === 3) throw error;
        await delay(attempt * 1000);
      }
    }
  },
};

try {
  const [command, ...args] = chooseBot(process.argv.slice(2));
  if (!Object.hasOwn(commands, command ?? "")) throw new Failure(USAGE);
  await commands[command](...args);
} catch (error) {
  console.error(error instanceof Failure ? error.message : `실패했습니다: ${error.code ?? error.name}`);
  process.exitCode = 1;
}
