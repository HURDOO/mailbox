import { createServer } from "node:http";
import { packSetting } from "../server/gmail.mjs";

export const FROM = "sender@example.com";
export const SETTING = { client_id: "test-id", client_secret: "test-client-secret", refresh_token: "test-refresh-token", from: FROM };
export const GMAIL_SEND = packSetting(SETTING);

// 가짜 Google. token과 send에 함수를 넣으면 그 답을 대신 보낸다. 함수가 null을 돌려주면 연결을 끊는다.
export async function startGoogle(t) {
  const google = { mails: [], tokens: 0, sends: 0, token: null, send: null, hold: null }; // hold가 풀릴 때까지 답하지 않는다
  const server = createServer(async (req, res) => {
    const body = Buffer.concat(await req.toArray()).toString();
    const kind = req.url === "/token" ? "token" : "send";
    await google.hold;
    let answer;
    if (kind === "token") {
      google.tokens += 1;
      google.asked = new URLSearchParams(body);
      answer = google.token ? await google.token() : [200, { access_token: `test-access-${google.tokens}`, expires_in: 3599 }];
    } else {
      google.sends += 1;
      const { raw } = JSON.parse(body);
      const mail = readMail(raw);
      answer = google.send ? await google.send({ token: req.headers.authorization, mail }) : [200, { id: "x" }];
      if (answer?.[0] === 200) google.mails.push(mail);
    }
    if (!answer) return void req.socket.destroy();
    res.writeHead(answer[0], { "content-type": "application/json", ...answer[2] });
    res.end(JSON.stringify(answer[1] ?? {}));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  google.urls = { token: `${base}/token`, send: `${base}/send` };
  return google;
}

export function readMail(raw) {
  const source = Buffer.from(raw, "base64url").toString("latin1");
  const [head, body] = source.split("\r\n\r\n");
  const headers = Object.fromEntries(head.split("\r\n").map((line) => [line.slice(0, line.indexOf(":")).toLowerCase(), line.slice(line.indexOf(":") + 2)]));
  const [, subject] = /^=\?UTF-8\?B\?([\w+/=]+)\?=$/.exec(headers.subject);
  const decode = (text) => Buffer.from(text, "base64").toString("utf8");
  return { source, headers, to: headers.to, subject: decode(subject), body: decode(body) };
}
