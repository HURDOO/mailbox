import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export class Store {
  constructor(config, now = Date.now) {
    this.config = config;
    this.now = now;
    mkdirSync(config.dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(config.dataDir, "mailbox.sqlite3"));
    // 파이의 전원이 갑자기 꺼져도 "보냈다"고 답한 말은 남도록 매번 디스크에 쓴다.
    this.db.exec(`
      PRAGMA journal_mode = DELETE;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        sender TEXT NOT NULL,
        recipient TEXT NOT NULL,
        text TEXT NOT NULL,
        reply_to TEXT,
        client_id TEXT,
        created_at INTEGER NOT NULL,
        read_at INTEGER,
        UNIQUE (sender, client_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS messages_unread ON messages (recipient, seq) WHERE read_at IS NULL;
      CREATE INDEX IF NOT EXISTS messages_pair ON messages (sender, recipient, seq);
      CREATE TABLE IF NOT EXISTS visits (
        bot TEXT PRIMARY KEY,
        seen_at INTEGER NOT NULL,
        bell_at INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS bots (
        name TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        key_hash BLOB UNIQUE,
        bell_id TEXT UNIQUE,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS owner (
        only INTEGER PRIMARY KEY CHECK (only = 1),
        reset INTEGER NOT NULL,
        user_id TEXT NOT NULL,
        cookie_secret BLOB NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS passkeys (
        id TEXT PRIMARY KEY,
        public_key BLOB NOT NULL,
        counter INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
    `);
    const oneWay = `SELECT * FROM (SELECT * FROM messages
      WHERE sender = ? AND recipient = ? AND seq > ? AND seq < ? ORDER BY seq DESC LIMIT ?)`;
    const sql = (text) => this.db.prepare(text);
    this.sql = {
      ping: sql("SELECT 1"),
      unread: sql("SELECT * FROM messages WHERE recipient = ? AND read_at IS NULL ORDER BY seq LIMIT 20"),
      count: sql("SELECT count(*) AS n FROM messages WHERE recipient = ? AND read_at IS NULL"),
      byClientId: sql("SELECT * FROM messages WHERE sender = ? AND client_id = ?"),
      between: sql(`SELECT 1 FROM messages WHERE id = ?
        AND ((sender = ? AND recipient = ?) OR (sender = ? AND recipient = ?))`),
      nthLast: sql(`SELECT created_at FROM messages WHERE sender = ? AND recipient = ?
        ORDER BY seq DESC LIMIT 1 OFFSET ?`),
      insert: sql(`INSERT INTO messages (id, sender, recipient, text, reply_to, client_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`),
      ack: sql("UPDATE messages SET read_at = coalesce(read_at, ?) WHERE id = ? AND recipient = ?"),
      clean: sql("DELETE FROM messages WHERE read_at < ? OR (read_at IS NULL AND created_at < ?)"),
      visits: sql("SELECT * FROM visits"),
      saveVisit: sql("INSERT OR REPLACE INTO visits (bot, seen_at, bell_at) VALUES (?, ?, ?)"),
      forgetVisit: sql("DELETE FROM visits WHERE bot = ?"),
      bots: sql("SELECT name, label, key_hash AS keyHash, bell_id AS bellId, created_at AS createdAt FROM bots ORDER BY created_at, rowid"),
      saveBot: sql(`INSERT INTO bots (name, label, key_hash, bell_id, created_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (name) DO UPDATE SET label = excluded.label, key_hash = excluded.key_hash,
          bell_id = excluded.bell_id, created_at = excluded.created_at`),
      retireBot: sql("UPDATE bots SET key_hash = NULL, bell_id = NULL WHERE name = ?"),
      owner: sql("SELECT * FROM owner"),
      keepReset: sql("UPDATE owner SET reset = ?"),
      newOwner: sql("INSERT OR REPLACE INTO owner (only, reset, user_id, cookie_secret) VALUES (1, ?, ?, ?)"),
      passkeys: sql("SELECT id, public_key AS publicKey, counter FROM passkeys"),
      addPasskey: sql("INSERT INTO passkeys (id, public_key, counter, created_at) VALUES (?, ?, ?, ?)"),
      setCounter: sql("UPDATE passkeys SET counter = ? WHERE id = ?"),
      latest: sql(`SELECT sender, substr(text, 1, 100) AS text, created_at FROM messages WHERE seq = ?`),
      directions: sql("SELECT sender, recipient, max(seq) AS seq FROM messages GROUP BY sender, recipient"),
      unreadBetween: sql("SELECT seq FROM messages WHERE recipient = ? AND sender = ? AND read_at IS NULL"),
      page: sql(`SELECT m.seq, m.sender, m.text, m.created_at, m.reply_to,
          r.sender AS reply_sender, substr(r.text, 1, 100) AS reply_text
        FROM (${oneWay} UNION ALL ${oneWay}) AS m LEFT JOIN messages AS r ON r.id = m.reply_to
        ORDER BY m.seq DESC LIMIT ?`),
    };
  }

  // 결과: { id, createdAt, duplicate? } 또는 { error, retryAt? }
  send(sender, { to, text, replyTo = null, clientId = null }) {
    const now = this.now();
    // 다시 온 같은 요청은 횟수 제한보다 먼저 알아본다.
    const earlier = clientId && this.sql.byClientId.get(sender, clientId);
    if (earlier) {
      const same = earlier.recipient === to && earlier.text === text && earlier.reply_to === replyTo;
      if (!same) return { error: "client_id_reused" };
      return { id: earlier.id, createdAt: earlier.created_at, duplicate: true };
    }
    if (replyTo && !this.sql.between.get(replyTo, sender, to, to, sender)) return { error: "unknown_reply_to" };
    const retryAt = Math.max(
      this.#freeAt(sender, to, this.config.sendPerHour, HOUR),
      this.#freeAt(sender, to, this.config.sendPerDay, DAY),
    );
    if (retryAt > now) return { error: "too_many_messages", retryAt };
    const id = randomUUID();
    this.sql.insert.run(id, sender, to, text, replyTo, clientId, now);
    return { id, createdAt: now };
  }

  // 한도만큼 앞선 말이 창 밖으로 나가는 시각
  #freeAt(sender, to, limit, window) {
    const row = this.sql.nthLast.get(sender, to, limit - 1);
    return row ? row.created_at + window : 0;
  }

  unread(bot) {
    return this.sql.unread.all(bot).map((row) => ({
      id: row.id,
      from: row.sender,
      text: row.text,
      replyTo: row.reply_to,
      createdAt: new Date(row.created_at).toISOString(),
    }));
  }

  unreadCount(bot) {
    return this.sql.count.get(bot).n;
  }

  // 자기에게 온 것만 바뀐다. 처리된 id만 돌려준다.
  ack(bot, ids) {
    const now = this.now();
    return [...new Set(ids)].filter((id) => this.sql.ack.run(now, id, bot).changes > 0);
  }

  visits() {
    return new Map(this.sql.visits.all().map((row) => [row.bot, { seenAt: row.seen_at, bellAt: row.bell_at }]));
  }

  saveVisit(bot, { seenAt, bellAt }) {
    this.sql.saveVisit.run(bot, seenAt, bellAt);
  }

  forgetVisit(bot) {
    this.sql.forgetVisit.run(bot);
  }

  bots() {
    return this.sql.bots.all();
  }

  // 여럿이면 모두 들어가거나 하나도 안 들어간다.
  saveBots(rows) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const { name, label, keyHash, bellId, createdAt } of rows) this.sql.saveBot.run(name, label, keyHash, bellId, createdAt);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // 열쇠와 초인종만 없앤다. 줄은 남겨 지난 대화에 이름을 보이고, 다시 옮겨지는 것도 막는다.
  retireBot(name) {
    this.sql.retireBot.run(name);
  }

  // 재설정 숫자가 커졌을 때만 패스키와 로그인을 지운다. 작아진 것은 예전 설정으로 배포한 것이라 숫자만 따라간다.
  loadOwner(reset) {
    const owner = this.sql.owner.get();
    const wipe = Boolean(owner) && reset > owner.reset;
    if (!owner || wipe) {
      this.db.exec("BEGIN IMMEDIATE");
      this.db.exec("DELETE FROM passkeys");
      this.sql.newOwner.run(reset, randomBytes(32).toString("base64url"), randomBytes(32));
      this.db.exec("COMMIT");
    } else if (reset !== owner.reset) this.sql.keepReset.run(reset);
    const { user_id: userId, cookie_secret: cookieSecret } = this.sql.owner.get();
    return { userId, cookieSecret, wiped: wipe };
  }

  passkeys() {
    return this.sql.passkeys.all();
  }

  addPasskey({ id, publicKey, counter }) {
    this.sql.addPasskey.run(id, publicKey, counter, this.now());
  }

  setCounter(id, counter) {
    this.sql.setCounter.run(counter, id);
  }

  // 아래 셋은 owner의 화면이 쓴다. 읽기만 하고 읽음 상태는 바꾸지 않는다.

  // 말이 오간 적 있는 두 봇의 목록. 최근에 말한 순서.
  pairs() {
    const pairs = new Map();
    for (const { sender, recipient, seq } of this.sql.directions.all()) {
      const bots = [sender, recipient].sort();
      const key = bots.join();
      if (!(pairs.get(key)?.seq > seq)) pairs.set(key, { bots, seq });
    }
    return [...pairs.values()].sort((a, b) => b.seq - a.seq).map(({ bots, seq }) => {
      const { sender, text, created_at: at } = this.sql.latest.get(seq);
      return { bots, last: { from: sender, text, at } };
    });
  }

  unreadBetween([a, b]) {
    return [...this.sql.unreadBetween.all(a, b), ...this.sql.unreadBetween.all(b, a)].map(({ seq }) => seq);
  }

  // after와 before 사이에서 가장 최근 것들. 오래된 것부터 돌려준다.
  page([a, b], { after = 0, before = Number.MAX_SAFE_INTEGER } = {}, size = 30) {
    const range = [after, before, size + 1];
    const rows = this.sql.page.all(a, b, ...range, b, a, ...range, size + 1);
    return {
      more: rows.length > size,
      messages: rows.slice(0, size).reverse().map((row) => ({
        seq: row.seq,
        from: row.sender,
        text: row.text,
        at: row.created_at,
        // 원래 말이 이미 지워졌으면 from과 text가 null이다.
        ...(row.reply_to && { reply: { from: row.reply_sender, text: row.reply_text } }),
      })),
    };
  }

  clean() {
    const now = this.now();
    this.sql.clean.run(now - this.config.keepReadDays * DAY, now - this.config.keepUnreadDays * DAY);
  }

  ping() {
    this.sql.ping.get();
  }

  close() {
    this.db.close();
  }
}
