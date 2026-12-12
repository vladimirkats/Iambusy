// I'm busy — web app (no build step). Talks to the JSON API under /api.

import { voiceSupported, listen, parseTask, VOICE_LANGS, voiceLang, setVoiceLang } from "/voice.js";

const $app = document.getElementById("app");
const $modal = document.getElementById("modal-root");
const $toast = document.getElementById("toast");

const S = {
  me: null,
  config: { emailLogin: false },
  domains: [],
  tasks: [],
  boardTab: "todo",
  showAllDone: false,
  auth: { mode: "signin", step: "form", email: "" },
  modal: null, // { kind, id }
  cal: { start: null, events: [], sources: [], errors: [], loaded: "", loading: false, error: "", status: null },
};

// ---------- utils ----------
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  let data = {};
  try { data = await res.json(); } catch {}
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

let toastTimer;
function inviteToast(inv, okMsg) {
  if (inv?.failed?.length) return toast(`${okMsg}, but the email to ${inv.failed.join(", ")} didn't go out. Try again later.`, true, 7000);
  if (inv?.sent?.length) return toast(`${okMsg} · emailed ${inv.sent.length === 1 ? inv.sent[0] : `${inv.sent.length} people`}`, false, 4000);
  toast(okMsg);
}
function toast(msg, isErr = false, ms = 2600) {
  $toast.textContent = msg;
  $toast.className = "show" + (isErr ? " err" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($toast.className = ""), ms);
}
const fail = (e) => toast(e.message || "Something went wrong", true);

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => ymd(new Date());
const addDays = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return ymd(d); };
const parseYmd = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
function nextMonday() { const d = new Date(); const add = ((8 - d.getDay()) % 7) || 7; d.setDate(d.getDate() + add); return ymd(d); }

function fmtDue(s) {
  if (!s) return "";
  const t = today();
  if (s === t) return "Today";
  if (s === addDays(1)) return "Tomorrow";
  if (s === addDays(-1)) return "Yesterday";
  const d = parseYmd(s);
  const diff = Math.round((d - parseYmd(t)) / 86400000);
  const opts = diff > 0 && diff < 7 ? { weekday: "long" } : { weekday: "short", day: "numeric", month: "short" };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = "numeric";
  return d.toLocaleDateString("en-GB", opts);
}
const dueClass = (t) => (!t.dueDate || t.status === "done" ? "" : t.dueDate < today() ? "over" : t.dueDate === today() ? "today" : "");

const PALETTE = ["#5b5cf0", "#22a06b", "#e5484d", "#e08a00", "#0e9fb8", "#d6409f", "#8e4ec6", "#3e63dd", "#6b7280", "#12a594"];
function colorFor(str) { let h = 0; for (const c of String(str)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return PALETTE[h % PALETTE.length]; }
const initials = (name) => String(name || "?").trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join("").toUpperCase();
const avatar = (u, cls = "") => `<span class="avatar ${cls}" style="--c:${colorFor(u.email || u.name)}" title="${esc(u.name)}${u.email ? " · " + esc(u.email) : ""}">${esc(initials(u.name))}</span>`;
const pendingAvatar = (email, cls = "") => `<span class="avatar pending ${cls}" title="${esc(email)} (invited)">${esc(email[0].toUpperCase())}</span>`;

const I = {
  clip: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>',
  home: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="9" rx="2"/><rect x="14" y="3" width="7" height="5" rx="2"/><rect x="14" y="12" width="7" height="9" rx="2"/><rect x="3" y="16" width="7" height="5" rx="2"/></svg>',
  today: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="3"/><path d="M16 2v4M8 2v4M3 10h18"/><path d="m9 16 2 2 4-4"/></svg>',
  people: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
  user: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>',
  mic: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v1a7 7 0 0 0 14 0v-1M12 18v4M8 22h8"/></svg>',
  micBig: '<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v1a7 7 0 0 0 14 0v-1M12 18v4M8 22h8"/></svg>',
  plus: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  plusSm: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  check: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5L20 7"/></svg>',
  x: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  share: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6M22 11h-6"/></svg>',
  gear: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  back: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>',
  trash: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg>',
  cal: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><rect x="3" y="4" width="18" height="18" rx="3"/><path d="M3 10h18"/></svg>',
  list: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="m3 7 2 2 4-4M3 17l2 2 4-4M13 6h8M13 18h8"/></svg>',
  sun: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
  calendar: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="3"/><path d="M16 2v4M8 2v4M3 10h18"/><path d="M8 14h2M14 14h2M8 18h2"/></svg>',
  chevL: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>',
  chevR: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>',
  moon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>',
};

// The animated mascot: the cartoon character pops out of a gradient circle and bobs.
function mascot(size, cls = "") {
  const extras = cls === "big"
    ? '<span class="bubble">I\'m busy!</span><span class="orb o1">⏰</span><span class="orb o2">📅</span><span class="orb o3">✅</span>'
    : "";
  return `<span class="mascot ${cls}" style="--s:${size}px" aria-hidden="true"><span class="m-bg"></span><img src="/mascot.webp" alt="" draggable="false">${extras}</span>`;
}

const STATUS = { todo: "To do", doing: "In progress", done: "Done" };
const STATUS_COLOR = { todo: "var(--faint)", doing: "var(--accent)", done: "var(--ok)" };
const PRIO = ["None", "Low", "Medium", "High"];

// ---------- routing ----------
function route() {
  const h = location.hash.replace(/^#\/?/, "");
  const [a, b] = h.split("/");
  if (a === "d" && b) return { name: "domain", id: Number(b) };
  if (["today", "shared", "calendar"].includes(a)) return { name: a };
  return { name: "overview" };
}
const go = (hash) => { if (location.hash !== hash) location.hash = hash; else render(); };
window.addEventListener("hashchange", () => { S.showAllDone = false; render(); window.scrollTo(0, 0); });

// ---------- data ----------
async function load() {
  const [domains, tasks] = await Promise.all([api("GET", "/api/domains"), api("GET", "/api/tasks")]);
  S.domains = domains;
  S.tasks = tasks;
}
async function refresh(opts = {}) {
  try {
    await load();
    const a = document.activeElement;
    const typing = a && $app.contains(a) && (a.tagName === "INPUT" || a.tagName === "TEXTAREA") && a.value;
    if (!(opts.quiet && typing)) render();
    if (opts.modal && S.modal) renderModal();
  } catch (e) {
    if (e.status === 401) { S.me = null; render(); }
  }
}

const domainById = (id) => S.domains.find((d) => d.id === id);
const taskById = (id) => S.tasks.find((t) => t.id === id);
const open = (t) => t.status !== "done";
function sortTasks(list) {
  return [...list].sort((a, b) => {
    if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) return a.dueDate < b.dueDate ? -1 : 1;
    if (a.dueDate && !b.dueDate) return -1;
    if (!a.dueDate && b.dueDate) return 1;
    if (a.priority !== b.priority) return b.priority - a.priority;
    return a.position - b.position;
  });
}
function counts() {
  const t = today();
  const o = S.tasks.filter(open);
  const weekAgo = Date.now() - 7 * 86400000;
  return {
    overdue: o.filter((x) => x.dueDate && x.dueDate < t).length,
    today: o.filter((x) => x.dueDate === t).length,
    doing: o.filter((x) => x.status === "doing").length,
    doneWeek: S.tasks.filter((x) => x.status === "done" && x.completedAt && Date.parse(x.completedAt) > weekAgo).length,
    shared: S.tasks.filter((x) => x.sharedWithMe && open(x)).length,
  };
}

// ---------- auth screen ----------
function renderAuth() {
  const a = S.auth;
  let body;
  if (a.step === "code") {
    body = `
      <p class="auth-sub">${a.purpose === "signup" ? "To confirm your email, enter" : "Enter"} the 6-digit code we sent to <b>${esc(a.email)}</b>.</p>
      <form data-form="code-verify">
        <label class="field"><input class="input code-input" name="code" inputmode="numeric" autocomplete="one-time-code" placeholder="••••••" required autofocus></label>
        <div class="form-error"></div>
        <button class="btn primary block" type="submit">Sign in</button>
      </form>
      <div class="or">or</div>
      <button class="btn ghost block" data-act="auth-back">Use another way</button>`;
  } else {
    const reg = a.mode === "register";
    body = `
      <p class="auth-sub">${a.connecting ? "Sign in to connect I'm busy." : "Every domain, every task — one place."}</p>
      <div class="tabs">
        <button class="${reg ? "" : "on"}" data-act="auth-mode" data-mode="signin">Sign in</button>
        <button class="${reg ? "on" : ""}" data-act="auth-mode" data-mode="register">Create account</button>
      </div>
      <form data-form="${reg ? "register" : "login"}">
        ${reg ? `<label class="field"><span>Your name</span><input class="input" name="name" autocomplete="name" placeholder="Avi" required></label>` : ""}
        <label class="field"><span>Email</span><input class="input" name="email" type="email" autocomplete="email" value="${esc(a.email)}" required></label>
        <label class="field"><span>Password</span><input class="input" name="password" type="password" autocomplete="${reg ? "new-password" : "current-password"}" minlength="${reg ? 8 : 1}" ${reg ? 'placeholder="At least 8 characters"' : ""} required></label>
        <div class="form-error"></div>
        <button class="btn primary block" type="submit">${reg ? "Create account" : "Sign in"}</button>
      </form>
      ${S.config.emailLogin ? `<div class="or">or</div><button class="btn block" data-act="code-request">✉️ Email me a sign-in code</button>` : ""}`;
  }
  $app.innerHTML = `<div class="auth"><div class="auth-card"><div class="auth-hero">${mascot(124, "big")}</div><div class="auth-brand">I'm busy</div>${body}<div class="legal-links"><a href="/help" target="_blank">Help</a> · <a href="/privacy" target="_blank">Privacy</a> · <a href="/terms" target="_blank">Terms</a></div></div></div>`;
}

async function submitAuth(form) {
  const f = Object.fromEntries(new FormData(form));
  const errEl = form.querySelector(".form-error");
  const btn = form.querySelector("button[type=submit]");
  errEl.textContent = "";
  btn.disabled = true;
  try {
    const kind = form.dataset.form;
    if (kind === "login") await api("POST", "/api/auth/login", { email: f.email, password: f.password });
    if (kind === "register") {
      const r = await api("POST", "/api/auth/register", f);
      if (r.verify) {
        S.auth = { ...S.auth, email: String(f.email).trim(), step: "code", purpose: "signup" };
        return renderAuth();
      }
    }
    if (kind === "code-verify") await api("POST", "/api/auth/code/verify", { email: S.auth.email, code: f.code });
    await boot();
  } catch (e) {
    errEl.textContent = e.message;
    btn.disabled = false;
    if (form.dataset.form === "code-verify") { const c = form.querySelector(".code-input"); c?.focus(); c?.select(); }
  }
}

async function requestCode() {
  const emailEl = $app.querySelector("input[name=email]");
  const email = (emailEl?.value || "").trim();
  const errEl = $app.querySelector(".form-error");
  if (!email || !emailEl.checkValidity()) { errEl.textContent = "Type your email first."; emailEl?.focus(); return; }
  try {
    await api("POST", "/api/auth/code/request", { email });
    S.auth = { ...S.auth, email, step: "code" };
    renderAuth();
  } catch (e) { errEl.textContent = e.message; }
}

// ---------- shell ----------
function render() {
  if (!S.me) return renderAuth();
  const r = route();
  const c = counts();
  const view =
    r.name === "today" ? viewToday() : r.name === "calendar" ? viewCalendar() : r.name === "shared" ? viewShared() : r.name === "domain" ? viewDomain(r.id) : viewOverview();

  const ownDomains = S.domains;
  const openIn = (d) => S.tasks.filter((t) => t.domainId === d.id && open(t)).length;
  $app.innerHTML = `
  <div class="shell">
    <aside class="sidebar">
      <div class="brand">${mascot(36, "small")}I'm busy</div>
      <nav class="nav">
        <button class="nav-item ${r.name === "overview" ? "on" : ""}" data-go="#/">${I.home}Overview</button>
        <button class="nav-item ${r.name === "today" ? "on" : ""}" data-go="#/today">${I.today}Today<span class="count ${c.overdue ? "alert" : ""}">${c.today + c.overdue || ""}</span></button>
        <button class="nav-item ${r.name === "calendar" ? "on" : ""}" data-go="#/calendar">${I.calendar}Calendar</button>
        <button class="nav-item ${r.name === "shared" ? "on" : ""}" data-go="#/shared">${I.people}Shared<span class="count">${c.shared || ""}</span></button>
      </nav>
      <div class="nav-label">Domains <button class="icon-btn" data-act="domain-new" title="New domain">${I.plusSm}</button></div>
      <div class="nav-domains nav">
        ${ownDomains.map((d) => `<button class="nav-item ${r.name === "domain" && r.id === d.id ? "on" : ""}" data-go="#/d/${d.id}"><span class="dot" style="background:${esc(d.color)}"></span><span class="name">${esc(d.icon ? d.icon + " " : "")}${esc(d.name)}</span>${d.role === "member" || d.members.length ? `<span class="muted" title="Shared">${I.people.replace(/20/g, "14")}</span>` : ""}<span class="count">${openIn(d) || ""}</span></button>`).join("")}
      </div>
      <div class="sidebar-foot">
        <button class="me-btn" data-act="account">${avatar(S.me, "lg")}<span class="who"><b>${esc(S.me.name)}</b><small>${esc(S.me.email)}</small></span></button>
        <button class="icon-btn" data-act="theme-toggle" title="Theme">${document.documentElement.dataset.theme === "dark" ? I.sun : I.moon}</button>
      </div>
    </aside>
    <main class="main">${view}</main>
  </div>
  <button class="fab" data-act="task-new" aria-label="New task">${I.plus}</button>
  <button class="fab fab-mic" data-act="voice" aria-label="Add a task by voice">${I.mic}</button>
  <nav class="tabbar">
    <button class="${r.name === "overview" || r.name === "domain" ? "on" : ""}" data-go="#/">${I.home}Overview</button>
    <button class="${r.name === "today" ? "on" : ""}" data-go="#/today">${I.today}Today${c.overdue + c.today ? `<span class="badge">${c.overdue + c.today}</span>` : ""}</button>
    <button class="${r.name === "calendar" ? "on" : ""}" data-go="#/calendar">${I.calendar}Calendar</button>
    <button class="${r.name === "shared" ? "on" : ""}" data-go="#/shared">${I.people}Shared</button>
    <button data-act="account">${I.user}Account</button>
  </nav>`;
}

function topbar(title, sub = "", actions = "", back = false) {
  if (!actions.includes('data-act="voice"')) actions = `<button class="btn desktop-only" data-act="voice" title="Add a task by voice (V)">${I.mic}<span>Say a task</span></button>` + actions;
  return `<header class="topbar">${back ? `<button class="icon-btn mobile-only" data-go="#/" aria-label="Back">${I.back}</button>` : ""}<div style="min-width:0"><h1>${title}</h1>${sub ? `<div class="sub">${sub}</div>` : ""}</div><div class="actions">${actions}</div></header>`;
}

// ---------- task rows & cards ----------
function metaHtml(t, { showDomain = true } = {}) {
  const parts = [];
  if (showDomain) parts.push(`<span class="chip" style="--c:${esc(t.domainColor)}"><span>${esc(t.domainName)}</span></span>`);
  if (t.status === "doing" && showDomain) parts.push(`<span class="chip doing">In progress</span>`);
  if (t.dueDate) parts.push(`<span class="due ${dueClass(t)}">${I.cal} ${esc(fmtDue(t.dueDate))}</span>`);
  if (t.subtasks.length) parts.push(`<span>${I.list} ${t.subtasks.filter((s) => s.done).length}/${t.subtasks.length}</span>`);
  const people = [...t.members.filter((m) => m.id !== S.me.id).map((m) => avatar(m, "sm")), ...t.pending.map((e) => pendingAvatar(e, "sm"))];
  if (t.sharedWithMe) parts.push(`<span>from ${esc(t.creator.name)}</span>`);
  if (people.length) parts.push(`<span class="stack">${people.join("")}</span>`);
  return parts.length ? `<div class="meta">${parts.join("")}</div>` : "";
}
const prioMark = (t) => (t.priority ? `<span class="prio">${"!".repeat(t.priority)}</span> ` : "");
const checkBtn = (t) => `<button class="check ${t.status === "done" ? "on" : ""}" data-act="toggle" data-id="${t.id}" aria-label="Complete">${I.check}</button>`;

function row(t, opts) {
  return `<div class="trow ${t.status === "done" ? "done" : ""}" data-open="${t.id}">${checkBtn(t)}<div class="body"><div class="title">${prioMark(t)}${esc(t.title)}</div>${metaHtml(t, opts)}</div></div>`;
}
function card(t) {
  return `<div class="card ${t.status === "done" ? "done" : ""}" data-open="${t.id}" data-id="${t.id}" draggable="true">${checkBtn(t)}<div class="body"><div class="title">${prioMark(t)}${esc(t.title)}</div>${metaHtml(t, { showDomain: false })}</div></div>`;
}
function group(title, list, cls = "", opts) {
  if (!list.length) return "";
  return `<section class="list-group"><h3 class="${cls}">${title} <span class="n">${list.length}</span></h3><div class="list">${list.map((t) => row(t, opts)).join("")}</div></section>`;
}

// ---------- views ----------
function greeting() {
  const h = new Date().getHours();
  return h < 5 ? "Good night" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

function viewOverview() {
  const c = counts();
  const t = today();
  const dateStr = new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" });
  const cards = S.domains.map((d) => {
    const all = S.tasks.filter((x) => x.domainId === d.id);
    const o = all.filter(open);
    const done = all.length - o.length;
    const over = o.filter((x) => x.dueDate && x.dueDate < t).length;
    const doing = o.filter((x) => x.status === "doing").length;
    const pct = all.length ? Math.round((done / all.length) * 100) : 0;
    const next = sortTasks(o).slice(0, 3);
    const people = [d.owner, ...d.members].filter((u) => u.id !== S.me.id);
    return `<button class="domain-card" style="--c:${esc(d.color)}" data-go="#/d/${d.id}">
      <div class="dc-head"><div class="dc-icon">${esc(d.icon || d.name[0].toUpperCase())}</div><div class="dc-name">${esc(d.name)}</div>${people.length ? `<span class="stack">${people.slice(0, 4).map((u) => avatar(u, "sm")).join("")}</span>` : ""}</div>
      <div class="dc-nums"><span><b>${o.length}</b>open</span><span><b>${doing}</b>in progress</span>${over ? `<span class="alert"><b>${over}</b>overdue</span>` : ""}<span style="margin-left:auto"><b>${done}</b>done</span></div>
      <div class="progress"><i style="width:${pct}%"></i></div>
      <div class="dc-next">${next.length ? next.map((x) => `<div class="row"><span class="dot" style="background:${STATUS_COLOR[x.status]};border-radius:50%;width:7px;height:7px"></span><span class="tt">${esc(x.title)}</span>${x.dueDate ? `<span class="meta" style="margin:0"><span class="due ${dueClass(x)}">${esc(fmtDue(x.dueDate))}</span></span>` : ""}</div>`).join("") : `<div class="dc-empty">Nothing open — nice.</div>`}</div>
    </button>`;
  });
  return `${topbar(`<span class="t">${greeting()}, ${esc(S.me.name.split(" ")[0])}</span>`, dateStr, `<button class="btn desktop-only" data-act="voice" title="Add a task by voice (V)">${I.mic} Say a task</button><button class="btn primary desktop-only" data-act="task-new">${I.plusSm} New task</button>`)}
  <div class="content">
    <div class="stats">
      <button class="stat ${c.overdue ? "alert" : ""}" data-go="#/today"><div class="n">${c.overdue}</div><div class="l">Overdue</div></button>
      <button class="stat" data-go="#/today"><div class="n">${c.today}</div><div class="l">Due today</div></button>
      <div class="stat"><div class="n">${c.doing}</div><div class="l">In progress</div></div>
      <div class="stat good"><div class="n">${c.doneWeek}</div><div class="l">Done this week</div></div>
    </div>
    <h2 class="section-title">Domains</h2>
    <div class="domain-grid">${cards.join("")}<button class="add-card" data-act="domain-new">${I.plus}&nbsp; New domain</button></div>
  </div>`;
}

function quickAdd(defaultDomain, defaultDate) {
  const opts = S.domains.map((d) => `<option value="${d.id}" ${d.id === defaultDomain ? "selected" : ""}>${esc(d.name)}</option>`).join("");
  return `<form class="quick-add" data-form="quick-add">
    <input class="input" name="title" placeholder="Add a task…" autocomplete="off" required>
    <select class="select" name="domainId" aria-label="Domain">${opts}</select>
    <input class="input" type="date" name="dueDate" value="${defaultDate || ""}" aria-label="Due date">
    <button class="btn" type="button" data-act="voice" title="Add by voice" aria-label="Add by voice">${I.mic}</button>
    <button class="btn primary" type="submit">${I.plusSm} Add</button>
  </form>`;
}

function viewToday() {
  const t = today();
  const week = addDays(7);
  const o = S.tasks.filter(open);
  const overdue = sortTasks(o.filter((x) => x.dueDate && x.dueDate < t));
  const tod = sortTasks(o.filter((x) => x.dueDate === t));
  const upcoming = sortTasks(o.filter((x) => x.dueDate && x.dueDate > t && x.dueDate <= week));
  const doingNoDate = sortTasks(o.filter((x) => !x.dueDate && x.status === "doing"));
  const doneToday = S.tasks.filter((x) => x.status === "done" && x.completedAt && ymd(new Date(x.completedAt)) === t);
  const empty = !overdue.length && !tod.length && !upcoming.length && !doingNoDate.length;
  const dateStr = new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" });
  return `${topbar('<span class="t">Today</span>', dateStr)}
  <div class="content">
    ${quickAdd(S.domains[0]?.id, t)}
    ${group("Overdue", overdue, "alert")}
    ${group("Today", tod)}
    ${group("In progress", doingNoDate)}
    ${group("Next 7 days", upcoming)}
    ${empty ? `<div class="empty"><div class="big">🌤️</div>Nothing due. Add a task above or enjoy the calm.</div>` : ""}
    ${group("Completed today", doneToday)}
  </div>`;
}

function viewShared() {
  const withMe = sortTasks(S.tasks.filter((x) => x.sharedWithMe && open(x)));
  const byMe = sortTasks(S.tasks.filter((x) => !x.sharedWithMe && open(x) && (x.members.length || x.pending.length)));
  const sharedDomains = S.domains.filter((d) => d.role === "member" || d.members.length || d.pending.length);
  const domainsHtml = sharedDomains.length
    ? `<section class="list-group"><h3>Shared domains <span class="n">${sharedDomains.length}</span></h3><div class="list">${sharedDomains.map((d) => {
        const people = [d.owner, ...d.members].filter((u) => u.id !== S.me.id);
        return `<div class="trow" data-go="#/d/${d.id}"><span class="dot" style="background:${esc(d.color)};margin-top:6px"></span><div class="body"><div class="title">${esc(d.name)}</div><div class="meta">${d.role === "member" ? `owner: ${esc(d.owner.name)}` : "you own it"}<span class="stack">${people.map((u) => avatar(u, "sm")).join("")}${d.pending.map((e) => pendingAvatar(e, "sm")).join("")}</span></div></div></div>`;
      }).join("")}</div></section>`
    : "";
  const none = !withMe.length && !byMe.length && !sharedDomains.length;
  return `${topbar('<span class="t">Shared</span>', "Tasks and domains you share with other people")}
  <div class="content">
    ${group("Shared with me", withMe)}
    ${group("I shared", byMe)}
    ${domainsHtml}
    ${none ? `<div class="empty"><div class="big">🤝</div>Open a task or a domain and tap <b>Share</b> to work on it together.</div>` : ""}
  </div>`;
}

function viewDomain(id) {
  const d = domainById(id);
  if (!d) return `${topbar("Not found", "", "", true)}<div class="content"><div class="empty">This domain doesn't exist or isn't shared with you.</div></div>`;
  const all = S.tasks.filter((x) => x.domainId === id && !x.sharedWithMe);
  const byStatus = (s) => all.filter((x) => x.status === s).sort((a, b) => a.position - b.position || a.id - b.id);
  const people = [d.owner, ...d.members].filter((u) => u.id !== S.me.id);
  const doneList = byStatus("done").sort((a, b) => (b.completedAt || "").localeCompare(a.completedAt || ""));
  const doneShown = S.showAllDone ? doneList : doneList.slice(0, 12);
  const col = (s, list, extra = "") => `
    <div class="col ${S.boardTab === s ? "active" : ""}" data-col="${s}">
      <div class="col-head"><span class="bullet" style="background:${STATUS_COLOR[s]}"></span>${STATUS[s]} <span class="n">${list.length}</span></div>
      ${s !== "done" ? `<form class="col-add" data-form="col-add" data-status="${s}"><input class="input" name="title" placeholder="+ Add to ${STATUS[s].toLowerCase()}" autocomplete="off"></form>` : ""}
      <div class="cards">${list.map(card).join("")}</div>${extra}
    </div>`;
  const moreDone = doneList.length > 12 ? `<button class="show-more" data-act="more-done">${S.showAllDone ? "Show fewer" : `Show all ${doneList.length}`}</button>` : "";
  const sub = d.role === "member" ? `Shared by ${esc(d.owner.name)}` : people.length || d.pending.length ? `Shared with ${people.length + d.pending.length}` : "Only you";
  return `${topbar(
    `<span class="dot" style="background:${esc(d.color)};width:14px;height:14px"></span><span class="t">${esc(d.icon ? d.icon + " " : "")}${esc(d.name)}</span>`,
    sub,
    `<span class="stack desktop-only">${people.map((u) => avatar(u)).join("")}${d.pending.map((e) => pendingAvatar(e)).join("")}</span>
     <button class="btn" data-act="domain-edit" data-id="${d.id}">${I.share}<span class="desktop-only">Share</span></button>
     <button class="icon-btn" data-act="domain-edit" data-id="${d.id}" title="Settings">${I.gear}</button>`,
    true,
  )}
  <div class="content">
    <div class="seg seg-mobile">${["todo", "doing", "done"].map((s) => `<button class="${S.boardTab === s ? "on" : ""}" data-act="board-tab" data-tab="${s}">${STATUS[s]} · ${byStatus(s).length}</button>`).join("")}</div>
    <div class="board" data-domain="${d.id}">
      ${col("todo", byStatus("todo"))}
      ${col("doing", byStatus("doing"))}
      ${col("done", doneShown, moreDone)}
    </div>
  </div>`;
}


// ---------- calendar (I'm busy's own + Microsoft 365 + subscriptions) ----------
const TZ = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/Rome"; } catch { return "Europe/Rome"; } })();
const shiftYmd = (s, n) => { const d = parseYmd(s); d.setDate(d.getDate() + n); return ymd(d); };
const hm = (local) => local.slice(11, 16);
const REMINDERS = [[null, "No reminder"], [0, "At start"], [5, "5 min before"], [15, "15 min before"], [30, "30 min before"], [60, "1 hour before"], [120, "2 hours before"], [1440, "1 day before"]];
const msConnected = () => S.cal.sources.some((s) => s.id === "microsoft");

async function loadCalendar(force = false) {
  const c = S.cal;
  if (!c.start) c.start = today();
  const key = c.start;
  if (c.loading || (!force && c.loaded === key)) return;
  c.loading = true;
  try {
    const r = await api("GET", `/api/calendar?from=${key}&to=${shiftYmd(key, 6)}&tz=${encodeURIComponent(TZ)}`);
    if (S.cal.start === key) { c.events = r.events; c.sources = r.sources; c.errors = r.errors; c.defaultCalendar = r.defaultCalendar; c.defaultDomainId = r.defaultDomainId; }
    c.loaded = key; c.loadedAt = Date.now(); c.error = "";
    // Keep the "I'm busy" calendar in Outlook up to date (the server does a full pass at most every 15 minutes).
    if (msConnected() && !c.mirrorKick) { c.mirrorKick = true; api("POST", "/api/microsoft/mirror/sync", {}).then((m) => { c.mirror = m.status; }).catch(() => {}).finally(() => { setTimeout(() => { c.mirrorKick = false; }, 5 * 60_000); }); }
  } catch (e) {
    c.error = e.message; c.loaded = key;
  } finally {
    c.loading = false;
    if (route().name === "calendar") render();
  }
}

function eventRow(e) {
  const invite = e.source === "microsoft" && !e.isOrganizer && (e.response === "notResponded" || e.response === "none");
  const when = e.allDay ? "All day" : `${hm(e.start)}–${hm(e.end)}${e.end.slice(0, 10) !== e.start.slice(0, 10) ? "+" : ""}`;
  const where = e.source === "imbusy" ? esc(e.domainName || "") : esc(e.sourceName);
  const meta = [where, e.location ? esc(e.location) : "", invite ? '<span class="chip doing">Invitation</span>' : "", e.response === "tentativelyAccepted" ? '<span class="chip">Tentative</span>' : "", e.reminderMinutes != null ? "⏰" : ""].filter(Boolean).join(" · ");
  return `<div class="trow ev ${e.cancelled ? "done" : ""}" style="--c:${esc(e.color || "var(--accent)")}" data-act="event-open" data-ev="${esc(e.id)}"><span class="ev-time">${when}</span><div class="body"><div class="title">${esc(e.title)}</div>${meta ? `<div class="meta">${meta}</div>` : ""}</div></div>`;
}

function sourceChips() {
  const c = S.cal;
  const chips = c.sources.map((s) => {
    const color = s.id === "imbusy" ? "var(--accent)" : s.color;
    const err = c.errors.find((x) => x.source === s.id)?.error || s.error;
    return `<button class="src-chip ${s.visible ? "on" : ""}" ${s.id === "imbusy" ? "disabled" : `data-act="src-toggle" data-src="${esc(s.id)}"`} title="${esc(err || (s.isDefault ? "Default for new events" : s.visible ? "Shown — tap to hide" : "Hidden — tap to show"))}"><span class="dot" style="background:${esc(color)}"></span>${esc(s.name)}${s.isDefault ? ' <span class="star" aria-label="default">★</span>' : ""}${err ? " ⚠️" : ""}</button>`;
  }).join("");
  return `<div class="src-row">${chips}<button class="src-chip add" data-act="src-add">${I.gear.replace(/18/g, "14")} Calendars</button></div>`;
}

function viewCalendar() {
  const c = S.cal;
  if (!c.start) c.start = today();
  void loadCalendar(c.loaded === c.start && Date.now() - (c.loadedAt || 0) > 120000);
  const end = shiftYmd(c.start, 6);
  const fmt = (s, o) => parseYmd(s).toLocaleDateString("en-GB", o);
  const range = `${fmt(c.start, { day: "numeric", month: "short" })} – ${fmt(end, { day: "numeric", month: "short", year: "numeric" })}`;
  const actions = `<button class="icon-btn" data-act="cal-prev" aria-label="Previous week">${I.chevL}</button><button class="btn sm" data-act="cal-today">Today</button><button class="icon-btn" data-act="cal-next" aria-label="Next week">${I.chevR}</button><button class="btn primary desktop-only" data-act="event-new">${I.plusSm} New event</button>`;
  let body;
  if (c.loading && c.loaded !== c.start) body = `<div class="empty">Loading…</div>`;
  else {
    const days = [...Array(7)].map((_, i) => shiftYmd(c.start, i));
    body = days.map((d) => {
      const evs = c.events.filter((e) => (e.allDay ? e.start <= d && e.end >= d : e.start.slice(0, 10) === d));
      const due = sortTasks(S.tasks.filter((t) => open(t) && t.dueDate === d));
      const label = d === today() ? "Today" : d === addDays(1) ? "Tomorrow" : fmt(d, { weekday: "long" });
      return `<section class="list-group cal-day ${d === today() ? "is-today" : ""}"><h3>${label} <span class="n">${fmt(d, { day: "numeric", month: "short" })}</span><button class="icon-btn add-ev" data-act="event-new" data-date="${d}" title="New event">${I.plusSm}</button></h3>
        <div class="list">${evs.map(eventRow).join("")}${due.map((t) => row(t)).join("")}${!evs.length && !due.length ? '<div class="cal-free">Free</div>' : ""}</div></section>`;
    }).join("");
    if (c.error) body = `<div class="note err">${esc(c.error)}</div>` + body;
  }
  return `${topbar('<span class="t">Calendar</span>', range, actions)}<div class="content">${c.loaded ? sourceChips() : ""}${body}</div>`;
}

function eventModal(id) {
  const e = S.cal.events.find((x) => x.id === id);
  if (!e) { closeModal(); return; }
  const fmtD = (s) => parseYmd(s.slice(0, 10)).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" });
  const when = e.allDay
    ? (e.start === e.end ? fmtD(e.start) : `${fmtD(e.start)} – ${fmtD(e.end)}`) + " · all day"
    : `${fmtD(e.start)} · ${hm(e.start)}–${hm(e.end)}`;
  const isMs = e.source === "microsoft";
  const invite = isMs && !e.isOrganizer && e.organizer;
  const rem = REMINDERS.find(([v]) => v === e.reminderMinutes)?.[1] || (e.reminderMinutes != null ? `${e.reminderMinutes} min before` : "No reminder");
  const where = e.source === "imbusy" ? `<span class="chip" style="--c:${esc(e.color)}"><span>${esc(e.domainName)}</span></span>${e.createdBy ? ` · added by ${esc(e.createdBy)}` : ""}` : `${esc(e.sourceName)}${e.editable ? "" : " · read-only"}`;
  showModal(`${sheetHead(esc(e.title))}
    <div class="sheet-body">
      <div class="ev-when">${I.cal} ${esc(when)}${e.cancelled ? " · <b>cancelled</b>" : ""}</div>
      <div class="note">${where}</div>
      ${e.location ? `<div class="note">📍 ${esc(e.location)}</div>` : ""}
      ${isMs && e.organizer ? `<div class="note">Organizer: ${esc(e.organizer)}${e.isOrganizer ? " (you)" : ""}</div>` : ""}
      ${e.attendees?.length ? `<div class="note">${isMs ? "With" : "Invited"}: ${e.attendees.map(esc).join(", ")}</div>` : ""}
      ${e.source !== "imbusy" && !isMs ? "" : `<div class="note">⏰ ${esc(rem)}</div>`}
      ${e.notes ? `<div class="note ev-notes">${esc(e.notes)}</div>` : ""}
      ${invite && !e.cancelled ? `<div class="block-title">Your answer${e.response && e.response !== "none" && e.response !== "notResponded" ? ` · now: ${esc(e.response.replace(/([A-Z])/g, " $1").toLowerCase())}` : ""}</div>
        <div class="seg">${[["accept", "Accept"], ["tentative", "Maybe"], ["decline", "Decline"]].map(([v, l]) => `<button data-act="event-respond" data-answer="${v}">${l}</button>`).join("")}</div>` : ""}
    </div>
    <div class="sheet-foot">${e.onlineUrl ? `<a class="btn sm primary" href="${esc(e.onlineUrl)}" target="_blank" rel="noopener">Join</a>` : ""}${e.webLink ? `<a class="btn sm" href="${esc(e.webLink)}" target="_blank" rel="noopener">Open in Outlook</a>` : ""}${e.editable ? `<button class="btn sm" data-act="event-edit">Edit</button>` : ""}<span class="grow"></span>${e.source === "imbusy" || isMs ? `<button class="btn sm danger" data-act="event-delete">${I.trash} ${invite ? "Remove" : "Delete"}</button>` : ""}</div>`, "narrow");
}

function eventFormModal({ date, edit } = {}) {
  const e = edit ? S.cal.events.find((x) => x.id === edit) : null;
  S.modal = { kind: "event-form", id: e?.id || null };
  const d = e ? e.start.slice(0, 10) : date || today();
  const now = new Date();
  const startH = d === today() ? Math.min(23, now.getHours() + 1) : 10;
  const st = e && !e.allDay ? hm(e.start) : `${pad(startH)}:00`;
  const en = e && !e.allDay ? hm(e.end) : `${pad(Math.min(23, startH + 1))}:${startH >= 23 ? "59" : "00"}`;
  const target = e ? e.source : S.cal.defaultCalendar === "microsoft" && msConnected() ? "microsoft" : "imbusy";
  const defDomain = e?.domainId || S.cal.defaultDomainId || S.domains[0]?.id;
  const domainOpts = S.domains.map((x) => `<option value="${x.id}" ${x.id === defDomain ? "selected" : ""}>${esc(x.name)}${x.members.length || x.role === "member" ? " (shared)" : ""}</option>`).join("");
  const rem = e ? e.reminderMinutes : 15;
  showModal(`${sheetHead(e ? "Edit event" : "New event")}
    <form data-form="event-save" class="sheet-body">
      <label class="field"><span>Title</span><input class="input" name="title" required maxlength="250" placeholder="Meeting with…" value="${esc(e?.title || "")}" autofocus></label>
      ${e ? "" : `<div class="ev-target"><label class="field"><span>Calendar</span><select class="select" name="target" data-act="event-target"><option value="imbusy" ${target === "imbusy" ? "selected" : ""}>I'm busy</option>${msConnected() ? `<option value="microsoft" ${target === "microsoft" ? "selected" : ""}>Outlook (${esc(S.cal.sources.find((s) => s.id === "microsoft").name)})</option>` : ""}</select></label>`}
      ${e && target !== "imbusy" ? "" : `<label class="field ev-domain" ${target === "imbusy" ? "" : "hidden"}><span>Domain — everyone in it sees the event</span><select class="select" name="domainId">${domainOpts}</select></label>`}
      ${e ? "" : "</div>"}
      <label class="field"><span>Date</span><input class="input" type="date" name="date" value="${d}" required></label>
      <label class="check-row"><input type="checkbox" name="allDay" data-act="event-allday" ${e?.allDay ? "checked" : ""}> All day</label>
      <div class="ev-times"><label class="field"><span>Start</span><input class="input" type="time" name="start" value="${st}" ${e?.allDay ? "disabled" : ""}></label><label class="field"><span>End</span><input class="input" type="time" name="end" value="${en}" ${e?.allDay ? "disabled" : ""}></label></div>
      ${e?.allDay && e.end !== e.start ? `<label class="field"><span>Last day</span><input class="input" type="date" name="lastDate" value="${e.end}"></label>` : ""}
      <label class="field"><span>Reminder</span><select class="select" name="reminder">${REMINDERS.map(([v, l]) => `<option value="${v ?? ""}" ${v === rem ? "selected" : ""}>${l}</option>`).join("")}</select></label>
      <label class="field"><span>Location</span><input class="input" name="location" maxlength="250" value="${esc(e?.location || "")}"></label>
      ${e && e.source !== "imbusy" ? "" : !S.config.invites && !msConnected() ? "" : `<label class="field ev-invite" ${!S.config.invites && target === "imbusy" ? "hidden" : ""}><span>Invite people (emails, comma-separated)</span><input class="input" name="attendees" type="text" inputmode="email" autocapitalize="off" autocorrect="off" placeholder="avia@codeport.diy" value="${esc((e?.attendees || []).join(", "))}"><small class="hint" data-hint="imbusy" ${target === "imbusy" ? "" : "hidden"}>Each person gets an email invitation from I'm busy in your name, with Accept / Decline. Answers go to ${esc(S.me.email)}.</small><small class="hint" data-hint="microsoft" ${target === "microsoft" ? "" : "hidden"}>Outlook sends the invitations.</small></label>`}
      <label class="field"><span>Notes</span><textarea class="input" name="notes" rows="3" maxlength="8000">${esc(e?.notes || "")}</textarea></label>
      <button class="btn primary block" type="submit">${e ? "Save" : "Add to calendar"}</button>
    </form>`, "narrow");
}

function mirrorBlock() {
  const m = S.cal.mirror;
  const on = m ? m.enabled : true;
  const info = !m ? "" : m.error ? `<small class="hint err-text">Last copy failed: ${esc(m.error)}</small>` : on ? `<small class="hint">${m.copies} event${m.copies === 1 ? "" : "s"} copied. Changes here show up in Outlook within seconds.</small>` : "";
  return `<label class="check-row mirror-row"><input type="checkbox" data-act="mirror-toggle" ${on ? "checked" : ""}> <span><b>Copy I'm busy events to Outlook</b><br><small class="hint">A calendar named “I'm busy” in your Outlook, with the reminders — for iPhone and Outlook on Mac. Nobody gets an email from it.</small>${info}</span></label>`;
}

function addCalendarModal() {
  S.modal = { kind: "cal-add" };
  const canMs = S.config.microsoft && !msConnected();
  const def = S.cal.defaultCalendar || "imbusy";
  const domainOpts = S.domains.map((x) => `<option value="${x.id}" ${x.id === S.cal.defaultDomainId ? "selected" : ""}>${esc(x.name)}</option>`).join("");
  const row = (s) => {
    const color = s.id === "imbusy" ? "var(--accent)" : s.color;
    const sub = s.kind === "imbusy" ? "Your own calendar, shared by domain" : s.kind === "microsoft" ? "Microsoft 365 / Outlook" : s.error || "Subscription · read-only";
    const right = s.kind === "ics"
      ? `<button class="btn sm" data-act="src-delete" data-src="${esc(s.id)}">Remove</button>`
      : s.isDefault ? `<span class="chip default-chip">★ Default</span>` : `<button class="btn sm" data-act="cal-default" data-cal="${s.id}">Make default</button>`;
    return `<div class="conn"><span class="dot" style="background:${esc(color)};width:12px;height:12px;border-radius:50%"></span><div class="who"><b>${esc(s.name)}</b><small>${esc(sub)}</small></div>${right}</div>`;
  };
  showModal(`${sheetHead("Calendars")}
    <div class="sheet-body">
      <div class="note">★ The default calendar is where new events go — here and when you ask Claude — unless you pick another one.</div>
      ${S.cal.sources.map(row).join("")}
      ${msConnected() ? mirrorBlock() : ""}
      <label class="field" style="margin-top:12px"><span>Default domain for new I'm busy events</span><select class="select" name="defaultDomain" data-act="cal-default-domain">${domainOpts}</select></label>
      ${canMs ? `<div class="block-title">Microsoft 365 / Outlook</div><div class="note">Your Outlook events and invitations, and you can add events to Outlook from here.</div><button class="btn block" data-act="ms-connect">Connect Microsoft 365</button>` : ""}
      <div class="block-title">Subscribe by link</div>
      <div class="note">Any calendar that gives an .ics or webcal:// address: Google Calendar (“Secret address in iCal format”), iCloud, Outlook.com, holidays, sports. Read-only, refreshed every 10 minutes.</div>
      <form data-form="src-add">
        <label class="field"><span>Calendar address</span><input class="input" name="url" required placeholder="https://… .ics or webcal://…" autocomplete="off"></label>
        <label class="field"><span>Name (optional)</span><input class="input" name="name" maxlength="60" placeholder="Personal Google"></label>
        <button class="btn primary block" type="submit">Add calendar</button>
      </form>
    </div>`, "narrow");
  void def;
}

// ---------- modals ----------
function showModal(html, cls = "") {
  $modal.innerHTML = `<div class="overlay" data-overlay><div class="sheet ${cls}" role="dialog" aria-modal="true">${html}</div></div>`;
}
function closeModal() {
  if (activeListen) { activeListen.abort(); activeListen = null; }
  S.modal = null;
  $modal.innerHTML = "";
}
function renderModal() {
  const m = S.modal;
  if (!m) return;
  if (m.kind === "task") return taskModal(m.id);
  if (m.kind === "domain") return domainModal(m.id);
  if (m.kind === "event") return eventModal(m.id);
  if (m.kind === "onedrive") return oneDriveModal();
}

const sheetHead = (title) => `<div class="sheet-head"><h2>${title}</h2><button class="icon-btn" data-act="close" aria-label="Close">${I.x}</button></div>`;

function dateChips(cur) {
  const chips = [["Today", today()], ["Tomorrow", addDays(1)], ["Next week", nextMonday()]];
  return chips.map(([l, v]) => `<button type="button" class="btn sm ${cur === v ? "primary" : ""}" data-act="set-due" data-due="${v}">${l}</button>`).join("");
}

function taskModal(id) {
  const t = taskById(id);
  if (!t) { closeModal(); return; }
  const canMove = !t.sharedWithMe;
  const domainOpts = S.domains.map((d) => `<option value="${d.id}" ${d.id === t.domainId ? "selected" : ""}>${esc(d.name)}</option>`).join("");
  const people = t.members.map((u) => `<div class="person">${avatar(u, "lg")}<div class="who"><b>${esc(u.name)}${u.id === S.me.id ? " (you)" : ""}</b><small>${esc(u.email)}</small></div><button class="icon-btn" data-act="task-unshare" data-user="${u.id}" title="Remove">${I.x}</button></div>`).join("");
  const pending = t.pending.map((e) => `<div class="person">${pendingAvatar(e, "lg")}<div class="who"><b>${esc(e)}</b><small>Invited — sees it after signing up</small></div><button class="icon-btn" data-act="task-unshare-pending" data-email="${esc(e)}" title="Cancel invite">${I.x}</button></div>`).join("");
  const d = domainById(t.domainId);
  const domainPeople = d ? [d.owner, ...d.members].filter((u) => u.id !== S.me.id) : [];
  showModal(`
    ${sheetHead(`<span class="chip" style="--c:${esc(t.domainColor)}"><span>${esc(t.domainName)}</span></span>`)}
    <div class="sheet-body">
      <textarea class="title-input" rows="1" data-field="title" maxlength="300">${esc(t.title)}</textarea>
      <div class="prop"><div class="k">Status</div><div class="seg">${["todo", "doing", "done"].map((s) => `<button class="${t.status === s ? "on s-" + s : ""}" data-act="set-status" data-status="${s}">${STATUS[s]}</button>`).join("")}</div></div>
      <div class="prop"><div class="k">Due</div><div class="date-row"><input class="input" type="date" data-field="dueDate" value="${t.dueDate || ""}">${dateChips(t.dueDate)}${t.dueDate ? `<button class="btn sm ghost" data-act="set-due" data-due="">Clear</button>` : ""}</div></div>
      <div class="prop"><div class="k">Priority</div><div class="seg">${PRIO.map((p, i) => `<button class="${t.priority === i ? "on p" + i : ""}" data-act="set-prio" data-prio="${i}">${p}</button>`).join("")}</div></div>
      ${canMove ? `<div class="prop"><div class="k">Domain</div><select class="select" data-field="domainId" style="height:36px">${domainOpts}</select></div>` : ""}
      <div class="block-title">Notes</div>
      <textarea class="textarea" data-field="notes" placeholder="Add details, links…" maxlength="5000">${esc(t.notes)}</textarea>
      <div class="block-title">Checklist ${t.subtasks.length ? `<span class="muted">${t.subtasks.filter((s) => s.done).length}/${t.subtasks.length}</span>` : ""}</div>
      ${t.subtasks.map((s) => `<div class="sub-item ${s.done ? "done" : ""}"><button class="check ${s.done ? "on" : ""}" data-act="sub-toggle" data-sub="${s.id}" data-done="${s.done ? 1 : 0}">${I.check}</button><input value="${esc(s.title)}" data-sub-title="${s.id}" maxlength="300"><button class="icon-btn" data-act="sub-del" data-sub="${s.id}" title="Delete">${I.x}</button></div>`).join("")}
      <form class="share-row" data-form="sub-add"><input class="input" name="title" placeholder="Add an item" autocomplete="off"><button class="btn" type="submit">Add</button></form>
      <div class="block-title">${I.clip} Attachments ${t.attachments.length ? `<span class="muted">${t.attachments.length}</span>` : ""}</div>
      ${t.attachments.map(attachmentRow).join("")}
      <div class="attach-actions">
        <label class="btn sm">${I.plusSm || "+"} File<input type="file" multiple hidden data-act="attach-files"></label>
        <button class="btn sm" data-act="attach-link-open">Link</button>
        ${S.config.google ? `<button class="btn sm" data-act="gdrive-open"><span class="att-ico mini" style="--c:#1a73e8">G</span> Google Drive</button>` : ""}
        ${S.config.microsoft ? `<button class="btn sm" data-act="onedrive-open"><span class="att-ico mini" style="--c:#0364b8">O</span> OneDrive</button>` : ""}
      </div>
      <form class="attach-link-form" data-form="attach-link" hidden><input class="input" name="url" type="url" inputmode="url" placeholder="https:// — Google Drive, OneDrive, Dropbox or any link" required autocomplete="off"><div class="share-row"><input class="input" name="name" placeholder="Name (optional)" maxlength="200" autocomplete="off"><button class="btn" type="submit">Attach</button></div></form>
      <div class="block-title">${I.people.replace(/20/g, "15")} People</div>
      ${domainPeople.length && !t.sharedWithMe ? `<div class="note" style="margin-bottom:8px">Everyone in <b>${esc(t.domainName)}</b> already sees this task.</div>` : ""}
      ${people}${pending}
      <form class="share-row" data-form="task-share"><input class="input" name="email" type="email" placeholder="Share with — email address" autocomplete="email" required><button class="btn primary" type="submit">Share</button></form>
    </div>
    <div class="sheet-foot"><span class="grow">Created by ${esc(t.creator.name)}${t.completedAt && t.status === "done" ? ` · done ${esc(new Date(t.completedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short" }))}` : ""}</span>
      ${t.sharedWithMe && t.creator.id !== S.me.id ? `<button class="btn sm" data-act="task-leave">Remove from my list</button>` : `<button class="btn sm danger" data-act="task-delete">${I.trash} Delete</button>`}
    </div>`);
  autoGrow($modal.querySelector(".title-input"));
}

const KIND_LABEL = { upload: "", gdrive: "Google Drive", onedrive: "OneDrive", dropbox: "Dropbox", link: "Link" };
function fmtSize(n) {
  if (n == null) return "";
  return n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`;
}
function fileGlyph(a) {
  if (a.kind === "gdrive") return '<span class="att-ico" style="--c:#1a73e8">G</span>';
  if (a.kind === "onedrive") return '<span class="att-ico" style="--c:#0364b8">O</span>';
  if (a.kind === "dropbox") return '<span class="att-ico" style="--c:#0061fe">D</span>';
  if (a.kind === "link") return '<span class="att-ico" style="--c:var(--muted)">↗</span>';
  const ext = (a.name.split(".").pop() || "").slice(0, 4).toUpperCase();
  return `<span class="att-ico" style="--c:var(--accent)">${esc(ext || "FILE")}</span>`;
}
function attachmentRow(a) {
  const meta = [KIND_LABEL[a.kind], a.kind === "upload" ? fmtSize(a.size) : ""].filter(Boolean).join(" · ");
  return `<div class="att-row">${fileGlyph(a)}<a class="att-name" href="${esc(a.url)}" target="_blank" rel="noopener noreferrer">${esc(a.name)}</a><small class="muted">${esc(meta)}</small><button class="icon-btn" data-act="attach-del" data-att="${a.id}" title="Remove">${I.x}</button></div>`;
}

// ---------- Google Drive picker (Google's own window) ----------
let gapiLoaded = null;
function loadGooglePicker() {
  gapiLoaded ||= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://apis.google.com/js/api.js";
    s.onload = () => window.gapi.load("picker", { callback: resolve, onerror: reject });
    s.onerror = () => { gapiLoaded = null; reject(new Error("Couldn't load Google's file picker. Check the connection and try again.")); };
    document.head.appendChild(s);
  });
  return gapiLoaded;
}
async function openGoogleDrive(taskId) {
  let st = {};
  try { st = await api("GET", "/api/google"); } catch {}
  if (!st.connected) {
    if (!confirm("Connect Google Drive? Google will ask you to let I'm busy see the files you pick — only those files.")) return;
    const t = taskById(taskId);
    location.href = `/auth/google/start?back=${encodeURIComponent(`#/d/${t?.domainId || ""}`)}`;
    return;
  }
  const [cfg] = await Promise.all([api("GET", "/api/google/picker"), loadGooglePicker()]);
  const gp = window.google.picker;
  const picker = new gp.PickerBuilder()
    .addView(new gp.DocsView(gp.ViewId.DOCS).setIncludeFolders(true).setSelectFolderEnabled(true).setMode(gp.DocsViewMode.LIST))
    .addView(new gp.DocsView(gp.ViewId.DOCS).setEnableDrives(true).setIncludeFolders(true).setSelectFolderEnabled(true))
    .addView(new gp.DocsView(gp.ViewId.RECENTLY_PICKED))
    .enableFeature(gp.Feature.MULTISELECT_ENABLED)
    .enableFeature(gp.Feature.SUPPORT_DRIVES)
    .setOAuthToken(cfg.token)
    .setDeveloperKey(cfg.apiKey)
    .setAppId(cfg.appId)
    .setOrigin(location.origin)
    .setTitle("Attach from Google Drive")
    .setCallback(async (data) => {
      if (data[gp.Response.ACTION] !== gp.Action.PICKED) return;
      const docs = data[gp.Response.DOCUMENTS] || [];
      let ok = 0;
      for (const d of docs) {
        try { await api("POST", `/api/tasks/${taskId}/gdrive`, { fileId: d[gp.Document.ID] }); ok++; } catch (e) { toast(e.message, true); }
      }
      S.modal = { kind: "task", id: taskId };
      await refresh({ modal: true });
      if (ok) toast(ok === 1 ? "Attached from Google Drive" : `${ok} files attached from Google Drive`);
    })
    .build();
  picker.setVisible(true);
}

// ---------- OneDrive / SharePoint picker ----------
const OD_TABS = [["my", "My files"], ["shared", "Shared with me"], ["sites", "SharePoint"]];
async function openOneDrive(taskId) {
  let st = {};
  try { st = await api("GET", "/api/microsoft"); } catch {}
  if (!st.connected || !st.files) {
    const t = taskById(taskId);
    const ask = st.connected
      ? "To pick files, I'm busy needs permission to your OneDrive and SharePoint files. Microsoft will ask you to allow it."
      : "Sign in to Microsoft 365 to pick files from OneDrive and SharePoint. This also connects your Outlook calendar.";
    if (!confirm(ask)) return;
    location.href = `/auth/microsoft/start?files=1&back=${encodeURIComponent(`#/d/${t?.domainId || ""}`)}`;
    return;
  }
  S.modal = { kind: "onedrive", taskId, view: "my", path: [], search: "", items: null, sites: null, libraries: null, loading: true, error: "" };
  oneDriveModal();
  oneDriveLoad();
}
async function oneDriveLoad() {
  const m = S.modal;
  if (m?.kind !== "onedrive") return;
  const top = m.path.at(-1);
  const q = new URLSearchParams();
  if (m.search) q.set("search", m.search);
  else if (top?.drive) { q.set("drive", top.drive); if (top.item) q.set("item", top.item); }
  else { q.set("view", m.view); if (top?.site) q.set("site", top.site); }
  m.loading = true; m.error = ""; oneDriveModal();
  try {
    const r = await api("GET", `/api/onedrive?${q}`);
    if (S.modal !== m) return;
    Object.assign(m, { items: r.items || null, sites: r.sites || null, libraries: r.libraries || null });
  } catch (e) { m.error = e.message; }
  m.loading = false;
  if (S.modal === m) oneDriveModal();
}
function oneDriveModal() {
  const m = S.modal;
  const crumbs = [m.search ? `Search “${esc(m.search)}”` : OD_TABS.find(([v]) => v === m.view)[1], ...m.path.map((p) => esc(p.name))];
  let body = "";
  if (m.loading) body = `<div class="note">Loading…</div>`;
  else if (m.error) body = `<div class="note err-text">${esc(m.error)}</div>`;
  else if (m.sites) body = m.sites.length ? m.sites.map((x) => `<button class="od-row" data-act="od-site" data-id="${esc(x.id)}" data-name="${esc(x.name)}"><span class="att-ico" style="--c:#038387">S</span><span class="od-name">${esc(x.name)}</span></button>`).join("") : `<div class="note">No SharePoint sites you follow. Follow a site in SharePoint to see it here.</div>`;
  else if (m.libraries) body = m.libraries.map((x) => `<button class="od-row" data-act="od-library" data-id="${esc(x.id)}" data-name="${esc(x.name)}"><span class="att-ico" style="--c:#038387">📚</span><span class="od-name">${esc(x.name)}</span></button>`).join("") || `<div class="note">No document libraries.</div>`;
  else if (m.items) body = m.items.length ? m.items.map((x) => `<div class="od-row">
      ${x.folder ? `<button class="od-main" data-act="od-folder" data-drive="${esc(x.driveId)}" data-id="${esc(x.id)}" data-name="${esc(x.name)}"><span class="att-ico" style="--c:#c79a00">📁</span><span class="od-name">${esc(x.name)}</span></button>`
        : `<button class="od-main" data-act="od-pick" data-drive="${esc(x.driveId)}" data-id="${esc(x.id)}"><span class="att-ico" style="--c:#0364b8">${esc((x.name.split(".").pop() || "").slice(0, 4).toUpperCase())}</span><span class="od-name">${esc(x.name)}</span><small class="muted">${esc(fmtSize(x.size))}</small></button>`}
      ${x.folder ? `<button class="btn sm" data-act="od-pick" data-drive="${esc(x.driveId)}" data-id="${esc(x.id)}" title="Attach the folder">Attach</button>` : ""}
    </div>`).join("") : `<div class="note">${m.search ? "Nothing found." : "This folder is empty."}</div>`;
  showModal(`${sheetHead("OneDrive")}
    <div class="sheet-body">
      <div class="seg od-tabs">${OD_TABS.map(([v, l]) => `<button class="${!m.search && m.view === v ? "on" : ""}" data-act="od-tab" data-view="${v}">${l}</button>`).join("")}</div>
      <form class="share-row" data-form="od-search"><input class="input" name="q" type="search" placeholder="Search my OneDrive" value="${esc(m.search)}" autocomplete="off"><button class="btn" type="submit">Search</button></form>
      <div class="od-crumbs">${m.path.length || m.search ? `<button class="btn sm ghost" data-act="od-up">‹ Back</button>` : ""}<span class="muted">${crumbs.join(" / ")}</span></div>
      <div class="od-list">${body}</div>
    </div>
    <div class="sheet-foot"><span class="grow muted">The file stays in OneDrive; the task keeps its link.</span><button class="btn sm" data-act="od-done">Back to task</button></div>`, "narrow");
}

async function uploadFiles(taskId, list) {
  const files = [...list];
  for (const f of files) {
    if (f.size > 15 * 1048576) { toast(`${f.name} is larger than 15 MB`, true); continue; }
    toast(`Uploading ${f.name}…`);
    const res = await fetch(`/api/tasks/${taskId}/attachments`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(f.name), "X-File-Type": f.type || "application/octet-stream" },
      body: f,
      credentials: "same-origin",
    });
    if (!res.ok) { let m = `Couldn't upload ${f.name}`; try { m = (await res.json()).error || m; } catch {} toast(m, true); continue; }
  }
  await refresh({ modal: true });
  if (files.length) toast(files.length === 1 ? "Attached" : `${files.length} files attached`);
}

function newTaskModal(defaults = {}) {
  const r = route();
  const dId = defaults.domainId || (r.name === "domain" ? r.id : S.domains[0]?.id);
  const due = defaults.dueDate ?? (r.name === "today" ? today() : "");
  const prio = defaults.priority || 0;
  S.modal = { kind: "new" };
  const heard = defaults.heard
    ? `<div class="heard"><span class="muted">${I.mic} “${esc(defaults.heard)}”</span>${(defaults.found || []).map((f) =>
        f.kind === "domain" ? `<span class="chip" style="--c:var(--accent)">${esc(f.label)}</span>`
        : f.kind === "due" ? `<span class="chip" style="--c:var(--warn)">${I.cal} ${esc(fmtDue(f.value))}</span>`
        : `<span class="chip" style="--c:var(--danger)">${esc(PRIO[f.value])}</span>`).join("")}</div>`
    : "";
  showModal(`
    ${sheetHead(defaults.heard ? "Check and add" : "New task")}
    <form class="sheet-body" data-form="task-create">
      ${heard}
      <div class="title-row"><textarea class="title-input" name="title" rows="1" placeholder="What needs doing?" maxlength="300" required autofocus>${esc(defaults.title || "")}</textarea><button type="button" class="icon-btn" data-act="voice-modal" title="Dictate">${I.mic}</button></div>
      <div class="prop"><div class="k">Domain</div><select class="select" name="domainId" style="height:36px">${S.domains.map((d) => `<option value="${d.id}" ${d.id === dId ? "selected" : ""}>${esc(d.name)}</option>`).join("")}</select></div>
      <div class="prop"><div class="k">Due</div><div class="date-row"><input class="input" type="date" name="dueDate" value="${esc(due)}">${[["Today", today()], ["Tomorrow", addDays(1)]].map(([l, v]) => `<button type="button" class="btn sm" data-act="form-due" data-due="${v}">${l}</button>`).join("")}</div></div>
      <div class="prop"><div class="k">Priority</div><select class="select" name="priority" style="height:36px">${PRIO.map((p, i) => `<option value="${i}" ${i === prio ? "selected" : ""}>${p}</option>`).join("")}</select></div>
      <label class="field" style="margin-top:10px"><textarea class="textarea" name="notes" placeholder="Notes (optional)" maxlength="5000"></textarea></label>
      <label class="field"><span>Share with (optional)</span><input class="input" name="share" type="email" placeholder="email@example.com"></label>
      <button class="btn primary block" type="submit">${defaults.heard ? "Add task" : "Create task"}</button>
    </form>`);
  setTimeout(() => { const t = $modal.querySelector("textarea[name=title]"); if (t) { autoGrow(t); t.focus(); t.setSelectionRange(t.value.length, t.value.length); } }, 50);
}

// ---------- voice ----------
let activeListen = null;
function voiceSheet(text, state = "listening") {
  const name = VOICE_LANGS.find(([c]) => c === voiceLang())?.[1] || "";
  showModal(`
    ${sheetHead("Say a task")}
    <div class="sheet-body voice-body">
      <button class="mic-orb ${state}" data-act="voice-stop" aria-label="Stop">${I.micBig}</button>
      <div class="voice-text ${text ? "" : "muted"}">${text ? esc(text) : state === "listening" ? "Listening… e.g. “Call the notary tomorrow, urgent, in Real estate”" : ""}</div>
      <div class="voice-pause muted">Take your time — it waits for you to pause</div>
      <div class="voice-foot muted">${esc(name)} · change in Account</div>
      <div class="voice-actions"><button class="btn" data-act="close">Cancel</button><button class="btn primary" data-act="voice-stop">Done</button></div>
    </div>`, "narrow");
}

async function startVoice(target = "new") {
  if (activeListen) return;
  if (!voiceSupported) {
    S.modal = { kind: "voice" };
    showModal(`${sheetHead("Say a task")}<div class="sheet-body voice-body"><div class="mic-orb off">${I.micBig}</div>
      <div class="voice-text">This browser can't turn speech into text.</div>
      <div class="note" style="text-align:left">Open I'm busy in <b>Chrome</b>, <b>Edge</b> or <b>Safari</b> (on iPhone too). Firefox and some apps' built-in browsers don't support voice input.<br><br>Or use Claude: with I'm busy connected, say the task to Claude in voice mode and it adds it here.</div>
      <div class="voice-actions"><button class="btn primary" data-act="close">OK</button></div></div>`, "narrow");
    return;
  }
  const keep = target === "modal" ? Object.fromEntries(new FormData($modal.querySelector("form[data-form=task-create]"))) : null;
  S.modal = { kind: "voice" };
  voiceSheet("");
  const l = listen({
    onText: (t) => {
      const el = $modal.querySelector(".voice-text");
      if (el) { el.textContent = t; el.classList.remove("muted"); }
      const foot = $modal.querySelector(".voice-pause");
      if (foot) foot.textContent = "Listening… pause or press Done when you're finished";
    },
    onPause: (left) => {
      const foot = $modal.querySelector(".voice-pause");
      if (foot) foot.textContent = `Finishing in ${Math.ceil(left / 1000)}… keep talking to add more`;
    },
  });
  activeListen = l;
  try {
    const text = await l.promise;
    activeListen = null;
    if (S.modal?.kind !== "voice") return; // cancelled
    if (!text) { closeModal(); toast("Didn't catch that. Try again.", true); return; }
    const parsed = parseTask(text, S.domains);
    const r = route();
    newTaskModal({
      title: parsed.title,
      dueDate: parsed.dueDate ?? keep?.dueDate ?? undefined,
      priority: parsed.priority || Number(keep?.priority || 0),
      domainId: parsed.domainId || (keep ? Number(keep.domainId) : r.name === "domain" ? r.id : undefined),
      heard: text,
      found: parsed.found,
    });
  } catch (e) {
    activeListen = null;
    closeModal();
    if (e.message) toast(e.message, true);
  }
}

const EMOJI = ["", "🚀", "💼", "🏠", "💡", "📈", "🧪", "🎯", "🛠️", "🌍", "❤️", "📚"];
function domainModal(id) {
  const d = id ? domainById(id) : null;
  const color = S.modal?.color || d?.color || PALETTE[S.domains.length % PALETTE.length];
  const icon = S.modal?.icon ?? d?.icon ?? "";
  const owner = !d || d.role === "owner";
  const people = d
    ? [d.owner, ...d.members].map((u) => {
        const removable = (owner && u.id !== d.owner.id) || (!owner && u.id === S.me.id);
        return `<div class="person">${avatar(u, "lg")}<div class="who"><b>${esc(u.name)}${u.id === S.me.id ? " (you)" : ""}</b><small>${esc(u.email)}${u.id === d.owner.id ? " · owner" : ""}</small></div>${removable ? `<button class="icon-btn" data-act="domain-unshare" data-user="${u.id}" title="${u.id === S.me.id ? "Leave" : "Remove"}">${I.x}</button>` : ""}</div>`;
      }).join("") + d.pending.map((e) => `<div class="person">${pendingAvatar(e, "lg")}<div class="who"><b>${esc(e)}</b><small>Invited — sees it after signing up</small></div><button class="icon-btn" data-act="domain-unshare-pending" data-email="${esc(e)}" title="Cancel invite">${I.x}</button></div>`).join("")
    : "";
  showModal(`
    ${sheetHead(d ? "Domain" : "New domain")}
    <form class="sheet-body" data-form="domain-save">
      <label class="field"><span>Name</span><input class="input" name="name" value="${esc(d?.name || "")}" placeholder="e.g. Codeport" maxlength="60" required></label>
      <div class="field"><span class="k muted" style="font-size:13px;font-weight:600;display:block;margin-bottom:6px">Color</span><div class="colors">${PALETTE.map((c) => `<button type="button" class="${c === color ? "on" : ""}" style="--c:${c}" data-act="pick-color" data-color="${c}" aria-label="${c}"></button>`).join("")}</div></div>
      <div class="field" style="margin-top:14px"><span class="k muted" style="font-size:13px;font-weight:600;display:block;margin-bottom:6px">Icon</span><div class="emoji-row">${EMOJI.map((e) => `<button type="button" class="${e === icon ? "on" : ""}" data-act="pick-icon" data-icon="${e}">${e || "Aa"}</button>`).join("")}</div></div>
      <button class="btn primary block" type="submit" style="margin-top:18px">${d ? "Save" : "Create domain"}</button>
    </form>
    ${d ? `<div class="sheet-body"><div class="block-title">${I.people.replace(/20/g, "15")} People — everyone here sees all tasks in ${esc(d.name)}</div>${people}
      <form class="share-row" data-form="domain-share"><input class="input" name="email" type="email" placeholder="Add person by email" autocomplete="email" required><button class="btn primary" type="submit">Share</button></form></div>
      <div class="sheet-foot"><span class="grow"></span>${owner ? `<button class="btn sm danger" data-act="domain-delete">${I.trash} Delete domain</button>` : ""}</div>` : ""}`, "narrow");
}

async function accountModal() {
  S.modal = { kind: "account" };
  try { [S.connections, S.cal.status, S.google] = await Promise.all([api("GET", "/api/connections"), S.config.microsoft ? api("GET", "/api/microsoft") : Promise.resolve(S.cal.status), S.config.google ? api("GET", "/api/google") : Promise.resolve(null)]); } catch { S.connections = S.connections || []; }
  if (S.modal?.kind !== "account") return;
  const mcpUrl = `${location.origin}/mcp`;
  const conns = (S.connections || []).map((c) => `<div class="conn"><span class="avatar lg" style="--c:#d97757">${esc((c.name || "?")[0].toUpperCase())}</span><div class="who"><b>${esc(c.name)}</b><small>${esc(c.host)} · connected ${esc(new Date(c.since).toLocaleDateString("en-GB", { day: "numeric", month: "short" }))}</small></div><button class="btn sm" data-act="disconnect" data-client="${esc(c.clientId)}">Disconnect</button></div>`).join("");
  const theme = (() => { try { return localStorage.getItem("theme") || "system"; } catch { return "system"; } })();
  showModal(`
    ${sheetHead("Account")}
    <div class="sheet-body">
      <div class="person" style="margin-bottom:12px">${avatar(S.me, "lg")}<div class="who"><b>${esc(S.me.name)}</b><small>${esc(S.me.email)}</small></div></div>
      <form data-form="me-save">
        <label class="field"><span>Name</span><input class="input" name="name" value="${esc(S.me.name)}" maxlength="60"></label>
        ${S.me.hasPassword ? `<label class="field"><span>Current password</span><input class="input" name="currentPassword" type="password" autocomplete="current-password" placeholder="Needed to set a new one"></label>` : ""}
        <label class="field"><span>${S.me.hasPassword ? "New password" : "Set a password (optional)"}</span><input class="input" name="password" type="password" minlength="8" autocomplete="new-password" placeholder="At least 8 characters"></label>
        <button class="btn primary block" type="submit">Save</button>
      </form>
      <div class="block-title">Theme</div>
      <div class="seg">${["system", "light", "dark"].map((t) => `<button class="${theme === t ? "on" : ""}" data-act="set-theme" data-theme="${t}">${t[0].toUpperCase() + t.slice(1)}</button>`).join("")}</div>
      ${voiceSupported ? `<div class="block-title">${I.mic} Voice input language</div>
      <div class="seg">${VOICE_LANGS.map(([c, n]) => `<button class="${voiceLang() === c ? "on" : ""}" data-act="set-voice-lang" data-lang="${c}">${n}</button>`).join("")}</div>` : ""}
      <div class="block-title">${I.calendar.replace(/20/g, "15")} Calendar</div>
      ${S.cal.status?.available === false || S.config.microsoft === false ? `<div class="note">Not set up on this server yet.</div>`
        : S.cal.status?.connected ? `<div class="conn"><span class="avatar lg" style="--c:#0f6cbd">M</span><div class="who"><b>Microsoft 365</b><small>${esc(S.cal.status.email)}</small></div><button class="btn sm" data-act="ms-disconnect">Disconnect</button></div>`
        : `<button class="btn block" data-act="ms-connect">Connect Microsoft 365 calendar</button>`}
      ${S.config.google ? `<div class="block-title">Files</div>
      ${S.google?.connected ? `<div class="conn"><span class="avatar lg" style="--c:#1a73e8">G</span><div class="who"><b>Google Drive</b><small>${esc(S.google.email || "Connected")}</small></div><button class="btn sm" data-act="google-disconnect">Disconnect</button></div>`
        : `<div class="note">Connect Google Drive to attach files from it to tasks. I'm busy only sees the files you pick.</div><a class="btn block" href="/auth/google/start?back=%23%2Ftoday">Connect Google Drive</a>`}` : ""}
      <div class="block-title">✳️ Connect to Claude</div>
      <div class="note">Let Claude read and manage your tasks: “What's due today?”, “Turn these meeting notes into tasks in Codeport”, “Add this summary to the investor task”.
        <ol class="steps">
          <li>In Claude open <b>Settings → Connectors → Add custom connector</b>.</li>
          <li>Name it <b>I'm busy</b> and paste this address:</li>
        </ol>
        <div class="copy-row"><input class="input" readonly value="${esc(mcpUrl)}" aria-label="Connector address"><button class="btn" data-act="copy" data-text="${esc(mcpUrl)}">Copy</button></div>
        <ol class="steps" start="3"><li>Press <b>Connect</b>, sign in here and choose <b>Allow</b>.</li></ol>
      </div>
      ${conns ? `<div class="block-title">Connected apps</div>${conns}` : ""}
      <div class="block-title">On your phone</div>
      <div class="note">iPhone: open this site in Safari → Share → <b>Add to Home Screen</b>. Android: Chrome menu → <b>Install app</b>.</div>
    </div>
    <div class="sheet-foot"><button class="btn sm ghost danger-text" data-act="delete-account">Delete account</button><span class="grow"></span><button class="btn sm" data-act="logout">Sign out</button></div>
    <div class="legal-links"><a href="/help" target="_blank">Help</a> · <a href="/privacy" target="_blank">Privacy</a> · <a href="/terms" target="_blank">Terms</a></div>`, "narrow");
}

function autoGrow(el) {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = el.scrollHeight + "px";
}

function applyTheme(t) {
  try { localStorage.setItem("theme", t); } catch {}
  const dark = t === "dark" || (t === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}

// ---------- actions ----------
async function patchTask(id, body, { rerenderModal = true } = {}) {
  const t = taskById(id);
  if (t) Object.assign(t, body); // optimistic
  render();
  if (rerenderModal && S.modal?.kind === "task") renderModal();
  try {
    await api("PATCH", `/api/tasks/${id}`, body);
  } catch (e) { fail(e); }
  await refresh({ modal: rerenderModal });
}

async function share(url, email) {
  const r = await api("POST", url, { email });
  toast(r.pending ? `Invited ${email} — they'll see it after signing up` : `Shared with ${email}`);
}

document.addEventListener("click", async (e) => {
  const el = e.target.closest("[data-act],[data-go],[data-open],[data-overlay]");
  if (!el) return;
  if (el.dataset.overlay !== undefined) { if (e.target === el) closeModal(); return; }
  if (el.dataset.go && !e.target.closest("[data-act]")) { e.preventDefault(); return go(el.dataset.go); }
  if (el.dataset.open && !e.target.closest("[data-act]")) { S.modal = { kind: "task", id: Number(el.dataset.open) }; return renderModal(); }
  const act = el.dataset.act;
  const m = S.modal;
  try {
    switch (act) {
      case "auth-mode": S.auth.mode = el.dataset.mode; renderAuth(); break;
      case "auth-back": S.auth.step = "form"; S.auth.purpose = ""; renderAuth(); break;
      case "code-request": await requestCode(); break;
      case "close": closeModal(); break;
      case "toggle": {
        const t = taskById(Number(el.dataset.id));
        if (!t) break;
        const done = t.status !== "done";
        if (done) { el.classList.add("on", "pop"); await new Promise((r) => setTimeout(r, 260)); }
        await patchTask(t.id, { status: done ? "done" : "todo", completedAt: done ? new Date().toISOString() : null }, { rerenderModal: false });
        if (done) toast("Done ✓");
        break;
      }
      case "task-new": newTaskModal(); break;
      case "voice": startVoice(); break;
      case "voice-modal": startVoice("modal"); break;
      case "voice-stop": activeListen?.stop(); break;
      case "copy": {
        try { await navigator.clipboard.writeText(el.dataset.text); toast("Copied"); }
        catch { el.previousElementSibling?.select?.(); toast("Select and copy the address", true); }
        break;
      }
      case "disconnect": await api("DELETE", `/api/connections/${encodeURIComponent(el.dataset.client)}`); toast("Disconnected"); await accountModal(); break;
      case "set-voice-lang": setVoiceLang(el.dataset.lang); accountModal(); break;
      case "account": accountModal(); break;
      case "ms-connect": location.href = "/auth/microsoft/start"; break;
      case "google-disconnect": await api("DELETE", "/api/google"); S.google = null; toast("Google Drive disconnected"); await accountModal(); break;
      case "ms-disconnect": await api("DELETE", "/api/microsoft"); S.cal = { ...S.cal, status: null, loaded: "" }; toast("Microsoft 365 disconnected"); await accountModal(); break;
      case "cal-prev": S.cal.start = shiftYmd(S.cal.start, -7); render(); break;
      case "cal-next": S.cal.start = shiftYmd(S.cal.start, 7); render(); break;
      case "cal-today": S.cal.start = today(); render(); window.scrollTo(0, 0); break;
      case "event-new": { if (!S.cal.sources?.length) await loadCalendar(true); eventFormModal({ date: el.dataset.date }); break; }
      case "event-edit": eventFormModal({ edit: m.id }); break;
      case "event-open": S.modal = { kind: "event", id: el.dataset.ev }; renderModal(); break;
      case "event-allday": { const on = el.checked; $modal.querySelectorAll(".ev-times input").forEach((i) => (i.disabled = on)); break; }
      case "src-add": {
        if (msConnected()) { try { S.cal.mirror = (await api("GET", "/api/microsoft")).mirror; } catch {} }
        addCalendarModal(); break;
      }
      case "mirror-toggle": {
        const on = el.checked;
        el.disabled = true;
        try {
          S.cal.mirror = await api("PUT", "/api/microsoft/mirror", { enabled: on });
          toast(on ? `I'm busy events are being copied to Outlook (${S.cal.mirror.copies})` : "Removed the “I'm busy” calendar from Outlook");
        } catch (err) { el.checked = !on; fail(err); }
        addCalendarModal(); break;
      }
      case "cal-default": {
        await api("PUT", "/api/calendar/default", { calendar: el.dataset.cal });
        await loadCalendar(true); addCalendarModal(); toast("Default calendar changed"); break;
      }
      case "src-toggle": {
        const src = S.cal.sources.find((s) => s.id === el.dataset.src);
        if (!src) break;
        src.visible = !src.visible; render();
        await api("PATCH", `/api/calendar/sources/${encodeURIComponent(src.id)}`, { visible: src.visible });
        await loadCalendar(true); break;
      }
      case "src-delete": {
        if (!confirm("Remove this calendar from I'm busy?")) break;
        await api("DELETE", `/api/calendar/sources/${encodeURIComponent(el.dataset.src)}`);
        await loadCalendar(true); addCalendarModal(); toast("Calendar removed"); break;
      }
      case "event-respond": {
        await api("POST", `/api/events/${encodeURIComponent(m.id)}/respond`, { answer: el.dataset.answer });
        closeModal(); toast("Answer sent"); await loadCalendar(true); break;
      }
      case "event-delete": {
        const ev = S.cal.events.find((x) => x.id === m.id);
        if (!ev) break;
        const note = (ev.source === "imbusy" ? ` Everyone in ${ev.domainName} will stop seeing it.` : "") + ((ev.source === "imbusy" || ev.isOrganizer) && ev.attendees?.length ? " Invited people will get a cancellation." : "");
        if (!confirm(`Delete “${ev.title}”?${note}`)) break;
        const r = await api("DELETE", ev.source === "imbusy" ? `/api/cal/events/${ev.id}` : `/api/events/${encodeURIComponent(ev.id)}`);
        closeModal(); inviteToast(r?.invites, "Event deleted"); await loadCalendar(true); break;
      }
      case "theme-toggle": applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"); render(); break;
      case "set-theme": applyTheme(el.dataset.theme); accountModal(); render(); break;
      case "delete-account": {
        const typed = prompt(`This deletes your account and everything in it: your domains with their tasks and events (also for the people you shared them with), your connections to Outlook, Claude and ChatGPT. It can't be undone.\n\nType your email (${S.me.email}) to delete:`);
        if (typed === null) break;
        if (typed.trim().toLowerCase() !== S.me.email.toLowerCase()) { toast("The email didn't match — nothing was deleted.", true); break; }
        await api("DELETE", "/api/me", { confirm: typed });
        closeModal(); S.me = null; S.auth = { mode: "signin", step: "form", email: "" }; location.hash = ""; render(); toast("Your account was deleted"); break;
      }
      case "logout": await api("POST", "/api/auth/logout", {}); closeModal(); S.me = null; S.auth = { mode: "signin", step: "form", email: "" }; location.hash = ""; render(); break;
      case "board-tab": S.boardTab = el.dataset.tab; render(); break;
      case "more-done": S.showAllDone = !S.showAllDone; render(); break;
      case "domain-new": S.modal = { kind: "domain", id: null }; domainModal(null); break;
      case "domain-edit": S.modal = { kind: "domain", id: Number(el.dataset.id) }; domainModal(S.modal.id); break;
      case "pick-color": S.modal.color = el.dataset.color; S.modal.name = $modal.querySelector("input[name=name]")?.value; domainModal(m.id); if (S.modal.name !== undefined) $modal.querySelector("input[name=name]").value = S.modal.name; break;
      case "pick-icon": S.modal.icon = el.dataset.icon; S.modal.name = $modal.querySelector("input[name=name]")?.value; domainModal(m.id); if (S.modal.name !== undefined) $modal.querySelector("input[name=name]").value = S.modal.name; break;
      case "domain-delete": {
        const d = domainById(m.id);
        if (!confirm(`Delete “${d.name}” and all its tasks? This can't be undone.`)) break;
        await api("DELETE", `/api/domains/${m.id}`);
        closeModal(); location.hash = "#/"; await refresh(); toast("Domain deleted");
        break;
      }
      case "domain-unshare": {
        const uid = Number(el.dataset.user);
        await api("DELETE", `/api/domains/${m.id}/members/${uid}`);
        if (uid === S.me.id) { closeModal(); location.hash = "#/"; await refresh(); toast("You left the domain"); }
        else await refresh({ modal: true });
        break;
      }
      case "domain-unshare-pending": await api("DELETE", `/api/domains/${m.id}/pending`, { email: el.dataset.email }); await refresh({ modal: true }); break;
      case "set-status": await patchTask(m.id, { status: el.dataset.status }); break;
      case "set-prio": await patchTask(m.id, { priority: Number(el.dataset.prio) }); break;
      case "set-due": await patchTask(m.id, { dueDate: el.dataset.due || null }); break;
      case "form-due": $modal.querySelector("input[name=dueDate]").value = el.dataset.due; break;
      case "sub-toggle": await api("PATCH", `/api/subtasks/${el.dataset.sub}`, { done: el.dataset.done !== "1" }); await refresh({ modal: true }); break;
      case "sub-del": await api("DELETE", `/api/subtasks/${el.dataset.sub}`); await refresh({ modal: true }); break;
      case "onedrive-open": await openOneDrive(m.id); break;
      case "gdrive-open": await openGoogleDrive(m.id); break;
      case "od-tab": Object.assign(m, { view: el.dataset.view, path: [], search: "" }); await oneDriveLoad(); break;
      case "od-up": if (m.search) m.search = ""; else m.path.pop(); await oneDriveLoad(); break;
      case "od-site": m.path.push({ site: el.dataset.id, name: el.dataset.name }); await oneDriveLoad(); break;
      case "od-library": m.path.push({ drive: el.dataset.id, name: el.dataset.name }); await oneDriveLoad(); break;
      case "od-folder": m.path.push({ drive: el.dataset.drive, item: el.dataset.id, name: el.dataset.name }); await oneDriveLoad(); break;
      case "od-pick": {
        await api("POST", `/api/tasks/${m.taskId}/onedrive`, { drive: el.dataset.drive, item: el.dataset.id });
        S.modal = { kind: "task", id: m.taskId }; await refresh({ modal: true }); toast("Attached from OneDrive"); break;
      }
      case "od-done": S.modal = { kind: "task", id: m.taskId }; renderModal(); break;
      case "attach-link-open": { const fm = $modal.querySelector("form[data-form=attach-link]"); fm.hidden = !fm.hidden; if (!fm.hidden) fm.querySelector("input").focus(); break; }
      case "attach-del": {
        const a = taskById(m.id)?.attachments.find((x) => x.id === Number(el.dataset.att));
        if (a && !confirm(`Remove “${a.name}” from this task?${a.kind === "upload" ? " The file will be deleted." : ""}`)) break;
        await api("DELETE", `/api/attachments/${el.dataset.att}`); await refresh({ modal: true }); break;
      }
      case "task-unshare": {
        const uid = Number(el.dataset.user);
        await api("DELETE", `/api/tasks/${m.id}/members/${uid}`);
        if (uid === S.me.id) closeModal();
        await refresh({ modal: true });
        break;
      }
      case "task-unshare-pending": await api("DELETE", `/api/tasks/${m.id}/pending`, { email: el.dataset.email }); await refresh({ modal: true }); break;
      case "task-leave": await api("DELETE", `/api/tasks/${m.id}/members/${S.me.id}`); closeModal(); await refresh(); toast("Removed from your list"); break;
      case "task-delete": {
        const t = taskById(m.id);
        if (!confirm(`Delete “${t.title}”?`)) break;
        await api("DELETE", `/api/tasks/${m.id}`);
        closeModal(); await refresh(); toast("Task deleted");
        break;
      }
    }
  } catch (err) { fail(err); }
});

document.addEventListener("submit", async (e) => {
  const form = e.target.closest("form[data-form]");
  if (!form) return;
  e.preventDefault();
  const kind = form.dataset.form;
  if (["login", "register", "code-verify"].includes(kind)) return submitAuth(form);
  const f = Object.fromEntries(new FormData(form));
  const btn = form.querySelector("button[type=submit]");
  if (btn) btn.disabled = true;
  try {
    switch (kind) {
      case "quick-add": {
        if (!f.title.trim()) break;
        await api("POST", "/api/tasks", { title: f.title, domainId: Number(f.domainId), dueDate: f.dueDate || null });
        await refresh();
        $app.querySelector(".quick-add input[name=title]")?.focus();
        break;
      }
      case "col-add": {
        if (!f.title.trim()) break;
        await api("POST", "/api/tasks", { title: f.title, domainId: route().id, status: form.dataset.status });
        const status = form.dataset.status;
        await refresh();
        $app.querySelector(`form[data-status=${status}] input`)?.focus();
        break;
      }
      case "task-create": {
        if (!f.title.trim()) break;
        const r = await api("POST", "/api/tasks", { title: f.title, domainId: Number(f.domainId), dueDate: f.dueDate || null, priority: Number(f.priority), notes: f.notes });
        if (f.share && f.share.trim()) await share(`/api/tasks/${r.id}/members`, f.share.trim());
        closeModal(); await refresh(); toast("Task added");
        break;
      }
      case "domain-save": {
        const body = { name: f.name, color: S.modal.color || domainById(S.modal.id)?.color || PALETTE[S.domains.length % PALETTE.length], icon: S.modal.icon ?? domainById(S.modal.id)?.icon ?? "" };
        if (S.modal.id) { await api("PATCH", `/api/domains/${S.modal.id}`, body); await refresh({ modal: true }); toast("Saved"); }
        else { const r = await api("POST", "/api/domains", body); closeModal(); await refresh(); go(`#/d/${r.id}`); }
        break;
      }
      case "domain-share": await share(`/api/domains/${S.modal.id}/members`, f.email.trim()); await refresh({ modal: true }); break;
      case "task-share": await share(`/api/tasks/${S.modal.id}/members`, f.email.trim()); await refresh({ modal: true }); break;
      case "od-search": S.modal.search = f.q.trim(); S.modal.path = []; await oneDriveLoad(); break;
      case "attach-link": await api("POST", `/api/tasks/${S.modal.id}/links`, { url: f.url.trim(), ...(f.name?.trim() ? { name: f.name.trim() } : {}) }); await refresh({ modal: true }); toast("Link attached"); break;
      case "sub-add": if (f.title.trim()) { await api("POST", `/api/tasks/${S.modal.id}/subtasks`, { title: f.title }); await refresh({ modal: true }); $modal.querySelector("form[data-form=sub-add] input")?.focus(); } break;
      case "event-save": {
        const allDay = Boolean(f.allDay);
        const editing = S.cal.events.find((x) => x.id === S.modal?.id);
        const invitees = f.attendees !== undefined ? f.attendees.split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean) : null;
        const target = editing ? editing.source : f.target || "imbusy";
        const fresh = (invitees || []).filter((x) => !(editing?.attendees || []).includes(x));
        if (fresh.length && !confirm(`Send an invitation to ${fresh.join(", ")}?`)) break;
        const body = {
          title: f.title, timezone: TZ, allDay,
          start: allDay ? f.date : `${f.date}T${f.start}`,
          end: allDay ? (f.lastDate || f.date) : `${f.date}T${f.end}`,
          location: f.location, notes: f.notes,
          reminderMinutes: f.reminder === "" ? null : Number(f.reminder),
        };
        let saved;
        if (target === "imbusy") {
          if (f.domainId) body.domainId = Number(f.domainId);
          if (invitees) body.attendees = invitees;
          saved = editing ? await api("PATCH", `/api/cal/events/${editing.id}`, body) : await api("POST", "/api/cal/events", body);
        } else {
          if (!editing && invitees?.length) body.attendees = invitees;
          saved = editing ? await api("PATCH", `/api/events/${encodeURIComponent(editing.id)}`, body) : await api("POST", "/api/events", body);
        }
        closeModal(); inviteToast(saved?.invites, editing ? "Saved" : "Added to your calendar"); await loadCalendar(true); break;
      }
      case "src-add": {
        await api("POST", "/api/calendar/sources", { url: f.url.trim(), name: f.name || undefined });
        toast("Calendar added"); await loadCalendar(true); addCalendarModal(); break;
      }
      case "me-save": {
        await api("PATCH", "/api/me", { name: f.name, password: f.password || undefined, currentPassword: f.currentPassword || undefined });
        S.me = await api("GET", "/api/me");
        closeModal(); render(); toast("Saved");
        break;
      }
    }
  } catch (err) { fail(err); }
  finally { if (btn && document.contains(btn)) btn.disabled = false; }
});

// Inline edits in the task sheet save on change.
document.addEventListener("change", async (e) => {
  if (e.target.dataset?.act === "attach-files" && S.modal?.id) {
    const list = e.target.files;
    try { await uploadFiles(S.modal.id, list); } catch (err) { fail(err); }
    return;
  }
  const el = e.target;
  const m = S.modal;
  if (m?.kind === "task" && el.dataset.field) {
    const f = el.dataset.field;
    let v = el.value;
    if (f === "title" && !v.trim()) { el.value = taskById(m.id).title; return; }
    if (f === "domainId") v = Number(v);
    if (f === "dueDate") v = v || null;
    await patchTask(m.id, { [f]: v }, { rerenderModal: f === "domainId" || f === "dueDate" });
  }
  if (m?.kind === "task" && el.dataset.subTitle && el.value.trim()) {
    try { await api("PATCH", `/api/subtasks/${el.dataset.subTitle}`, { title: el.value }); } catch (err) { fail(err); }
  }
});
document.addEventListener("input", (e) => { if (e.target.classList.contains("title-input")) autoGrow(e.target); });
// Sign-in code: keep the digits only (a pasted "123 456" works too) and sign in as soon as all 6 are there.
document.addEventListener("input", (e) => {
  const el = e.target;
  if (!el.classList?.contains("code-input")) return;
  const digits = el.value.replace(/\D/g, "").slice(0, 6);
  if (el.value !== digits) el.value = digits;
  if (digits.length === 6 && el.dataset.sent !== digits) {
    el.dataset.sent = digits;
    el.form?.requestSubmit();
  }
});
document.addEventListener("change", async (e) => {
  if (e.target.name === "defaultDomain") {
    try { await api("PUT", "/api/calendar/default", { domainId: Number(e.target.value) }); S.cal.defaultDomainId = Number(e.target.value); toast("Default domain saved"); } catch (err) { fail(err); }
    return;
  }
  if (e.target.name !== "target" || !e.target.closest("form[data-form=event-save]")) return;
  const outlook = e.target.value === "microsoft";
  const form = e.target.closest("form");
  form.querySelector(".ev-domain")?.toggleAttribute("hidden", outlook);
  form.querySelectorAll("[data-hint]").forEach((h) => h.toggleAttribute("hidden", h.dataset.hint !== e.target.value));
  form.querySelector(".ev-invite")?.toggleAttribute("hidden", !outlook && !S.config.invites);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && S.modal) { document.activeElement?.blur(); closeModal(); }
  if (e.key === "Enter" && !e.shiftKey && e.target.classList?.contains("title-input")) {
    e.preventDefault();
    if (e.target.form) e.target.form.requestSubmit(); else e.target.blur();
  }
  if (e.key === "v" && !S.modal && S.me && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) { e.preventDefault(); startVoice(); }
  if (e.key === "n" && !S.modal && S.me && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) { e.preventDefault(); newTaskModal(); }
});

// ---------- drag & drop on the board ----------
let dragId = null;
document.addEventListener("dragstart", (e) => {
  const c = e.target.closest?.(".card");
  if (!c) return;
  dragId = Number(c.dataset.id);
  c.classList.add("dragging");
  e.dataTransfer.effectAllowed = "move";
  e.dataTransfer.setData("text/plain", String(dragId));
});
document.addEventListener("dragend", () => {
  dragId = null;
  document.querySelectorAll(".dragging,.drop").forEach((x) => x.classList.remove("dragging", "drop"));
});
document.addEventListener("dragover", (e) => {
  const col = e.target.closest?.(".col");
  if (!col || dragId == null) return;
  e.preventDefault();
  document.querySelectorAll(".col.drop").forEach((x) => x !== col && x.classList.remove("drop"));
  col.classList.add("drop");
});
document.addEventListener("drop", async (e) => {
  const col = e.target.closest?.(".col");
  if (!col || dragId == null) return;
  e.preventDefault();
  const id = dragId;
  const status = col.dataset.col;
  const cards = [...col.querySelectorAll(".card")].filter((c) => Number(c.dataset.id) !== id);
  const after = cards.findIndex((c) => { const r = c.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; });
  const posOf = (c) => taskById(Number(c.dataset.id))?.position ?? 0;
  let position;
  if (!cards.length) position = 0;
  else if (after === -1) position = posOf(cards[cards.length - 1]) + 1;
  else if (after === 0) position = posOf(cards[0]) - 1;
  else position = (posOf(cards[after - 1]) + posOf(cards[after])) / 2;
  const t = taskById(id);
  const body = { position };
  if (t.status !== status) { body.status = status; if (status === "done") body.completedAt = new Date().toISOString(); }
  await patchTask(id, body, { rerenderModal: false });
});

// ---------- start ----------
// After signing in, go back to a connect page (Claude's "Allow" screen) if one sent us here.
function returnAfterLogin() {
  const ret = new URLSearchParams(location.search).get("return") || "";
  if (ret.startsWith("/oauth/authorize?")) { location.replace(ret); return true; }
  return false;
}

async function boot() {
  try { S.config = await api("GET", "/api/config"); } catch {}
  try {
    S.me = await api("GET", "/api/me");
  } catch {
    S.me = null;
    if (new URLSearchParams(location.search).get("return")) S.auth.connecting = true;
    return render();
  }
  if (returnAfterLogin()) return;
  const gq = new URLSearchParams(location.search).get("google");
  if (gq) {
    history.replaceState(null, "", "/" + location.hash);
    const gm = { connected: "Google Drive connected ✅ — use “Google Drive” in a task's attachments", denied: "Google sign-in was cancelled", off: "Google Drive isn't set up on this server yet", error: "Couldn't connect Google Drive. Try again." }[gq];
    if (gm) setTimeout(() => toast(gm, gq !== "connected", 4000), 300);
  }
  const msq = new URLSearchParams(location.search).get("ms");
  if (msq) {
    history.replaceState(null, "", "/" + location.hash);
    const code = (new URLSearchParams(location.search).get("code") || "").replace(/[^A-Za-z0-9_]/g, "");
    const hints = { AADSTS7000215: "the app's client secret is wrong (use the secret's Value, not its ID)", AADSTS7000222: "the app's client secret has expired", AADSTS50011: "Microsoft doesn't know this app's return address", AADSTS700016: "the app id is wrong", AADSTS65001: "permission to the calendar wasn't granted" };
    const msg = { files: "OneDrive connected ✅ — use “OneDrive” in a task's attachments", connected: "Calendar connected ✅", denied: "Microsoft sign-in was cancelled", off: "The calendar isn't set up on this server", error: `Couldn't connect the calendar${code ? ` (${code}${hints[code] ? `: ${hints[code]}` : ""})` : ""}. Try again.` }[msq];
    if (msg) setTimeout(() => toast(msg, msq !== "connected" && msq !== "files", code ? 9000 : 3500), 300);
  }
  await load();
  render();
}

boot();
setInterval(() => { if (S.me && document.visibilityState === "visible") refresh({ quiet: true }); }, 30000);
document.addEventListener("visibilitychange", () => { if (S.me && document.visibilityState === "visible") refresh({ quiet: true }); });
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  let t = "system"; try { t = localStorage.getItem("theme") || "system"; } catch {}
  if (t === "system") { applyTheme("system"); if (S.me) render(); }
});
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
