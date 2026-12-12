// Microsoft 365 calendar: each user connects their own Microsoft account (work or personal) and
// I'm busy reads and writes events in that calendar through Microsoft Graph. Events live in
// Exchange, so they show up in Outlook, the iPhone Calendar and on every device with their reminders.
//
// Setup: an app registration in Microsoft Entra ID with the redirect URI <APP_URL>/auth/microsoft/callback
// and delegated permissions offline_access, User.Read, Calendars.ReadWrite.
//   MS_CLIENT_ID, MS_CLIENT_SECRET   the app registration
//   MS_TENANT                        "common" (default: work and personal accounts) or a tenant id
//   TOKEN_KEY                        32 random bytes, base64: encrypts the stored Microsoft tokens
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { db } from "./db.js";
import { AppError, str, isDate } from "./core.js";

const CLIENT_ID = (process.env.MS_CLIENT_ID || "").trim();
const CLIENT_SECRET = (process.env.MS_CLIENT_SECRET || "").trim();
const TENANT = (process.env.MS_TENANT || "common").trim();
const KEY_RAW = (process.env.TOKEN_KEY || "").trim();
const KEY = KEY_RAW ? Buffer.from(KEY_RAW, "base64") : null;
export const DEFAULT_TZ = process.env.APP_TIMEZONE || "Europe/Rome";

export const msEnabled = Boolean(CLIENT_ID && CLIENT_SECRET && KEY && KEY.length === 32);
if ((CLIENT_ID || CLIENT_SECRET) && !msEnabled)
  console.error("Microsoft calendar is off: MS_CLIENT_ID, MS_CLIENT_SECRET and a 32-byte base64 TOKEN_KEY are all needed.");

const SCOPES = "offline_access User.Read Calendars.ReadWrite";
// OneDrive and SharePoint files, asked for only when the person connects their files.
const FILE_SCOPES = "Files.ReadWrite.All Sites.Read.All";
const withFiles = (s: string) => (s.includes("Files.") ? s : `${s} ${FILE_SCOPES}`);
export const hasFiles = (s: string | null | undefined) => Boolean(s && s.includes("Files."));
// After connecting, the app may return to a page of its own (a hash route), never elsewhere.
const cleanBack = (v: unknown) => (typeof v === "string" && /^#\/[a-z]+(\/\d+)?$/.test(v) ? v : "");
// The two base addresses can be pointed at a local stand-in for tests.
const LOGIN = (process.env.MS_LOGIN_BASE || "https://login.microsoftonline.com") + `/${encodeURIComponent(TENANT)}/oauth2/v2.0`;
const GRAPH = process.env.MS_GRAPH_BASE || "https://graph.microsoft.com/v1.0";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

// ---------- token encryption (AES-256-GCM) ----------
function seal(plain: string) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", KEY!, iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString("base64url")).join(".");
}
export const canSeal = () => Boolean(KEY && KEY.length === 32);
export const sealSecret = (plain: string) => seal(plain);
export const openSecret = (sealed: string) => open(sealed);
function open(sealed: string) {
  const [iv, tag, enc] = sealed.split(".").map((p) => Buffer.from(p, "base64url"));
  const d = createDecipheriv("aes-256-gcm", KEY!, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
}


const redirectUri = (base: string) => `${base}/auth/microsoft/callback`;

/** Where to send the browser to connect a Microsoft account (PKCE + state tied to this user). */
export async function authUrl(userId: number, base: string, opts: { files?: boolean; back?: unknown } = {}) {
  if (!msEnabled) throw new AppError(400, "Microsoft calendar is not set up on this server.");
  const state = randomBytes(24).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  // Keep what is already granted (files stay granted on a reconnect), add files when asked.
  const had = (await db.one("SELECT scopes FROM ms_accounts WHERE user_id = ?", userId))?.scopes as string | undefined;
  const scopes = opts.files || hasFiles(had) ? withFiles(SCOPES) : SCOPES;
  await db.run(
    "INSERT INTO ms_auth_states (state_hash, user_id, verifier, expires_at, scopes, back) VALUES (?, ?, ?, ?, ?, ?)",
    sha(state),
    userId,
    seal(verifier),
    Date.now() + 600_000,
    scopes,
    cleanBack(opts.back),
  );
  const q = new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: "code",
    redirect_uri: redirectUri(base),
    response_mode: "query",
    scope: scopes,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    prompt: "select_account",
  });
  return `${LOGIN}/authorize?${q}`;
}

async function tokenRequest(params: Record<string, string>, scope = SCOPES) {
  const res = await fetch(`${LOGIN}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, scope, ...params }),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    console.error("microsoft token error", data.error, data.error_codes, (data.error_description || "").split("\n")[0]);
    // Microsoft's code (e.g. AADSTS7000215 = wrong client secret) tells what to fix; it holds no secret.
    const code = (/AADSTS\d+/.exec(String(data.error_description || "")) || [String(data.error || "")])[0].slice(0, 40);
    const e = new AppError(data.error === "invalid_grant" ? 401 : 502, `Microsoft refused the sign-in (${code || res.status}). Connect the calendar again.`);
    (e as any).grant = data.error === "invalid_grant";
    (e as any).code = code;
    throw e;
  }
  return data as { access_token: string; refresh_token?: string; expires_in: number };
}

/** Finishes the connection after Microsoft sends the browser back. The state must belong to this user. */
export async function finishAuth(userId: number, code: string, state: string, base: string) {
  const row = await db.one(
    "DELETE FROM ms_auth_states WHERE state_hash = ? AND user_id = ? AND expires_at > ? RETURNING verifier, scopes, back",
    sha(state),
    userId,
    Date.now(),
  );
  if (!row) throw new AppError(400, "The connection link expired. Try again.");
  const scopes = (row.scopes as string) || SCOPES;
  const t = await tokenRequest(
    {
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri(base),
      code_verifier: open(row.verifier),
    },
    scopes,
  );
  if (!t.refresh_token) throw new AppError(502, "Microsoft didn't allow offline access. Try again.");
  const meRes = await fetch(`${GRAPH}/me?$select=displayName,mail,userPrincipalName`, {
    headers: { Authorization: `Bearer ${t.access_token}` },
  });
  const me = (await meRes.json().catch(() => ({}))) as Record<string, any>;
  const email = String(me.mail || me.userPrincipalName || "").toLowerCase();
  await db.run(
    `INSERT INTO ms_accounts (user_id, ms_email, ms_name, refresh_token, access_token, access_expires, scopes) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET ms_email = excluded.ms_email, ms_name = excluded.ms_name, refresh_token = excluded.refresh_token,
       access_token = excluded.access_token, access_expires = excluded.access_expires, scopes = excluded.scopes, connected_at = now()`,
    userId,
    email,
    String(me.displayName || ""),
    seal(t.refresh_token),
    seal(t.access_token),
    Date.now() + (t.expires_in - 120) * 1000,
    scopes,
  );
  return { back: (row.back as string) || "", files: hasFiles(scopes) };
}

export async function status(userId: number) {
  const a = await db.one("SELECT ms_email, ms_name, connected_at, scopes FROM ms_accounts WHERE user_id = ?", userId);
  return {
    available: msEnabled,
    connected: Boolean(a),
    email: a?.ms_email || null,
    name: a?.ms_name || null,
    since: a?.connected_at || null,
    files: hasFiles(a?.scopes),
  };
}

export async function disconnect(userId: number) {
  await db.run("DELETE FROM ms_accounts WHERE user_id = ?", userId);
}


const NOT_CONNECTED = "The Microsoft 365 calendar isn't connected. Connect it in I'm busy → Calendar (or Account → Calendar).";

async function accessToken(userId: number) {
  if (!msEnabled) throw new AppError(400, "Microsoft calendar is not set up on this server.");
  const a = await db.one("SELECT * FROM ms_accounts WHERE user_id = ?", userId);
  if (!a) throw new AppError(409, NOT_CONNECTED);
  if (a.access_token && Number(a.access_expires) > Date.now()) return open(a.access_token);
  try {
    const t = await tokenRequest({ grant_type: "refresh_token", refresh_token: open(a.refresh_token) }, a.scopes || SCOPES);
    await db.run(
      "UPDATE ms_accounts SET access_token = ?, access_expires = ?, refresh_token = COALESCE(?, refresh_token) WHERE user_id = ?",
      seal(t.access_token),
      Date.now() + (t.expires_in - 120) * 1000,
      t.refresh_token ? seal(t.refresh_token) : null,
      userId,
    );
    return t.access_token;
  } catch (e) {
    if ((e as any).grant) {
      await disconnect(userId);
      throw new AppError(409, "Microsoft ended the calendar connection. " + NOT_CONNECTED);
    }
    throw e;
  }
}

export async function graph(userId: number, method: string, path: string, body?: unknown) {
  const token = await accessToken(userId);
  // Paged answers give the next page as a full address on Graph itself.
  const url = path.startsWith(GRAPH + "/") ? path : GRAPH + path;
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return null;
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    console.error("graph error", method, path.split("?")[0], res.status, data.error?.code);
    if (res.status === 404) throw new AppError(404, "Event not found");
    if (res.status === 401 || res.status === 403) throw new AppError(409, "Microsoft refused access to the calendar. Connect it again.");
    throw new AppError(502, `Microsoft calendar error: ${data.error?.message || res.status}`);
  }
  return data;
}

// ---------- time zones ----------
function parts(ms: number, tz: string) {
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ms));
  const g = (t: string) => Number(p.find((x) => x.type === t)!.value);
  return { y: g("year"), mo: g("month"), d: g("day"), h: g("hour"), mi: g("minute"), s: g("second") };
}
/** "YYYY-MM-DDTHH:mm" in the zone → epoch ms. */
export function zonedToMs(local: string, tz: string) {
  const [date, time = "00:00"] = local.split("T");
  const [y, mo, d] = date.split("-").map(Number);
  const [h, mi] = time.split(":").map(Number);
  const want = Date.UTC(y, mo - 1, d, h, mi);
  let guess = want;
  for (let i = 0; i < 3; i++) {
    const p = parts(guess, tz);
    const shown = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
    guess += want - shown;
  }
  return guess;
}
const pad = (n: number) => String(n).padStart(2, "0");
/** epoch ms → "YYYY-MM-DDTHH:mm" in the zone. */
export function msToZoned(ms: number, tz: string) {
  const p = parts(ms, tz);
  return `${p.y}-${pad(p.mo)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}`;
}
export function validTz(tz: unknown) {
  if (typeof tz !== "string" || !tz) return DEFAULT_TZ;
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return tz;
  } catch {
    return DEFAULT_TZ;
  }
}
export const isLocal = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v);
const addDay = (ymd: string, n: number) => {
  const d = new Date(ymd + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// ---------- events ----------
export interface EventView {
  id: string;
  title: string;
  allDay: boolean;
  start: string; // YYYY-MM-DD for all-day, else YYYY-MM-DDTHH:mm in the asked zone
  end: string; // all-day: last day included
  location: string;
  notes: string;
  organizer: string | null;
  isOrganizer: boolean;
  response: string | null;
  showAs: string;
  cancelled: boolean;
  onlineUrl: string | null;
  reminderMinutes: number | null;
  attendees: string[];
  webLink: string;
}

const SELECT =
  "subject,start,end,isAllDay,location,bodyPreview,organizer,isOrganizer,responseStatus,showAs,isCancelled,onlineMeeting,isReminderOn,reminderMinutesBeforeStart,attendees,webLink";

function toView(e: Record<string, any>, tz: string): EventView {
  const utc = (x: { dateTime: string }) => Date.parse(x.dateTime.replace(/\.\d+$/, "") + "Z");
  const allDay = Boolean(e.isAllDay);
  return {
    id: e.id,
    title: e.subject || "(no title)",
    allDay,
    start: allDay ? e.start.dateTime.slice(0, 10) : msToZoned(utc(e.start), tz),
    end: allDay ? addDay(e.end.dateTime.slice(0, 10), -1) : msToZoned(utc(e.end), tz),
    location: e.location?.displayName || "",
    notes: e.bodyPreview || "",
    organizer: e.organizer?.emailAddress?.address || null,
    isOrganizer: Boolean(e.isOrganizer),
    response: e.responseStatus?.response || null,
    showAs: e.showAs || "busy",
    cancelled: Boolean(e.isCancelled),
    onlineUrl: e.onlineMeeting?.joinUrl || null,
    reminderMinutes: e.isReminderOn ? Number(e.reminderMinutesBeforeStart) : null,
    attendees: (e.attendees || []).map((a: any) => a.emailAddress?.address).filter(Boolean),
    webLink: e.webLink || "",
  };
}

/** Events between two dates (inclusive), YYYY-MM-DD in the given zone. */
export async function listEvents(userId: number, from: string, to: string, tzIn?: string) {
  if (!isDate(from) || !isDate(to) || to < from) throw new AppError(400, "Give from and to as YYYY-MM-DD.");
  if (Date.parse(to) - Date.parse(from) > 92 * 86400_000) throw new AppError(400, "Ask for at most 3 months at a time.");
  const tz = validTz(tzIn);
  const start = new Date(zonedToMs(from + "T00:00", tz)).toISOString();
  const end = new Date(zonedToMs(addDay(to, 1) + "T00:00", tz)).toISOString();
  const out: EventView[] = [];
  let path: string | null =
    `/me/calendarView?startDateTime=${encodeURIComponent(start)}&endDateTime=${encodeURIComponent(end)}&$select=${SELECT}&$orderby=start/dateTime&$top=200`;
  for (let page = 0; path && page < 5; page++) {
    const data = await graph(userId, "GET", path);
    for (const e of data?.value || []) out.push(toView(e, tz));
    const next: string | undefined = data?.["@odata.nextLink"];
    path = next ? next.replace(GRAPH, "") : null;
  }
  return out;
}

export interface EventInput {
  title?: unknown;
  start?: unknown; // YYYY-MM-DDTHH:mm, or YYYY-MM-DD with allDay
  end?: unknown;
  durationMinutes?: unknown;
  allDay?: unknown;
  location?: unknown;
  notes?: unknown;
  attendees?: unknown;
  reminderMinutes?: unknown; // null turns the reminder off
  timezone?: unknown;
}

function body(input: EventInput, partial: boolean) {
  const tz = validTz(input.timezone);
  const b: Record<string, unknown> = {};
  if (input.title !== undefined) {
    const t = str(input.title, 250);
    if (!t) throw new AppError(400, "Give the event a title.");
    b.subject = t;
  } else if (!partial) throw new AppError(400, "Give the event a title.");

  if (input.start !== undefined || !partial) {
    const allDay = input.allDay === true || (isDate(input.start) && input.allDay !== false);
    if (allDay) {
      if (!isDate(input.start)) throw new AppError(400, "For an all-day event give start as YYYY-MM-DD.");
      const last = isDate(input.end) ? (input.end as string) : (input.start as string);
      if (last < (input.start as string)) throw new AppError(400, "The event ends before it starts.");
      b.isAllDay = true;
      b.start = { dateTime: `${input.start}T00:00:00`, timeZone: tz };
      b.end = { dateTime: `${addDay(last, 1)}T00:00:00`, timeZone: tz };
    } else {
      if (!isLocal(input.start)) throw new AppError(400, "Give start as YYYY-MM-DDTHH:mm (or a date with all_day).");
      let end = input.end as string | undefined;
      if (!isLocal(end)) {
        const mins = Number(input.durationMinutes) > 0 ? Math.min(Number(input.durationMinutes), 24 * 60 * 14) : 60;
        end = msToZoned(zonedToMs(input.start as string, tz) + mins * 60_000, tz);
      }
      if (zonedToMs(end!, tz) <= zonedToMs(input.start as string, tz)) throw new AppError(400, "The event ends before it starts.");
      b.isAllDay = false;
      b.start = { dateTime: `${input.start}:00`, timeZone: tz };
      b.end = { dateTime: `${end}:00`, timeZone: tz };
    }
  }
  if (input.location !== undefined) b.location = { displayName: str(input.location, 250) };
  if (input.notes !== undefined) b.body = { contentType: "text", content: str(input.notes, 8000) };
  if (Array.isArray(input.attendees))
    b.attendees = input.attendees
      .filter((x): x is string => typeof x === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x.trim()))
      .slice(0, 50)
      .map((address) => ({ emailAddress: { address: address.trim() }, type: "required" }));
  if (input.reminderMinutes === null) b.isReminderOn = false;
  else if (input.reminderMinutes !== undefined) {
    const m = Math.round(Number(input.reminderMinutes));
    if (!Number.isFinite(m) || m < 0 || m > 40320) throw new AppError(400, "Reminder must be 0–40320 minutes before.");
    b.isReminderOn = true;
    b.reminderMinutesBeforeStart = m;
  } else if (!partial) {
    b.isReminderOn = true;
    b.reminderMinutesBeforeStart = b.isAllDay ? 15 * 60 : 15; // all-day: 09:00 the day before
  }
  return { b, tz };
}

export async function createEvent(userId: number, input: EventInput) {
  const { b, tz } = body(input, false);
  const e = await graph(userId, "POST", `/me/events`, b);
  return toView(e!, tz);
}

const safeId = (id: unknown) => {
  if (typeof id !== "string" || !/^[A-Za-z0-9+/=_-]{10,400}$/.test(id)) throw new AppError(400, "Bad event id");
  return encodeURIComponent(id);
};

export async function updateEvent(userId: number, id: unknown, input: EventInput) {
  const { b, tz } = body(input, true);
  const e = await graph(userId, "PATCH", `/me/events/${safeId(id)}`, b);
  return toView(e!, tz);
}

export async function deleteEvent(userId: number, id: unknown) {
  await graph(userId, "DELETE", `/me/events/${safeId(id)}`);
}

/** Answers an invitation: accept, tentative or decline. */
export async function respond(userId: number, id: unknown, answer: unknown, comment?: unknown) {
  const kind = answer === "accept" ? "accept" : answer === "tentative" ? "tentativelyAccept" : answer === "decline" ? "decline" : "";
  if (!kind) throw new AppError(400, "Answer accept, tentative or decline.");
  await graph(userId, "POST", `/me/events/${safeId(id)}/${kind}`, { sendResponse: true, comment: str(comment, 500) });
}
