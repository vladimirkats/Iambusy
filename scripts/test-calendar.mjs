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
const mock = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    calls.push({ method: req.method, path: req.url.split("?")[0], body });
    const j = (code, o) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(o === undefined ? "" : JSON.stringify(o)); };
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

process.env.SMOKE_PORT = "8098";
process.env.SMOKE_ENV = JSON.stringify({
  MS_CLIENT_ID: "test-client",
  MS_CLIENT_SECRET: "test-secret",
  TOKEN_KEY: randomBytes(32).toString("base64"),
  MS_LOGIN_BASE: `http://127.0.0.1:${MOCK}/login`,
  MS_GRAPH_BASE: `http://127.0.0.1:${MOCK}/graph`,
  APP_TIMEZONE: "Europe/Rome",
});
const { run } = await import("./smoke.mjs");

await run(async ({ call }) => {
  assert.equal((await call("GET", "/api/config")).data.microsoft, true);
  assert.equal((await call("GET", "/api/microsoft")).data.connected, false);
  // Not connected: the calendar answers 409 with a readable message.
  await call("GET", "/api/calendar?from=2030-01-01&to=2030-01-07", undefined, { expect: 409 });

  // Connect: start → Microsoft (stand-in) → callback with the same state.
  const start = (await call("GET", "/auth/microsoft/start", undefined, { expect: 302, redirect: "manual" })).res.headers.get("location");
  const u = new URL(start);
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.match(u.searchParams.get("scope"), /Calendars\.ReadWrite/);
  const state = u.searchParams.get("state");
  // A forged state is refused.
  const bad = (await call("GET", "/auth/microsoft/callback?code=x&state=forged", undefined, { expect: 302, redirect: "manual" })).res.headers.get("location");
  assert.match(bad, /ms=error/);
  const ok = (await call("GET", `/auth/microsoft/callback?code=abc&state=${state}`, undefined, { expect: 302, redirect: "manual" })).res.headers.get("location");
  assert.match(ok, /ms=connected/);
  const status = (await call("GET", "/api/microsoft")).data;
  assert.equal(status.connected, true);
  assert.equal(status.email, "smoke@codeport.example");
  const tokenCall = calls.find((c) => c.path.endsWith("/token"));
  assert.match(tokenCall.body, /code_verifier=/);

  // List: UTC from Graph → local time in Rome; all-day end is the last day included.
  const { events: list } = (await call("GET", "/api/calendar?from=2030-01-01&to=2030-01-07&tz=Europe/Rome")).data;
  assert.equal(list[0].start, "2030-01-02T16:00");
  assert.equal(list[0].response, "notResponded");
  assert.equal(list[1].allDay, true);
  assert.equal(list[1].end, "2030-01-04");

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

  // Disconnect.
  await call("DELETE", "/api/microsoft");
  assert.equal((await call("GET", "/api/microsoft")).data.connected, false);
  console.log("calendar: ok");
});

mock.close();
process.exit(0);
