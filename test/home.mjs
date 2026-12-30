import { start } from "./helpers.mjs";
import { ORIGIN, newDevice } from "./passkey.mjs";

export const HOME = "192.168.1.20";
export const AWAY = "203.0.113.9";
export const cookieOf = (response) => response.headers["set-cookie"][0].split(";")[0];

// call은 집 안에서 온 것처럼 보낸다. headers로 덮어쓸 수 있다.
export async function startAtHome(t, { env = {}, ...options } = {}) {
  const server = await start(t, { env: { APP_BASE_URL: ORIGIN, OWNER_NETWORKS: "192.168.0.0/16,10.0.0.0/8", ...env }, ...options });
  const call = (method, target, { headers, ...rest } = {}) =>
    server.call(method, target, { headers: { "x-real-ip": HOME, ...(method === "POST" && { origin: ORIGIN }), ...headers }, ...rest });
  const challenge = async (target, headers) => (await call("POST", target, { headers })).body.challenge;
  const add = async (device, { headers, ...change } = {}) =>
    call("POST", "/passkey", { headers, body: device.create(await challenge("/passkey/start", headers), change) });
  const login = async (device, change) => call("POST", "/login", { body: device.get(await challenge("/login/start"), change) });
  return { ...server, call, challenge, add, login };
}

export async function startWithOwner(t, options) {
  const server = await startAtHome(t, options);
  const device = newDevice();
  const cookie = cookieOf(await server.add(device));
  const view = (query = "", extra) => server.call("GET", `/view${query}`, { headers: { cookie }, ...extra });
  return { ...server, device, cookie, view };
}
