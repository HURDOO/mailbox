import { createHash, createHmac } from "node:crypto";
import { BlockList, isIP } from "node:net";

export const BOT_NAMES = ["naru", "muse", "pickle", "duet", "dots"];
const REQUIRED = new Set(["naru", "muse"]);

export const sha256 = (value) => createHash("sha256").update(value).digest();

// 초인종 주소는 열쇠에서 한 방향으로 만든다. 열쇠를 바꾸면 주소도 바뀐다.
const bellId = (key) => createHmac("sha256", key).update("mailbox-bell-v1").digest("base64url").slice(0, 32);

function positiveInteger(env, name, fallback) {
  const value = env[name] || String(fallback);
  if (!/^[1-9]\d{0,5}$/.test(value)) throw new Error(`${name}: 1 이상의 정수여야 합니다.`);
  return Number(value);
}

// owner 화면을 열어 줄 대역. 비어 있으면 화면은 어디서도 열리지 않는다.
function networks(env, name) {
  const list = new BlockList();
  for (const entry of (env[name] ?? "").split(",").map((part) => part.trim()).filter(Boolean)) {
    const [, address, prefix] = /^([\da-f.:]+)\/(\d{1,3})$/i.exec(entry) ?? [];
    const version = isIP(address ?? "");
    if (!version || Number(prefix) > (version === 4 ? 32 : 128)) throw new Error(`${name}: 192.168.0.0/16 같은 대역을 쉼표로 나눠 적습니다.`);
    list.addSubnet(address, Number(prefix), `ipv${version}`);
  }
  return list;
}

// 오류에는 이름만 적고 값은 적지 않는다.
export function loadConfig(env) {
  const bots = [];
  for (const name of BOT_NAMES) {
    const variable = `KEY_${name.toUpperCase()}`;
    const key = env[variable];
    if (!key) {
      if (REQUIRED.has(name)) throw new Error(`${variable}: 값이 필요합니다.`);
      continue;
    }
    if (!/^[\x21-\x7e]{32,}$/.test(key)) {
      throw new Error(`${variable}: 공백 없는 영문·숫자·기호 32자 이상이어야 합니다.`);
    }
    const keyHash = sha256(key);
    const same = bots.find((bot) => bot.keyHash.equals(keyHash));
    if (same) throw new Error(`${variable}: KEY_${same.name.toUpperCase()}와 값이 같습니다.`);
    const id = bellId(key);
    bots.push({ name, keyHash, bellId: id, bellHash: sha256(id) });
  }
  const port = positiveInteger(env, "PORT", 3000);
  return {
    bots,
    ownerNetworks: networks(env, "OWNER_NETWORKS"),
    passkeyReset: positiveInteger(env, "OWNER_PASSKEY_RESET", 1),
    host: env.HOST || "127.0.0.1",
    port,
    baseUrl: (env.APP_BASE_URL || `http://127.0.0.1:${port}`).replace(/\/+$/, ""),
    dataDir: env.STORAGE_DIR || "data",
    sendPerHour: positiveInteger(env, "SEND_LIMIT_PER_HOUR", 30),
    sendPerDay: positiveInteger(env, "SEND_LIMIT_PER_DAY", 200),
    keepReadDays: positiveInteger(env, "KEEP_READ_DAYS", 30),
    keepUnreadDays: positiveInteger(env, "KEEP_UNREAD_DAYS", 90),
  };
}
