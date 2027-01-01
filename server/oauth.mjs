// 헤더에 열쇠를 넣을 수 없는 Gemini가 /mcp에 붙는 길(OAuth authorization code + PKCE).
// owner가 우체통 화면에서 승인해야만 이어지고, 이어진 토큰은 봇 하나의 것으로 /mcp에서만 통한다.
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { isIPv6 } from "node:net";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const REQUEST_MS = 10 * MINUTE; // 승인을 기다리는 시간
const APPROVED_MS = 2 * MINUTE; // owner가 답한 뒤 코드를 받아 바꿀 때까지. 물어봐도 늘어나지 않는다.
// Gemini가 만료된 토큰의 401에서 스스로 회복하지 못했다는 기록이 있어 길게 둔다. 끊으면 바로 통하지 않는다.
const ACCESS_MS = 30 * DAY;
const REFRESH_MS = 90 * DAY; // 갱신할 때마다 다시 늘어난다
const MAX_REQUESTS = 50;
const MAX_PER_PLACE = 3; // 한곳에서 더 열면 그곳의 가장 오래된 요청이 없어진다
const ACCESS = "access."; // 봇의 열쇠에는 마침표가 없어 서로 헷갈리지 않는다
const REFRESH = "refresh.";

// 구글 문서가 적은 주소만. https://developers.google.com/connected-apps/mcp/oauth
const GOOGLE = new Set(["", "-sandbox", "-test"].map((kind) => `https://oauth-redirect${kind}.googleusercontent.com`));
const METHODS = ["none", "client_secret_basic", "client_secret_post"];

const sha256 = (value) => createHash("sha256").update(value).digest();
const same = (a, b) => a.length === b.length && timingSafeEqual(a, b);
const newSecret = () => randomBytes(32).toString("base64url");
const shortHash = (uri) => sha256(uri).subarray(0, 16);

function isGoogle(uri) {
  if (typeof uri !== "string" || uri.length > 500 || !URL.canParse(uri)) return false;
  const { href, origin, pathname, search, hash, username, password } = new URL(uri);
  return href === uri && !username && !password && GOOGLE.has(origin) && /^\/[ra]\/./.test(pathname) && !search && !hash;
}

// IPv6는 한 집이 /64를 통째로 쓰므로 앞의 네 마디로 센다.
export function placeOf(address) {
  address = address.replace(/^::ffff:(?=\d+\.)/i, ""); // IPv6 꼴로 적힌 IPv4
  if (!isIPv6(address)) return address;
  const [head, tail] = address.split("::").map((part) => (part ? part.split(":") : []));
  const groups = tail ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail] : head;
  return groups.slice(0, 4).join(":");
}

export class OAuthError extends Error {
  constructor(code, status = 400, headers = {}) {
    super(code);
    Object.assign(this, { code, status, headers });
  }
}

// 승인 페이지. 바깥에서도 열리므로 파일 하나에 다 넣고, 적어 둔 스크립트와 모양만 쓰게 한다.
const TEMPLATE = readFileSync(new URL("./public/connect.html", import.meta.url), "utf8");
const hashOf = (tag) => `'sha256-${sha256(new RegExp(`<${tag}>([^]*?)</${tag}>`).exec(TEMPLATE)[1]).toString("base64")}'`;
const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": [
    "default-src 'none'", `script-src ${hashOf("script")}`, `style-src ${hashOf("style")}`, "connect-src 'self'", "img-src data:",
    "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'", "require-trusted-types-for 'script'", "trusted-types 'none'",
  ].join("; "),
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};
// 넣는 값은 우리가 만든 것뿐이다. 요청에 적혀 온 것은 아무것도 넣지 않는다.
const page = (values) => TEMPLATE.replace(/\{\{(\w+)\}\}/g, (_, name) => values[name] ?? "");
export const waitPage = ({ secret, number }) =>
  [200, page({ state: "waiting", secret, number: `${number.slice(0, 3)} ${number.slice(3)}` }), PAGE_HEADERS];
export const problemPage = (status, problem, headers) => [status, page({ state: "over", problem }), { ...PAGE_HEADERS, ...headers }];

export class OAuth {
  // 승인을 기다리는 요청. 누구나 열 수 있으므로 DB에 쓰지 않고, 다시 뜨면 사라진다.
  #requests = new Map(); // 비밀값의 해시 → 요청

  constructor({ baseUrl }, store, bots, now) {
    Object.assign(this, { baseUrl, store, bots, now, key: store.oauthSecret() });
    this.resource = `${baseUrl}/mcp`;
    this.resourceMetadata = `${baseUrl}/.well-known/oauth-protected-resource/mcp`;
    // MCP 규격은 서버 전체를 가리키는 주소도 허용한다. 어느 쪽이든 토큰은 /mcp에서만 통한다.
    this.resources = new Set([baseUrl, this.resource].flatMap((url) => [url, `${url}/`]));
  }

  serverMetadata() {
    return {
      issuer: this.baseUrl,
      authorization_endpoint: `${this.baseUrl}/oauth/authorize`,
      token_endpoint: `${this.baseUrl}/oauth/token`,
      registration_endpoint: `${this.baseUrl}/oauth/register`,
      revocation_endpoint: `${this.baseUrl}/oauth/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: METHODS,
      revocation_endpoint_auth_methods_supported: METHODS,
      authorization_response_iss_parameter_supported: true,
    };
  }

  protectedResource() {
    return { resource: this.resource, authorization_servers: [this.baseUrl], bearer_methods_supported: ["header"] };
  }

  #sign(label, value) {
    return createHmac("sha256", this.key).update(`${label}:${value}`).digest();
  }

  // 등록은 저장하지 않는다. 등록한 내용과 우리 서명이 client_id 안에 들어 있어, 아무리 등록해도 DB가 커지지 않는다.
  register({ redirect_uris: uris, token_endpoint_auth_method: method = "client_secret_basic" }) {
    if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every(isGoogle)) throw new OAuthError("invalid_redirect_uri");
    if (!METHODS.includes(method)) throw new OAuthError("invalid_client_metadata");
    const body = Buffer.concat([Buffer.from([METHODS.indexOf(method)]), randomBytes(12), ...uris.map(shortHash)]).toString("base64url");
    const id = `${body}.${this.#sign("client", body).toString("base64url")}`;
    return {
      client_id: id,
      client_id_issued_at: Math.floor(this.now() / 1000),
      ...(method !== "none" && { client_secret: this.#sign("secret", id).toString("base64url"), client_secret_expires_at: 0 }),
      redirect_uris: uris,
      token_endpoint_auth_method: method,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    };
  }

  // 우리가 등록해 준 클라이언트가 아니면 null
  #client(id) {
    const [, body, signature] = /^([\w-]{1,400})\.([\w-]{43})$/.exec(id ?? "") ?? [];
    if (!body || !same(Buffer.from(signature, "base64url"), this.#sign("client", body))) return null;
    const bytes = Buffer.from(body, "base64url");
    const uris = bytes.subarray(13);
    return {
      id,
      open: METHODS[bytes[0]] === "none",
      allows: (uri) => isGoogle(uri) && Array.from({ length: uris.length / 16 }, (_, i) => uris.subarray(i * 16, i * 16 + 16))
        .some((hash) => same(hash, shortHash(uri))),
    };
  }

  #prune() {
    for (const [key, { expires }] of this.#requests) if (this.now() >= expires) this.#requests.delete(key);
  }

  #waiting() {
    this.#prune();
    return [...this.#requests.values()].filter(({ state }) => state === "waiting");
  }

  get waitingCount() {
    return this.#waiting().length;
  }

  #back({ redirectUri, clientState }, values) {
    const url = new URL(redirectUri);
    for (const [name, value] of Object.entries({ ...values, state: clientState, iss: this.baseUrl })) {
      if (value !== null) url.searchParams.set(name, value);
    }
    return url.href;
  }

  // 결과: { secret, number } 승인을 기다린다, { redirect } 구글에 오류로 돌려보낸다, { problem } 돌려보낼 수도 없다
  open(query, place) {
    const one = (name) => (query.getAll(name).length === 1 ? query.get(name) : null);
    const redirectUri = one("redirect_uri");
    const client = this.#client(one("client_id"));
    if (!client?.allows(redirectUri)) return { problem: "client" };
    const clientState = query.get("state");
    const refuse = (error) => ({ redirect: this.#back({ redirectUri, clientState }, { error }) });
    if (query.getAll("state").length > 1) return refuse("invalid_request");
    if (one("response_type") !== "code") return refuse("unsupported_response_type");
    const challenge = one("code_challenge");
    if (!/^[\w-]{43}$/.test(challenge ?? "") || one("code_challenge_method") !== "S256") return refuse("invalid_request");
    if (!this.#isOurs(query.getAll("resource"))) return refuse("invalid_target");

    this.#prune();
    const mine = [...this.#requests].filter(([, each]) => each.place === place && each.state === "waiting");
    if (mine.length >= MAX_PER_PLACE) this.#requests.delete(mine[0][0]);
    if (this.#requests.size >= MAX_REQUESTS) return { problem: "busy" };
    const numbers = new Set([...this.#requests.values()].map(({ number }) => number));
    let number;
    do number = String(randomInt(1_000_000)).padStart(6, "0"); while (numbers.has(number));
    const secret = newSecret();
    this.#requests.set(sha256(secret).toString("hex"), {
      client: client.id, redirectUri, clientState, challenge, place, number,
      state: "waiting", expires: this.now() + REQUEST_MS, bot: null, codeHash: null, held: new Set(),
    });
    return { secret, number };
  }

  #isOurs(resources) {
    return resources.every((resource) => this.resources.has(resource));
  }

  // owner의 답. bot이 null이면 거절이다. 없는 번호면 null
  // 마지막 기한을 여기서 정한다. 승인만 받아 두고 나중에 쓰는 일이 없게, 같은 봇의 앞선 승인은 버린다.
  decide(number, bot) {
    const request = this.#waiting().find((each) => each.number === number);
    if (!request) return null;
    if (bot) this.#forget(bot.name);
    Object.assign(request, { state: bot ? "approved" : "denied", bot, expires: this.now() + APPROVED_MS });
    return request;
  }

  #forget(name) {
    for (const [key, { bot }] of this.#requests) if (bot?.name === name) this.#requests.delete(key);
  }

  // 이어진 것과, 승인했지만 아직 토큰으로 바꾸지 않은 것을 함께 끊는다.
  disconnect(name) {
    this.#forget(name);
    this.store.dropGrant(name);
  }

  // 비밀값을 가진 것은 그 요청을 연 페이지뿐이다.
  find(secret) {
    this.#prune();
    return typeof secret === "string" ? this.#requests.get(sha256(secret).toString("hex")) : undefined;
  }

  // 돌아갈 주소. 아직 답이 없으면 null. 물을 때마다 코드를 새로 만들고 앞의 코드는 버린다.
  answer(request) {
    if (request.state === "waiting") return null;
    if (request.state === "denied" || !this.bots.isCurrent(request.bot)) return this.#back(request, { error: "access_denied" });
    const code = newSecret();
    request.codeHash = sha256(code);
    return this.#back(request, { code });
  }

  // 꺼질 때 기다리던 페이지를 풀어 준다.
  release() {
    for (const { held } of this.#requests.values()) for (const done of [...held]) done();
  }

  #authenticate(form, header) {
    let id = form.get("client_id");
    let secret = form.get("client_secret");
    const basic = /^Basic ([\w+/=-]+)$/i.exec(header ?? "")?.[1];
    if (basic) {
      const [, name, password] = /^([^:]*):(.*)$/.exec(Buffer.from(basic, "base64").toString()) ?? [];
      if (id !== null && id !== name) id = null;
      else [id, secret] = [name, password];
    }
    const client = this.#client(id);
    if (!client || !(client.open || same(Buffer.from(secret ?? ""), Buffer.from(this.#sign("secret", client.id).toString("base64url"))))) {
      throw new OAuthError("invalid_client", 401, header === undefined ? {} : { "www-authenticate": "Basic" });
    }
    return client;
  }

  // 결과: { bot, answer }
  token(form, query, header) {
    const names = [...form.keys()].filter((name) => name !== "resource");
    if (new Set(names).size !== names.length) throw new OAuthError("invalid_request"); // 같은 이름이 두 번
    const client = this.#authenticate(form, header);
    // 구글이 resource를 주소에 붙여 보낸 기록이 있어 거기도 본다.
    if (!this.#isOurs([...form.getAll("resource"), ...query.getAll("resource")])) throw new OAuthError("invalid_target");
    const type = form.get("grant_type");
    if (type === "authorization_code") return this.#exchange(client, form);
    if (type === "refresh_token") return this.#refresh(client, form);
    throw new OAuthError(type ? "unsupported_grant_type" : "invalid_request");
  }

  #exchange(client, form) {
    this.#prune();
    const hash = sha256(form.get("code") ?? "");
    const [key, request] = [...this.#requests].find(([, { codeHash }]) => codeHash && same(codeHash, hash)) ?? [];
    if (!request) throw new OAuthError("invalid_grant");
    this.#requests.delete(key); // 맞든 틀리든 한 번 쓰면 없어진다
    const { bot, redirectUri, challenge } = request;
    const verifier = form.get("code_verifier") ?? "";
    const valid = request.client === client.id
      && (form.get("redirect_uri") ?? redirectUri) === redirectUri // OAuth 2.1에서는 보내지 않아도 된다. 보냈으면 같아야 한다.
      && /^[\w.~-]{43,128}$/.test(verifier) && same(sha256(verifier), Buffer.from(challenge, "base64url"))
      && this.bots.isCurrent(bot);
    if (!valid) throw new OAuthError("invalid_grant");
    const refresh = REFRESH + newSecret();
    const access = ACCESS + newSecret();
    this.store.saveGrant(bot, { client: sha256(client.id), refreshHash: sha256(refresh), until: this.now() + REFRESH_MS },
      { hash: sha256(access), until: this.now() + ACCESS_MS });
    return this.#issued(bot, access, refresh);
  }

  // 구글의 안내대로 같은 refresh token을 돌려주고 기한만 늘린다.
  #refresh(client, form) {
    const refresh = form.get("refresh_token") ?? "";
    const grant = this.store.grantByRefresh(sha256(refresh));
    const bot = grant && same(Buffer.from(grant.client), sha256(client.id)) && this.#botOf(grant);
    if (!bot) throw new OAuthError("invalid_grant");
    const access = ACCESS + newSecret();
    this.store.extendGrant(bot.name, this.now() + REFRESH_MS, { hash: sha256(access), until: this.now() + ACCESS_MS });
    return this.#issued(bot, access, refresh);
  }

  #issued(bot, access, refresh) {
    return { bot, answer: { access_token: access, token_type: "Bearer", expires_in: ACCESS_MS / 1000, refresh_token: refresh } };
  }

  // 이을 때의 열쇠를 아직 쓰는 봇만
  #botOf(grant) {
    const bot = grant && this.bots.get(grant.bot);
    return bot && same(Buffer.from(grant.keyHash), bot.keyHash) ? bot : null;
  }

  isAccess(token) {
    return token.startsWith(ACCESS);
  }

  byAccess(token) {
    return this.isAccess(token) ? this.#botOf(this.store.grantByAccess(sha256(token))) : null;
  }

  // 모르는 토큰도 끊긴 것으로 답한다(RFC 7009). 결과: 끊은 봇의 이름 또는 undefined
  revoke(form, header) {
    const client = this.#authenticate(form, header);
    const hash = sha256(form.get("token") ?? "");
    const grant = this.store.grantByRefresh(hash) ?? this.store.grantByAccess(hash);
    if (!grant || !same(Buffer.from(grant.client), sha256(client.id))) return undefined;
    this.store.dropGrant(grant.bot);
    return grant.bot;
  }
}
