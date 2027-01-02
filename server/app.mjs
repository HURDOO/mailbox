import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { isIP } from "node:net";
import { Bots, guideFor, mailChangeGuide } from "./bots.mjs";
import { Gmail } from "./gmail.mjs";
import { Mailer } from "./mailer.mjs";
import { answerMcp, parseError } from "./mcp.mjs";
import { OAuth, OAuthError, placeOf, problemPage, waitPage } from "./oauth.mjs";
import { CLEAR_COOKIE, Owner, PAGES } from "./owner.mjs";
import { Store } from "./store.mjs";
import { POLL_GAP, Waits } from "./waits.mjs";
import { PasskeyError } from "./webauthn.mjs";

const MAX_BODY = 16 * 1024;
// MCP는 겉봉이 붙고 한글을 \uXXXX(6바이트)로 보내는 클라이언트도 있다. 안에 든 내용은 풀어서 MAX_BODY로 잰다.
const MAX_MCP_BODY = 64 * 1024;
const MAX_TEXT = 8000;
const MINUTE = 60_000;
// 1분에 받는 수. 초인종은 있는 것끼리 따로 세어, 남이 틀린 주소를 두드려도 막히지 않는다.
const LIMITS = { authFailure: 30, bellMiss: 60, bell: 60, passkeyStart: 30, passkeyFailure: 30, codeFailure: 30,
  connectOpen: 10, connectMiss: 60, tokenFailure: 60, accessFailure: 60 }; // connectOpen은 접속한 주소마다
const MAX_HELD = 4; // 봇 하나가 읽기와 초인종에 각각 동시에 붙들 수 있는 수
const MAX_SENT = 10; // 내 정보에 상태를 보일 보낸 말의 수. 여러 상대에게 한 번씩 보낸 것까지 담기고, 2KB를 넘지 않는다.
const MAX_VIEWERS = 8; // 동시에 열어 둘 수 있는 owner 화면 수
const BELL_GAP = 10_000; // 초인종을 다시 누르러 오는 사이. 이 동안은 계속 기다리는 것으로 본다.
const SAVE_VISITS_EVERY = 5 * MINUTE; // SD 카드에 너무 자주 쓰지 않는다.

class HttpError extends Error {
  constructor(status, code, extra = {}, headers = {}) {
    super(code);
    Object.assign(this, { status, body: { error: code, ...extra }, headers });
  }
}

export function createApp(config, { now = Date.now, log = console.log, google, mailPauses } = {}) {
  const store = new Store(config, now);
  const windows = new Map();
  const bots = new Bots(store, config.legacyKeys, now);
  const waits = new Waits(store, now);
  const owner = new Owner(config, store, now);
  const oauth = new OAuth(config, store, bots, now);
  if (owner.wiped) log(`${new Date(now()).toISOString()} passkeys reset`);
  const gmail = config.gmail.setting ? new Gmail(config.gmail.setting, { now, ...google }) : null;
  const mailer = new Mailer({
    gmail, bots, store, now, changed, pauses: mailPauses, log: (line) => log(`${new Date(now()).toISOString()} ${line}`),
  });
  const viewers = new Set();
  const boot = randomUUID();
  let changes = 0;
  let closing = false;

  function limit(name, max) {
    const time = now();
    let window = windows.get(name);
    if (!window || time < window.start || time >= window.start + MINUTE) {
      // 접속한 주소마다 세는 것이 있어, 많아지면 지난 것을 버린다.
      if (windows.size > 500) for (const [key, { start }] of windows) if (time >= start + MINUTE) windows.delete(key);
      window = { start: time, count: 0 };
      windows.set(name, window);
    }
    window.count += 1;
    if (window.count > max) throw tooMany("too_many_requests", window.start + MINUTE);
  }

  function tooMany(code, retryAt) {
    const seconds = Math.max(1, Math.ceil((retryAt - now()) / 1000));
    return new HttpError(429, code, { retryAt: new Date(retryAt).toISOString() }, { "retry-after": seconds });
  }

  const bearerOf = (req) => /^Bearer ([\x21-\x7e]+)$/i.exec(req.headers.authorization ?? "")?.[1];

  // 봇의 열쇠는 어디서나, OAuth의 토큰은 /mcp에서만 통한다. /mcp만 byToken을 준다.
  function identify(req, context, byToken = () => null, failed = keyFailed) {
    const key = bearerOf(req);
    const bot = key && (bots.byKey(key) ?? byToken(key));
    if (!bot) throw failed(req);
    context.bot = bot.name;
    return bot;
  }

  function authenticate(req, context) {
    const bot = identify(req, context);
    visit(bot);
    changed();
    return bot;
  }

  const unauthorized = () => new HttpError(401, "unauthorized", {}, { "www-authenticate": "Bearer" });

  function keyFailed() {
    limit("authFailure", LIMITS.authFailure);
    return unauthorized();
  }

  // 헤더 없이 온 것은 무엇을 대 본 것이 아니라 안내를 받으러 온 것이라 세지 않는다.
  // 토큰은 열쇠와 따로 세어, 남이 틀린 열쇠를 쏟아부어도 만료된 토큰이 안내를 받게 한다.
  function mcpFailed(req) {
    if (oauth.isAccess(bearerOf(req) ?? "")) limit("accessFailure", LIMITS.accessFailure);
    else if (req.headers.authorization !== undefined) return keyFailed();
    return mcpUnauthorized(req);
  }

  // OAuth를 쓰라는 말은 헤더 없이 왔거나 우리 토큰을 가져온 쪽에만 한다.
  // 틀린 열쇠를 헤더로 가져온 기존 커넥터는 전과 똑같은 답을 받아, OAuth를 하려 들지 않는다.
  function mcpUnauthorized(req) {
    const isToken = oauth.isAccess(bearerOf(req) ?? "");
    if (req.headers.authorization !== undefined && !isToken) return unauthorized();
    const challenge = `Bearer ${isToken ? 'error="invalid_token", ' : ""}resource_metadata="${oauth.resourceMetadata}"`;
    return new HttpError(401, "unauthorized", {}, { "www-authenticate": challenge });
  }

  // 기다리거나 본문을 받는 사이에 열쇠가 바뀌거나 봇이 빠졌으면 거기서 멈춘다.
  function stillCurrent(bot) {
    if (!bots.isCurrent(bot)) throw unauthorized();
  }

  function requireOwner(req, context) {
    if (!owner.hasCookie(req.headers.cookie)) throw new HttpError(401, "unauthorized", { registered: owner.registered });
    context.bot = "owner";
  }

  // 첫 패스키는 누구나(내부망에서) 만들 수 있고, 그 뒤로는 들어와 있는 기기에서만 더할 수 있다.
  function requireMayAdd(req, context) {
    if (owner.registered && !owner.hasCookie(req.headers.cookie)) throw new HttpError(403, "passkey_exists");
    context.bot = "owner";
  }

  function checkPasskey(check) {
    try {
      return check();
    } catch (error) {
      if (!(error instanceof PasskeyError)) throw error;
      limit("passkeyFailure", LIMITS.passkeyFailure);
      throw new HttpError(401, "passkey_rejected");
    }
  }

  // nginx가 X-Real-IP를 실제 접속 주소로 덮어쓴다. X-Forwarded-For는 바깥에서 적은 값이 섞이므로 보지 않는다.
  // 헤더가 없거나 여러 개(Node가 쉼표로 잇는다)이거나 주소가 아니면 바깥이다.
  function isInside(req) {
    const address = req.headers["x-real-ip"] ?? "";
    const version = isIP(address);
    return version > 0 && config.ownerNetworks.check(address, `ipv${version}`);
  }

  function visit(bot, bell = false) {
    bot.seenAt = now();
    if (bell) bot.bellAt = bot.seenAt;
    bot.dirty = true;
  }

  function saveVisits() {
    for (const bot of bots.list()) {
      if (bot.dirty) store.saveVisit(bot.name, bot);
      bot.dirty = false;
    }
  }

  const isWaiting = (bot) => bot.held.bell.size > 0 || now() < bot.bellUntil;

  // 열려 있는 owner 화면에 달라진 것이 있다고 알린다.
  function changed() {
    changes += 1;
    for (const done of [...viewers]) done();
  }

  // 새 말이 오거나, 시간이 다 되거나, 상대가 끊거나, 서버가 꺼지면 끝난다.
  function hold(waiting, max, seconds, res) {
    if (waiting.size >= max) throw tooMany("too_many_waiting", now() + 5000);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        res.off("close", done);
        waiting.delete(done);
        resolve();
      };
      const timer = setTimeout(done, seconds * 1000);
      res.on("close", done);
      waiting.add(done);
    });
  }

  function release(bot) {
    for (const waiting of Object.values(bot.held)) for (const done of [...waiting]) done();
  }

  // 봇이 하는 일 넷. /api/와 /mcp가 같은 것을 쓴다. 누구인지는 열쇠로 정해 넘긴다.
  const actions = {
    me(bot) {
      const peers = bots.peersOf(bot);
      return {
        name: bot.name,
        peers: peers.map(({ name }) => name),
        outsidePeers: peers.filter(({ person }) => person !== bot.person).map(({ name }) => name), // 다른 사람의 봇
        unread: store.unreadCount(bot.name),
        bell: `${config.baseUrl}/bell/${bot.bellId}`,
        sent: store.sent(bot.name, peers.map(({ name }) => name), MAX_SENT),
      };
    },

    read(bot) {
      const { messages, upTo, more, fresh } = store.unread(bot.name);
      // 적지 못해도 글은 내보낸다. 다음에 읽을 때 다시 적어 본다.
      if (fresh) {
        try {
          store.see(bot.name, upTo);
          changed(); // 화면에만 알린다. 보낸 봇은 깨우지 않는다.
        } catch (error) {
          log(`${new Date(now()).toISOString()} error seen ${error.code ?? error.name}`);
        }
      }
      mailer.read(bot, upTo, more);
      return { messages };
    },

    send(bot, input) {
      const message = checkMessage(input);
      // 보이지 않는 상대는 없는 상대와 같다. 다른 무엇보다 먼저 보아 뒤의 오류로도 드러나지 않게 한다.
      const peer = bots.peer(bot, message.to);
      if (!peer) throw new HttpError(404, "unknown_bot");
      const result = store.send(bot.name, message);
      if (result.error === "too_many_messages") throw tooMany(result.error, result.retryAt);
      if (result.error === "client_id_reused") throw new HttpError(409, result.error);
      if (result.error) throw new HttpError(400, result.error);
      const sent = { id: result.id, createdAt: new Date(result.createdAt).toISOString() };
      if (result.duplicate) return { ...sent, duplicate: true };
      release(peer);
      changed();
      // 답을 붙들지 않는다. 읽기를 기다리던 봇은 그 전에 읽어 가므로 메일을 받지 않는다.
      setImmediate(() => mailer.check());
      return sent;
    },

    ack({ name }, { ids }) {
      const valid = Array.isArray(ids) && ids.length > 0 && ids.length <= 100 && ids.every((id) => typeof id === "string");
      if (!valid) throw new HttpError(400, "invalid_ids");
      const acked = store.ack(name, ids);
      changed();
      return { acked };
    },
  };

  // 브라우저가 붙이는 Origin은 우리 주소와 Claude, Gemini의 것만 받는다. 서버끼리 부를 때는 보통 없다.
  const origins = new Set([new URL(config.baseUrl).origin, "https://claude.ai", "https://claude.com", "https://gemini.google.com"]);

  // 도구가 거절한 것은 봇이 읽고 고칠 수 있게 결과로 돌려준다.
  function useTool(bot, action, input) {
    try {
      if (Buffer.byteLength(JSON.stringify(input)) > MAX_BODY) throw new HttpError(413, "body_too_large");
      return { value: actions[action](bot, input) };
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return { value: error.body, failed: true };
    }
  }

  // 물어보러 온 것은 초인종을 누르러 온 것과 같다. 다음에 물어볼 때까지 기다리는 것으로 본다.
  function showWait(bot, wait) {
    if (wait) {
      visit(bot, !wait.outcome);
      bot.bellUntil = wait.outcome ? 0 : now() + POLL_GAP;
      changed();
    }
    return wait;
  }

  // 커넥터는 봇이 쓰지 않아도 연결하고 도구 목록을 받으러 온다. 도구를 부른 것만 다녀간 것으로 친다.
  const serve = (bot, connected) => ({
    useTool(action, input) {
      visit(bot);
      changed();
      const result = useTool(bot, action, input);
      // 초인종 주소는 봇의 열쇠에서 나와 연결을 끊어도 통하므로, OAuth로 이은 쪽에는 주지 않는다.
      if (connected && action === "me") delete result.value.bell;
      return result;
    },
    startWait() {
      visit(bot);
      changed();
      const result = waits.start(bot);
      showWait(bot, result.wait);
      return result;
    },
    getWait: (id) => showWait(bot, waits.get(bot, id)),
    cancelWait: (id) => showWait(bot, waits.cancel(bot, id)),
  });

  async function mcp({ req, context }) {
    const { origin } = req.headers;
    if (origin !== undefined && !origins.has(origin)) throw new HttpError(403, "forbidden_origin");
    // Gemini가 헤더 없는 HEAD로 401을 확인한다는 기록이 있다.
    if (req.method === "HEAD" && req.headers.authorization === undefined) throw mcpUnauthorized(req);
    if (req.method !== "POST") throw new HttpError(405, "method_not_allowed", {}, { allow: "POST" });
    const byToken = (token) => oauth.byAccess(token);
    const bot = identify(req, context, byToken, mcpFailed);
    let body;
    try {
      body = await readBody(req, MAX_MCP_BODY);
    } catch (error) {
      if (error.body?.error === "invalid_json") return parseError();
      throw error;
    }
    stillCurrent(bot);
    const key = bearerOf(req);
    const connected = !bots.byKey(key);
    if (connected && !byToken(key)) throw mcpUnauthorized(req); // 본문을 받는 사이에 끊겼다
    return answerMcp(req.headers, body, serve(bot, connected));
  }

  const CONNECT_PROBLEMS = {
    client: [400, "이 연결 요청은 받을 수 없어요. Gemini에서 처음부터 다시 연결해 주세요."],
    busy: [429, "지금은 연결 요청이 너무 많아요. 잠시 뒤에 다시 해 주세요."],
  };

  // OAuth의 오류도 {"error":"코드"}다. 틀린 것만 세므로 올바른 요청은 막히지 않는다.
  async function grantWith(req, act) {
    const form = new URLSearchParams((await readBytes(req, MAX_BODY)).toString());
    try {
      return act(form, req.headers.authorization);
    } catch (error) {
      if (!(error instanceof OAuthError)) throw error;
      limit("tokenFailure", LIMITS.tokenFailure);
      throw new HttpError(error.status, error.code, {}, error.headers);
    }
  }

  const handlers = {
    "GET /.well-known/oauth-authorization-server": () => [200, oauth.serverMetadata()],
    "GET /.well-known/oauth-protected-resource": () => [200, oauth.protectedResource()],
    "GET /.well-known/oauth-protected-resource/mcp": () => [200, oauth.protectedResource()],

    "POST /oauth/register": async ({ req }) => {
      const input = await readJson(req);
      try {
        return [201, oauth.register(input)];
      } catch (error) {
        if (!(error instanceof OAuthError)) throw error;
        throw new HttpError(error.status, error.code);
      }
    },

    // 사람의 브라우저가 연다. 잘못된 것도 글로 답한다.
    "GET /oauth/authorize": ({ req, query }) => {
      const place = placeOf(req.headers["x-real-ip"] ?? "");
      try {
        limit(`connect:${place}`, LIMITS.connectOpen);
      } catch (error) {
        return problemPage(429, CONNECT_PROBLEMS.busy[1], error.headers);
      }
      const { problem, redirect, ...opened } = oauth.open(query, place);
      if (problem) return problemPage(...CONNECT_PROBLEMS[problem]);
      if (redirect) return [302, undefined, { location: redirect }];
      changed();
      return waitPage(opened);
    },

    // 승인 페이지가 owner의 답을 기다린다. 페이지에만 있는 비밀값으로 찾으므로 다른 브라우저는 받을 수 없다.
    "POST /oauth/wait": async ({ req, res }) => {
      const { secret } = await readJson(req);
      const find = () => {
        const request = oauth.find(secret);
        if (request) return request;
        limit("connectMiss", LIMITS.connectMiss);
        throw new HttpError(404, "not_found");
      };
      const request = find();
      if (request.state === "waiting" && !closing) await hold(request.held, 2, 25, res);
      return res.destroyed ? null : [200, { redirect: oauth.answer(find()) }];
    },

    "POST /oauth/token": async ({ req, query, context }) => {
      const { bot, answer } = await grantWith(req, (form, header) => oauth.token(form, query, header));
      context.bot = bot.name;
      changed();
      return [200, answer];
    },

    "POST /oauth/revoke": async ({ req, context }) => {
      const name = await grantWith(req, (form, header) => oauth.revoke(form, header));
      if (name) {
        context.bot = name;
        changed();
      }
      return [200, {}];
    },

    "GET /healthz": () => {
      store.ping();
      return [200, { ok: true }];
    },

    "GET /api/me": ({ req, context }) => {
      const bot = authenticate(req, context);
      return [200, actions.me(bot)];
    },

    "GET /api/messages": async ({ req, res, query, context }) => {
      const bot = authenticate(req, context);
      const seconds = waitSeconds(query);
      if (seconds && !store.unreadCount(bot.name) && !closing) {
        await hold(bot.held.read, MAX_HELD, seconds, res);
        if (res.destroyed) return null;
        stillCurrent(bot);
      }
      return [200, actions.read(bot)];
    },

    "POST /api/messages": async ({ req, context }) => {
      const bot = authenticate(req, context);
      const input = await readJson(req);
      stillCurrent(bot);
      const sent = actions.send(bot, input);
      return [sent.duplicate ? 200 : 201, sent];
    },

    "POST /api/messages/ack": async ({ req, context }) => {
      const bot = authenticate(req, context);
      const input = await readJson(req);
      stillCurrent(bot);
      return [200, actions.ack(bot, input)];
    },

    // 번호를 열쇠로 바꾼다. 열쇠만 글로 답해, 봇의 명령이 그대로 파일에 저장한다.
    "POST /claim": async ({ req, res, context }) => {
      const { code } = await readJson(req);
      if (res.destroyed) return null;
      const { error, bot, key, replaced } = bots.claim(code);
      if (error) {
        limit("codeFailure", LIMITS.codeFailure);
        throw new HttpError(403, "invalid_code");
      }
      context.bot = bot.name;
      release(replaced);
      changed();
      return [200, key, { "content-type": "text/plain; charset=utf-8" }];
    },

    "GET /bell/***": async ({ res, bellId, query, context }) => {
      const bot = bots.byBell(bellId);
      if (!bot) {
        limit("bellMiss", LIMITS.bellMiss);
        throw new HttpError(404, "not_found");
      }
      context.bot = bot.name;
      limit(`bell:${bot.name}`, LIMITS.bell);
      const seconds = waitSeconds(query);
      const wasWaiting = isWaiting(bot);
      visit(bot, true);
      let waited = false;
      if (!store.unreadCount(bot.name) && seconds && !closing) {
        const holding = hold(bot.held.bell, MAX_HELD, seconds, res);
        if (!wasWaiting) changed();
        await holding;
        if (!bots.isCurrent(bot)) throw new HttpError(404, "not_found");
        visit(bot, true);
        waited = !res.destroyed;
      }
      const ringing = store.unreadCount(bot.name) > 0;
      bot.bellUntil = waited && !ringing ? now() + BELL_GAP : 0;
      if (!isWaiting(bot)) changed();
      if (res.destroyed) return null;
      return ringing ? [200, { new: true }] : [204];
    },
  };

  function checkResult(result) {
    if (result.error) throw new HttpError({ unknown_bot: 404, name_taken: 409, label_taken: 409, name_used: 409 }[result.error] ?? 400, result.error);
    return result;
  }

  // 새 열쇠나 번호는 이 답에만 한 번 나간다. 번호는 안내 안에만 있다.
  function answerKey(result, status, renewed) {
    const { bot, key, code, replaced } = checkResult(result);
    if (replaced) release(replaced);
    changed();
    if (!bot) return [status, { ok: true }];
    const { name, label } = bot;
    const guide = guideFor(bot, {
      baseUrl: config.baseUrl, renewed, code, from: bot.mail.to && gmail?.from, peer: actions.me(bot).peers[0],
    });
    return [status, { name, label, ...(key && { key }), guide }];
  }

  function changeMail({ name, mail }) {
    const { bot } = checkResult(bots.setMail(name, mail));
    changed();
    mailer.check();
    return [200, { label: bot.label, ...(bot.mail.to && gmail && { guide: mailChangeGuide(bot, gmail.from) }) }];
  }

  function changeLinks({ name, links }) {
    checkResult(bots.setLinks(name, links));
    changed();
    return [200, { ok: true }];
  }

  // Gemini 쪽 페이지에 나온 번호를 owner가 적어 고른다. name이 없으면 거절이다.
  function decideConnect({ number, name }, approve) {
    const bot = approve ? bots.get(name) : null;
    if (approve && !bot) throw new HttpError(404, "unknown_bot");
    const request = oauth.decide(number, bot);
    if (!request) throw new HttpError(404, "unknown_number");
    for (const done of [...request.held]) done();
    changed();
    return [200, { ok: true }];
  }

  function disconnect({ name }) {
    if (!bots.has(name)) throw new HttpError(404, "unknown_bot");
    oauth.disconnect(name);
    changed();
    return [200, { ok: true }];
  }

  async function testMail({ name }) {
    const bot = bots.get(name);
    if (!bot) throw new HttpError(404, "unknown_bot");
    if (!bot.mail.to) throw new HttpError(400, "no_mail");
    if (!gmail) throw new HttpError(409, "mail_off");
    return [200, { problem: await mailer.test(bot) }];
  }

  async function manage(req, context, act) {
    requireOwner(req, context);
    const input = await readJson(req);
    requireOwner(req, context);
    return act(input);
  }

  // owner 화면. 내부망이 아니면 아래 경로는 아예 없는 것과 같다.
  const ownerHandlers = {
    ...Object.fromEntries(Object.entries(PAGES).map(([path, [body, headers]]) => [`GET ${path}`, () => [200, body, headers]])),

    "POST /passkey/start": ({ req, context }) => {
      requireMayAdd(req, context);
      limit("passkeyStart", LIMITS.passkeyStart);
      return [200, owner.startAdding()];
    },

    "POST /passkey": async ({ req, context }) => {
      const answer = await readJson(req);
      // 여기부터는 끊기지 않고 이어지므로, 둘이 동시에 첫 패스키를 만들 수 없다.
      requireMayAdd(req, context);
      checkPasskey(() => owner.add(answer));
      return [200, { ok: true }, { "set-cookie": owner.newCookie() }];
    },

    "POST /login/start": () => {
      limit("passkeyStart", LIMITS.passkeyStart);
      return [200, owner.startLogin()];
    },

    "POST /login": async ({ req, context }) => {
      const answer = await readJson(req);
      checkPasskey(() => owner.login(answer));
      context.bot = "owner";
      return [200, { ok: true }, { "set-cookie": owner.newCookie() }];
    },

    "POST /logout": ({ req, context }) => {
      requireOwner(req, context);
      return [200, { ok: true }, { "set-cookie": CLEAR_COOKIE }];
    },

    "POST /bots": ({ req, context }) => manage(req, context, (input) => answerKey(bots.add(input), 201, false)),
    "POST /bots/key": ({ req, context }) => manage(req, context, ({ name, code }) => answerKey(code ? bots.issueCode(name) : bots.renew(name), 200, true)),
    "POST /bots/remove": ({ req, context }) => manage(req, context, ({ name }) => answerKey(bots.remove(name), 200)),
    "POST /bots/links": ({ req, context }) => manage(req, context, changeLinks),
    "POST /bots/disconnect": ({ req, context }) => manage(req, context, disconnect),
    "POST /connect": ({ req, context }) => manage(req, context, (input) => decideConnect(input, true)),
    "POST /connect/deny": ({ req, context }) => manage(req, context, (input) => decideConnect(input, false)),
    "POST /bots/mail": ({ req, context }) => manage(req, context, changeMail),
    "POST /bots/mail/test": ({ req, context }) => manage(req, context, testMail),

    // 화면에 보일 모든 것. rev가 그대로면 달라질 때까지 붙들고 있는다.
    "GET /view": async ({ req, res, query, context }) => {
      requireOwner(req, context);
      const seconds = waitSeconds(query);
      const pair = readPair(query);
      const after = readSeq(query, "after", 0);
      const from = readSeq(query, "from", after); // 화면에 그려 둔 첫 말
      if (seconds && query.get("rev") === `${boot}.${changes}` && !closing) {
        await hold(viewers, MAX_VIEWERS, seconds, res);
        if (res.destroyed) return null;
      }
      const codes = store.codes();
      const grants = store.grants();
      return [200, {
        rev: `${boot}.${changes}`,
        now: now(),
        mail: { from: gmail?.from ?? null, problem: config.gmail.problem ?? null },
        connecting: oauth.waitingCount, // 승인을 기다리는 수. 번호는 Gemini 쪽 페이지에만 보인다.
        bots: bots.list().map((bot) => {
          const { name, label, createdAt, seenAt, bellAt, mail, person } = bot;
          return {
            name, label, createdAt, seenAt, bellAt, waiting: isWaiting(bot), unread: store.unreadCount(name),
            mail: mail.to && { to: mail.to, sentAt: mail.sentAt, problem: mailer.limited(mail) ? "limit" : mail.problem },
            code: codes.get(name) ?? null,
            connectedAt: grants.get(name) ?? null, // OAuth로 이은 때
            person, // 다른 사람의 봇이면 그 사람을 부르는 이름. 이 화면에만 나간다.
            links: bots.peersOf(bot).filter((peer) => peer.person !== person).map((peer) => peer.name),
          };
        }),
        names: bots.names(), // 뺀 봇의 이름도 들어 있다
        pairs: store.pairs(),
        // unread는 이 이미지로 바뀔 때 이미 열려 있던 화면이 쓴다.
        ...(pair && { ...store.page(pair, { after }), states: store.states(pair, from, after), unread: store.unreadBetween(pair) }),
      }];
    },

    "GET /view/older": ({ req, query, context }) => {
      requireOwner(req, context);
      const pair = readPair(query);
      if (!pair) throw new HttpError(400, "invalid_pair");
      return [200, store.page(pair, { before: readSeq(query, "before") })];
    },
  };

  async function handle(req, res) {
    // 경로는 적힌 그대로만 비교한다. 풀거나 정리하지 않으므로 //, .., %2f는 모두 404다.
    const [path, ...rest] = req.url.split("?");
    const bellId = /^\/bell\/([\w-]{32})$/.exec(path)?.[1];
    const route = `${req.method} ${bellId ? "/bell/***" : path}`;
    const forOwner = Object.hasOwn(ownerHandlers, route) && isInside(req);
    const handler = path === "/mcp" ? mcp : Object.hasOwn(handlers, route) ? handlers[route] : forOwner ? ownerHandlers[route] : null;
    const context = { bot: "-" };
    res.on("close", () => {
      if (route === "GET /healthz" && res.statusCode === 200) return;
      const status = res.writableFinished ? res.statusCode : 499;
      // 모르는 경로에는 무엇이 들어 있을지 몰라 적지 않는다.
      log(`${new Date(now()).toISOString()} ${handler ? route : `${req.method} (other)`} ${status} ${context.bot}`);
    });

    let status, body, headers = {};
    try {
      if (!handler) throw new HttpError(404, "not_found");
      // 같은 도메인의 다른 앱은 SameSite 쿠키로 막히지 않는다. 우리 화면이 보낸 것만 받는다.
      if (forOwner && req.method === "POST" && req.headers.origin !== owner.site.origin) throw new HttpError(403, "forbidden_origin");
      const query = new URLSearchParams(rest.join("?"));
      const result = await handler({ req, res, query, bellId, context });
      if (!result) return;
      [status, body, headers = {}] = result;
    } catch (error) {
      if (res.destroyed) return;
      if (error instanceof HttpError) ({ status, body, headers } = error);
      else {
        log(`${new Date(now()).toISOString()} error ${error.code ?? error.name}`);
        [status, body] = [500, { error: "internal" }];
      }
    }
    // 본문을 다 받지 않고 답할 때와 꺼지는 중에는 연결을 닫는다.
    if (closing || !req.complete) headers = { ...headers, connection: "close" };
    res.writeHead(status, {
      "cache-control": "no-store",
      ...(body && { "content-type": "application/json; charset=utf-8" }),
      ...headers,
    });
    res.end(typeof body === "string" ? body : body && JSON.stringify(body));
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, handle);
  server.maxConnections = 200;
  store.clean();
  const cleaner = setInterval(() => store.clean(), 60 * MINUTE);
  const saver = setInterval(saveVisits, SAVE_VISITS_EVERY);
  const mailTimer = setInterval(() => mailer.check(), MINUTE);
  mailer.check(); // 꺼져 있던 사이에 보낼 때가 된 것

  return {
    server,
    store,
    mailer,
    listen: () => new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.port, config.host, () => resolve(server.address().port));
    }),
    async close() {
      if (closing) return;
      closing = true;
      clearInterval(cleaner);
      clearInterval(saver);
      clearInterval(mailTimer);
      const closed = new Promise((resolve) => server.close(resolve));
      for (const bot of bots.list()) release(bot);
      oauth.release();
      changed();
      const force = setTimeout(() => server.closeAllConnections(), 5000);
      await mailer.close();
      await closed;
      clearTimeout(force);
      saveVisits();
      store.close();
    },
  };
}

function waitSeconds(query) {
  const values = query.getAll("wait");
  if (!values.length) return 0;
  if (values.length > 1 || !/^\d{1,2}$/.test(values[0]) || Number(values[0]) > 25) {
    throw new HttpError(400, "invalid_wait");
  }
  return Number(values[0]);
}

function readPair(query) {
  const value = query.get("pair");
  if (value === null) return null;
  if (!/^[a-z][a-z0-9-]{1,19},[a-z][a-z0-9-]{1,19}$/.test(value)) throw new HttpError(400, "invalid_pair");
  return value.split(",");
}

function readSeq(query, name, fallback) {
  const value = query.get(name) ?? fallback;
  if (!/^\d{1,15}$/.test(value)) throw new HttpError(400, `invalid_${name}`);
  return Number(value);
}

async function readBytes(req, max) {
  const chunks = [];
  let size = 0;
  if (Number(req.headers["content-length"]) > max) throw new HttpError(413, "body_too_large");
  // 도중에 멈춰도 답을 보낼 수 있게 소켓은 닫지 않는다.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > max) throw new HttpError(413, "body_too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readBody(req, max) {
  const bytes = await readBytes(req, max);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new HttpError(400, "invalid_json");
  }
}

async function readJson(req) {
  const value = await readBody(req, MAX_BODY);
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "invalid_json");
  return value;
}

function checkMessage({ to, text, replyTo, clientId }) {
  if (typeof to !== "string") throw new HttpError(400, "invalid_to");
  if (typeof text !== "string" || !text.trim() || !text.isWellFormed() || text.includes("\0")) {
    throw new HttpError(400, "invalid_text");
  }
  if ([...text].length > MAX_TEXT) throw new HttpError(400, "text_too_long");
  if (replyTo != null && typeof replyTo !== "string") throw new HttpError(400, "unknown_reply_to");
  if (clientId != null && !(typeof clientId === "string" && /^[\w.:-]{1,64}$/.test(clientId))) {
    throw new HttpError(400, "invalid_client_id");
  }
  return { to, text, replyTo: replyTo ?? null, clientId: clientId ?? null };
}
