// I'm busy's own calendar. Events live here, belong to a domain and are seen by everyone in it,
// like tasks. Other calendars are shown next to them: the user's Microsoft 365 calendar and any
// calendar subscription by link (.ics, read-only).
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import ical from "node-ical";
import { db, type Row } from "./db.js";
import { AppError, str, isDate, idOf, domainRole, listDomains, COLOR } from "./core.js";
import * as ms from "./microsoft.js";
import { zonedToMs, msToZoned, validTz, isLocal } from "./microsoft.js";
import { syncEvent } from "./mirror.js";
import { cleanAttendees, sendInvites, invitesEnabled, InviteError, type InviteEvent, type SendResult } from "./invite.js";

const addDay = (ymd: string, n: number) => {
  const d = new Date(ymd + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** One event in the merged calendar, whatever its source. */
export interface CalEvent {
  id: string; // "ib-<n>" for I'm busy events, "ics-<source>-<uid>" for subscriptions, Graph id for Microsoft
  source: string; // "imbusy" | "microsoft" | "ics-<id>"
  sourceName: string;
  color: string;
  editable: boolean;
  title: string;
  allDay: boolean;
  start: string;
  end: string;
  location: string;
  notes: string;
  reminderMinutes: number | null;
  domainId?: number;
  domainName?: string;
  createdBy?: string;
  // Microsoft only
  organizer?: string | null;
  isOrganizer?: boolean;
  response?: string | null;
  cancelled?: boolean;
  onlineUrl?: string | null;
  attendees?: string[];
  webLink?: string;
  // I'm busy only: what happened to the email invitations of the last change
  invites?: SendResult;
}

// ---------- I'm busy events ----------
export interface NativeInput {
  domainId?: unknown;
  title?: unknown;
  start?: unknown; // YYYY-MM-DDTHH:mm, or YYYY-MM-DD with allDay
  end?: unknown;
  durationMinutes?: unknown;
  allDay?: unknown;
  location?: unknown;
  notes?: unknown;
  reminderMinutes?: unknown;
  timezone?: unknown;
  attendees?: unknown; // emails to invite; on update, the full new list
}

function attendeesOf(v: unknown, organizer: string) {
  try {
    return cleanAttendees(v, organizer);
  } catch (e) {
    if (e instanceof InviteError) throw new AppError(400, e.message);
    throw e;
  }
}

async function organizerOf(e: Row) {
  const u = (await db.one("SELECT name, email FROM users WHERE id = ?", e.creator_id))!;
  return { name: u.name || u.email, email: u.email as string };
}

const inviteView = (e: Row): InviteEvent => ({
  id: e.id,
  sequence: e.sequence,
  title: e.title,
  notes: e.notes,
  location: e.location,
  allDay: e.all_day,
  startAt: e.start_at ? new Date(e.start_at).toISOString() : null,
  endAt: e.end_at ? new Date(e.end_at).toISOString() : null,
  startDate: e.start_date,
  endDate: e.end_date,
  tz: e.tz,
});

const merge = (a: SendResult, b: SendResult): SendResult => ({ sent: [...a.sent, ...b.sent], failed: [...a.failed, ...b.failed] });

function times(input: NativeInput) {
  const tz = validTz(input.timezone);
  const allDay = input.allDay === true || (isDate(input.start) && input.allDay !== false);
  if (allDay) {
    if (!isDate(input.start)) throw new AppError(400, "For an all-day event give start as YYYY-MM-DD.");
    const last = isDate(input.end) ? (input.end as string) : (input.start as string);
    if (last < (input.start as string)) throw new AppError(400, "The event ends before it starts.");
    return { all_day: true, start_date: input.start as string, end_date: last, start_at: null, end_at: null, tz };
  }
  if (!isLocal(input.start)) throw new AppError(400, "Give start as YYYY-MM-DDTHH:mm (or a date with all_day).");
  const startMs = zonedToMs(input.start as string, tz);
  let endMs: number;
  if (isLocal(input.end)) endMs = zonedToMs(input.end as string, tz);
  else {
    const mins = Number(input.durationMinutes) > 0 ? Math.min(Number(input.durationMinutes), 24 * 60 * 14) : 60;
    endMs = startMs + mins * 60_000;
  }
  if (endMs <= startMs) throw new AppError(400, "The event ends before it starts.");
  return { all_day: false, start_date: null, end_date: null, start_at: new Date(startMs).toISOString(), end_at: new Date(endMs).toISOString(), tz };
}

function reminder(v: unknown, allDay: boolean, partial: boolean): number | null | undefined {
  if (v === null) return null;
  if (v === undefined) return partial ? undefined : allDay ? 15 * 60 : 15;
  const m = Math.round(Number(v));
  if (!Number.isFinite(m) || m < 0 || m > 40320) throw new AppError(400, "Reminder must be 0–40320 minutes before.");
  return m;
}

export const nativeId = (id: number) => `ib-${id}`;
export const parseNativeId = (v: unknown) => {
  const m = typeof v === "string" ? /^ib-(\d+)$/.exec(v) : null;
  return m ? idOf(m[1]) : 0;
};

async function mustEvent(userId: number, id: number) {
  const e = await db.one("SELECT * FROM events WHERE id = ?", id);
  if (!e || !(await domainRole(userId, e.domain_id))) throw new AppError(404, "Event not found");
  return e;
}

export async function createNative(userId: number, input: NativeInput) {
  const domainId = idOf(input.domainId);
  if (!(await domainRole(userId, domainId))) throw new AppError(404, "Domain not found");
  const title = str(input.title, 250);
  if (!title) throw new AppError(400, "Give the event a title.");
  const t = times(input);
  const me = (await db.one("SELECT name, email FROM users WHERE id = ?", userId))!;
  const attendees = attendeesOf(input.attendees, me.email);
  if (attendees.length && !invitesEnabled) throw new AppError(409, "Email isn't set up for this app, so it can't send invitations.");
  const row = await db.one(
    `INSERT INTO events (domain_id, creator_id, title, notes, location, all_day, start_at, end_at, start_date, end_date, tz, reminder_minutes, attendees)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    domainId,
    userId,
    title,
    str(input.notes, 8000),
    str(input.location, 250),
    t.all_day,
    t.start_at,
    t.end_at,
    t.start_date,
    t.end_date,
    t.tz,
    reminder(input.reminderMinutes, t.all_day, false),
    attendees,
  );
  await syncEvent(row!.id);
  const view = (await getNative(userId, row!.id, t.tz))!;
  if (attendees.length) view.invites = await sendInvites("REQUEST", inviteView(row!), { name: me.name || me.email, email: me.email }, attendees);
  return view;
}

export async function updateNative(userId: number, id: number, input: NativeInput) {
  const e = await mustEvent(userId, id);
  const sets: string[] = [];
  const vals: unknown[] = [];
  const set = (c: string, v: unknown) => {
    sets.push(`${c} = ?`);
    vals.push(v);
  };
  if (input.title !== undefined) {
    const t = str(input.title, 250);
    if (!t) throw new AppError(400, "Give the event a title.");
    set("title", t);
  }
  if (input.notes !== undefined) set("notes", str(input.notes, 8000));
  if (input.location !== undefined) set("location", str(input.location, 250));
  if (input.start !== undefined) {
    const t = times(input);
    for (const [k, v] of Object.entries(t)) set(k, v);
  }
  const r = reminder(input.reminderMinutes, input.start !== undefined ? isDate(input.start) : e.all_day, true);
  if (r !== undefined) set("reminder_minutes", r);
  const organizer = await organizerOf(e);
  const before: string[] = e.attendees || [];
  const after = input.attendees !== undefined ? attendeesOf(input.attendees, organizer.email) : before;
  if (after.some((a) => !before.includes(a)) && !invitesEnabled) throw new AppError(409, "Email isn't set up for this app, so it can't send invitations.");
  if (input.attendees !== undefined) set("attendees", after);
  if (input.domainId !== undefined) {
    const target = idOf(input.domainId);
    if (!(await domainRole(userId, target))) throw new AppError(403, "You can't move this event there.");
    set("domain_id", target);
  }
  // Guests hear about changes to what, when and where — not about reminders or domains.
  const changed = ["title", "location", "notes", "start_at", "end_at", "start_date", "end_date", "all_day"].some((c) =>
    sets.includes(`${c} = ?`),
  );
  if (changed && (before.length || after.length)) set("sequence", e.sequence + 1);
  if (sets.length) {
    set("updated_at", new Date().toISOString());
    await db.run(`UPDATE events SET ${sets.join(", ")} WHERE id = ?`, ...vals, id);
  }
  if (sets.length) await syncEvent(id);
  const view = (await getNative(userId, id, validTz(input.timezone)))!;
  const fresh = (await db.one("SELECT * FROM events WHERE id = ?", id))!;
  const added = after.filter((a) => !before.includes(a));
  const removed = before.filter((a) => !after.includes(a));
  const kept = after.filter((a) => before.includes(a));
  let sent: SendResult = { sent: [], failed: [] };
  if (added.length) sent = merge(sent, await sendInvites("REQUEST", inviteView(fresh), organizer, added));
  if (changed && kept.length) sent = merge(sent, await sendInvites("REQUEST", inviteView(fresh), organizer, kept, { update: true }));
  if (removed.length) sent = merge(sent, await sendInvites("CANCEL", { ...inviteView(fresh), sequence: fresh.sequence + 1 }, organizer, removed));
  if (sent.sent.length || sent.failed.length) view.invites = sent;
  return view;
}

export async function deleteNative(userId: number, id: number): Promise<SendResult | undefined> {
  const e = await mustEvent(userId, id);
  await db.run("DELETE FROM events WHERE id = ?", id);
  await syncEvent(id);
  if (e.attendees?.length) return sendInvites("CANCEL", { ...inviteView(e), sequence: e.sequence + 1 }, await organizerOf(e), e.attendees);
}

function nativeView(e: Row, tz: string): CalEvent {
  return {
    id: nativeId(e.id),
    source: "imbusy",
    sourceName: "I'm busy",
    color: e.domain_color,
    editable: true,
    title: e.title,
    allDay: e.all_day,
    start: e.all_day ? e.start_date : msToZoned(new Date(e.start_at).getTime(), tz),
    end: e.all_day ? e.end_date : msToZoned(new Date(e.end_at).getTime(), tz),
    location: e.location,
    notes: e.notes,
    reminderMinutes: e.reminder_minutes,
    domainId: e.domain_id,
    domainName: e.domain_name,
    createdBy: e.creator_name,
    attendees: e.attendees || [],
  };
}

const NATIVE_SELECT = `SELECT e.*, d.name AS domain_name, d.color AS domain_color, u.name AS creator_name
  FROM events e JOIN domains d ON d.id = e.domain_id JOIN users u ON u.id = e.creator_id
  WHERE (d.owner_id = ? OR EXISTS (SELECT 1 FROM domain_members m WHERE m.domain_id = d.id AND m.user_id = ?))`;

export async function getNative(userId: number, id: number, tz: string) {
  const e = await db.one(`${NATIVE_SELECT} AND e.id = ?`, userId, userId, id);
  return e ? nativeView(e, tz) : null;
}

async function listNative(userId: number, from: string, to: string, tz: string) {
  const startMs = zonedToMs(from + "T00:00", tz);
  const endMs = zonedToMs(addDay(to, 1) + "T00:00", tz);
  const rows = await db.all(
    `${NATIVE_SELECT} AND ((e.all_day AND e.start_date <= ? AND e.end_date >= ?) OR (NOT e.all_day AND e.start_at < ? AND e.end_at > ?))
     ORDER BY e.all_day DESC, e.start_at, e.start_date, e.id`,
    userId,
    userId,
    to,
    from,
    new Date(endMs).toISOString(),
    new Date(startMs).toISOString(),
  );
  return rows.map((e) => nativeView(e, tz));
}

// ---------- subscriptions by link (.ics) ----------
const PALETTE = ["#0e9fb8", "#d6409f", "#e08a00", "#8e4ec6", "#12a594", "#3e63dd"];

function privateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  return v === "::1" || v === "::" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80") || (v.startsWith("::ffff:") && privateAddress(v.slice(7)));
}

// Tests point subscriptions at a local server.
const ALLOW_PRIVATE = (process.env.ICS_ALLOW_PRIVATE || "") === "1";

function normalizeUrl(raw: unknown) {
  let s = str(raw, 2000);
  if (/^webcals?:\/\//i.test(s)) s = s.replace(/^webcals?:/i, "https:");
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new AppError(400, "That isn't a link. Paste the calendar's subscription address (it usually ends in .ics).");
  }
  if (u.protocol !== "https:" && !(ALLOW_PRIVATE && u.protocol === "http:")) throw new AppError(400, "Use an https:// or webcal:// link.");
  if (u.username || u.password) throw new AppError(400, "Links with a user name or password aren't supported.");
  return u;
}

async function fetchIcs(raw: string) {
  let u = normalizeUrl(raw);
  for (let hop = 0; hop < 4; hop++) {
    if (!ALLOW_PRIVATE) {
      const addrs = await lookup(u.hostname, { all: true }).catch(() => []);
      if (!addrs.length) throw new AppError(400, "Couldn't find that calendar's server.");
      if (addrs.some((a) => privateAddress(a.address))) throw new AppError(400, "That address isn't allowed.");
    }
    const res = await fetch(u, { redirect: "manual", signal: AbortSignal.timeout(10_000), headers: { Accept: "text/calendar, */*" } });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      u = normalizeUrl(new URL(res.headers.get("location")!, u).toString());
      continue;
    }
    if (!res.ok) throw new AppError(502, `The calendar's server answered ${res.status}.`);
    const len = Number(res.headers.get("content-length") || 0);
    if (len > 5_000_000) throw new AppError(400, "That calendar is too big (over 5 MB).");
    const text = await res.text();
    if (text.length > 5_000_000) throw new AppError(400, "That calendar is too big (over 5 MB).");
    if (!text.includes("BEGIN:VCALENDAR")) throw new AppError(400, "That link doesn't return a calendar.");
    return text;
  }
  throw new AppError(502, "Too many redirects.");
}

const icsCache = new Map<number, { at: number; data: ReturnType<typeof ical.sync.parseICS> }>();

async function icsData(source: Row, force = false) {
  const hit = icsCache.get(source.id);
  if (hit && !force && Date.now() - hit.at < 10 * 60_000) return hit.data;
  const url = source.url_sealed ? ms.openSecret(source.url_sealed) : source.url;
  try {
    const data = ical.sync.parseICS(await fetchIcs(url));
    icsCache.set(source.id, { at: Date.now(), data });
    await db.run("UPDATE calendar_sources SET last_error = '', fetched_at = now() WHERE id = ?", source.id);
    return data;
  } catch (e) {
    const msg = e instanceof AppError ? e.message : "Couldn't read the calendar.";
    await db.run("UPDATE calendar_sources SET last_error = ? WHERE id = ?", msg, source.id);
    if (hit) return hit.data;
    throw new AppError(502, msg);
  }
}

const pv = (v: unknown) => (typeof v === "string" ? v : v && typeof v === "object" && "val" in (v as any) ? String((v as any).val) : "");
const localYmd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

function icsEvents(source: Row, data: Record<string, any>, from: string, to: string, tz: string): CalEvent[] {
  const fromD = new Date(zonedToMs(from + "T00:00", tz) - 86400_000);
  const toD = new Date(zonedToMs(addDay(to, 1) + "T00:00", tz) + 86400_000);
  const out: CalEvent[] = [];
  for (const [key, comp] of Object.entries(data)) {
    if (!comp || (comp as any).type !== "VEVENT" || (comp as any).recurrenceid) continue;
    let instances;
    try {
      instances = ical.expandRecurringEvent(comp as any, { from: fromD, to: toD, expandOngoing: true, maxIterations: 5000 });
    } catch {
      continue;
    }
    for (const inst of instances) {
      const ev = inst.event as any;
      if (ev.status === "CANCELLED") continue;
      const allDay = inst.isFullDay;
      let start: string, end: string;
      if (allDay) {
        start = localYmd(inst.start);
        const endD = inst.end && inst.end.getTime() > inst.start.getTime() ? inst.end : null;
        end = endD ? addDay(localYmd(endD), -1) : start;
        if (end < start) end = start;
        if (start > to || end < from) continue;
      } else {
        const s = inst.start.getTime();
        const e = inst.end ? inst.end.getTime() : s + 3600_000;
        if (s >= zonedToMs(addDay(to, 1) + "T00:00", tz) || e <= zonedToMs(from + "T00:00", tz)) continue;
        start = msToZoned(s, tz);
        end = msToZoned(e, tz);
      }
      out.push({
        id: `ics-${source.id}-${String(ev.uid || key).slice(0, 120)}-${inst.start.getTime()}`,
        source: `ics-${source.id}`,
        sourceName: source.name,
        color: source.color,
        editable: false,
        title: pv(inst.summary) || "(no title)",
        allDay,
        start,
        end,
        location: pv(ev.location),
        notes: pv(ev.description).slice(0, 2000),
        reminderMinutes: null,
      });
    }
  }
  return out;
}

/** Where new events go by default. Outlook only while it is connected; the domain only while the user can still see it. */
export async function defaults(userId: number) {
  const u = (await db.one("SELECT default_calendar, default_domain_id FROM users WHERE id = ?", userId))!;
  const msStatus = await ms.status(userId);
  const calendar: "imbusy" | "microsoft" = u.default_calendar === "microsoft" && msStatus.connected ? "microsoft" : "imbusy";
  let domainId: number | null = u.default_domain_id && (await domainRole(userId, u.default_domain_id)) ? u.default_domain_id : null;
  if (!domainId) {
    const ds = await listDomains(userId);
    domainId = (ds.find((d) => d.role === "owner" && d.name === "Personal") || ds[0])?.id ?? null;
  }
  return { calendar, domainId, msStatus };
}

export async function setDefaults(userId: number, input: { calendar?: unknown; domainId?: unknown }) {
  if (input.calendar !== undefined) {
    if (input.calendar !== "imbusy" && input.calendar !== "microsoft") throw new AppError(400, "Only I'm busy or Outlook can be the default: subscribed calendars are read-only.");
    if (input.calendar === "microsoft" && !(await ms.status(userId)).connected) throw new AppError(409, "Connect Microsoft 365 first.");
    await db.run("UPDATE users SET default_calendar = ? WHERE id = ?", input.calendar, userId);
  }
  if (input.domainId !== undefined) {
    const id = idOf(input.domainId);
    if (!(await domainRole(userId, id))) throw new AppError(404, "Domain not found");
    await db.run("UPDATE users SET default_domain_id = ? WHERE id = ?", id, userId);
  }
}

export async function listSources(userId: number) {
  const d = await defaults(userId);
  const msStatus = d.msStatus;
  const rows = await db.all("SELECT id, kind, name, color, visible, last_error FROM calendar_sources WHERE user_id = ? ORDER BY id", userId);
  const msRow = rows.find((r) => r.kind === "microsoft");
  const out = [{ id: "imbusy", kind: "imbusy", name: "I'm busy", color: "", visible: true, error: "", isDefault: d.calendar === "imbusy" }];
  if (msStatus.connected)
    out.push({ id: "microsoft", kind: "microsoft", name: msStatus.email || "Microsoft 365", color: msRow?.color || "#0f6cbd", visible: msRow ? msRow.visible : true, error: msRow?.last_error || "", isDefault: d.calendar === "microsoft" });
  for (const r of rows.filter((x) => x.kind === "ics"))
    out.push({ id: `ics-${r.id}`, kind: "ics", name: r.name, color: r.color, visible: r.visible, error: r.last_error, isDefault: false });
  return { sources: out, microsoft: msStatus, defaultCalendar: d.calendar, defaultDomainId: d.domainId };
}

export async function addIcsSource(userId: number, input: { name?: unknown; url?: unknown; color?: unknown }) {
  const u = normalizeUrl(input.url);
  const count = (await db.one("SELECT count(*)::int AS n FROM calendar_sources WHERE user_id = ? AND kind = 'ics'", userId))!.n;
  if (count >= 10) throw new AppError(400, "You can add up to 10 calendar links.");
  const text = await fetchIcs(u.toString());
  const parsed = ical.sync.parseICS(text) as any;
  const name = str(input.name, 60) || str(pv(parsed.vcalendar?.["WR-CALNAME"]), 60) || u.hostname;
  const color = typeof input.color === "string" && COLOR.test(input.color) ? input.color : PALETTE[count % PALETTE.length];
  // The link often works as a password to the calendar: keep it encrypted when the server has a key.
  const sealed = ms.canSeal() ? ms.sealSecret(u.toString()) : null;
  const row = await db.one(
    "INSERT INTO calendar_sources (user_id, kind, name, color, url, url_sealed) VALUES (?, 'ics', ?, ?, ?, ?) RETURNING id",
    userId,
    name,
    color,
    sealed ? "" : u.toString(),
    sealed,
  );
  icsCache.set(row!.id, { at: Date.now(), data: parsed });
  return { id: `ics-${row!.id}`, name, color };
}

export async function updateSource(userId: number, id: unknown, input: { visible?: unknown; name?: unknown; color?: unknown }) {
  let row: Row | undefined;
  if (id === "microsoft") {
    row = await db.one("SELECT * FROM calendar_sources WHERE user_id = ? AND kind = 'microsoft'", userId);
    if (!row) row = await db.one("INSERT INTO calendar_sources (user_id, kind, name, color) VALUES (?, 'microsoft', 'Microsoft 365', '#0f6cbd') RETURNING *", userId);
  } else {
    const n = typeof id === "string" && /^ics-\d+$/.test(id) ? Number(id.slice(4)) : 0;
    row = await db.one("SELECT * FROM calendar_sources WHERE id = ? AND user_id = ? AND kind = 'ics'", n, userId);
  }
  if (!row) throw new AppError(404, "Calendar not found");
  if (typeof input.visible === "boolean") await db.run("UPDATE calendar_sources SET visible = ? WHERE id = ?", input.visible, row.id);
  const name = str(input.name, 60);
  if (name && row.kind === "ics") await db.run("UPDATE calendar_sources SET name = ? WHERE id = ?", name, row.id);
  if (typeof input.color === "string" && COLOR.test(input.color)) await db.run("UPDATE calendar_sources SET color = ? WHERE id = ?", input.color, row.id);
}

export async function deleteSource(userId: number, id: unknown) {
  const n = typeof id === "string" && /^ics-\d+$/.test(id) ? Number(id.slice(4)) : 0;
  const r = await db.one("DELETE FROM calendar_sources WHERE id = ? AND user_id = ? AND kind = 'ics' RETURNING id", n, userId);
  if (!r) throw new AppError(404, "Calendar not found");
  icsCache.delete(n);
}

// ---------- the merged calendar ----------
export async function listAll(userId: number, from: string, to: string, tzIn?: string, opts: { onlyVisible?: boolean } = {}) {
  if (!isDate(from) || !isDate(to) || to < from) throw new AppError(400, "Give from and to as YYYY-MM-DD.");
  if (Date.parse(to) - Date.parse(from) > 92 * 86400_000) throw new AppError(400, "Ask for at most 3 months at a time.");
  const tz = validTz(tzIn);
  const onlyVisible = opts.onlyVisible !== false;
  const { sources, defaultCalendar, defaultDomainId } = await listSources(userId);
  const visible = (id: string) => !onlyVisible || sources.find((s) => s.id === id)?.visible !== false;
  const errors: { source: string; error: string }[] = [];
  const parts: Promise<CalEvent[]>[] = [listNative(userId, from, to, tz)];
  if (sources.some((s) => s.id === "microsoft") && visible("microsoft")) {
    const msColor = sources.find((s) => s.id === "microsoft")!.color;
    parts.push(
      ms.listEvents(userId, from, to, tz).then(
        (list) =>
          list.map((e) => ({ ...e, source: "microsoft", sourceName: sources.find((s) => s.id === "microsoft")!.name, color: msColor, editable: e.isOrganizer && !e.cancelled })),
        (e) => {
          errors.push({ source: "microsoft", error: e instanceof AppError ? e.message : "Couldn't read the Microsoft calendar." });
          return [];
        },
      ),
    );
  }
  const icsRows = await db.all("SELECT * FROM calendar_sources WHERE user_id = ? AND kind = 'ics' ORDER BY id", userId);
  for (const r of icsRows) {
    if (!visible(`ics-${r.id}`)) continue;
    parts.push(
      icsData(r).then(
        (data) => icsEvents(r, data as any, from, to, tz),
        (e) => {
          errors.push({ source: `ics-${r.id}`, error: e instanceof AppError ? e.message : "Couldn't read the calendar." });
          return [];
        },
      ),
    );
  }
  const events = (await Promise.all(parts)).flat();
  events.sort((a, b) => (a.allDay !== b.allDay ? (a.allDay ? -1 : 1) : a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  return { timezone: tz, from, to, sources, defaultCalendar, defaultDomainId, events, errors };
}

/** Domains a new event can go to (owned or shared). */
export const eventDomains = (userId: number) => listDomains(userId);
