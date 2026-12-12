// Calendar test: a local stand-in for Microsoft sign-in and Graph, then the smoke test plus the calendar flow.
// Usage: npm run build && DATABASE_URL=postgresql://… node scripts/test-calendar.mjs
import http from "node:http";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

const MOCK = 5599;
const calls = [];
const events = [
  { id: "AAMkTESTEVENT1aaaa", subject: "Investor call", isAllDay: false, start: { dateTime: "2030-01-02T15:00:00.0000000", timeZone: "UTC" }, end: { dateTime: "2030-01-02T16:00:00.0000000", timeZone: "UTC" }, location: { displayName: "Teams" }, organizer: { emailAddress: { address: "partner@fund.example" } }, isOrganizer: false, responseStatus: { response: "notResponded" }, isReminderOn: true, reminderMinutesBeforeStart: 15, attendees: [] },
  { id: "AAMkTESTEVENT2bbbb", subject: "Offsite", isAllDay: true, start: { dateTime: "2030-01-03T00:00:00.0000000", timeZone: "UTC" }, end: { dateTime: "2030-01-05T00:00:00.0000000", timeZone: "UTC" }, isOrganizer: true, isReminderOn: false, attendees: [] },
];
const ICS = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", "X-WR-CALNAME:Team holidays",
  "BEGIN:VEVENT", "UID:standup@test", "DTSTAMP:20291201T000000Z", "DTSTART;TZID=Europe/Rome:20291230T093000", "DTEND;TZID=Europe/Rome:20291230T094500",
  "RRULE:FREQ=WEEKLY;BYDAY=MO,WE", "SUMMARY:Standup", "END:VEVENT",
  "BEGIN:VEVENT", "UID:nyd@test", "DTSTAMP:20291201T000000Z", "DTSTART;VALUE=DATE:20300101", "DTEND;VALUE=DATE:20300102", "SUMMARY:New Year's Day", "END:VEVENT",
  "END:VCALENDAR", "",
].join("\r\n");
const mock = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    calls.push({ method: req.method, path: req.url.split("?")[0], body });
    const j = (code, o) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(o === undefined ? "" : JSON.stringify(o)); };
    if (req.url === "/team.ics") {
      res.writeHead(200, { "Content-Type": "text/calendar" });
      return res.end(ICS);
    }
    if (req.url.startsWith("/login/common/oauth2/v2.0/token")) return j(200, { access_token: "AT", refresh_token: "RT", expires_in: 3600 });
    if (req.url.startsWith("/graph/me?")) return j(200, { displayName: "Smoke Test", mail: "smoke@codeport.example" });
    if (req.url.startsWith("/graph/me/calendarView")) return j(200, { value: events });
    if (req.method === "POST" && req.url === "/graph/me/events") {
      const b = JSON.parse(body);
      return j(201, { id: "AAMkTESTNEWcccccc", subject: b.subject, isAllDay: b.isAllDay, start: { dateTime: "2030-01-06T09:00:00.0000000" }, end: { dateTime: "2030-01-06T10:00:00.0000000" }, isOrganizer: true, isReminderOn: b.isReminderOn, reminderMinutesBeforeStart: b.reminderMinutesBeforeStart, attendees: b.attendees || [] });
    }
    if (req.method === "DELETE") return j(204);
    if (req.method === "POST" && req.url.endsWith("/accept")) return j(202, {});
    j(404, { error: { code: "ErrorItemNotFound" } });
  });
});
await new Promise((r) => mock.listen(MOCK, "127.0.0.1", r));

const settings = {
  MS_CLIENT_ID: "test-client",
  MS_CLIENT_SECRET: "test-secret",
  TOKEN_KEY: randomBytes(32).toString("base64"),
  MS_LOGIN_BASE: `http://127.0.0.1:${MOCK}/login`,
  MS_GRAPH_BASE: `http://127.0.0.1:${MOCK}/graph`,
  APP_TIMEZONE: "Europe/Rome",
  ICS_ALLOW_PRIVATE: "1",
};
const { run } = await import("./smoke.mjs");

await run(async ({ call, cookie, setCookie }) => {
  assert.equal((await call("GET", "/api/config")).data.microsoft, true);
  assert.equal((await call("GET", "/api/microsoft")).data.connected, false);
  // I'm busy's own calendar works without Microsoft.
  const domains = (await call("GET", "/api/domains")).data;
  const team = domains.find((d) => d.name === "Codeport");
  const ev = (await call("POST", "/api/cal/events", { domainId: team.id, title: "Board prep", start: "2030-01-03T09:00", durationMinutes: 30, timezone: "Europe/Rome" })).data;
  assert.equal(ev.id.startsWith("ib-"), true);
  assert.equal(ev.end, "2030-01-03T09:30");
  assert.equal(ev.reminderMinutes, 15);
  await call("POST", "/api/cal/events", { domainId: team.id, title: "Trip", start: "2030-01-05", end: "2030-01-06", allDay: true, timezone: "Europe/Rome" });
  await call("POST", "/api/cal/events", { domainId: team.id, title: "Bad", start: "2030-01-03T09:00", end: "2030-01-03T08:00" }, { expect: 400 });
  // Invitations: bad addresses are refused; without email set up the app says it can't send them.
  assert.deepEqual(ev.attendees, []);
  assert.equal((await call("GET", "/api/config")).data.invites, false);
  await call("POST", "/api/cal/events", { domainId: team.id, title: "Guests", start: "2030-01-03T11:00", attendees: ["nope"] }, { expect: 400 });
  await call("POST", "/api/cal/events", { domainId: team.id, title: "Guests", start: "2030-01-03T11:00", attendees: ["guest@example.com"] }, { expect: 409 });
  await call("PATCH", `/api/cal/events/${ev.id}`, { attendees: ["guest@example.com"] }, { expect: 409 });
  await call("POST", "/api/cal/events", { domainId: 999999, title: "Nope", start: "2030-01-03T09:00" }, { expect: 404 });
  let merged = (await call("GET", "/api/calendar?from=2030-01-01&to=2030-01-07&tz=Europe/Rome")).data;
  assert.deepEqual(merged.sources.map((x) => x.id), ["imbusy"]);
  // Default calendar: I'm busy until changed; Outlook can't be default before it's connected.
  assert.equal(merged.defaultCalendar, "imbusy");
  assert.equal(merged.sources[0].isDefault, true);
  await call("PUT", "/api/calendar/default", { calendar: "microsoft" }, { expect: 409 });
  await call("PUT", "/api/calendar/default", { calendar: "ics-1" }, { expect: 400 });
  assert.equal((await call("PUT", "/api/calendar/default", { domainId: team.id })).data.defaultDomainId, team.id);
  assert.equal(merged.events.length, 2);
  assert.equal(merged.events[0].title, "Trip"); // all-day first
  await call("PATCH", `/api/cal/events/${ev.id}`, { start: "2030-01-03T10:00", end: "2030-01-03T11:00", timezone: "Europe/Rome", reminderMinutes: null });
  const moved = (await call("GET", "/api/calendar?from=2030-01-03&to=2030-01-03&tz=Europe/Rome")).data.events.find((x) => x.id === ev.id);
  assert.equal(moved.start, "2030-01-03T10:00");
  assert.equal(moved.reminderMinutes, null);
  // A user outside the domain can't see, change or delete it.
  const mine = cookie();
  setCookie("");
  await call("POST", "/api/auth/register", { email: `other${Date.now()}@example.com`, name: "Other", password: randomBytes(12).toString("base64url") });
  assert.equal((await call("GET", "/api/calendar?from=2030-01-01&to=2030-01-07")).data.events.length, 0);
  await call("PATCH", `/api/cal/events/${ev.id}`, { title: "x" }, { expect: 404 });
  await call("DELETE", `/api/cal/events/${ev.id}`, undefined, { expect: 404 });
  setCookie(mine);

  // Subscribe by link: name from the calendar, weekly recurrence expanded, all-day kept.
  const sub = (await call("POST", "/api/calendar/sources", { url: `http://127.0.0.1:${MOCK}/team.ics` })).data;
  assert.equal(sub.name, "Team holidays");
  merged = (await call("GET", "/api/calendar?from=2029-12-30&to=2030-01-06&tz=Europe/Rome")).data;
  const standups = merged.events.filter((x) => x.title === "Standup").map((x) => x.start);
  assert.deepEqual(standups, ["2029-12-31T09:30", "2030-01-02T09:30"]); // Mondays and Wednesdays
  const nyd = merged.events.find((x) => x.title === "New Year's Day");
  assert.equal(nyd.allDay, true);
  assert.equal(nyd.end, "2030-01-01");
  assert.equal(nyd.editable, false);
  // Hide it, then it drops out of the view.
  await call("PATCH", `/api/calendar/sources/${sub.id}`, { visible: false });
  merged = (await call("GET", "/api/calendar?from=2029-12-30&to=2030-01-06&tz=Europe/Rome")).data;
  assert.equal(merged.events.some((x) => x.title === "Standup"), false);
  await call("DELETE", `/api/calendar/sources/${sub.id}`);
  // Links to private addresses are refused in production; here only the scheme check runs.
  await call("POST", "/api/calendar/sources", { url: "ftp://example.com/x.ics" }, { expect: 400 });

  // Connect: start → Microsoft (stand-in) → callback with the same state.
  const start = (await call("GET", "/auth/microsoft/start", undefined, { expect: 302, redirect: "manual" })).res.headers.get("location");
  const u = new URL(start);
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.match(u.searchParams.get("scope"), /Calendars\.ReadWrite/);
  const state = u.searchParams.get("state");
  // A forged state is refused.
  const bad = (await call("GET", "/auth/microsoft/callback?code=x&state=forged", undefined, { expect: 302, redirect: "manual" })).res.headers.get("location");
  assert.match(bad, /ms=error/);
  const denied = (await call("GET", "/auth/microsoft/callback?error=invalid_client&error_description=AADSTS7000215%3A+Invalid+client+secret", undefined, { expect: 302, redirect: "manual" })).res.headers.get("location");
  assert.match(denied, /ms=error&code=AADSTS7000215/);
  const ok = (await call("GET", `/auth/microsoft/callback?code=abc&state=${state}`, undefined, { expect: 302, redirect: "manual" })).res.headers.get("location");
  assert.match(ok, /ms=connected/);
  const status = (await call("GET", "/api/microsoft")).data;
  assert.equal(status.connected, true);
  assert.equal(status.email, "smoke@codeport.example");
  const tokenCall = calls.find((c) => c.path.endsWith("/token"));
  assert.match(tokenCall.body, /code_verifier=/);

  // Merged list: UTC from Graph → local time in Rome; all-day end is the last day included.
  const all = (await call("GET", "/api/calendar?from=2030-01-01&to=2030-01-07&tz=Europe/Rome")).data;
  assert.deepEqual(all.sources.map((x) => x.id), ["imbusy", "microsoft"]);
  const inv = all.events.find((x) => x.title === "Investor call");
  assert.equal(inv.start, "2030-01-02T16:00");
  assert.equal(inv.response, "notResponded");
  assert.equal(inv.source, "microsoft");
  const off = all.events.find((x) => x.title === "Offsite");
  assert.equal(off.allDay, true);
  assert.equal(off.end, "2030-01-04");
  assert.ok(all.events.some((x) => x.title === "Board prep"));
  // Outlook as the default calendar, then back to I'm busy when Microsoft is disconnected.
  const asDefault = (await call("PUT", "/api/calendar/default", { calendar: "microsoft" })).data;
  assert.equal(asDefault.defaultCalendar, "microsoft");
  assert.equal(asDefault.sources.find((x) => x.id === "microsoft").isDefault, true);

  // Create a timed event with a duration, an invitee and a reminder.
  await call("POST", "/api/events", { title: "Call with Avi", start: "2030-01-06T10:00", durationMinutes: 45, timezone: "Europe/Rome", reminderMinutes: 30, attendees: ["avia@codeport.example"] });
  const sent = JSON.parse(calls.filter((c) => c.method === "POST" && c.path === "/graph/me/events").at(-1).body);
  assert.deepEqual(sent.end, { dateTime: "2030-01-06T10:45:00", timeZone: "Europe/Rome" });
  assert.equal(sent.reminderMinutesBeforeStart, 30);
  assert.equal(sent.attendees[0].emailAddress.address, "avia@codeport.example");
  // All-day: Graph wants the day after as the end.
  await call("POST", "/api/events", { title: "Day off", start: "2030-01-08", allDay: true, timezone: "Europe/Rome" });
  const allDay = JSON.parse(calls.filter((c) => c.method === "POST" && c.path === "/graph/me/events").at(-1).body);
  assert.equal(allDay.end.dateTime, "2030-01-09T00:00:00");
  // Validation.
  await call("POST", "/api/events", { title: "Backwards", start: "2030-01-06T10:00", end: "2030-01-06T09:00" }, { expect: 400 });
  await call("POST", "/api/events", { start: "2030-01-06T10:00" }, { expect: 400 });

  await call("POST", "/api/events/AAMkTESTEVENT1aaaa/respond", { answer: "accept" });
  await call("DELETE", "/api/events/AAMkTESTEVENT2bbbb");
  await call("DELETE", "/api/events/bad id", undefined, { expect: 400 });

  // Disconnect: the default falls back to I'm busy.
  await call("DELETE", "/api/microsoft");
  assert.equal((await call("GET", "/api/microsoft")).data.connected, false);
  assert.equal((await call("GET", "/api/calendar/sources")).data.defaultCalendar, "imbusy");
  console.log("calendar: ok");
}, { port: 8098, settings });

mock.close();
process.exit(0);
