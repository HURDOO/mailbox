import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

// 시험용 인증기. 브라우저가 보내는 모양의 답을 만들고, 하나씩 틀리게 바꿀 수 있다.
export const ORIGIN = "https://mailbox.example";
const sha256 = (value) => createHash("sha256").update(value).digest();
const b64 = (value) => Buffer.from(value).toString("base64url");
const UP = 0x01, UV = 0x04, AT = 0x40;

export function newDevice({ rsa = false } = {}) {
  const { publicKey, privateKey } = rsa
    ? generateKeyPairSync("rsa", { modulusLength: 2048 }) : generateKeyPairSync("ec", { namedCurve: "P-256" });
  const id = randomBytes(16);
  const clientData = (type, challenge, change) => Buffer.from(JSON.stringify({ type, challenge, origin: ORIGIN, crossOrigin: false, ...change }));
  const authData = (flags, counter, rpId) => {
    const head = Buffer.alloc(5);
    head[0] = flags;
    head.writeUInt32BE(counter, 1);
    return Buffer.concat([sha256(rpId), head]);
  };
  return {
    id: b64(id),
    create(challenge, { client, flags = UP | UV | AT, counter = 0, rpId = "mailbox.example", ...change } = {}) {
      const length = Buffer.from([0, id.length]);
      return {
        id: b64(id),
        clientData: b64(clientData("webauthn.create", challenge, client)),
        authData: b64(Buffer.concat([authData(flags, counter, rpId), Buffer.alloc(16), length, id, Buffer.from("cose")])),
        publicKey: b64(publicKey.export({ format: "der", type: "spki" })),
        ...change,
      };
    },
    get(challenge, { client, flags = UP | UV, counter = 0, rpId = "mailbox.example", key = privateKey, ...change } = {}) {
      const data = clientData("webauthn.get", challenge, client);
      const auth = authData(flags, counter, rpId);
      return {
        id: b64(id), clientData: b64(data), authData: b64(auth),
        signature: b64(sign("sha256", Buffer.concat([auth, sha256(data)]), key)), userHandle: null, ...change,
      };
    },
  };
}
