// Invitation emails: the iCalendar content and a real send through a local SMTP server.
// Usage: npm run build && node scripts/test-invite.mjs
import assert from "node:assert/strict";
import { SMTPServer } from "smtp-server";

const PORT = 2526;
const got = [];
const smtp = new SMTPServer({
  authOptional: true,
  hideSTARTTLS: true,
  onAuth: (_a, _s, cb) => cb(null, { user: "bot" }),
  onData(stream, session, cb) {
    let raw = "";
    stream.on("data", (c) => (raw += c));
    stream.on("end", () => {
      got.push({ to: session.envelope.rcptTo.map((r) => r.address), raw });
      cb();
    });
  },
});
await new Promise((r) => smtp.listen(PORT, "127.0.0.1", r));

// The mailer reads its settings when it loads.
Object.assign(process.env, { SMTP_HOST: "127.0.0.1", SMTP_PORT: String(PORT), SMTP_USER: "timambizzy@example.com", SMTP_PASS: "x", MAIL_FROM: "", APP_URL: "https://iambusy.example" });
const inv = await import("../dist/invite.js");

// Attendee lists are cleaned, the organizer is dropped, bad addresses are refused.
assert.deepEqual(inv.cleanAttendees("Avia@codeport.diy, avia@codeport.diy; b@x.io vladik@codeport.diy", "vladik@codeport.diy"), ["avia@codeport.diy", "b@x.io"]);
assert.throws(() => inv.cleanAttendees(["not-an-email"]), /doesn't look like an email/);

const ev = { id: 42, sequence: 0, title: "Sync, plan; review", notes: "Line 1\nLine 2", location: "Turin", allDay: false, startAt: "2030-01-07T09:00:00.000Z", endAt: "2030-01-07T10:00:00.000Z", startDate: null, endDate: null, tz: "Europe/Rome" };
const org = { name: "Vladimir Kats", email: "vladik@codeport.diy" };
const ics = inv.buildIcs("REQUEST", ev, org, ["avia@codeport.diy"], "iambusy.example");
for (const l of ["METHOD:REQUEST", "UID:ib-42@iambusy.example", "SEQUENCE:0", "DTSTART:20300107T090000Z", "DTEND:20300107T100000Z", "SUMMARY:Sync\\, plan\\; review", "DESCRIPTION:Line 1\\nLine 2", 'ORGANIZER;CN="Vladimir Kats":mailto:vladik@codeport.diy', "RSVP=TRUE:mailto:avia@codeport.diy"])
  assert.ok(ics.replace(/\r\n /g, "").includes(l), `ics has ${l}`);
assert.ok(ics.split("\r\n").every((l) => Buffer.byteLength(l) <= 75), "lines are folded");
const allDay = inv.buildIcs("CANCEL", { ...ev, allDay: true, startAt: null, endAt: null, startDate: "2030-01-07", endDate: "2030-01-08", sequence: 2 }, org, ["a@b.co"], "h");
assert.ok(allDay.includes("DTSTART;VALUE=DATE:20300107") && allDay.includes("DTEND;VALUE=DATE:20300109") && allDay.includes("STATUS:CANCELLED") && allDay.includes("SEQUENCE:2"));
const long = inv.buildIcs("REQUEST", { ...ev, notes: "Очень длинное описание встречи ".repeat(10) }, org, [], "h");
assert.ok(long.split("\r\n").every((l) => Buffer.byteLength(l) <= 75), "multi-byte lines are folded");

// A real send: one message per guest, from the app's mailbox in the organizer's name, replies to the organizer.
const r = await inv.sendInvites("REQUEST", ev, org, ["avia@codeport.diy", "b@x.io"]);
assert.deepEqual(r, { sent: ["avia@codeport.diy", "b@x.io"], failed: [] });
assert.equal(got.length, 2);
const raw = got[0].raw;
assert.deepEqual(got[0].to, ["avia@codeport.diy"]);
assert.match(raw, /^From: "?Vladimir Kats via I'm busy"? <timambizzy@example\.com>/m);
assert.match(raw, /^Reply-To: "?Vladimir Kats"? <vladik@codeport\.diy>/m);
assert.match(raw, /^Subject: =\?UTF-8\?Q\?Invitation=3A_Sync=2C_plan=3B_review/m);
assert.match(raw, /text\/calendar; charset=utf-8; method=REQUEST/i);
// Every email carries the logo inline.
assert.match(raw, /src=3D"cid:logo@iambusy"|src="cid:logo@iambusy"/);
assert.match(raw, /^Content-ID: <logo@iambusy>/m);
const mail = await import("../dist/mail.js");
await mail.sendLoginCode("someone@example.com", "123456");
const codeRaw = got.at(-1).raw;
assert.match(codeRaw, /123456/);
assert.match(codeRaw, /^Content-ID: <logo@iambusy>/m);
assert.match(codeRaw, /cid:logo@iambusy/);

// A failure is reported, not thrown.
smtp.close();
await new Promise((r) => setTimeout(r, 200));
const bad = await inv.sendInvites("CANCEL", ev, org, ["avia@codeport.diy"]);
assert.deepEqual(bad, { sent: [], failed: ["avia@codeport.diy"] });

console.log("invite: ok");
process.exit(0);
