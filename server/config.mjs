import { BlockList, isIP } from "node:net";
import { readSetting } from "./gmail.mjs";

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
  const port = positiveInteger(env, "PORT", 3000);
  return {
    // 봇 목록이 비어 있는 첫 시작에만 DB로 옮긴다(bots.mjs).
    legacyKeys: Object.entries(env).filter(([name, value]) => /^KEY_[A-Z]/.test(name) && value),
    ownerNetworks: networks(env, "OWNER_NETWORKS"),
    gmail: readSetting(env.GMAIL_SEND), // 없거나 틀려도 멈추지 않는다. 메일만 보내지 못한다.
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
