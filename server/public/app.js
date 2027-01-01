// 글은 믿을 수 없는 자료다. 언제나 textContent로만 넣는다.
const $ = (id) => document.getElementById(id);
const nameOf = (bot) => (Object.hasOwn(view?.names ?? {}, bot) ? view.names[bot] : bot);
const MINUTE = 60_000;

let view = null; // 마지막으로 받은 봇 상태와 대화 목록
let clockGap = 0; // 서버 시계 - 이 기기의 시계
let pair = null; // 보고 있는 대화. 예: "muse,naru"
let shown = new Map(); // seq → { message, item, day, foot }
let polling = null; // 지금 도는 기다리기를 멈추는 AbortController

function make(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

// 달라진 것이 없으면 그대로 두어, 키보드로 고른 자리를 잃지 않게 한다.
function replace(list, items) {
  if (items.length === list.children.length && items.every((item, i) => item.isEqualNode(list.children[i]))) return;
  list.replaceChildren(...items);
}

const timeFormat = new Intl.DateTimeFormat("ko-KR", { hour: "numeric", minute: "2-digit" });
const dayFormat = new Intl.DateTimeFormat("ko-KR", { year: "numeric", month: "long", day: "numeric", weekday: "long" });
const shortDayFormat = new Intl.DateTimeFormat("ko-KR", { month: "long", day: "numeric" });

function ago(at) {
  const minutes = Math.floor((Date.now() + clockGap - at) / MINUTE);
  if (minutes < 1) return "방금";
  if (minutes < 60) return `${minutes}분 전`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}시간 전`;
  return `${Math.floor(minutes / 60 / 24)}일 전`;
}

function when(at) {
  const date = new Date(at);
  return date.toDateString() === new Date().toDateString() ? timeFormat.format(date) : shortDayFormat.format(date);
}

function stateOf(bot) {
  if (bot.waiting) return ["awake", "새 말을 기다리는 중"];
  if (!bot.seenAt) return ["away", "아직 온 기록이 없음"];
  if (Date.now() + clockGap - bot.seenAt < 10 * MINUTE) return ["recent", "조금 전에 다녀감"];
  return ["away", "자리 비움"];
}

// 메일을 보내지 못한 까닭과 할 일
const MAIL_OFF = {
  missing: "아직 메일을 보낼 수 없어요. 대시보드의 Secrets에 GMAIL_SEND를 넣어 주세요.",
  invalid: "메일을 보낼 수 없어요. GMAIL_SEND의 값이 잘못됐어요. 권한 도구로 다시 만들어 넣어 주세요.",
};
const MAIL_PROBLEMS = {
  permission: "메일 권한이 끊겼어요. 권한 도구를 다시 실행해 GMAIL_SEND를 바꾸고 다시 배포해 주세요.",
  api_off: "Gmail API가 꺼져 있어요. Google Cloud에서 켜 주세요.",
  rejected: "Gmail이 메일을 거절했어요. 알림 메일 주소를 확인해 주세요.",
  busy: "Gmail이 잠시 받지 않아요. 새 말이 남아 있으면 1시간 안에 다시 보내요.",
  network: "Google에 닿지 않아요. 우체통이 있는 곳의 인터넷을 확인해 주세요. 새 말이 남아 있으면 1시간 안에 다시 보내요.",
  unclear: "메일이 갔는지 확인하지 못했어요. 시험 메일을 보내 확인해 주세요.",
  limit: "하루에 보낼 수 있는 50통을 다 썼어요. 하루가 지나면 다시 보내요.",
};
const mailProblem = ({ mail }) => mail && (MAIL_OFF[view.mail.problem] ?? MAIL_PROBLEMS[mail.problem]);

// 한 번만 쓰는 번호가 어떻게 됐는지
function codeState({ code }) {
  if (!code) return "";
  const now = Date.now() + clockGap;
  if (code.usedAt) return now - code.usedAt < 24 * 60 * MINUTE ? `봇이 번호를 써서 열쇠를 받았어요(${ago(code.usedAt)}).` : "";
  if (now >= code.expiresAt) return "번호를 쓰지 않은 채 시간이 지났어요. ⋯에서 새 번호를 만들어 주세요.";
  const minutes = Math.ceil((code.expiresAt - now) / MINUTE);
  return `봇이 번호를 쓰기를 기다려요(${minutes > 60 ? `${Math.floor(minutes / 60)}시간` : `${minutes}분`} 남음).`;
}

function drawBots() {
  $("no-bots").hidden = view.bots.length > 0;
  $("bots").hidden = !view.bots.length;
  replace($("bots"), view.bots.map((bot) => {
    const [state, label] = stateOf(bot);
    const item = make("li", `bot ${state}`);
    const top = make("div", "row");
    top.append(make("span", "dot"), make("strong", "", bot.label), make("span", "state", label));
    const more = make("button", "more", "⋯");
    more.type = "button";
    more.dataset.bot = bot.name;
    more.setAttribute("aria-label", `${bot.label} 관리`);
    top.append(more);
    const facts = make("dl");
    const fact = (term, value, className) => {
      const group = make("div", className);
      group.append(make("dt", "", term), make("dd", "", value));
      facts.append(group);
    };
    fact("마지막으로 온 때", bot.seenAt ? ago(bot.seenAt) : "–");
    if (bot.mail) fact("알림 메일", bot.mail.sentAt ? `${ago(bot.mail.sentAt).replace(/전$/, "전에")} 보냄` : "아직 보낸 적 없음");
    else fact("초인종", bot.waiting ? "기다리는 중" : bot.bellAt ? `${ago(bot.bellAt)}까지 기다림` : "기다린 기록 없음");
    fact("안 읽은 말", `${bot.unread}개`, bot.unread ? "unread" : "");
    item.append(top);
    if (bot.person) item.append(make("span", "person", `${bot.person}의 봇`));
    item.append(facts);
    if (bot.links.length) item.append(make("p", "note", `이어진 ${bot.person ? "내" : "다른 사람의"} 봇: ${bot.links.map(nameOf).join(", ")}`));
    else if (bot.person) item.append(make("p", "problem", "이어진 내 봇이 없어요. ⋯에서 골라 주세요."));
    if (mailProblem(bot)) item.append(make("p", "problem", mailProblem(bot)));
    if (bot.connectedAt) item.append(make("p", "note", `Gemini와 이어져 있어요(${shortDayFormat.format(bot.connectedAt)}부터).`));
    if (codeState(bot)) item.append(make("p", "note", codeState(bot)));
    return item;
  }));
}

function drawPairs() {
  $("no-pairs").hidden = view.pairs.length > 0;
  replace($("pairs"), view.pairs.map(({ bots, last }) => {
    const item = make("li");
    const link = make("a");
    link.href = `#${bots.join()}`;
    if (bots.join() === pair) link.setAttribute("aria-current", "true");
    const top = make("div", "row");
    top.append(make("strong", "", bots.map(nameOf).join(" · ")), make("time", "", when(last.at)));
    link.append(top, make("p", "preview", `${nameOf(last.from)}: ${last.text}`));
    item.append(link);
    return item;
  }));
}

function drawTalkHeader() {
  document.body.classList.toggle("talking", Boolean(pair));
  $("no-talk").hidden = Boolean(pair);
  $("talk-header").hidden = $("scroll").hidden = !pair;
  if (!pair) return;
  const bots = pair.split(",");
  $("talk-title").textContent = bots.map(nameOf).join(" · ");
  $("talk-status").replaceChildren(...bots.flatMap((name) => {
    const bot = view?.bots.find((each) => each.name === name);
    if (!bot) return [];
    const [state, label] = stateOf(bot);
    const status = make("span", state);
    status.append(make("span", "dot"), `${nameOf(name)} ${label}`);
    return [status];
  }));
}

// 앞 단계와 다른 날이면 날짜도 적는다.
function stage(word, at, before) {
  const sameDay = new Date(at).toDateString() === new Date(before).toDateString();
  const time = make("time", "", `${sameDay ? "" : `${shortDayFormat.format(at)} `}${timeFormat.format(at)}`);
  time.dateTime = new Date(at).toISOString();
  const element = make("span");
  element.append(`${word} `, time);
  return element;
}

// 보냄 → 봄 → 처리함. 봄 시각을 모르고 처리된 말은 아는 것만 보인다.
function drawState({ message: { at, seenAt, readAt }, foot }) {
  const stages = [stage("보냄", at, at)];
  if (seenAt) stages.push(stage("→ 봄", seenAt, at));
  if (readAt) stages.push(stage("→ 처리함", readAt, seenAt ?? at));
  else stages.push(seenAt ? make("span", "seen", "→ 처리 전") : make("span", "unread", "→ 아직 안 봄"));
  foot.replaceChildren(...stages);
}

function makeMessage(message) {
  const item = make("li", message.from === pair.split(",")[1] ? "right" : "left");
  const day = make("p", "day");
  const bubble = make("div", "bubble");
  if (message.reply) {
    const quote = make("blockquote");
    const { from, text } = message.reply;
    if (from) quote.append(make("strong", "", `${nameOf(from)}에게 답장`), make("p", "", [...text].length < 100 ? text : `${text}…`));
    else quote.append(make("p", "", "지워진 말에 답장"));
    bubble.append(quote);
  }
  const text = make("p", "text", message.text);
  text.dir = "auto";
  bubble.append(text);
  const foot = make("p", "foot");
  drawState({ message, foot });
  item.append(day, make("p", "from", nameOf(message.from)), bubble, foot);
  return { message, item, day, foot };
}

function addMessages(messages, where) {
  const fresh = messages.filter(({ seq }) => !shown.has(seq)).map(makeMessage);
  $("messages")[where](...fresh.map(({ item }) => item));
  for (const entry of fresh) shown.set(entry.message.seq, entry);
  shown = new Map([...shown].sort(([a], [b]) => a - b));
  let previous = "";
  for (const { message, day } of shown.values()) {
    const label = dayFormat.format(message.at);
    day.textContent = label === previous ? "" : label;
    previous = label;
  }
  return fresh.length;
}

// 이미 그린 말 가운데 상태가 달라진 것만 고친다.
function updateStates(states = []) {
  for (const { seq, seenAt, readAt } of states) {
    const entry = shown.get(seq);
    if (!entry || (entry.message.seenAt === seenAt && entry.message.readAt === readAt)) continue;
    Object.assign(entry.message, { seenAt, readAt });
    drawState(entry);
  }
}

function clearTalk() {
  shown = new Map();
  $("messages").replaceChildren();
  $("older").hidden = $("jump").hidden = $("talk-empty").hidden = true;
}

const nearBottom = () => $("scroll").scrollHeight - $("scroll").scrollTop - $("scroll").clientHeight < 80;
const toBottom = () => { $("scroll").scrollTop = $("scroll").scrollHeight; };

function drawTalk({ messages, more, states }) {
  const follow = !shown.size || nearBottom();
  updateStates(states);
  // 자리를 비운 사이 한 쪽보다 많이 왔으면 가운데가 비므로 최근 것부터 다시 보인다.
  if (more && shown.size) clearTalk();
  if (!shown.size) $("older").hidden = !more;
  const added = addMessages(messages, "append");
  $("talk-empty").hidden = shown.size > 0;
  if (added && follow) toBottom();
  else if (added) $("jump").hidden = false;
}

function draw() {
  if (!view) return;
  for (const note of document.querySelectorAll("[data-mail-off]")) note.textContent = MAIL_OFF[view.mail.problem] ?? "";
  $("code-state").textContent = codeState(view.bots.find(({ name }) => name === codeFor) ?? {});
  $("connect-open").hidden = !view.connecting;
  drawBots();
  drawPairs();
  drawTalkHeader();
}

class SignedOut extends Error {
  constructor(registered) {
    super();
    this.registered = registered;
  }
}

async function call(path, options) {
  const response = await fetch(path, options);
  if (response.status === 401) throw new SignedOut((await response.json()).registered !== false);
  if (!response.ok) throw Object.assign(new Error(), { status: response.status, code: (await response.json().catch(() => null))?.error });
  return response.json();
}

function showLogin(registered = true) {
  polling?.abort();
  polling = view = null;
  for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
  clearTalk();
  for (const id of ["bots", "pairs", "talk-title", "talk-status"]) $(id).replaceChildren();
  $("offline").hidden = $("app").hidden = $("notice").hidden = true;
  $("first").hidden = registered;
  $("again").hidden = !registered;
  $("login").hidden = false;
}

async function poll() {
  polling?.abort();
  const { signal } = (polling = new AbortController());
  const target = pair;
  let rev = null; // 처음에는 기다리지 않고 바로 받는다
  let pause = 1000;
  while (!signal.aborted) {
    const query = new URLSearchParams();
    if (rev) query.set("wait", "25"), query.set("rev", rev);
    if (target) {
      const seqs = [...shown.keys()];
      query.set("pair", target);
      query.set("from", seqs[0] ?? 0);
      query.set("after", seqs.at(-1) ?? 0);
    }
    try {
      const result = await call(`/view?${query}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(40_000)]) });
      if (signal.aborted) return;
      view = result;
      rev = result.rev;
      clockGap = result.now - Date.now();
      pause = 1000;
      $("offline").hidden = $("login").hidden = true;
      $("app").hidden = false;
      // 넓은 화면에서는 가장 최근 대화를 바로 연다.
      if (!target && view.pairs.length && matchMedia("(min-width: 800px)").matches) {
        location.replace(`#${view.pairs[0].bots.join()}`);
      }
      draw();
      if (target) drawTalk(result);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof SignedOut) return showLogin(error.registered);
      $("offline").hidden = false;
      await new Promise((resolve) => setTimeout(resolve, pause));
      pause = Math.min(pause * 2, 30_000);
    }
  }
}

function openFromAddress() {
  const next = /^#([a-z][a-z0-9-]{1,19},[a-z][a-z0-9-]{1,19})$/.exec(location.hash)?.[1] ?? null;
  if (next !== pair) {
    pair = next;
    clearTalk();
  }
  draw();
  poll();
}

$("older").addEventListener("click", async () => {
  const target = pair;
  const box = $("scroll");
  $("older").disabled = true;
  try {
    const { messages, more } = await call(`/view/older?${new URLSearchParams({ pair: target, before: [...shown.keys()][0] })}`);
    if (target !== pair) return;
    const fromBottom = box.scrollHeight - box.scrollTop;
    addMessages(messages, "prepend");
    $("older").hidden = !more;
    box.scrollTop = box.scrollHeight - fromBottom;
    poll(); // 붙들고 있던 요청은 더한 말의 상태를 모르므로 새로 묻는다
  } catch (error) {
    if (error instanceof SignedOut) showLogin();
    else $("offline").hidden = false;
  } finally {
    $("older").disabled = false;
  }
});

$("scroll").addEventListener("scroll", () => { if (nearBottom()) $("jump").hidden = true; });
$("jump").addEventListener("click", toBottom);

const encode = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer)))
  .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const decode = (text) => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
const post = (path, body) => call(path, { method: "POST", body: body && JSON.stringify(body) });

async function createPasskey() {
  const start = await post("/passkey/start");
  const { id, response } = await navigator.credentials.create({
    publicKey: {
      challenge: decode(start.challenge),
      rp: { id: start.rpId, name: "우체통" },
      user: { id: decode(start.userId), name: "owner", displayName: "우체통 owner" },
      pubKeyCredParams: start.algorithms.map((alg) => ({ type: "public-key", alg })),
      excludeCredentials: start.existing.map((existing) => ({ type: "public-key", id: decode(existing) })),
      authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
      attestation: "none",
      timeout: 170_000,
    },
  });
  await post("/passkey", {
    id,
    clientData: encode(response.clientDataJSON),
    authData: encode(response.getAuthenticatorData()),
    publicKey: encode(response.getPublicKey()),
  });
}

async function usePasskey() {
  const start = await post("/login/start");
  const { id, response } = await navigator.credentials.get({
    publicKey: { challenge: decode(start.challenge), rpId: start.rpId, userVerification: "required", timeout: 170_000 },
  });
  await post("/login", {
    id,
    clientData: encode(response.clientDataJSON),
    authData: encode(response.authenticatorData),
    signature: encode(response.signature),
    userHandle: response.userHandle && encode(response.userHandle),
  });
}

function explain(error) {
  if (error instanceof SignedOut) return "이 패스키로는 할 수 없어요. 다시 하거나 다른 패스키를 골라 주세요.";
  if (error.name === "NotAllowedError") return "취소했거나 시간이 지났어요. 다시 눌러 주세요.";
  if (error.name === "InvalidStateError") return "이 기기에는 이미 우체통 패스키가 있어요.";
  if (error.status === 429) return "너무 여러 번 했어요. 1분 뒤에 다시 해 주세요.";
  if (error.status === 403) return "이미 만든 패스키가 있어요. 그 패스키로 들어가 주세요.";
  if (error.status || error.name === "TypeError") return "우체통에 닿지 않아요. 집 안이나 WireGuard로 접속했는지 확인해 주세요.";
  return "이 브라우저에서는 패스키를 쓸 수 없어요.";
}

for (const [button, act] of [["create", createPasskey], ["enter", usePasskey]]) {
  $(button).addEventListener("click", async () => {
    $("login-error").textContent = "";
    $(button).disabled = true;
    try {
      await act();
      poll();
    } catch (error) {
      if (error.status === 403) showLogin();
      $("login-error").textContent = explain(error);
    } finally {
      $(button).disabled = false;
    }
  });
}

$("add").addEventListener("click", async () => {
  $("notice").hidden = true;
  $("add").disabled = true;
  try {
    await createPasskey();
    $("notice").textContent = "패스키를 더했어요.";
  } catch (error) {
    $("notice").textContent = explain(error);
  } finally {
    $("add").disabled = false;
    $("notice").hidden = false;
  }
});

// 봇 추가, 새 열쇠, 빼기
const BOT_ERRORS = {
  invalid_label: "보일 이름을 20자 안으로 적어 주세요.",
  invalid_name: "영어 이름은 영어 소문자로 시작해 2~20자로 적어 주세요. 숫자와 -도 쓸 수 있어요. owner는 쓸 수 없어요.",
  invalid_person: "그 사람을 부르는 이름을 20자 안으로 적어 주세요.",
  invalid_links: "이어 줄 내 봇을 하나 이상 골라 주세요. 목록이 바뀌었으면 창을 닫고 다시 열어 주세요.",
  name_used: "전에 다른 사람이 쓰던 영어 이름이에요. 남은 말이 섞이지 않게 다른 이름을 적어 주세요.",
  name_taken: "이미 있는 영어 이름이에요.",
  label_taken: "이미 있는 보일 이름이에요.",
  unknown_bot: "이미 빠진 봇이에요.",
  unknown_number: "그 번호로 기다리는 요청이 없어요. 번호를 다시 보거나 Gemini에서 처음부터 다시 연결해 주세요.",
  invalid_mail: "메일 주소를 하나만 정확히 적어 주세요.",
  no_mail: "알림 메일 주소를 먼저 저장해 주세요.",
};

function explainBot(error) {
  if (error instanceof SignedOut) return void showLogin(error.registered);
  return BOT_ERRORS[error.code] ?? "우체통에 닿지 않아요. 집 안이나 WireGuard로 접속했는지 확인해 주세요.";
}

for (const button of document.querySelectorAll("[data-close]")) button.addEventListener("click", () => button.closest("dialog").close());

// 이어 줄 내 봇을 고르는 칸들
function drawChoices(list, chosen) {
  const mine = view.bots.filter(({ person }) => !person);
  list.replaceChildren(...mine.map(({ name, label }) => {
    const row = make("label", "check");
    const box = make("input");
    box.type = "checkbox";
    box.value = name;
    box.checked = chosen.includes(name);
    row.append(box, label);
    return row;
  }));
  if (!mine.length) list.append(make("p", "hint error", "내 봇이 아직 없어요. 내 봇을 먼저 추가해 주세요."));
}
const chosenIn = (list) => [...list.querySelectorAll("input:checked")].map(({ value }) => value);

const picked = (name) => $("new-bot-form").elements[name].value;
function showWhose() {
  $("other-part").hidden = picked("whose") !== "other";
  $("mail-part").hidden = picked("whose") === "other";
}
for (const radio of $("new-bot-form").elements.whose) radio.addEventListener("change", showWhose);

$("add-bot").addEventListener("click", () => {
  $("new-bot-form").reset();
  drawChoices($("bot-links"), []);
  $("people").replaceChildren(...[...new Set(view.bots.flatMap(({ person }) => person ?? []))].map((person) => {
    const option = make("option");
    option.value = person;
    return option;
  }));
  showWhose();
  $("new-bot-error").textContent = "";
  $("new-bot").showModal();
});

$("new-bot-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("new-bot-submit").disabled = true;
  try {
    const other = picked("whose") === "other";
    const made = await post("/bots", { label: $("bot-label").value, name: $("bot-name").value.trim(), code: picked("give") === "code",
      ...(other ? { person: $("bot-person").value, links: chosenIn($("bot-links")) } : { mail: $("bot-mail").value.trim() }) });
    $("new-bot").close();
    showGuide(made, codeHint(other));
  } catch (error) {
    $("new-bot-error").textContent = explainBot(error) ?? "";
  } finally {
    $("new-bot-submit").disabled = false;
  }
});

// Gemini 연결 요청. 번호는 이 화면에 보이지 않으므로, Gemini 쪽 창을 보고 적어야 승인된다.
function showConnectHint() {
  const bot = view.bots.find(({ name }) => name === $("connect-bot").value);
  $("connect-hint").textContent = !view.bots.length ? "봇이 아직 없어요. 봇 추가로 먼저 만들어 주세요."
    : bot?.connectedAt ? "이미 Gemini와 이어진 봇이에요. 승인하면 앞의 연결은 끊겨요." : "";
  $("connect-approve").disabled = !bot;
}
$("connect-bot").addEventListener("change", showConnectHint);
$("connect-open").addEventListener("click", () => {
  $("connect-form").reset();
  $("connect-error").textContent = "";
  // 엉뚱한 봇으로 잇지 않게 처음에는 아무것도 고르지 않는다.
  const none = make("option", "", "골라 주세요");
  none.value = "";
  $("connect-bot").replaceChildren(none, ...view.bots.map(({ name, label, person }) => {
    const option = make("option", "", person ? `${label} (${person}의 봇)` : label);
    option.value = name;
    return option;
  }));
  showConnectHint();
  $("connect").showModal();
});

async function decideConnect(path, done) {
  $("connect-error").textContent = "";
  $("connect-approve").disabled = $("connect-deny").disabled = true;
  try {
    await post(path, { number: $("connect-number").value.replace(/\D/g, ""), name: $("connect-bot").value });
    $("connect").close();
    $("notice").textContent = done;
    $("notice").hidden = false;
  } catch (error) {
    $("connect-error").textContent = explainBot(error) ?? "";
  } finally {
    $("connect-deny").disabled = false;
    if (view) showConnectHint();
  }
}
$("connect-form").addEventListener("submit", (event) => {
  event.preventDefault();
  decideConnect("/connect", "승인했어요. Gemini 쪽 창이 저절로 넘어가요.");
});
$("connect-deny").addEventListener("click", () => decideConnect("/connect/deny", "연결 요청을 거절했어요."));

let codeFor = null; // 번호를 썼는지 지켜볼 봇

const codeHint = (other) => other
  ? "이 안내를 메신저로 그 사람에게 보내 주세요. 그 사람이 자기 봇에게 그대로 붙여 넣으면 돼요. 안에 든 번호는 24시간 안에 한 번만 쓸 수 있고, 닫으면 다시 볼 수 없어요."
  : "안내를 봇에게 그대로 보내 주세요. 안에 든 번호는 15분 안에 한 번만 쓸 수 있고, 닫으면 다시 볼 수 없어요.";

// 열쇠가 있으면 열쇠와 안내를, 없으면 안내만 보인다.
function showGuide({ name, label, key = "", guide }, hint) {
  codeFor = key ? null : name;
  $("new-key-title").textContent = key ? `${label}의 새 열쇠` : `${label}에게 보낼 안내`;
  $("key-part").hidden = !key;
  $("guide-hint").textContent = key ? "" : hint;
  $("key-value").value = key;
  $("guide-value").value = guide;
  $("guide-value").setSelectionRange(0, 0); // 처음부터 보이게
  $("copy-result").textContent = $("code-state").textContent = "";
  $("new-key").showModal();
}

// 실수로 닫아 열쇠를 잃지 않게, 닫기 단추로만 닫는다.
$("new-key").addEventListener("cancel", (event) => event.preventDefault());
$("new-key").addEventListener("close", () => { codeFor = null; $("key-value").value = $("guide-value").value = ""; });

async function copy(field, done) {
  try {
    await navigator.clipboard.writeText(field.value);
    $("copy-result").textContent = done;
  } catch {
    // 앱 안의 브라우저처럼 막힌 곳에서는 옛 방법을 쓰고, 그것도 안 되면 골라만 둔다.
    field.focus();
    field.setSelectionRange(0, field.value.length);
    $("copy-result").textContent = document.execCommand("copy") ? done : "복사가 막혀 있어요. 골라 둔 글을 길게 눌러 복사해 주세요.";
  }
}
$("copy-key").addEventListener("click", () => copy($("key-value"), "열쇠를 복사했어요."));
$("copy-guide").addEventListener("click", () => copy($("guide-value"), "안내를 복사했어요."));

let confirmed = null; // 확인을 누르면 할 일

function askFirst(text, button, act) {
  $("confirm-text").textContent = text;
  $("confirm-yes").textContent = button;
  $("one-bot-menu").hidden = true;
  $("one-bot-confirm").hidden = false;
  $("confirm-no").focus();
  confirmed = act;
}

function showMenu() {
  $("one-bot-error").textContent = "";
  $("one-bot-menu").hidden = false;
  $("one-bot-confirm").hidden = true;
}
$("confirm-no").addEventListener("click", showMenu);

$("bots").addEventListener("click", ({ target }) => {
  const bot = view.bots.find(({ name }) => name === target.closest("[data-bot]")?.dataset.bot);
  if (!bot) return;
  const { name, label, person } = bot;
  $("one-bot-title").textContent = label;
  $("links-form").hidden = !person;
  $("links-result").textContent = "";
  drawChoices($("link-list"), bot.links);
  $("links-form").onsubmit = async (event) => {
    event.preventDefault();
    $("one-bot-error").textContent = $("links-result").textContent = "";
    $("links-save").disabled = true;
    try {
      const links = chosenIn($("link-list"));
      await post("/bots/links", { name, links });
      $("links-result").textContent = links.length ? "저장했어요." : "모두 끊었어요.";
    } catch (error) {
      $("one-bot-error").textContent = explainBot(error) ?? "";
    } finally {
      $("links-save").disabled = false;
    }
  };
  $("one-bot-facts").textContent = `${person ? `${person}의 봇 · ` : ""}영어 이름 ${name} · ${dayFormat.format(bot.createdAt)}에 추가`;
  showMenu();
  mailTo = bot.mail?.to ?? null;
  $("mail-value").value = mailTo ?? "";
  $("mail-hint").textContent = view.mail.from ? `${view.mail.from}에서 보내요. 비우고 저장하면 보내지 않아요.` : "";
  $("mail-test").disabled = !mailTo || !view.mail.from;
  $("mail-result").textContent = "";
  $("mail-form").onsubmit = (event) => {
    event.preventDefault();
    return withMail("주소를 저장하는 중이에요.", async () => {
      const mail = $("mail-value").value.trim();
      const { guide } = await post("/bots/mail", { name, mail });
      mailTo = mail || null;
      if (!guide) return mail ? "주소를 저장했어요." : "이제 메일을 보내지 않아요.";
      $("one-bot").close();
      showGuide({ label, guide }, "주소를 저장했어요. 메일로 깨어날 수 있게 이 안내를 봇에게 보내 주세요.");
      return "";
    });
  };
  $("mail-test").onclick = () => withMail("보내는 중이에요.", async () => {
    const { problem } = await post("/bots/mail/test", { name });
    return problem ? MAIL_PROBLEMS[problem] : "시험 메일을 보냈어요. 봇이 깨어나는지 봐 주세요.";
  });
  $("disconnect").hidden = !bot.connectedAt;
  $("disconnect").onclick = () => askFirst(
    `${label}에 이어진 Gemini가 바로 우체통을 쓸 수 없게 됩니다. 봇과 열쇠는 그대로예요. 다시 쓰려면 Gemini에서 처음부터 다시 연결해야 해요.`,
    "연결 끊기", () => post("/bots/disconnect", { name }),
  );
  $("renew").onclick = () => askFirst(
    `${label}의 지금 열쇠와 초인종 주소를 바로 못 쓰게 됩니다. 새 열쇠를 봇에게 다시 넣어 줄 때까지 ${label}은(는) 말을 주고받을 수 없어요.`,
    "새 열쇠 만들기", async () => showGuide(await post("/bots/key", { name })),
  );
  $("renew-code").onclick = () => askFirst(
    `${label}에게 줄 번호를 만듭니다. 봇이 번호를 쓰는 순간 새 열쇠로 바뀌고, 그 전까지는 지금 열쇠가 그대로 통해요.`,
    "번호 만들기", async () => showGuide(await post("/bots/key", { name, code: true }), codeHint(person)),
  );
  $("remove").onclick = () => askFirst(
    `${label}은(는) 바로 말을 주고받을 수 없게 됩니다. 지난 대화는 그대로 남아요.`,
    "빼기", () => post("/bots/remove", { name }),
  );
  $("one-bot").showModal();
});

let mailTo = null; // 관리 창에 열려 있는 봇의 저장된 알림 메일

// 메일 칸에서 하는 일. 하는 동안 단추를 막고 결과를 아래에 적는다.
async function withMail(text, act) {
  $("one-bot-error").textContent = "";
  $("mail-result").textContent = text;
  $("mail-save").disabled = $("mail-test").disabled = true;
  try {
    $("mail-result").textContent = await act();
  } catch (error) {
    $("mail-result").textContent = "";
    $("one-bot-error").textContent = explainBot(error) ?? "";
  } finally {
    $("mail-save").disabled = false;
    $("mail-test").disabled = !mailTo || !view?.mail.from;
  }
}

$("confirm-yes").addEventListener("click", async () => {
  $("confirm-yes").disabled = true;
  try {
    await confirmed();
    $("one-bot").close();
  } catch (error) {
    $("one-bot-error").textContent = explainBot(error) ?? "";
  } finally {
    $("confirm-yes").disabled = false;
  }
});

$("logout").addEventListener("click", async () => {
  try {
    await post("/logout");
  } catch (error) {
    if (!(error instanceof SignedOut)) return void ($("offline").hidden = false);
  }
  showLogin();
});

addEventListener("hashchange", openFromAddress);
// 안 보이는 동안은 멈추고, 돌아오면 바로 새로 받는다.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) polling?.abort();
  else if ($("login").hidden) poll();
});
setInterval(() => { if (!document.hidden) draw(); }, 30_000);
openFromAddress();
