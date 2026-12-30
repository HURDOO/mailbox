import { randomUUID } from "node:crypto";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
// Claude는 작업을 7일까지만 따라온다. 그 전에 스스로 끝나야 다시 부르라고 알릴 수 있다.
const MAX_WAIT = 6 * DAY;
export const KEEP_WAIT = 7 * DAY; // 만든 때부터. 끝난 결과도 이때까지는 남는다.
export const POLL_EVERY = 10_000;
// Claude는 길어야 30초쯤마다 물어본다. 이만큼 묻지 않으면 따라오지 않는 것으로 본다.
export const POLL_GAP = 2 * MINUTE;

// "새 말 기다리기" 작업. 열쇠의 해시에 묶여 있어, 열쇠를 바꾸거나 봇을 빼면 함께 사라진다.
// 끝났는지는 물어볼 때 정하고 적어 둔다. 그래서 서버가 꺼져 있던 사이에 온 말도 놓치지 않는다.
//   outcome  null(기다리는 중), message(새 말), expired(기간이 끝남), cancelled(그만둠)
export class Waits {
  #polls = new Map(); // 작업 번호 → 마지막으로 물어본 때

  constructor(store, now) {
    Object.assign(this, { store, now, startedAt: now() });
  }

  // 결과: { unread }, { already: true } 또는 { wait }
  start(bot) {
    const unread = this.store.unreadCount(bot.name);
    if (unread) return { unread };
    let wait = this.store.openWait(bot.keyHash);
    if (wait) wait = this.#settle(bot, wait);
    if (wait && !wait.outcome) {
      // 다시 뜬 직후에는 누가 따라오던 것인지 아직 모르므로, 뜬 때에 물어본 것으로 친다.
      if (this.now() < (this.#polls.get(wait.id) ?? this.startedAt) + POLL_GAP) return { already: true };
    } else {
      wait = { id: randomUUID(), createdAt: this.now(), endedAt: null, outcome: null, unread: 0 };
      this.store.addWait(bot.keyHash, wait);
    }
    this.#polls.set(wait.id, this.now());
    return { wait };
  }

  // 남의 것과 없는 것은 똑같이 undefined다.
  get(bot, id) {
    const wait = this.store.wait(id, bot.keyHash);
    if (!wait) return undefined;
    const settled = this.#settle(bot, wait);
    if (settled.outcome) this.#polls.delete(id);
    else this.#polls.set(id, this.now());
    return settled;
  }

  cancel(bot, id) {
    const wait = this.store.wait(id, bot.keyHash);
    if (!wait) return undefined;
    this.#polls.delete(id);
    return wait.outcome ? wait : this.#end(wait, "cancelled");
  }

  // 한 번 끝난 것은 다시 바뀌지 않는다.
  #settle(bot, wait) {
    if (wait.outcome) return wait;
    const unread = this.store.unreadCount(bot.name);
    if (unread) return this.#end(wait, "message", unread);
    return this.now() >= wait.createdAt + MAX_WAIT ? this.#end(wait, "expired") : wait;
  }

  #end(wait, outcome, unread = 0) {
    const ended = { ...wait, endedAt: this.now(), outcome, unread };
    this.store.endWait(ended);
    return ended;
  }
}
