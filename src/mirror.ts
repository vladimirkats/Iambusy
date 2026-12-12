// Copies of I'm busy events in Outlook. Everyone who connected Microsoft 365 gets a calendar
// named "I'm busy" in their own Outlook, holding a copy of every I'm busy event they can see
// (their domains, shared ones included). I'm busy stays the source of truth: copies are
// rewritten from it, and Exchange's own reminders then show on the phone and in Outlook.
// Copies have no attendees, so Outlook never sends anything to anyone.
import { createHash } from "node:crypto";
import { db, type Row } from "./db.js";
import { AppError } from "./core.js";
import * as ms from "./microsoft.js";

export const CAL_NAME = "I'm busy";
const PAST_DAYS = 7;
const FUTURE_DAYS = 400;
const FULL_SYNC_EVERY = 15 * 60_000;
// One full pass does at most this many writes to Graph; the next pass continues.
const MAX_WRITES = 60;

const notFound = (e: unknown) => (e as AppError)?.status === 404;
const today = (offsetDays: number) => new Date(Date.now() + offsetDays * 86400_000).toISOString();

async function account(userId: number) {
  return db.one("SELECT user_id, mirror, mirror_calendar_id, mirror_synced_at FROM ms_accounts WHERE user_id = ?", userId);
}

/** The "I'm busy" calendar in the user's Outlook: the saved one, one with that name, or a new one. */
async function calendarId(userId: number, fresh = false): Promise<string> {
  const a = await account(userId);
  if (!a) throw new AppError(409, "Microsoft 365 isn't connected.");
  if (a.mirror_calendar_id && !fresh) return a.mirror_calendar_id;
  const found = (await ms.graph(userId, "GET", `/me/calendars?$select=id,name&$top=100`)) as Row;
  let id: string | undefined = (found?.value || []).find((c: Row) => c.name === CAL_NAME)?.id;
  if (!id) id = ((await ms.graph(userId, "POST", "/me/calendars", { name: CAL_NAME, color: "lightBlue" })) as Row).id;
  await db.run("UPDATE ms_accounts SET mirror_calendar_id = ? WHERE user_id = ?", id, userId);
  return id!;
}

// I'm busy events this user can see, in the window that gets copied.
const VISIBLE = `SELECT e.*, d.name AS domain_name FROM events e JOIN domains d ON d.id = e.domain_id
  WHERE (d.owner_id = ? OR EXISTS (SELECT 1 FROM domain_members m WHERE m.domain_id = d.id AND m.user_id = ?))
    AND ((e.all_day AND e.end_date >= ?) OR (NOT e.all_day AND e.end_at >= ?))
    AND ((e.all_day AND e.start_date <= ?) OR (NOT e.all_day AND e.start_at <= ?))`;

async function visibleEvents(userId: number, onlyId?: number): Promise<Row[]> {
  const from = today(-PAST_DAYS);
  const to = today(FUTURE_DAYS);
  return db.all(`${VISIBLE}${onlyId ? " AND e.id = ?" : ""}`, userId, userId, from.slice(0, 10), from, to.slice(0, 10), to, ...(onlyId ? [onlyId] : []));
}

const nextDay = (d: string) => {
  const x = new Date(d + "T12:00:00Z");
  x.setUTCDate(x.getUTCDate() + 1);
  return x.toISOString().slice(0, 10);
};

function copyOf(e: Row) {
  const notes = [e.notes, `— I'm busy · ${e.domain_name}`].filter(Boolean).join("\n\n");
  const when = e.all_day
    ? { isAllDay: true, start: { dateTime: `${e.start_date}T00:00:00`, timeZone: e.tz }, end: { dateTime: `${nextDay(e.end_date)}T00:00:00`, timeZone: e.tz } }
    : {
        isAllDay: false,
        start: { dateTime: new Date(e.start_at).toISOString().replace("Z", ""), timeZone: "UTC" },
        end: { dateTime: new Date(e.end_at).toISOString().replace("Z", ""), timeZone: "UTC" },
      };
  return {
    subject: e.title,
    body: { contentType: "text", content: notes },
    location: { displayName: e.location || "" },
    ...when,
    isReminderOn: e.reminder_minutes !== null,
    ...(e.reminder_minutes !== null ? { reminderMinutesBeforeStart: e.reminder_minutes } : {}),
    showAs: "busy",
  };
}
const fingerprint = (copy: unknown) => createHash("sha1").update(JSON.stringify(copy)).digest("hex");

async function writeCopy(userId: number, cal: string, e: Row, mirror: Row | undefined): Promise<boolean> {
  const copy = copyOf(e);
  const fp = fingerprint(copy);
  if (mirror && mirror.fp === fp) return false;
  if (mirror) {
    try {
      await ms.graph(userId, "PATCH", `/me/events/${encodeURIComponent(mirror.ms_event_id)}`, copy);
      await db.run("UPDATE event_mirrors SET fp = ? WHERE event_id = ? AND user_id = ?", fp, e.id, userId);
      return true;
    } catch (err) {
      if (!notFound(err)) throw err;
      // Deleted by hand in Outlook: make it again.
    }
  }
  const made = (await ms.graph(userId, "POST", `/me/calendars/${encodeURIComponent(cal)}/events`, copy)) as Row;
  await db.run(
    `INSERT INTO event_mirrors (event_id, user_id, ms_event_id, fp) VALUES (?, ?, ?, ?)
     ON CONFLICT (event_id, user_id) DO UPDATE SET ms_event_id = excluded.ms_event_id, fp = excluded.fp`,
    e.id,
    userId,
    made.id,
    fp,
  );
  return true;
}

async function dropCopy(userId: number, m: Row) {
  try {
    await ms.graph(userId, "DELETE", `/me/events/${encodeURIComponent(m.ms_event_id)}`);
  } catch (err) {
    if (!notFound(err)) throw err;
  }
  await db.run("DELETE FROM event_mirrors WHERE event_id = ? AND user_id = ?", m.event_id, userId);
}

// Runs fn with the user's calendar; if the calendar was deleted in Outlook, starts again with a new one.
async function withCalendar<T>(userId: number, fn: (cal: string) => Promise<T>): Promise<T> {
  const cal = await calendarId(userId);
  try {
    return await fn(cal);
  } catch (err) {
    if (!notFound(err)) throw err;
    const exists = await ms
      .graph(userId, "GET", `/me/calendars/${encodeURIComponent(cal)}?$select=id`)
      .then(() => true)
      .catch((e) => (notFound(e) ? false : true));
    if (exists) throw err;
    await db.run("DELETE FROM event_mirrors WHERE user_id = ?", userId);
    return fn(await calendarId(userId, true));
  }
}

async function noteResult(userId: number, err?: unknown) {
  const msg = err ? String((err as Error).message || err).slice(0, 300) : "";
  if (err) console.error("outlook copy failed", userId, msg);
  await db.run("UPDATE ms_accounts SET mirror_error = ? WHERE user_id = ?", msg, userId);
}

/** Brings one person's "I'm busy" calendar in line with I'm busy. */
export async function syncUser(userId: number, { force = false } = {}) {
  const a = await account(userId);
  if (!a || !a.mirror || !ms.msEnabled) return { skipped: true };
  if (!force && a.mirror_synced_at && Date.now() - Number(a.mirror_synced_at) < FULL_SYNC_EVERY) return { skipped: true };
  await db.run("UPDATE ms_accounts SET mirror_synced_at = ? WHERE user_id = ?", Date.now(), userId);
  try {
    const r = await withCalendar(userId, async (cal) => {
      // Copies that exist in Outlook right now: any we lost track of get made again.
      const present = new Set<string>();
      let page: Row | null = (await ms.graph(
        userId,
        "GET",
        `/me/calendars/${encodeURIComponent(cal)}/calendarView?startDateTime=${encodeURIComponent(today(-PAST_DAYS - 1))}&endDateTime=${encodeURIComponent(today(FUTURE_DAYS + 1))}&$select=id&$top=500`,
      )) as Row;
      for (let i = 0; page && i < 10; i++) {
        for (const v of page.value || []) present.add(v.id);
        page = page["@odata.nextLink"] ? ((await ms.graph(userId, "GET", page["@odata.nextLink"])) as Row) : null;
      }
      const events = await visibleEvents(userId);
      const mirrors = new Map((await db.all("SELECT * FROM event_mirrors WHERE user_id = ?", userId)).map((m) => [m.event_id, m]));
      let writes = 0;
      let made = 0;
      let removed = 0;
      for (const e of events) {
        if (writes >= MAX_WRITES) break;
        let m = mirrors.get(e.id);
        mirrors.delete(e.id);
        if (m && !present.has(m.ms_event_id)) {
          await db.run("DELETE FROM event_mirrors WHERE event_id = ? AND user_id = ?", e.id, userId);
          m = undefined;
        }
        if (await writeCopy(userId, cal, e, m)) {
          writes++;
          made++;
        }
      }
      // Whatever is left is outside the window (kept as history) or no longer visible to this person
      // (deleted, moved to a domain they're not in, or they left the domain): those copies go.
      const stillSeen = new Set(
        (
          await db.all(
            `SELECT e.id FROM events e JOIN domains d ON d.id = e.domain_id WHERE e.id = ANY(?::int[])
               AND (d.owner_id = ? OR EXISTS (SELECT 1 FROM domain_members m WHERE m.domain_id = d.id AND m.user_id = ?))`,
            [...mirrors.keys()],
            userId,
            userId,
          )
        ).map((r) => r.id),
      );
      for (const m of mirrors.values()) {
        if (stillSeen.has(m.event_id)) continue;
        if (writes >= MAX_WRITES) break;
        await dropCopy(userId, m);
        writes++;
        removed++;
      }
      return { written: made, removed, more: writes >= MAX_WRITES };
    });
    await noteResult(userId);
    if (r.more) await db.run("UPDATE ms_accounts SET mirror_synced_at = 0 WHERE user_id = ?", userId);
    return r;
  } catch (err) {
    await noteResult(userId, err);
    return { error: String((err as Error).message) };
  }
}

/**
 * After an I'm busy event changed: update the copies of everyone who can see it now or had a copy.
 * Never throws; a failed copy is caught up by the next full pass.
 */
export async function syncEvent(eventId: number) {
  if (!ms.msEnabled) return;
  const users = await db.all(
    `SELECT a.user_id FROM ms_accounts a WHERE a.mirror AND (
       EXISTS (SELECT 1 FROM event_mirrors m WHERE m.event_id = ? AND m.user_id = a.user_id)
       OR EXISTS (SELECT 1 FROM events e JOIN domains d ON d.id = e.domain_id WHERE e.id = ?
         AND (d.owner_id = a.user_id OR EXISTS (SELECT 1 FROM domain_members dm WHERE dm.domain_id = d.id AND dm.user_id = a.user_id))))`,
    eventId,
    eventId,
  );
  await Promise.all(
    users.map(async ({ user_id: userId }) => {
      try {
        await withCalendar(userId, async (cal) => {
          const [e] = await visibleEvents(userId, eventId);
          const m = await db.one("SELECT * FROM event_mirrors WHERE event_id = ? AND user_id = ?", eventId, userId);
          if (e) await writeCopy(userId, cal, e, m || undefined);
          else if (m) await dropCopy(userId, m);
        });
        await noteResult(userId);
      } catch (err) {
        await noteResult(userId, err);
      }
    }),
  );
}

/** Turns copies on or off. Off removes the "I'm busy" calendar from Outlook. */
export async function setEnabled(userId: number, on: boolean) {
  const a = await account(userId);
  if (!a) throw new AppError(409, "Connect Microsoft 365 first.");
  if (on) {
    await db.run("UPDATE ms_accounts SET mirror = true, mirror_synced_at = 0 WHERE user_id = ?", userId);
    return syncUser(userId, { force: true });
  }
  await teardown(userId);
  await db.run("UPDATE ms_accounts SET mirror = false WHERE user_id = ?", userId);
  return { removed: true };
}

/** Removes the "I'm busy" calendar and its copies (when turning copies off or disconnecting). Best effort. */
export async function teardown(userId: number) {
  const a = await account(userId);
  if (a?.mirror_calendar_id) {
    await ms.graph(userId, "DELETE", `/me/calendars/${encodeURIComponent(a.mirror_calendar_id)}`).catch((err) => {
      if (!notFound(err)) console.error("outlook calendar delete failed", userId, (err as Error).message);
    });
  }
  await db.run("DELETE FROM event_mirrors WHERE user_id = ?", userId);
  if (a) await db.run("UPDATE ms_accounts SET mirror_calendar_id = NULL, mirror_error = '' WHERE user_id = ?", userId);
}

export async function mirrorStatus(userId: number) {
  const a = await db.one("SELECT mirror, mirror_error, mirror_synced_at FROM ms_accounts WHERE user_id = ?", userId);
  if (!a) return null;
  const n = await db.one("SELECT count(*)::int AS n FROM event_mirrors WHERE user_id = ?", userId);
  return { enabled: a.mirror, copies: n!.n, error: a.mirror_error || null, syncedAt: Number(a.mirror_synced_at) || null };
}
