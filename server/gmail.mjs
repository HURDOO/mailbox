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

const GOOGLE = {
  token: "https://oauth2.googleapis.com/token",
  send: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
};
export const SUBJECT = "우체통 새 말";
const BODY = "우체통에 새 말이 있습니다. 우체통에서 읽어 주세요.";
const MINUTE = 60_000;
const NEVER_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);
const BUSY = new Set(["rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded", "quotaExceeded", "RATE_LIMIT_EXCEEDED"]);
const API_OFF = new Set(["accessNotConfigured", "SERVICE_DISABLED"]);

// kind: permission, api_off, rejected, busy, network, unclear(보내졌는지 모름)
// 메시지에는 종류만 담는다. Google의 답에는 주소가 들어 있을 수 있다.
export class MailError extends Error {
  constructor(kind, { retry = false, after = 0 } = {}) {
    super(kind);
    Object.assign(this, { kind, retry, after });
  }
}

const base64 = (text) => Buffer.from(text).toString("base64");

// 봇의 이름이나 글은 받지도 않는다. 모든 알림이 같은 글이다.
const compose = (from, to) => Buffer.from([
  `From: ${from}`,
  `To: ${to}`,
  `Subject: =?UTF-8?B?${base64(SUBJECT)}?=`,
  "MIME-Version: 1.0",
  "Content-Type: text/plain; charset=UTF-8",
  "Content-Transfer-Encoding: base64",
  "",
  base64(BODY),
  "",
].join("\r\n")).toString("base64url");

export class Gmail {
  #setting;
  #access = null; // { token, expires }

  constructor(setting, { now, google = GOOGLE, timeout = 15_000 }) {
    this.#setting = setting;
    Object.assign(this, { now, google, timeout, from: setting.from });
  }

  async #post(url, options, signal) {
    const response = await fetch(url, {
      method: "POST", redirect: "error", ...options, signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeout)]),
    });
    const text = await response.text();
    let answer = null;
    try { answer = JSON.parse(text); } catch { /* 상태 번호로만 정한다 */ }
    const { status } = response;
    const after = Number(response.headers.get("retry-after")) * 1000 || 0;
    return { status, answer, busy: status === 429 || status >= 500 ? new MailError("busy", { retry: true, after }) : null };
  }

  async #accessToken(signal) {
    if (this.#access && this.now() < this.#access.expires) return this.#access.token;
    const { client_id, client_secret, refresh_token } = this.#setting;
    let result;
    try {
      result = await this.#post(this.google.token, {
        body: new URLSearchParams({ client_id, client_secret, refresh_token, grant_type: "refresh_token" }),
      }, signal);
    } catch {
      throw new MailError("network", { retry: true });
    }
    if (result.busy) throw result.busy;
    if (result.status !== 200 || typeof result.answer?.access_token !== "string") throw new MailError("permission");
    this.#access = { token: result.answer.access_token, expires: this.now() + (Number(result.answer.expires_in) || 0) * 1000 - MINUTE };
    return this.#access.token;
  }

  async send(to, signal, again = false) {
    const token = await this.#accessToken(signal);
    let result;
    try {
      result = await this.#post(this.google.send, {
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ raw: compose(this.from, to) }),
      }, signal);
    } catch (error) {
      // 요청이 나간 뒤에 끊겼으면 이미 보내졌을 수 있으므로 바로 다시 하지 않는다.
      if (NEVER_CONNECTED.has(error.cause?.code)) throw new MailError("network", { retry: true });
      throw new MailError("unclear");
    }
    if (result.status === 200) return;
    if (result.busy) throw result.busy;
    if (result.status === 401) {
      this.#access = null;
      if (again) throw new MailError("permission");
      return this.send(to, signal, true);
    }
    const { errors, details } = result.answer?.error ?? {};
    const reasons = [errors, details].flatMap((list) => (Array.isArray(list) ? list.map((each) => each?.reason) : []));
    if (reasons.some((reason) => BUSY.has(reason))) throw new MailError("busy", { retry: true });
    if (reasons.some((reason) => API_OFF.has(reason))) throw new MailError("api_off");
    throw new MailError(result.status === 403 ? "permission" : "rejected");
  }
}
