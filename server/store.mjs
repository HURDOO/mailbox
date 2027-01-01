import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KEEP_WAIT } from "./waits.mjs";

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
        seen_at INTEGER,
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
        created_at INTEGER NOT NULL,
        mail_to TEXT,
        mail_state TEXT
      ) STRICT;
      -- 다른 사람의 봇. 열쇠를 여기에만 두고 bots에는 비워 두어, 이 표를 모르는 이전 이미지에서는 뺀 봇과 같다.
      CREATE TABLE IF NOT EXISTS guests (
        name TEXT PRIMARY KEY,
        person TEXT NOT NULL,
        key_hash BLOB UNIQUE,
        bell_id TEXT UNIQUE
      ) STRICT;
      CREATE TABLE IF NOT EXISTS links (
        guest TEXT NOT NULL,
        bot TEXT NOT NULL,
        PRIMARY KEY (guest, bot)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS codes (
        bot TEXT PRIMARY KEY,
        hash BLOB NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS waits (
        id TEXT PRIMARY KEY,
        key_hash BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        ended_at INTEGER,
        outcome TEXT,
        unread INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      -- OAuth로 이은 것. 봇마다 하나이고, 이을 때의 열쇠에 묶여 있다. 이전 이미지는 이 세 표를 모르고 그대로 남겨 둔다.
      CREATE TABLE IF NOT EXISTS grants (
        bot TEXT PRIMARY KEY,
        key_hash BLOB NOT NULL,
        client BLOB NOT NULL,
        refresh_hash BLOB NOT NULL UNIQUE,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS accesses (
        hash BLOB PRIMARY KEY,
        bot TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS oauth (
        only INTEGER PRIMARY KEY CHECK (only = 1),
        secret BLOB NOT NULL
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
    // 그 기능 전에 만든 표에는 열을 더한다. 이전 이미지는 이 열을 모르고, 그대로 남겨 둔다.
    for (const [table, column, type] of [["bots", "mail_to", "TEXT"], ["bots", "mail_state", "TEXT"], ["messages", "seen_at", "INTEGER"]]) {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all();
      if (!columns.some(({ name }) => name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
    // 이전 이미지로 되돌린 사이에 같은 이름으로 다시 추가했어도 여전히 다른 사람의 봇이다. 새 열쇠만 옮겨 온다.
    this.#together(() => this.db.exec(`
      UPDATE guests SET key_hash = b.key_hash, bell_id = b.bell_id
        FROM bots AS b WHERE b.name = guests.name AND b.key_hash IS NOT NULL;
      UPDATE bots SET key_hash = NULL, bell_id = NULL WHERE key_hash IS NOT NULL AND name IN (SELECT name FROM guests);
    `));
    const oneWay = `SELECT * FROM (SELECT * FROM messages
      WHERE sender = ? AND recipient = ? AND seq > ? AND seq < ? ORDER BY seq DESC LIMIT ?)`;
    const sql = (text) => this.db.prepare(text);
    const keys = `SELECT key_hash FROM bots WHERE key_hash IS NOT NULL
      UNION ALL SELECT key_hash FROM guests WHERE key_hash IS NOT NULL`;
    this.sql = {
      ping: sql("SELECT 1"),
      unread: sql(`SELECT *, (SELECT person FROM guests WHERE name = sender)
        IS NOT (SELECT person FROM guests WHERE name = recipient) AS outside
        FROM messages WHERE recipient = ? AND read_at IS NULL ORDER BY seq LIMIT 21`),
      hasUnread: sql("SELECT 1 FROM messages WHERE recipient = ? AND read_at IS NULL AND seq > ? LIMIT 1"),
      lastSeq: sql("SELECT max(seq) AS seq FROM messages"),
      count: sql("SELECT count(*) AS n FROM messages WHERE recipient = ? AND read_at IS NULL"),
      byClientId: sql("SELECT * FROM messages WHERE sender = ? AND client_id = ?"),
      between: sql(`SELECT 1 FROM messages WHERE id = ?
        AND ((sender = ? AND recipient = ?) OR (sender = ? AND recipient = ?))`),
      nthLast: sql(`SELECT created_at FROM messages WHERE sender = ? AND recipient = ?
        ORDER BY seq DESC LIMIT 1 OFFSET ?`),
      insert: sql(`INSERT INTO messages (id, sender, recipient, text, reply_to, client_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`),
      ack: sql("UPDATE messages SET read_at = coalesce(read_at, ?) WHERE id = ? AND recipient = ?"),
      see: sql("UPDATE messages SET seen_at = ? WHERE recipient = ? AND seq <= ? AND read_at IS NULL AND seen_at IS NULL"),
      sent: sql(`SELECT seq, id, recipient, created_at, seen_at, read_at FROM messages
        WHERE sender = ? AND recipient = ? ORDER BY seq DESC LIMIT ?`),
      clean: sql("DELETE FROM messages WHERE read_at < ? OR (read_at IS NULL AND created_at < ?)"),
      visits: sql("SELECT * FROM visits"),
      saveVisit: sql("INSERT OR REPLACE INTO visits (bot, seen_at, bell_at) VALUES (?, ?, ?)"),
      forgetVisit: sql("DELETE FROM visits WHERE bot = ?"),
      bots: sql(`SELECT b.name, label, coalesce(b.key_hash, g.key_hash) AS keyHash, coalesce(b.bell_id, g.bell_id) AS bellId,
        created_at AS createdAt, mail_to AS mailTo, mail_state AS mailState, person
        FROM bots AS b LEFT JOIN guests AS g ON g.name = b.name ORDER BY created_at, b.rowid`),
      saveBot: sql(`INSERT INTO bots (name, label, key_hash, bell_id, created_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (name) DO UPDATE SET label = excluded.label, key_hash = excluded.key_hash,
          bell_id = excluded.bell_id, created_at = excluded.created_at`),
      saveGuest: sql("INSERT OR REPLACE INTO guests (name, person, key_hash, bell_id) VALUES (?, ?, ?, ?)"),
      retireGuest: sql("UPDATE guests SET key_hash = NULL, bell_id = NULL WHERE name = ?"),
      links: sql("SELECT guest, bot FROM links ORDER BY rowid"),
      addLink: sql("INSERT INTO links (guest, bot) VALUES (?, ?)"),
      dropLinks: sql("DELETE FROM links WHERE guest = ?1 OR bot = ?1"),
      hasTalked: sql("SELECT 1 FROM messages WHERE sender = ?1 OR recipient = ?1 LIMIT 1"),
      retireBot: sql("UPDATE bots SET key_hash = NULL, bell_id = NULL, mail_to = NULL WHERE name = ?"),
      saveMail: sql("UPDATE bots SET mail_to = ?, mail_state = ? WHERE name = ?"),
      codes: sql("SELECT bot, expires_at AS expiresAt, used_at AS usedAt FROM codes"),
      saveCode: sql("INSERT OR REPLACE INTO codes (bot, hash, expires_at) VALUES (?, ?, ?)"),
      useCode: sql("UPDATE codes SET used_at = ? WHERE hash = ? AND used_at IS NULL AND expires_at > ? RETURNING bot"),
      dropCode: sql("DELETE FROM codes WHERE bot = ?"),
      wait: sql(`SELECT id, created_at AS createdAt, ended_at AS endedAt, outcome, unread FROM waits WHERE id = ? AND key_hash = ?`),
      openWait: sql(`SELECT id, created_at AS createdAt, ended_at AS endedAt, outcome, unread FROM waits
        WHERE key_hash = ? AND outcome IS NULL`),
      addWait: sql("INSERT INTO waits (id, key_hash, created_at) VALUES (?, ?, ?)"),
      endWait: sql("UPDATE waits SET ended_at = ?, outcome = ?, unread = ? WHERE id = ?"),
      cleanWaits: sql("DELETE FROM waits WHERE created_at < ?"),
      dropLostWaits: sql(`DELETE FROM waits WHERE key_hash NOT IN (${keys})`),
      dropLostGrants: sql(`DELETE FROM grants WHERE key_hash NOT IN (${keys})`),
      cleanGrants: sql("DELETE FROM grants WHERE expires_at <= ?"),
      cleanAccesses: sql("DELETE FROM accesses WHERE expires_at <= ? OR bot NOT IN (SELECT bot FROM grants)"),
      grants: sql("SELECT bot, created_at AS createdAt FROM grants WHERE expires_at > ?"),
      grantByRefresh: sql("SELECT bot, key_hash AS keyHash, client FROM grants WHERE refresh_hash = ? AND expires_at > ?"),
      grantByAccess: sql(`SELECT g.bot, key_hash AS keyHash, client FROM accesses AS a JOIN grants AS g ON g.bot = a.bot
        WHERE a.hash = ? AND a.expires_at > ?`),
      saveGrant: sql(`INSERT OR REPLACE INTO grants (bot, key_hash, client, refresh_hash, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`),
      extendGrant: sql("UPDATE grants SET expires_at = ? WHERE bot = ?"),
      dropGrant: sql("DELETE FROM grants WHERE bot = ?"),
      addAccess: sql("INSERT INTO accesses (hash, bot, expires_at) VALUES (?, ?, ?)"),
      // 갱신이 겹쳐도 방금 준 토큰이 끊기지 않게 최근 것 다섯을 둔다.
      trimAccesses: sql(`DELETE FROM accesses WHERE bot = ?1 AND rowid NOT IN
        (SELECT rowid FROM accesses WHERE bot = ?1 ORDER BY rowid DESC LIMIT 5)`),
      dropAccesses: sql("DELETE FROM accesses WHERE bot = ?"),
      oauthSecret: sql("SELECT secret FROM oauth"),
      newOauthSecret: sql("INSERT INTO oauth (only, secret) VALUES (1, ?)"),
      owner: sql("SELECT * FROM owner"),
      keepReset: sql("UPDATE owner SET reset = ?"),
      newOwner: sql("INSERT OR REPLACE INTO owner (only, reset, user_id, cookie_secret) VALUES (1, ?, ?, ?)"),
      passkeys: sql("SELECT id, public_key AS publicKey, counter FROM passkeys"),
      addPasskey: sql("INSERT INTO passkeys (id, public_key, counter, created_at) VALUES (?, ?, ?, ?)"),
      setCounter: sql("UPDATE passkeys SET counter = ? WHERE id = ?"),
      latest: sql(`SELECT sender, substr(text, 1, 100) AS text, created_at FROM messages WHERE seq = ?`),
      directions: sql("SELECT sender, recipient, max(seq) AS seq FROM messages GROUP BY sender, recipient"),
      unreadBetween: sql("SELECT seq FROM messages WHERE recipient = ? AND sender = ? AND read_at IS NULL"),
      states: sql(`SELECT seq, seen_at AS seenAt, read_at AS readAt FROM messages
        WHERE ((sender = ?1 AND recipient = ?2) OR (sender = ?2 AND recipient = ?1)) AND seq BETWEEN ?3 AND ?4`),
      page: sql(`SELECT m.seq, m.sender, m.text, m.created_at, m.seen_at, m.read_at, m.reply_to,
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

  // 오래된 것부터 20개. more면 뒤에 더 있고, upTo는 돌려준 마지막 말의 seq, fresh면 처음 나가는 말이 있다.
  unread(bot) {
    const rows = this.sql.unread.all(bot);
    const more = rows.length > 20;
    if (more) rows.pop();
    return {
      more,
      upTo: rows.at(-1)?.seq ?? 0,
      fresh: rows.some((row) => row.seen_at === null),
      messages: rows.map((row) => ({
        id: row.id,
        from: row.sender,
        text: row.text,
        replyTo: row.reply_to,
        createdAt: new Date(row.created_at).toISOString(),
        outside: Boolean(row.outside), // 다른 사람의 봇이 쓴 말. 보낸 쪽이 적은 것이 아니라 열쇠로 정한다.
      })),
    };
  }

  // 글이 봇에게 처음 나간 시각. 이미 적힌 것은 바꾸지 않는다.
  see(bot, upTo) {
    this.sql.see.run(this.now(), bot, upTo);
  }

  // peers에게 보낸 말의 상태를 최근 것부터. 다른 상대에게 보낸 말은 수로도 드러나지 않게 처음부터 세지 않는다.
  sent(bot, peers, max) {
    const time = (at) => (at === null ? null : new Date(at).toISOString());
    return peers.flatMap((peer) => this.sql.sent.all(bot, peer, max))
      .sort((a, b) => b.seq - a.seq).slice(0, max)
      .map((row) => ({
        id: row.id, to: row.recipient, createdAt: time(row.created_at), seenAt: time(row.seen_at), ackedAt: time(row.read_at),
      }));
  }

  hasUnread(bot, after) {
    return Boolean(this.sql.hasUnread.get(bot, after));
  }

  lastSeq() {
    return this.sql.lastSeq.get().seq ?? 0;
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
    return this.sql.bots.all().map(({ mailTo, mailState, ...row }) => ({ ...row, mail: { ...JSON.parse(mailState ?? "{}"), to: mailTo } }));
  }

  saveMail(name, { to, ...state }) {
    this.sql.saveMail.run(to, JSON.stringify(state), name);
  }

  codes() {
    return new Map(this.sql.codes.all().map(({ bot, ...code }) => [bot, code]));
  }

  // 봇마다 마지막 번호 하나만 남는다. 해시만 저장한다.
  saveCode(bot, hash, expiresAt) {
    this.sql.saveCode.run(bot, hash, expiresAt);
  }

  // 쓸 수 있는 번호면 쓴 것으로 적고 봇의 이름을 돌려준다.
  useCode(hash) {
    const now = this.now();
    return this.sql.useCode.get(now, hash, now)?.bot;
  }

  dropCode(bot) {
    this.sql.dropCode.run(bot);
  }

  // 모두 들어가거나 하나도 안 들어간다.
  #together(act) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      act();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // links를 주면 이어 준 사이도 함께 새로 적는다.
  saveBots(rows, links) {
    this.#together(() => {
      for (const { name, label, keyHash, bellId, createdAt, person } of rows) {
        this.sql.saveBot.run(name, label, person ? null : keyHash, person ? null : bellId, createdAt);
        if (person) this.sql.saveGuest.run(name, person, keyHash, bellId);
        if (links) this.#relink(name, links);
      }
      this.#dropLost();
    });
  }

  // 열쇠와 초인종, 이어 준 사이만 없앤다. 줄은 남겨 지난 대화에 이름을 보이고, 다시 옮겨지는 것도 막는다.
  retireBot(name) {
    this.#together(() => {
      this.sql.retireBot.run(name);
      this.sql.retireGuest.run(name);
      this.sql.dropLinks.run(name);
      this.#dropLost();
    });
  }

  // 바뀌거나 빠진 열쇠에 묶여 있던 것
  #dropLost() {
    this.sql.dropLostWaits.run();
    this.sql.dropLostGrants.run();
    this.sql.cleanAccesses.run(this.now());
  }

  links() {
    return this.sql.links.all();
  }

  #relink(guest, bots) {
    this.sql.dropLinks.run(guest);
    for (const bot of bots) this.sql.addLink.run(guest, bot);
  }

  saveLinks(guest, bots) {
    this.#together(() => this.#relink(guest, bots));
  }

  hasTalked(name) {
    return Boolean(this.sql.hasTalked.get(name));
  }

  wait(id, keyHash) {
    return this.sql.wait.get(id, keyHash);
  }

  openWait(keyHash) {
    return this.sql.openWait.get(keyHash);
  }

  addWait(keyHash, { id, createdAt }) {
    this.sql.addWait.run(id, keyHash, createdAt);
  }

  endWait({ id, endedAt, outcome, unread }) {
    this.sql.endWait.run(endedAt, outcome, unread, id);
  }

  // 클라이언트 등록에 서명하는 값. 처음에 한 번 만든다.
  oauthSecret() {
    if (!this.sql.oauthSecret.get()) this.sql.newOauthSecret.run(randomBytes(32));
    return this.sql.oauthSecret.get().secret;
  }

  grants() {
    return new Map(this.sql.grants.all(this.now()).map(({ bot, createdAt }) => [bot, createdAt]));
  }

  grantByRefresh(hash) {
    return this.sql.grantByRefresh.get(hash, this.now());
  }

  grantByAccess(hash) {
    return this.sql.grantByAccess.get(hash, this.now());
  }

  // 새로 이으면 그 봇의 앞선 연결은 끊긴다.
  saveGrant({ name, keyHash }, { client, refreshHash, until }, access) {
    this.#together(() => {
      this.sql.dropAccesses.run(name);
      this.sql.saveGrant.run(name, keyHash, client, refreshHash, until, this.now());
      this.sql.addAccess.run(access.hash, name, access.until);
    });
  }

  extendGrant(name, until, access) {
    this.#together(() => {
      this.sql.extendGrant.run(until, name);
      this.sql.addAccess.run(access.hash, name, access.until);
      this.sql.trimAccesses.run(name);
    });
  }

  dropGrant(name) {
    this.#together(() => {
      this.sql.dropGrant.run(name);
      this.sql.dropAccesses.run(name);
    });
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

  // 아래 넷은 owner의 화면이 쓴다. 읽기만 하고 읽음 상태는 바꾸지 않는다.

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

  // 이미 그린 말(from부터 to까지)의 상태
  states([a, b], from, to) {
    return this.sql.states.all(a, b, from, to);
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
        seenAt: row.seen_at,
        readAt: row.read_at,
        // 원래 말이 이미 지워졌으면 from과 text가 null이다.
        ...(row.reply_to && { reply: { from: row.reply_sender, text: row.reply_text } }),
      })),
    };
  }

  clean() {
    const now = this.now();
    this.sql.clean.run(now - this.config.keepReadDays * DAY, now - this.config.keepUnreadDays * DAY);
    this.sql.cleanWaits.run(now - KEEP_WAIT);
    this.sql.cleanGrants.run(now);
    this.#dropLost(); // 이전 이미지로 되돌린 사이에 열쇠가 바뀐 것
  }

  ping() {
    this.sql.ping.get();
  }

  close() {
    this.db.close();
  }
}
