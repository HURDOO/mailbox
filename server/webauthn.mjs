import { createHash, createPublicKey, verify } from "node:crypto";

// 패스키(WebAuthn) 확인. attestation은 받지 않으므로 CBOR를 풀 일이 없고, 공개 열쇠는 브라우저의 getPublicKey()로 받는다.
export const ALGORITHMS = [-7, -257]; // ES256, RS256(Windows Hello)

const FLAGS = { present: 0x01, verified: 0x04, backupEligible: 0x08, backedUp: 0x10, attested: 0x40 };
const sha256 = (value) => createHash("sha256").update(value).digest();

export class PasskeyError extends Error {}

function need(condition, reason) {
  if (!condition) throw new PasskeyError(reason);
}

function decode(value, name) {
  need(typeof value === "string" && /^[\w-]+$/.test(value), name);
  return Buffer.from(value, "base64url");
}

function checkClientData(bytes, type, { origin, takeChallenge }) {
  let data;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new PasskeyError("client data");
  }
  // challenge를 가장 먼저 써 버려, 다른 것이 틀린 답도 다시 쓸 수 없게 한다.
  need(takeChallenge(data?.challenge), "challenge");
  need(data.type === type, "type");
  need(data.origin === origin, "origin");
  need(!data.crossOrigin && data.topOrigin === undefined, "cross origin");
}

function checkAuthData(bytes, rpId) {
  need(bytes.length >= 37, "authenticator data");
  need(bytes.subarray(0, 32).equals(sha256(rpId)), "rp id");
  const flags = bytes[32];
  need(flags & FLAGS.present, "user present");
  need(flags & FLAGS.verified, "user verified");
  need(flags & FLAGS.backupEligible || !(flags & FLAGS.backedUp), "backup flags");
  return { flags, counter: bytes.readUInt32BE(33) };
}

function readPublicKey(bytes) {
  try {
    return createPublicKey({ key: bytes, format: "der", type: "spki" });
  } catch {
    throw new PasskeyError("public key");
  }
}

export function verifyNew(answer, expected) {
  checkClientData(decode(answer.clientData, "client data"), "webauthn.create", expected);
  const authData = decode(answer.authData, "authenticator data");
  const { flags, counter } = checkAuthData(authData, expected.rpId);
  // 뒤이어 AAGUID(16) + id 길이(2) + id가 온다.
  need(flags & FLAGS.attested && authData.length > 55, "credential data");
  const length = authData.readUInt16BE(53);
  const id = authData.subarray(55, 55 + length);
  need(length > 0 && length <= 1023 && id.length === length && id.equals(decode(answer.id, "id")), "credential id");
  const publicKey = decode(answer.publicKey, "public key");
  const { asymmetricKeyType: type, asymmetricKeyDetails: details } = readPublicKey(publicKey);
  need((type === "ec" && details.namedCurve === "prime256v1") || (type === "rsa" && details.modulusLength >= 2048), "algorithm");
  return { id: id.toString("base64url"), publicKey, counter };
}

// 새 카운터를 돌려준다.
export function verifyUse(answer, passkey, expected) {
  const clientData = decode(answer.clientData, "client data");
  checkClientData(clientData, "webauthn.get", expected);
  need(passkey, "unknown passkey");
  need(answer.userHandle == null || answer.userHandle === expected.userId, "user handle");
  const authData = decode(answer.authData, "authenticator data");
  const { counter } = checkAuthData(authData, expected.rpId);
  const signed = Buffer.concat([authData, sha256(clientData)]);
  need(verify("sha256", signed, readPublicKey(passkey.publicKey), decode(answer.signature, "signature")), "signature");
  // 카운터를 쓰지 않는 패스키(대부분)는 언제나 0이다. 쓰는 것은 매번 커져야 한다.
  need((counter === 0 && passkey.counter === 0) || counter > passkey.counter, "counter");
  return counter;
}
