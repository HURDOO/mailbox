import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../server/app.mjs";
import { loadConfig } from "../server/config.mjs";

export const testKey = () => `test-${randomBytes(24).toString("hex")}`;
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function start(t, { env = {}, dataDir, options } = {}) {
  const keys = { naru: testKey(), muse: testKey(), pickle: testKey() };
  const dir = dataDir ?? mkdtempSync(path.join(tmpdir(), "mailbox-test-"));
  const config = loadConfig({
    KEY_NARU: keys.naru, KEY_MUSE: keys.muse, KEY_PICKLE: keys.pickle, STORAGE_DIR: dir, ...env,
  });
  const clock = { offset: 0 };
  const logs = [];
  const app = createApp({ ...config, port: 0 }, { now: () => Date.now() + clock.offset, log: (line) => logs.push(line), ...options });
  const port = await app.listen();
  t.after(async () => {
    await app.close();
    if (!dataDir) rmSync(dir, { recursive: true });
  });

  // fetch는 경로를 정리해 버리므로, 적은 그대로 보내는 http.request를 쓴다.
  const call = (method, target, { key, body, raw, headers = {}, signal } = {}) => new Promise((resolve, reject) => {
    const payload = raw ?? (body === undefined ? undefined : JSON.stringify(body));
    const req = request({
      host: "127.0.0.1", port, method, path: target, agent: false, signal,
      headers: { ...(key && { authorization: `Bearer ${key}` }), ...headers },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        resolve({ status: res.statusCode, headers: res.headers, text, body: text && /json/.test(res.headers["content-type"]) ? JSON.parse(text) : null });
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
  const as = (name) => {
    const key = keys[name];
    return {
      key,
      me: () => call("GET", "/api/me", { key }),
      send: (to, text, extra) => call("POST", "/api/messages", { key, body: { to, text, ...extra } }),
      read: (query = "") => call("GET", `/api/messages${query}`, { key }),
      ack: (...ids) => call("POST", "/api/messages/ack", { key, body: { ids } }),
      bell: async () => new URL((await call("GET", "/api/me", { key })).body.bell).pathname,
    };
  };
  return { app, port, call, clock, logs, keys, dir, naru: as("naru"), muse: as("muse"), pickle: as("pickle") };
}
