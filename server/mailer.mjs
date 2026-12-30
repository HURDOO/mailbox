import { setTimeout as sleep } from "node:timers/promises";
import { MailError } from "./gmail.mjs";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export const DAILY_MAILS = 50;

// 봇마다의 알림 상태. DB에 그대로 저장해 다시 떠도 이어진다.
//   seen   봇이 읽어 간 마지막 말의 seq. 이보다 뒤의 안 읽은 말만 알린다.
//   count  봇이 읽으러 오지 않은 동안 보낸 수
//   mailed 마지막 메일을 보낼 때 있던 마지막 말의 seq. 두 통을 보낸 뒤에는 이보다 새로운 말만 알린다.
//   next   다음에 보내도 되는 때
//   since, used  하루 한도를 세기 시작한 때와 그 뒤로 쓴 수
export const newMail = (to, { seen = 0, since = 0, used = 0, sentAt = null } = {}) =>
  ({ to, seen, count: 0, mailed: 0, next: 0, since, used, sentAt, problem: null });

export class Mailer {
  #busy = new Map(); // 보내는 중인 mail → Promise
  #stop = new AbortController();

  constructor({ gmail, bots, store, now, log, changed, pauses = [2000, 10_000, 30_000] }) {
    Object.assign(this, { gmail, bots, store, now, log, changed, pauses });
  }

  #save(name, mail) {
    // 주소를 바꾸거나 봇을 뺐으면 옛 상태로 덮어쓰지 않는다.
    if (this.bots.get(name)?.mail === mail) this.store.saveMail(name, mail);
  }

  #isWaiting(name, mail) {
    return this.bots.get(name)?.mail === mail && this.store.hasUnread(name, mail.seen);
  }

  // 두 통까지는 안 읽은 말이 있으면, 그 뒤로는 마지막 메일 다음에 온 말이 있어야 보낸다.
  #isDue(name, mail) {
    const after = mail.count < 2 ? mail.seen : Math.max(mail.seen, mail.mailed);
    return this.now() >= mail.next && this.store.hasUnread(name, after);
  }

  limited(mail) {
    return mail.used >= DAILY_MAILS && this.now() >= mail.since && this.now() < mail.since + DAY;
  }

  #spend(mail) {
    if (this.limited(mail)) return false;
    const now = this.now();
    if (now < mail.since || now >= mail.since + DAY) Object.assign(mail, { since: now, used: 0 });
    mail.used += 1;
    return true;
  }

  // 봇이 읽어 갔다. 남은 것이 있으면(more) 이어서 읽을 것이므로 1시간 뒤에 한 번만 알린다.
  read({ name, mail }, upTo, more) {
    if (!mail.to) return;
    const seen = Math.max(mail.seen, upTo);
    if (!more && seen === mail.seen && !mail.count && mail.next === 0) return; // 달라진 것이 없으면 쓰지 않는다
    Object.assign(mail, { seen }, more ? { count: 1, next: this.now() + HOUR } : { count: 0, next: 0 });
    this.#save(name, mail);
  }

  // 보낼 것이 있는 봇에게 보내기 시작한다. 새 말이 올 때와 1분마다 부른다.
  check() {
    if (!this.gmail || this.#stop.signal.aborted) return;
    try {
      for (const { name, mail } of this.bots.list()) {
        if (!mail.to || this.#busy.has(mail)) continue;
        if (!this.store.hasUnread(name, mail.seen)) {
          if (mail.count || mail.next !== 0) {
            Object.assign(mail, { count: 0, next: 0 });
            this.#save(name, mail);
          }
        } else if (this.#isDue(name, mail) && this.#spend(mail)) {
          this.#busy.set(mail, this.#notify(name, mail).catch((error) => this.#logError(error)).finally(() => {
            this.#busy.delete(mail);
            this.check();
          }));
        }
      }
    } catch (error) {
      this.#logError(error);
    }
  }

  async #notify(name, mail) {
    // 먼저 적어 두어, 보내는 도중에 꺼져도 다시 떠서 같은 말로 또 보내지 않는다.
    const { count: before, mailed } = mail;
    const count = before + 1;
    Object.assign(mail, { count, mailed: this.store.lastSeq(), next: this.now() + HOUR });
    this.#save(name, mail);
    const giveBack = (next) => {
      if (mail.count === count) Object.assign(mail, { count: before, mailed, next });
    };
    for (let tries = 0; ; tries += 1) {
      const error = await this.#send(name, mail);
      const pause = Math.max(this.pauses[tries] ?? 0, error?.after ?? 0);
      const giveUp = !error?.retry || tries >= this.pauses.length || pause > MINUTE;
      if (giveUp) {
        // 보내지 못한 것은 보낸 수에서 빼고 1시간 뒤에 다시 한다.
        if (error && error.kind !== "unclear") giveBack(this.now() + HOUR);
        break;
      }
      await sleep(pause, null, { signal: this.#stop.signal }).catch(() => {});
      if (this.#stop.signal.aborted || !this.#isWaiting(name, mail)) {
        giveBack(0);
        break;
      }
    }
    this.#save(name, mail);
  }

  // 한 번 보내 보고 결과를 적는다. 됐으면 null, 아니면 MailError
  async #send(name, mail) {
    let problem = null;
    try {
      await this.gmail.send(mail.to, this.#stop.signal);
      mail.sentAt = this.now();
    } catch (error) {
      if (!(error instanceof MailError)) throw error;
      problem = error;
    }
    // 꺼지느라 끊긴 것은 문제로 적지 않는다.
    if (!problem || !this.#stop.signal.aborted) {
      mail.problem = problem?.kind ?? null;
      this.log(`mail ${problem ? `failed ${problem.kind}` : "sent"} ${name}`);
      this.changed();
    }
    return problem;
  }

  // 결과: 보냈으면 null, 아니면 까닭
  async test({ name, mail }) {
    if (!this.#spend(mail)) return "limit";
    this.#save(name, mail);
    const error = await this.#send(name, mail);
    if (!this.#stop.signal.aborted) this.#save(name, mail);
    return error?.kind ?? null;
  }

  #logError(error) {
    this.log(`error mail ${error.code ?? error.name}`);
  }

  async close() {
    this.#stop.abort();
    await Promise.allSettled(this.#busy.values());
  }
}
