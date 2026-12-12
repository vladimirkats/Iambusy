// Email invitations for I'm busy's own events. They go out from the app's mailbox (SMTP_USER)
// as "<person> via I'm busy", with the person as organizer and Reply-To, and carry the event
// as an iCalendar invitation, so Gmail, Outlook and Apple Mail show Accept / Decline and the
// answers go back to the person who sent it.
import { emailEnabled, sendRaw, emailHeader } from "./mail.js";

export interface InviteEvent {
  id: number;
  sequence: number;
  title: string;
  notes: string;
  location: string;
  allDay: boolean;
  startAt: string | null; // ISO, timed events
  endAt: string | null;
  startDate: string | null; // YYYY-MM-DD, all-day events (end inclusive)
  endDate: string | null;
  tz: string;
}
export interface Person {
  name: string;
  email: string;
}

export const invitesEnabled = emailEnabled;

const EMAIL = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

/** Clean list of attendee emails: lower-case, unique, valid, at most 30. */
export function cleanAttendees(v: unknown, organizer?: string): string[] {
  const raw = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,;\s]+/) : [];
  const out: string[] = [];
  for (const x of raw) {
    if (typeof x !== "string") continue;
    const e = x.trim().toLowerCase();
    if (!e) continue;
    if (!EMAIL.test(e) || e.length > 254) throw new InviteError(`"${x}" doesn't look like an email address.`);
    if (e !== organizer?.toLowerCase() && !out.includes(e)) out.push(e);
  }
  if (out.length > 30) throw new InviteError("Invite at most 30 people at once.");
  return out;
}
export class InviteError extends Error {}

const icsText = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const icsParam = (s: string) => `"${s.replace(/["\r\n]/g, "")}"`;
const utc = (iso: string) => iso.replace(/[-:]/g, "").replace(/\.\d+/, "").replace(/Z?$/, "Z");
const ymd = (d: string) => d.replace(/-/g, "");
const nextDay = (d: string) => {
  const x = new Date(d + "T12:00:00Z");
  x.setUTCDate(x.getUTCDate() + 1);
  return x.toISOString().slice(0, 10);
};

// Lines longer than 75 octets are folded (RFC 5545 3.1), without splitting a UTF-8 character.
function fold(line: string) {
  const out: string[] = [];
  let cur = "";
  let bytes = 0;
  for (const ch of line) {
    const b = Buffer.byteLength(ch);
    if (bytes + b > (out.length ? 74 : 75)) {
      out.push(cur);
      cur = "";
      bytes = 0;
    }
    cur += ch;
    bytes += b;
  }
  out.push(cur);
  return out.join("\r\n ");
}

export function buildIcs(method: "REQUEST" | "CANCEL", e: InviteEvent, organizer: Person, attendees: string[], host: string) {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//I'm busy//Calendar//EN",
    "CALSCALE:GREGORIAN",
    `METHOD:${method}`,
    "BEGIN:VEVENT",
    `UID:ib-${e.id}@${host}`,
    `SEQUENCE:${e.sequence}`,
    `DTSTAMP:${utc(new Date().toISOString())}`,
    ...(e.allDay
      ? [`DTSTART;VALUE=DATE:${ymd(e.startDate!)}`, `DTEND;VALUE=DATE:${ymd(nextDay(e.endDate!))}`]
      : [`DTSTART:${utc(e.startAt!)}`, `DTEND:${utc(e.endAt!)}`]),
    `SUMMARY:${icsText(e.title)}`,
    ...(e.location ? [`LOCATION:${icsText(e.location)}`] : []),
    ...(e.notes ? [`DESCRIPTION:${icsText(e.notes)}`] : []),
    `ORGANIZER;CN=${icsParam(organizer.name)}:mailto:${organizer.email}`,
    ...attendees.map((a) => `ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${a}`),
    `STATUS:${method === "CANCEL" ? "CANCELLED" : "CONFIRMED"}`,
    "TRANSP:OPAQUE",
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return lines.map(fold).join("\r\n") + "\r\n";
}

function when(e: InviteEvent) {
  const opts: Intl.DateTimeFormatOptions = { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: e.tz };
  if (e.allDay) {
    const f = (d: string) => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { ...opts, timeZone: "UTC" });
    return e.startDate === e.endDate ? `${f(e.startDate!)} (all day)` : `${f(e.startDate!)} – ${f(e.endDate!)}`;
  }
  const s = new Date(e.startAt!);
  const en = new Date(e.endAt!);
  const t = (d: Date) => d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: e.tz });
  return `${s.toLocaleDateString("en-GB", opts)}, ${t(s)}–${t(en)} (${e.tz})`;
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export interface SendResult {
  sent: string[];
  failed: string[];
}

/** Sends one invitation (or cancellation) to each attendee. Never throws: failures are returned. */
export async function sendInvites(
  method: "REQUEST" | "CANCEL",
  e: InviteEvent,
  organizer: Person,
  attendees: string[],
  opts: { update?: boolean } = {},
): Promise<SendResult> {
  const res: SendResult = { sent: [], failed: [] };
  if (!attendees.length) return res;
  if (!invitesEnabled) {
    res.failed.push(...attendees);
    return res;
  }
  const host = hostName();
  const ics = buildIcs(method, e, organizer, attendees, host);
  const verb = method === "CANCEL" ? "Cancelled" : opts.update ? "Updated invitation" : "Invitation";
  const subject = `${verb}: ${e.title} — ${when(e)}`;
  const lines = [
    method === "CANCEL" ? `${organizer.name} cancelled this event.` : `${organizer.name} invites you.`,
    "",
    e.title,
    when(e),
    ...(e.location ? [`Where: ${e.location}`] : []),
    ...(e.notes ? ["", e.notes] : []),
  ];
  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:480px;color:#1c1c28">
${emailHeader()}
<p>${esc(method === "CANCEL" ? `${organizer.name} cancelled this event.` : `${organizer.name} invites you.`)}</p>
<div style="font-size:18px;font-weight:700;${method === "CANCEL" ? "text-decoration:line-through;" : ""}">${esc(e.title)}</div>
<div style="margin:6px 0">${esc(when(e))}</div>
${e.location ? `<div>Where: ${esc(e.location)}</div>` : ""}
${e.notes ? `<p style="white-space:pre-wrap;color:#55556a">${esc(e.notes)}</p>` : ""}
<p style="color:#8a8aa0;font-size:12px;margin-top:20px">Sent with I&#39;m busy on behalf of ${esc(organizer.name)} (${esc(organizer.email)}). Replies go to ${esc(organizer.email)}.</p></div>`;
  for (const to of attendees) {
    try {
      await sendRaw({
        fromName: `${organizer.name} via I'm busy`,
        replyTo: `"${organizer.name.replace(/"/g, "")}" <${organizer.email}>`,
        to,
        subject,
        text: lines.join("\n"),
        html,
        icalEvent: { method, content: ics, filename: method === "CANCEL" ? "cancel.ics" : "invite.ics" },
      });
      res.sent.push(to);
    } catch (err) {
      console.error("invite email failed", to, (err as Error).message);
      res.failed.push(to);
    }
  }
  return res;
}

function hostName() {
  try {
    return new URL(process.env.APP_URL || "https://iambusy.app").hostname;
  } catch {
    return "iambusy.app";
  }
}
