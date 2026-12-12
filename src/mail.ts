import nodemailer from "nodemailer";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Email is optional. With SMTP_USER and SMTP_PASS set (for Gmail: the address and a
// Google "App password"), people can sign in with a code sent by email and get an
// email when someone shares a task or domain with them.
const user = (process.env.SMTP_USER || "").trim();
// Google shows app passwords in groups ("abcd efgh ijkl mnop"); the spaces are not part of it.
const pass = (process.env.SMTP_PASS || "").replace(/\s+/g, "");

export const emailEnabled = Boolean(user && pass);

const transport = emailEnabled
  ? nodemailer.createTransport({
      host: process.env.SMTP_HOST || "smtp.gmail.com",
      port: Number(process.env.SMTP_PORT || 465),
      secure: Number(process.env.SMTP_PORT || 465) === 465,
      auth: { user, pass },
    })
  : null;

const from = process.env.MAIL_FROM || (user ? `"I'm busy" <${user}>` : "");

// The app's logo goes inside each email (not linked), so it shows even when remote images are blocked.
const LOGO_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public", "email-logo.png");
const logo = (() => {
  try {
    return fs.readFileSync(LOGO_FILE);
  } catch {
    return null;
  }
})();
export const LOGO_CID = "logo@iambusy";
export const logoAttachments = () => (logo ? [{ filename: "iambusy.png", content: logo, cid: LOGO_CID, contentDisposition: "inline" as const }] : []);
/** The header every email starts with: the logo and the app's name. */
export const emailHeader = () =>
  `<table role="presentation" cellpadding="0" cellspacing="0" style="margin-bottom:16px"><tr>${
    logo ? `<td style="padding-right:10px;vertical-align:middle"><img src="cid:${LOGO_CID}" width="40" height="40" alt="" style="display:block;border:0;border-radius:10px"></td>` : ""
  }<td style="vertical-align:middle;font-weight:700;font-size:18px;color:#1c1c28">I&#39;m busy</td></tr></table>`;

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function layout(body: string) {
  return `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:440px;margin:0 auto;padding:24px;color:#1c1c28">
  ${emailHeader()}${body}
  <div style="color:#8a8aa0;font-size:12px;margin-top:24px">You got this email because someone used this address in I&#39;m busy.</div></div>`;
}

export async function sendLoginCode(to: string, code: string) {
  if (!transport) throw new Error("Email is not configured");
  await transport.sendMail({
    from,
    to,
    subject: `${code} is your I'm busy sign-in code`,
    attachments: logoAttachments(),
    text: `Your sign-in code is ${code}. It expires in 10 minutes.`,
    html: layout(
      `<p>Your sign-in code:</p><div style="font-size:32px;font-weight:700;letter-spacing:6px;margin:12px 0">${code}</div><p style="color:#55556a">It expires in 10 minutes. If you didn't ask for it, ignore this email.</p>`,
    ),
  });
}

export async function sendShareNotice(to: string, byName: string, what: string) {
  if (!transport) return;
  const url = process.env.APP_URL || "";
  try {
    await transport.sendMail({
      from,
      to,
      subject: `${byName} shared "${what}" with you`,
      attachments: logoAttachments(),
      text: `${byName} shared "${what}" with you in I'm busy. ${url}`,
      html: layout(
        `<p><b>${esc(byName)}</b> shared <b>${esc(what)}</b> with you.</p>${
          url ? `<p><a href="${esc(url)}" style="color:#5b6cff">Open I&#39;m busy</a></p>` : ""
        }<p style="color:#55556a">Sign in with this email address to see it.</p>`,
      ),
    });
  } catch (e) {
    console.error("share email failed", (e as Error).message);
  }
}

/** Sends a message from the app's mailbox under another display name (used for invitations). */
export async function sendRaw(m: {
  fromName: string;
  replyTo?: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  icalEvent?: { method: string; content: string; filename: string };
}) {
  if (!transport) throw new Error("Email is not configured");
  // Gmail only sends as the signed-in address, so the person shows as the display name.
  const address = (/<([^>]+)>/.exec(from)?.[1] || user).trim();
  await transport.sendMail({
    from: { name: m.fromName.replace(/["\r\n]/g, "").slice(0, 120), address },
    replyTo: m.replyTo,
    to: m.to,
    subject: m.subject.replace(/[\r\n]+/g, " "),
    text: m.text,
    html: m.html,
    icalEvent: m.icalEvent,
    attachments: logoAttachments(),
  });
}
