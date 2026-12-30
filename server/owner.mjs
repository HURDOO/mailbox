import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { ALGORITHMS, PasskeyError, verifyNew, verifyUse } from "./webauthn.mjs";

const COOKIE = "__Host-mailbox";
const DAYS = 90;
const CHALLENGE_MS = 3 * 60_000;
const ATTRIBUTES = "Path=/; HttpOnly; Secure; SameSite=Strict";

// 글은 바깥 봇이 쓴 것이다. 이 앱의 파일 말고는 아무것도 실행하거나 불러오지 못하게 한다.
const PAGE_HEADERS = {
  "content-security-policy": [
    "default-src 'none'", "script-src 'self'", "style-src 'self'", "connect-src 'self'", "img-src data:",
    "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'", "require-trusted-types-for 'script'", "trusted-types 'none'",
  ].join("; "),
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const page = (file, type) => [
  readFileSync(new URL(`./public/${file}`, import.meta.url), "utf8"),
  { ...PAGE_HEADERS, "content-type": `${type}; charset=utf-8` },
];

export const PAGES = {
  "/": page("index.html", "text/html"),
  "/app.js": page("app.js", "text/javascript"),
  "/app.css": page("app.css", "text/css"),
};

export const CLEAR_COOKIE = `${COOKIE}=; Max-Age=0; ${ATTRIBUTES}`;

export class Owner {
  #challenges = new Map(); // challenge → { kind, expires }

  constructor(config, store, now) {
    const { userId, cookieSecret, wiped } = store.loadOwner(config.passkeyReset);
    Object.assign(this, { store, now, userId, cookieSecret, wiped });
    // 요청 헤더가 아니라 설정에서만 정한다.
    const { origin, hostname } = new URL(config.baseUrl);
    this.site = { origin, rpId: hostname };
  }

  get registered() {
    return this.store.passkeys().length > 0;
  }

  #newChallenge(kind) {
    const now = this.now();
    for (const [challenge, { expires }] of this.#challenges) if (expires <= now) this.#challenges.delete(challenge);
    const challenge = randomBytes(32).toString("base64url");
    this.#challenges.set(challenge, { kind, expires: now + CHALLENGE_MS });
    return challenge;
  }

  // 맞든 틀리든 한 번 쓰면 없어진다.
  #takeChallenge(challenge, kind) {
    const found = this.#challenges.get(challenge);
    this.#challenges.delete(challenge);
    return found?.kind === kind && this.now() < found.expires;
  }

  startAdding() {
    return {
      challenge: this.#newChallenge("add"),
      rpId: this.site.rpId,
      userId: this.userId,
      algorithms: ALGORITHMS,
      existing: this.store.passkeys().map(({ id }) => id),
    };
  }

  add(answer) {
    const passkey = verifyNew(answer, { ...this.site, takeChallenge: (value) => this.#takeChallenge(value, "add") });
    if (this.store.passkeys().some(({ id }) => id === passkey.id)) throw new PasskeyError("known id");
    this.store.addPasskey(passkey);
  }

  startLogin() {
    return { challenge: this.#newChallenge("login"), rpId: this.site.rpId };
  }

  login(answer) {
    const passkey = this.store.passkeys().find(({ id }) => id === answer.id);
    const counter = verifyUse(answer, passkey, {
      ...this.site, userId: this.userId, takeChallenge: (value) => this.#takeChallenge(value, "login"),
    });
    this.store.setCounter(passkey.id, counter);
  }

  #sign(expires) {
    return createHmac("sha256", this.cookieSecret).update(expires).digest();
  }

  newCookie() {
    const expires = String(this.now() + DAYS * 86_400_000);
    return `${COOKIE}=${expires}.${this.#sign(expires).toString("base64url")}; Max-Age=${DAYS * 86_400}; ${ATTRIBUTES}`;
  }

  hasCookie(header) {
    const [, expires, signature] = /(?:^|; ?)__Host-mailbox=(\d{1,15})\.([\w-]{43})(?:;|$)/.exec(header ?? "") ?? [];
    if (!expires) return false;
    return timingSafeEqual(this.#sign(expires), Buffer.from(signature, "base64url")) && this.now() < Number(expires);
  }
}
