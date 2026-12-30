import { randomUUID } from "node:crypto";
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
    `);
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
