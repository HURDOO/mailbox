import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const USAGE = `사용법:
  mailbox check                      읽지 않은 말이 있으면 0, 없거나 닿지 않으면 1
  mailbox read                       읽지 않은 말을 JSON으로 출력
  mailbox ack <id...>                읽음 처리
  mailbox send <봇> --file <파일>    보내기
  mailbox new-key <봇>               새 열쇠를 클립보드에 복사 (naru는 파일에도 저장)

주소는 환경변수 MAILBOX_URL로 바꿀 수 있습니다.`;
const BOTS = ["naru", "muse", "pickle", "duet"];
const KEY_FILE = path.join(homedir(), ".config", "mailbox", "naru.key");

class Failure extends Error {}

function baseUrl() {
  const url = new URL(process.env.MAILBOX_URL || "https://mailbox.app.hurdoo.kr");
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !local) throw new Failure("MAILBOX_URL은 https여야 합니다.");
  return url;
}

function readKey() {
  if (!existsSync(KEY_FILE)) throw new Failure(`열쇠가 없습니다: ${KEY_FILE}`);
  if (statSync(KEY_FILE).mode & 0o077) throw new Failure(`열쇠 파일의 권한을 600으로 바꾸세요: ${KEY_FILE}`);
  const key = readFileSync(KEY_FILE, "utf8").trim();
  if (!/^[\x21-\x7e]+$/.test(key)) throw new Failure(`열쇠 파일의 내용이 올바르지 않습니다: ${KEY_FILE}`);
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
    throw new Failure(`${response.status} ${JSON.stringify(result)}`);
  } catch (error) {
    if (error instanceof Failure) throw error;
    throw Object.assign(new Failure("우체통에 닿지 않습니다."), { unreachable: true });
  }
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

  async send(to, flag, file, ...rest) {
    if (!to || flag !== "--file" || !file || rest.length) throw new Failure(USAGE);
    // 답을 못 받아 다시 보내도 같은 clientId라 두 번 쌓이지 않는다.
    const message = { to, text: readFileSync(file, "utf8"), clientId: randomUUID() };
    for (let attempt = 1; ; attempt += 1) {
      try {
        return print(await call("POST", "/api/messages", message));
      } catch (error) {
        if (!error.unreachable || attempt === 3) throw error;
        await delay(attempt * 1000);
      }
    }
  },

  "new-key"(bot, ...rest) {
    if (!BOTS.includes(bot) || rest.length) throw new Failure(`봇 이름: ${BOTS.join(", ")}`);
    const save = bot === "naru";
    if (save && existsSync(KEY_FILE)) {
      throw new Failure(`이미 열쇠가 있습니다. 바꾸려면 이 파일을 먼저 지우세요: ${KEY_FILE}`);
    }
    const key = randomBytes(32).toString("base64url");
    if (spawnSync("pbcopy", { input: key }).status !== 0) throw new Failure("클립보드에 복사하지 못했습니다.");
    if (save) {
      mkdirSync(path.dirname(KEY_FILE), { recursive: true, mode: 0o700 });
      writeFileSync(KEY_FILE, key, { mode: 0o600, flag: "wx" });
    }
    console.log(`KEY_${bot.toUpperCase()}에 넣을 새 열쇠를 클립보드에 복사했습니다.${save ? ` 저장: ${KEY_FILE}` : ""}`);
  },
};

const [command, ...args] = process.argv.slice(2);
try {
  if (!Object.hasOwn(commands, command ?? "")) throw new Failure(USAGE);
  await commands[command](...args);
} catch (error) {
  console.error(error instanceof Failure ? error.message : `실패했습니다: ${error.code ?? error.name}`);
  process.exitCode = 1;
}
