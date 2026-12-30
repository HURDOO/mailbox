export const SCOPE = "https://www.googleapis.com/auth/gmail.send";

const ADDRESS = /^[\w.!#$%&'*+/=?^`{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

// 메일 주소 하나만. 줄바꿈, 쉼표, 꺾쇠, 공백이 들어갈 수 없어 헤더에 그대로 넣어도 된다.
export const isAddress = (value) => typeof value === "string" && value.length <= 254 && ADDRESS.test(value);

const FIELDS = ["client_id", "client_secret", "refresh_token"];

// GMAIL_SEND 한 줄. deployd에는 제어 문자가 없는 16KiB 이하의 값만 들어간다.
export const packSetting = (setting) => Buffer.from(JSON.stringify(setting)).toString("base64url");

// 결과: { setting } 또는 { problem }. 틀려도 값은 어디에도 적지 않는다.
export function readSetting(value) {
  const line = value?.trim();
  if (!line) return { problem: "missing" };
  try {
    const setting = JSON.parse(Buffer.from(line, "base64url").toString("utf8"));
    const filled = FIELDS.every((name) => typeof setting[name] === "string" && setting[name]);
    if (/^[\w-]+$/.test(line) && filled && isAddress(setting.from)) return { setting };
  } catch { /* 아래로 */ }
  return { problem: "invalid" };
}
