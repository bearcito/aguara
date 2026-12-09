// Objetivos: usuarios, metas del día, pendientes, rutina sugerida y ranking. Se guarda en esta PC
// (localStorage) y, con una cuenta del equipo, los logros se suben al servidor para que el equipo
// vea el ranking desde cualquier lugar. Los puntos no se guardan sueltos: se calculan del
// progreso de cada día, así sumar y restar nunca deja números raros.
import { t } from "./i18n";

type Auto = "accept" | "account" | "shot";
interface User { id: string; name: string; emoji: string }
interface Goal { id: string; title: string; target: number; points: number; auto?: Auto; archived?: boolean }
interface Todo { id: string; text: string; done: boolean; doneDay?: string; routine?: boolean; deleted?: boolean }
interface UserData {
  goals: Goal[];
  todos: Todo[];
  /** día → meta → cantidad */
  progress: Record<string, Record<string, number>>;
  /** días en que se cumplieron todas las metas */
  doneDays: Record<string, true>;
}
interface Game { users: User[]; current: string | null; data: Record<string, UserData> }

const KEY = "aguara.game";
const EMOJIS = ["🦊", "🐼", "🐯", "🦁", "🐸", "🐙", "🦄", "🐧", "🐨", "🐵", "🐺", "🦉"];
const XP_PER_UNIT = 2;
const XP_PER_TODO = 10;
const XP_DAY_BONUS = 100;
const XP_PER_LEVEL = 300;

let game: Game = load();
let board: "week" | "total" = "week";
type ToastAction = { label: string; run: () => unknown };
let deps: { toast: (msg: string, kind?: "" | "ok" | "err", ms?: number, action?: ToastAction) => void; yum: () => void; open: () => void };

function load(): Game {
  try {
    const g = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (g && Array.isArray(g.users)) return g;
  } catch {
    /* empieza de cero */
  }
  return { users: [], current: null, data: {} };
}
function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify(game));
  } catch {
    /* sin almacenamiento: vale hasta cerrar */
  }
  schedulePush();
}

// ---------- Cuenta del equipo y sincronización ----------
// Para pruebas: localStorage "aguara.server" apunta a otro servidor (p. ej. server/dev.js).
const SERVER = localStorage.getItem("aguara.server") || "https://aguara-logros.vercel.app";
const ACC_KEY = "aguara.account";
interface Account { server: string; token: string; user: { id: number; name: string; emoji: string } }
interface TeamRow {
  id: number;
  name: string;
  emoji: string;
  stats: null | { xp: number; weekXp: number; weekStart: string; level: number; streak: number; chocos: number; today: { day: string; goals: { title: string; n: number; target: number }[] } };
  updatedAt: string | null;
}
let account: Account | null = (() => {
  try {
    return JSON.parse(localStorage.getItem(ACC_KEY) ?? "null");
  } catch {
    return null;
  }
})();
let team: TeamRow[] | null = null;
let syncState: "ok" | "busy" | "off" = "ok";
const accUserId = (a: Account) => `acc-${a.user.id}`;

function saveAccount() {
  try {
    if (account) localStorage.setItem(ACC_KEY, JSON.stringify(account));
    else localStorage.removeItem(ACC_KEY);
  } catch {
    /* sin almacenamiento */
  }
}

async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const server = account?.server ?? SERVER;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (account) headers.Authorization = `Bearer ${account.token}`;
  let res: Response;
  try {
    res = await fetch(`${server}/api/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new Error(t("acc.offline"));
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && account && path !== "login") {
    account = null;
    team = null;
    saveAccount();
    render();
    deps.toast(t("acc.expired"), "err", 6000);
  }
  if (!res.ok) throw new Error(data.error ?? `error ${res.status}`);
  return data as T;
}

/** El usuario local que corresponde a la cuenta (se crea si no existe). */
function ensureAccountUser() {
  if (!account) return;
  const id = accUserId(account);
  let u = game.users.find((x) => x.id === id);
  if (!u) {
    u = { id, name: account.user.name, emoji: account.user.emoji };
    game.users.push(u);
  }
  u.name = account.user.name;
  u.emoji = account.user.emoji;
  game.data[id] ??= { goals: defaultGoals(), todos: [], progress: {}, doneDays: {} };
  game.current = id;
}

function myStats(d: UserData) {
  const day = dayKey();
  const xp = totalXp(d);
  return {
    xp,
    weekXp: weekXp(d),
    weekStart: weekStart(),
    level: level(xp),
    streak: streak(d),
    chocos: chocos(d),
    today: {
      day,
      goals: activeGoals(d).map((g) => ({ title: g.title, n: d.progress[day]?.[g.id] ?? 0, target: g.target })),
    },
  };
}

let pushTimer = 0;
function schedulePush() {
  if (!account) return;
  clearTimeout(pushTimer);
  pushTimer = window.setTimeout(() => void push(), 1500);
}
async function push() {
  if (!account) return;
  const d = game.data[accUserId(account)];
  if (!d) return;
  syncState = "busy";
  renderAccount();
  try {
    await api("me", "PUT", { stats: myStats(d), save: d });
    syncState = "ok";
    await pull();
  } catch {
    syncState = "off";
  }
  renderAccount();
}
async function pull() {
  if (!account) return;
  try {
    const r = await api<{ users: TeamRow[] }>("board");
    team = r.users;
    syncState = "ok";
  } catch {
    syncState = "off";
  }
  renderBoard();
  renderAccount();
}

/** Al entrar: si el servidor tiene más progreso que esta PC (se jugó desde otra), se usa ese. */
async function afterLogin(a: Account) {
  account = a;
  saveAccount();
  ensureAccountUser();
  try {
    const r = await api<{ save: UserData | null }>("me");
    const id = accUserId(a);
    const remote = r.save;
    if (remote && Array.isArray(remote.goals) && totalXp(remote) >= totalXp(game.data[id])) {
      game.data[id] = { goals: remote.goals, todos: remote.todos ?? [], progress: remote.progress ?? {}, doneDays: remote.doneDays ?? {} };
    }
  } catch {
    /* sin conexión: sigue con lo de esta PC */
  }
  save();
  render();
  void push();
}

async function doAuth(kind: "login" | "register") {
  const name = $<HTMLInputElement>("gm-acc-name").value.trim();
  const password = $<HTMLInputElement>("gm-acc-pass").value;
  const teamCode = $<HTMLInputElement>("gm-acc-team").value.trim();
  const msg = $("gm-acc-msg");
  msg.className = "feedback";
  if (!name || !password) {
    msg.textContent = t("acc.fill");
    msg.classList.add("err");
    return;
  }
  if (kind === "register" && !teamCode) {
    msg.textContent = t("acc.needTeam");
    msg.classList.add("err");
    return;
  }
  msg.textContent = t("acc.connecting");
  try {
    const r = await fetch(`${SERVER}/api/${kind}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, password, team: teamCode }),
    }).catch(() => {
      throw new Error(t("acc.offline"));
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      // Primera vez: "Entrar" no sirve hasta crear la cuenta.
      if (kind === "login" && r.status === 401) throw new Error(t("acc.loginFail"));
      throw new Error(data.error ?? `error ${r.status}`);
    }
    $<HTMLInputElement>("gm-acc-pass").value = "";
    msg.textContent = "";
    deps.toast(t("acc.welcome", { name: data.user.name }), "ok", 3000);
    await afterLogin({ server: SERVER, token: data.token, user: data.user });
  } catch (e) {
    msg.textContent = e instanceof Error ? e.message : String(e);
    msg.classList.add("err");
  }
}

function renderAccount() {
  const out = $("gm-acct-out");
  const inn = $("gm-acct-in");
  out.hidden = !!account;
  inn.hidden = !account;
  if (!account) return;
  $("gm-acc-who").textContent = `${account.user.emoji} ${account.user.name}`;
  const st = $("gm-sync");
  st.textContent = t(syncState === "busy" ? "acc.syncing" : syncState === "ok" ? "acc.synced" : "acc.offlineShort");
  st.className = `gm-sync ${syncState}`;
}
const uid = () => Math.random().toString(36).slice(2, 10);
function dayKey(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return dayKey(new Date(y, m - 1, d + n));
}
/** Lunes de la semana de hoy. */
function weekStart(): string {
  const d = new Date();
  const back = (d.getDay() + 6) % 7;
  return addDays(dayKey(d), -back);
}

function defaultGoals(): Goal[] {
  return [
    { id: uid(), title: t("game.gAccount"), target: 1, points: 50 },
    { id: uid(), title: t("game.gAccept"), target: 30, points: 30, auto: "accept" },
    { id: uid(), title: t("game.gWarm"), target: 5, points: 20, auto: "account" },
  ];
}
function routine(): string[] {
  return [t("game.r1"), t("game.r3"), t("game.r4"), t("game.r5"), t("game.r6")];
}

function cur(): { user: User; data: UserData } | null {
  const user = game.users.find((u) => u.id === game.current) ?? game.users[0];
  if (!user) return null;
  return { user, data: game.data[user.id] };
}
const activeGoals = (d: UserData) => d.goals.filter((g) => !g.archived);

function xpOfDay(d: UserData, day: string): number {
  let xp = 0;
  const prog = d.progress[day] ?? {};
  for (const g of d.goals) {
    const n = prog[g.id] ?? 0;
    xp += Math.min(n, g.target) * XP_PER_UNIT + (n >= g.target ? g.points : 0);
  }
  xp += d.todos.filter((x) => x.done && !x.deleted && x.doneDay === day).length * XP_PER_TODO;
  if (d.doneDays[day]) xp += XP_DAY_BONUS;
  return xp;
}
function allDays(d: UserData): string[] {
  const s = new Set<string>([...Object.keys(d.progress), ...Object.keys(d.doneDays)]);
  for (const x of d.todos) if (x.doneDay && !x.deleted) s.add(x.doneDay);
  return [...s];
}
function totalXp(d: UserData) {
  return allDays(d).reduce((a, day) => a + xpOfDay(d, day), 0);
}
function weekXp(d: UserData) {
  const from = weekStart();
  return allDays(d).filter((day) => day >= from).reduce((a, day) => a + xpOfDay(d, day), 0);
}
/** Días seguidos cumpliendo todas las metas (hoy cuenta si ya se cumplió; si no, desde ayer). */
function streak(d: UserData): number {
  let day = dayKey();
  if (!d.doneDays[day]) day = addDays(day, -1);
  let n = 0;
  while (d.doneDays[day]) {
    n++;
    day = addDays(day, -1);
  }
  return n;
}
const chocos = (d: UserData) => Object.keys(d.doneDays).length;
const level = (xp: number) => Math.floor(xp / XP_PER_LEVEL) + 1;

/** Cambia el progreso de una meta hoy y festeja lo que corresponda. */
function bump(goalId: string, delta: number, who = cur()) {
  if (!who) return;
  const { data } = who;
  const g = data.goals.find((x) => x.id === goalId);
  if (!g) return;
  const day = dayKey();
  const prog = (data.progress[day] ??= {});
  const before = prog[g.id] ?? 0;
  const after = Math.max(0, before + delta);
  prog[g.id] = after;
  if (before < g.target && after >= g.target) deps.toast(t("game.goalDone", { goal: g.title, xp: g.points }), "ok", 3500);
  checkDay(data, day);
  save();
  render();
}

function checkDay(data: UserData, day: string) {
  const goals = activeGoals(data);
  const all = goals.length > 0 && goals.every((g) => (data.progress[day]?.[g.id] ?? 0) >= g.target);
  if (all && !data.doneDays[day]) {
    data.doneDays[day] = true;
    deps.toast(t("game.dayDone", { xp: XP_DAY_BONUS }), "ok", 6000);
    deps.yum();
  } else if (!all && data.doneDays[day]) {
    delete data.doneDays[day];
  }
}

/** Lo que Aguará hace solo (aceptar solicitudes, entrar a cuentas, capturas) suma a las metas
 *  automáticas del usuario que está trabajando. */
export function gameEvent(kind: Auto, n = 1) {
  const who = cur();
  if (!who || n <= 0) return;
  for (const g of activeGoals(who.data)) if (g.auto === kind) bump(g.id, n, who);
}

// ---------- Interfaz ----------
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}
function iconBtn(label: string, text: string, run: () => void, cls = "gm-icon") {
  const b = el("button", cls, text);
  b.type = "button";
  b.title = label;
  b.setAttribute("aria-label", label);
  b.addEventListener("click", run);
  return b;
}

export function render() {
  if (account) ensureAccountUser();
  renderAccount();
  renderUsers();
  const who = cur();
  $("gm-body").hidden = !who;
  $("gm-empty").hidden = !!who;
  renderPill();
  renderBoard();
  if (!who) return;
  const { user, data } = who;
  const xp = totalXp(data);
  const lv = level(xp);
  $("gm-avatar").textContent = user.emoji;
  $("gm-name").textContent = user.name;
  $("gm-level").textContent = t("game.level", { n: lv });
  $("gm-xp").textContent = t("game.xpTo", { xp: xp % XP_PER_LEVEL, max: XP_PER_LEVEL });
  $("gm-xpbar").style.width = `${((xp % XP_PER_LEVEL) / XP_PER_LEVEL) * 100}%`;
  $("gm-streak").textContent = `🔥 ${streak(data)}`;
  $("gm-streak").title = t("game.streakHelp");
  $("gm-chocos").textContent = `🍫 ${chocos(data)}`;
  $("gm-chocos").title = t("game.chocoHelp");

  // Metas de hoy
  const day = dayKey();
  const goals = activeGoals(data);
  const done = goals.filter((g) => (data.progress[day]?.[g.id] ?? 0) >= g.target).length;
  $("gm-goals-count").textContent = goals.length ? `${done}/${goals.length}` : "";
  const list = $("gm-goals");
  list.replaceChildren(
    ...goals.map((g) => {
      const n = data.progress[day]?.[g.id] ?? 0;
      const row = el("div", `gm-goal${n >= g.target ? " done" : ""}`);
      const top = el("div", "gm-goal-top");
      const title = el("span", "gm-goal-title", g.title);
      if (g.auto) title.append(el("span", "gm-auto", t("game.auto")));
      top.append(
        title,
        el("span", "gm-goal-n", `${n}/${g.target}`),
        iconBtn(t("game.minus"), "−", () => bump(g.id, -1)),
        iconBtn(t("game.plus"), "+", () => bump(g.id, 1), "gm-icon plus"),
        iconBtn(t("game.delGoal"), "×", () => {
          setGoalArchived(data, g, true);
          deps.toast(t("game.goalRemoved", { goal: g.title }), "", 6000, {
            label: t("game.undo"),
            run: () => setGoalArchived(data, g, false),
          });
        }, "gm-icon del"),
      );
      const bar = el("div", "gm-bar");
      const fill = el("span");
      fill.style.width = `${Math.min(1, n / g.target) * 100}%`;
      bar.append(fill);
      row.append(top, bar, el("div", "gm-goal-pts", `+${g.points} XP`));
      return row;
    }),
  );
  if (!goals.length) list.append(el("p", "hint", t("game.noGoals")));

  // Pendientes: los sin hacer y los hechos hoy.
  const todos = data.todos.filter((x) => !x.deleted && (!x.done || x.doneDay === day));
  const open = todos.filter((x) => !x.done).length;
  $("gm-todos-count").textContent = todos.length ? `${todos.length - open}/${todos.length}` : "";
  const tl = $("gm-todos");
  tl.replaceChildren(
    ...todos.map((x) => {
      const row = el("label", `gm-todo${x.done ? " done" : ""}`);
      const cb = el("input");
      cb.type = "checkbox";
      cb.checked = x.done;
      cb.addEventListener("change", () => {
        x.done = cb.checked;
        x.doneDay = cb.checked ? day : undefined;
        if (cb.checked) deps.toast(t("game.todoDone", { xp: XP_PER_TODO }), "ok", 2000);
        save();
        render();
      });
      row.append(cb, el("span", "gm-todo-text", x.text));
      row.append(
        iconBtn(t("game.delTodo"), "×", () => {
          setTodoDeleted(data, x, true);
          deps.toast(t("game.todoRemoved"), "", 6000, { label: t("game.undo"), run: () => setTodoDeleted(data, x, false) });
        }, "gm-icon del"),
      );
      return row;
    }),
  );
  if (!todos.length) tl.append(el("p", "hint", t("game.noTodos")));
  renderTrash(data);
}

function setGoalArchived(data: UserData, g: Goal, archived: boolean) {
  g.archived = archived;
  checkDay(data, dayKey());
  save();
  render();
}
function setTodoDeleted(data: UserData, x: Todo, deleted: boolean) {
  x.deleted = deleted || undefined;
  save();
  render();
}

/** Metas quitadas y pendientes borrados: se pueden volver a agregar. */
function renderTrash(data: UserData) {
  const goals = data.goals.filter((g) => g.archived);
  const missingDefaults = defaultGoals().filter((d) => !activeGoals(data).some((g) => g.title === d.title));
  const gBox = $("gm-goals-trash");
  gBox.hidden = !goals.length && !missingDefaults.length;
  $("gm-goals-trash-n").textContent = goals.length ? `(${goals.length})` : "";
  $("gm-goals-trash-list").replaceChildren(
    ...goals.map((g) => {
      const row = el("div", "gm-trash-row");
      const b = el("button", "btn small-btn", t("game.readd"));
      b.type = "button";
      b.addEventListener("click", () => setGoalArchived(data, g, false));
      row.append(el("span", "", `${g.title} · ${g.target}`), b);
      return row;
    }),
  );
  $<HTMLButtonElement>("gm-goals-defaults").hidden = !missingDefaults.length;

  const todos = data.todos.filter((x) => x.deleted && !x.done);
  const tBox = $("gm-todos-trash");
  tBox.hidden = !todos.length;
  $("gm-todos-trash-n").textContent = todos.length ? `(${todos.length})` : "";
  $("gm-todos-trash-list").replaceChildren(
    ...todos.map((x) => {
      const row = el("div", "gm-trash-row");
      const b = el("button", "btn small-btn", t("game.readd"));
      b.type = "button";
      b.addEventListener("click", () => setTodoDeleted(data, x, false));
      row.append(el("span", "", x.text), b);
      return row;
    }),
  );
}

function renderUsers() {
  const box = $("gm-users");
  box.hidden = !!account;
  box.replaceChildren(
    ...game.users.map((u) => {
      const b = el("button", `gm-user${u.id === cur()?.user.id ? " active" : ""}`, `${u.emoji} ${u.name}`);
      b.type = "button";
      b.addEventListener("click", () => {
        game.current = u.id;
        save();
        render();
      });
      return b;
    }),
  );
}

function renderPill() {
  const pill = $("gm-pill");
  const who = cur();
  pill.hidden = !who;
  if (!who) return;
  const xp = totalXp(who.data);
  pill.textContent = `${who.user.emoji} ${who.user.name} · ${t("game.lvShort", { n: level(xp) })} · 🔥${streak(who.data)}`;
}

function renderBoard() {
  for (const b of document.querySelectorAll<HTMLButtonElement>("#gm-board-mode .seg-btn"))
    b.classList.toggle("active", b.dataset.v === board);
  $("gm-board-scope").textContent = t(account ? "acc.scopeTeam" : "acc.scopeLocal");
  if (account && team) return renderTeam(team);
  const rows = game.users
    .map((u) => {
      const d = game.data[u.id];
      return { u, xp: board === "week" ? weekXp(d) : totalXp(d), st: streak(d), ch: chocos(d), lv: level(totalXp(d)) };
    })
    .sort((a, b) => b.xp - a.xp || b.st - a.st);
  const medals = ["🥇", "🥈", "🥉"];
  const list = $("gm-board");
  list.replaceChildren(
    ...rows.map((r, i) => {
      const li = el("li", `gm-rank${r.u.id === cur()?.user.id ? " me" : ""}`);
      li.append(
        el("span", "gm-pos", medals[i] ?? String(i + 1)),
        el("span", "gm-who", `${r.u.emoji} ${r.u.name}`),
        el("span", "gm-meta", `${t("game.lvShort", { n: r.lv })} · 🔥${r.st} · 🍫${r.ch}`),
        el("span", "gm-xpv", `${r.xp} XP`),
      );
      return li;
    }),
  );
  if (!rows.length) list.append(el("p", "hint", t("game.noUsers")));
}

function renderTeam(rows: TeamRow[]) {
  const ws = weekStart();
  const today = dayKey();
  const data = rows
    .map((r) => {
      const s = r.stats;
      const xp = !s ? 0 : board === "week" ? (s.weekStart === ws ? s.weekXp : 0) : s.xp;
      const goals = s && s.today.day === today ? s.today.goals : [];
      const done = goals.filter((g) => g.n >= g.target).length;
      return { r, s, xp, done, total: goals.length };
    })
    .sort((a, b) => b.xp - a.xp || (b.s?.streak ?? 0) - (a.s?.streak ?? 0));
  const medals = ["🥇", "🥈", "🥉"];
  const list = $("gm-board");
  list.replaceChildren(
    ...data.map((x, i) => {
      const li = el("li", `gm-rank${account && x.r.id === account.user.id ? " me" : ""}`);
      const meta = x.s
        ? `${t("game.lvShort", { n: x.s.level })} · 🔥${x.s.streak} · 🍫${x.s.chocos} · ${t("acc.teamToday", { done: x.done, total: x.total })}`
        : t("acc.noData");
      li.append(
        el("span", "gm-pos", medals[i] ?? String(i + 1)),
        el("span", "gm-who", `${x.r.emoji} ${x.r.name}`),
        el("span", "gm-meta", meta),
        el("span", "gm-xpv", `${x.xp} XP`),
      );
      if (x.r.updatedAt) li.title = t("acc.seen", { when: new Date(x.r.updatedAt).toLocaleString() });
      return li;
    }),
  );
  if (!data.length) list.append(el("p", "hint", t("game.noUsers")));
}

function addUser(name: string) {
  name = name.trim();
  if (!name) return;
  const id = uid();
  game.users.push({ id, name, emoji: EMOJIS[game.users.length % EMOJIS.length] });
  game.data[id] = { goals: defaultGoals(), todos: [], progress: {}, doneDays: {} };
  game.current = id;
  save();
  render();
}

export function initGame(d: typeof deps) {
  deps = d;
  const addForm = (inputId: string, btnId: string, run: (v: string) => void) => {
    const input = $<HTMLInputElement>(inputId);
    const go = () => {
      if (!input.value.trim()) return;
      run(input.value);
      input.value = "";
    };
    $(btnId).addEventListener("click", go);
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") go();
    });
  };
  addForm("gm-user-name", "gm-user-add", addUser);
  addForm("gm-user-name2", "gm-user-add2", addUser);
  addForm("gm-todo-text", "gm-todo-add", (v) => {
    cur()?.data.todos.push({ id: uid(), text: v.trim(), done: false });
    save();
    render();
  });
  addForm("gm-goal-title", "gm-goal-add", (v) => {
    const who = cur();
    if (!who) return;
    const target = Math.max(1, Math.min(999, Number($<HTMLInputElement>("gm-goal-target").value) || 1));
    who.data.goals.push({ id: uid(), title: v.trim(), target, points: Math.min(100, 10 + target * 2) });
    checkDay(who.data, dayKey());
    save();
    render();
  });
  $("gm-routine").addEventListener("click", () => {
    const who = cur();
    if (!who) return;
    // Las borradas de la rutina vuelven en vez de duplicarse.
    for (const x of who.data.todos) if (x.deleted && !x.done && routine().includes(x.text)) x.deleted = undefined;
    const have = new Set(who.data.todos.filter((x) => !x.deleted && (!x.done || x.doneDay === dayKey())).map((x) => x.text));
    const add = routine().filter((r) => !have.has(r));
    for (const text of add) who.data.todos.push({ id: uid(), text, done: false, routine: true });
    deps.toast(add.length ? t("game.routineAdded", { n: add.length }) : t("game.routineHave"), "ok", 3000);
    save();
    render();
  });
  let delArmed = 0;
  $("gm-user-del").addEventListener("click", () => {
    const who = cur();
    if (!who) return;
    const btn = $("gm-user-del");
    if (Date.now() - delArmed > 4000) {
      delArmed = Date.now();
      btn.textContent = t("game.delUserSure", { name: who.user.name });
      setTimeout(() => (btn.textContent = t("game.delUser")), 4000);
      return;
    }
    delArmed = 0;
    game.users = game.users.filter((u) => u.id !== who.user.id);
    delete game.data[who.user.id];
    game.current = game.users[0]?.id ?? null;
    btn.textContent = t("game.delUser");
    save();
    render();
  });
  for (const b of document.querySelectorAll<HTMLButtonElement>("#gm-board-mode .seg-btn"))
    b.addEventListener("click", () => {
      board = b.dataset.v as "week" | "total";
      renderBoard();
    });
  $("gm-pill").addEventListener("click", () => deps.open());
  $("gm-goals-defaults").addEventListener("click", () => {
    const who = cur();
    if (!who) return;
    for (const d of defaultGoals()) {
      if (activeGoals(who.data).some((g) => g.title === d.title)) continue;
      const old = who.data.goals.find((g) => g.archived && g.title === d.title);
      if (old) old.archived = false;
      else who.data.goals.push(d);
    }
    checkDay(who.data, dayKey());
    save();
    render();
  });
  $("gm-todos-trash-clear").addEventListener("click", () => {
    const who = cur();
    if (!who) return;
    // Solo los sin hacer: los hechos siguen sumando a su día aunque no se vean.
    who.data.todos = who.data.todos.filter((x) => !(x.deleted && !x.done));
    save();
    render();
  });
  $("gm-acc-login").addEventListener("click", () => void doAuth("login"));
  $("gm-acc-register").addEventListener("click", () => void doAuth("register"));
  for (const id of ["gm-acc-name", "gm-acc-pass", "gm-acc-team"])
    $(id).addEventListener("keydown", (e) => {
      e.stopPropagation();
      if ((e as KeyboardEvent).key === "Enter") void doAuth("login");
    });
  $("gm-acc-logout").addEventListener("click", () => {
    account = null;
    team = null;
    saveAccount();
    render();
  });
  // El ranking del equipo se actualiza cada minuto y al volver a la ventana.
  setInterval(() => void pull(), 60_000);
  window.addEventListener("focus", () => void pull());
  if (account) void push();
  // Al cambiar de día (Aguará abierto toda la noche) se vuelve a dibujar.
  let today = dayKey();
  setInterval(() => {
    if (dayKey() !== today) {
      today = dayKey();
      render();
    }
  }, 60_000);
  render();
}
