import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { sha256 } from "./config.mjs";
import { Store } from "./store.mjs";

const MAX_BODY = 16 * 1024;
const MAX_TEXT = 8000;
const MINUTE = 60_000;
// 1분에 받는 수. 초인종은 있는 것끼리 따로 세어, 남이 틀린 주소를 두드려도 막히지 않는다.
const LIMITS = { authFailure: 30, bellMiss: 60, bell: 60 };
const MAX_HELD = 4; // 봇 하나가 읽기와 초인종에 각각 동시에 붙들 수 있는 수

class HttpError extends Error {
  constructor(status, code, extra = {}, headers = {}) {
    super(code);
    Object.assign(this, { status, body: { error: code, ...extra }, headers });
  }
}

export function createApp(config, { now = Date.now, log = console.log } = {}) {
  const store = new Store(config, now);
  const windows = new Map();
  const held = new Map(config.bots.map(({ name }) => [name, { read: new Set(), bell: new Set() }]));
  let closing = false;

  function limit(name, max) {
    const time = now();
    let window = windows.get(name);
    if (!window || time < window.start || time >= window.start + MINUTE) {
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

  function findBot(field, value) {
    const hash = sha256(value);
    let found = null;
    for (const bot of config.bots) if (timingSafeEqual(bot[field], hash)) found = bot;
    return found;
  }

  function authenticate(req, context) {
    const key = /^Bearer ([\x21-\x7e]+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const bot = key && findBot("keyHash", key);
    if (!bot) {
      limit("authFailure", LIMITS.authFailure);
      throw new HttpError(401, "unauthorized", {}, { "www-authenticate": "Bearer" });
    }
    context.bot = bot.name;
    return bot;
  }

  // 새 말이 오거나, 시간이 다 되거나, 상대가 끊거나, 서버가 꺼지면 끝난다.
  function hold(kind, name, seconds, res) {
    const waiting = held.get(name)[kind];
    if (waiting.size >= MAX_HELD) throw tooMany("too_many_waiting", now() + 5000);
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

  function release(name) {
    for (const waiting of Object.values(held.get(name))) for (const done of [...waiting]) done();
  }

  const handlers = {
    "GET /healthz": () => {
      store.ping();
      return [200, { ok: true }];
    },

    "GET /api/me": ({ req, context }) => {
      const bot = authenticate(req, context);
      return [200, {
        name: bot.name,
        peers: config.bots.map(({ name }) => name).filter((name) => name !== bot.name),
        unread: store.unreadCount(bot.name),
        bell: `${config.baseUrl}/bell/${bot.bellId}`,
      }];
    },

    "GET /api/messages": async ({ req, res, query, context }) => {
      const { name } = authenticate(req, context);
      const seconds = waitSeconds(query);
      let messages = store.unread(name);
      if (!messages.length && seconds && !closing) {
        await hold("read", name, seconds, res);
        if (res.destroyed) return null;
        messages = store.unread(name);
      }
      return [200, { messages }];
    },

    "POST /api/messages": async ({ req, context }) => {
      const { name } = authenticate(req, context);
      const message = checkMessage(await readJson(req));
      if (message.to === name || !held.has(message.to)) throw new HttpError(404, "unknown_bot");
      const result = store.send(name, message);
      if (result.error === "too_many_messages") throw tooMany(result.error, result.retryAt);
      if (result.error === "client_id_reused") throw new HttpError(409, result.error);
      if (result.error) throw new HttpError(400, result.error);
      const body = { id: result.id, createdAt: new Date(result.createdAt).toISOString() };
      if (result.duplicate) return [200, { ...body, duplicate: true }];
      release(message.to);
      return [201, body];
    },

    "POST /api/messages/ack": async ({ req, context }) => {
      const { name } = authenticate(req, context);
      const { ids } = await readJson(req);
      const valid = Array.isArray(ids) && ids.length > 0 && ids.length <= 100 && ids.every((id) => typeof id === "string");
      if (!valid) throw new HttpError(400, "invalid_ids");
      return [200, { acked: store.ack(name, ids) }];
    },

    "GET /bell/***": async ({ res, bellId, query, context }) => {
      const bot = findBot("bellHash", bellId);
      if (!bot) {
        limit("bellMiss", LIMITS.bellMiss);
        throw new HttpError(404, "not_found");
      }
      context.bot = bot.name;
      limit(`bell:${bot.name}`, LIMITS.bell);
      const seconds = waitSeconds(query);
      if (!store.unreadCount(bot.name) && seconds && !closing) {
        await hold("bell", bot.name, seconds, res);
        if (res.destroyed) return null;
      }
      return store.unreadCount(bot.name) ? [200, { new: true }] : [204];
    },
  };

  async function handle(req, res) {
    // 경로는 적힌 그대로만 비교한다. 풀거나 정리하지 않으므로 //, .., %2f는 모두 404다.
    const [path, ...rest] = req.url.split("?");
    const bellId = /^\/bell\/([\w-]{32})$/.exec(path)?.[1];
    const route = `${req.method} ${bellId ? "/bell/***" : path}`;
    const handler = Object.hasOwn(handlers, route) ? handlers[route] : null;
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
      const query = new URLSearchParams(rest.join("?"));
      const result = await handler({ req, res, query, bellId, context });
      if (!result) return;
      [status, body] = result;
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
    res.end(body && JSON.stringify(body));
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, handle);
  server.maxConnections = 200;
  store.clean();
  const cleaner = setInterval(() => store.clean(), 60 * MINUTE);

  return {
    server,
    store,
    listen: () => new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.port, config.host, () => resolve(server.address().port));
    }),
    async close() {
      if (closing) return;
      closing = true;
      clearInterval(cleaner);
      const closed = new Promise((resolve) => server.close(resolve));
      for (const { name } of config.bots) release(name);
      const force = setTimeout(() => server.closeAllConnections(), 5000);
      await closed;
      clearTimeout(force);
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

async function readJson(req) {
  const chunks = [];
  let size = 0;
  if (Number(req.headers["content-length"]) > MAX_BODY) throw new HttpError(413, "body_too_large");
  // 도중에 멈춰도 답을 보낼 수 있게 소켓은 닫지 않는다.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, "body_too_large");
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new HttpError(400, "invalid_json");
  }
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
