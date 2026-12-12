import express, { type NextFunction, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import { randomInt, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { db, migrate, cleanup, pool } from "./db.js";
import { emailEnabled, sendLoginCode } from "./mail.js";
import { cookies, createUser, nameFromEmail, sessionUser, sha, startSession, verifyAccount } from "./session.js";
import * as core from "./core.js";
import { AppError, cleanEmail, validEmail, str, idOf, type Actor } from "./core.js";
import { oauthRouter, connectedApps, revokeApp, baseUrl } from "./oauth.js";
import * as ms from "./microsoft.js";
import * as mirror from "./mirror.js";
import * as files from "./files.js";
import * as onedrive from "./onedrive.js";
import * as google from "./google.js";
import * as cal from "./calendar.js";
import { mcpRouter } from "./mcp.js";

const app = express();
const PORT = Number(process.env.PORT || 8080);
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

app.disable("x-powered-by");
// Cloud Run puts one proxy (Google's front end) in front of the app: trust only its X-Forwarded-For entry,
// so a client can't pick its own IP for the sign-in rate limits.
app.set("trust proxy", 1);

// ---------- security headers ----------
app.use((_req, res, next) => {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "microphone=(self), camera=(), geolocation=()");
  next();
});

// The Claude connector: OAuth (sign-in and tokens) and the MCP endpoint. They parse their own bodies.
app.use(oauthRouter);
app.use(mcpRouter);

app.use(express.json({ limit: "100kb" }));

// State-changing API calls must be JSON: browsers can't send JSON cross-site without CORS,
// and the session cookie is SameSite=Lax, so this blocks cross-site request forgery.
app.use("/api", (req, res, next) => {
  const hasBody = Boolean(req.headers["transfer-encoding"]) || Number(req.headers["content-length"] || 0) > 0;
  // File uploads send raw bytes instead; they must carry the X-File-Name header, which a cross-site
  // form can't set and a cross-site script can't send without a CORS preflight that we never allow.
  const upload = req.method === "POST" && /^\/tasks\/\d+\/attachments$/.test(req.path) && Boolean(req.get("x-file-name"));
  if (req.method !== "GET" && req.method !== "HEAD" && hasBody && !upload && !req.is("application/json")) {
    return res.status(415).json({ error: "Expected JSON" });
  }
  next();
});

// ---------- helpers ----------
const now = () => Date.now();

// Small in-memory rate limiter for sign-in endpoints.
const hits = new Map<string, number[]>();
function limited(key: string, max: number, windowMs: number) {
  const t = now();
  const list = (hits.get(key) || []).filter((x) => t - x < windowMs);
  list.push(t);
  hits.set(key, list);
  return list.length > max;
}
setInterval(() => {
  const t = now();
  for (const [k, v] of hits) if (v.every((x) => t - x > 3600_000)) hits.delete(k);
  cleanup().catch((e) => console.error("cleanup failed", e.message));
}, 600_000).unref();

// Handlers may throw AppError; everything else is a 500.
type Handler = (req: Request, res: Response) => Promise<unknown>;
const h = (fn: Handler) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).catch((e) => (e instanceof AppError ? res.status(e.status).json({ error: e.message }) : next(e)));

interface AuthedRequest extends Request {
  user: Actor;
}

async function auth(req: Request, res: Response, next: NextFunction) {
  try {
    const user = await sessionUser(req);
    if (user) {
      (req as AuthedRequest).user = user;
      return next();
    }
    res.status(401).json({ error: "Not signed in" });
  } catch (e) {
    next(e);
  }
}

const me = (req: Request) => (req as AuthedRequest).user;
const uid = (req: Request) => me(req).id;

// ---------- public endpoints ----------
app.get("/healthz", (_req, res) => {
  res.json({ ok: true });
});

// Domain check for the ChatGPT plugin directory: the token OpenAI shows during submission.
app.get("/.well-known/openai-apps-challenge", (_req, res) => {
  const token = (process.env.OPENAI_APPS_CHALLENGE || "").trim();
  if (!token) return res.status(404).type("text/plain").send("Not found");
  res.type("text/plain").send(token);
});

app.get("/api/config", (_req, res) => {
  res.json({ emailLogin: emailEnabled, microsoft: ms.msEnabled, invites: emailEnabled, google: google.googleEnabled });
});

// Sends a 6-digit code to an email and returns its hash. Throws AppError with a readable reason when it can't.
async function sendCode(email: string): Promise<string> {
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const codeHash = sha(email + ":" + code);
  await db.run(
    "INSERT INTO login_codes (email, code_hash, expires_at, attempts) VALUES (?, ?, ?, 0) ON CONFLICT (email) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0",
    email,
    codeHash,
    now() + 600_000,
  );
  try {
    await sendLoginCode(email, code);
  } catch (e) {
    const err = e as Error & { code?: string; responseCode?: number };
    console.error("code email failed", err.code, err.responseCode, err.message);
    // Say why, without any secret: a wrong SMTP login is a setup problem, not the user's.
    const why =
      err.code === "EAUTH"
        ? "The app's email account refused the sign-in (check SMTP_USER and the app password)."
        : err.code === "ETIMEDOUT" || err.code === "ECONNECTION" || err.code === "ESOCKET" || err.code === "EDNS"
          ? "The app couldn't reach its mail server."
          : "The mail server refused the message.";
    throw new AppError(502, `Couldn't send the email. ${why}`);
  }
  return codeHash;
}

app.post(
  "/api/auth/register",
  h(async (req, res) => {
    const email = cleanEmail(req.body?.email);
    const name = str(req.body?.name, 60) || nameFromEmail(email);
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (limited(`reg:${req.ip}`, 10, 3600_000) || limited(`reg:${email}`, 5, 3600_000))
      return res.status(429).json({ error: "Too many attempts. Try again later." });
    if (!validEmail(email)) return res.status(400).json({ error: "Enter a valid email." });
    if (password.length < 8 || password.length > 200)
      return res.status(400).json({ error: "Password must be at least 8 characters." });
    const existing = await db.one("SELECT id, email_verified FROM users WHERE email = ?", email);
    if (existing?.email_verified)
      return res.status(409).json({ error: "This email already has an account. Sign in instead." });
    const hash = await bcrypt.hash(password, 11);
    if (emailEnabled) {
      // Prove the address first: the account is made (or taken over from an unverified one)
      // only when the emailed code comes back.
      // The sign-up is tied to this one code: a code asked for later (a plain sign-in) never
      // completes it, so nobody can plant a password on someone else's address.
      const codeHash = await sendCode(email);
      await db.run(
        "INSERT INTO pending_signups (email, name, password_hash, code_hash, expires_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (email) DO UPDATE SET name = excluded.name, password_hash = excluded.password_hash, code_hash = excluded.code_hash, expires_at = excluded.expires_at",
        email,
        name,
        hash,
        codeHash,
        now() + 600_000,
      );
      return res.json({ verify: true });
    }
    // Without email the address can't be checked: the account works but gets nothing shared with that email.
    if (existing) return res.status(409).json({ error: "This email already has an account. Sign in instead." });
    const id = await createUser(email, name, hash, false);
    await startSession(req, res, id);
    res.json({ ok: true });
  }),
);

app.post(
  "/api/auth/login",
  h(async (req, res) => {
    const email = cleanEmail(req.body?.email);
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (limited(`login:${req.ip}`, 20, 900_000) || limited(`login:${email}`, 10, 900_000))
      return res.status(429).json({ error: "Too many attempts. Try again in a few minutes." });
    const user = await db.one("SELECT id, password_hash FROM users WHERE email = ?", email);
    const ok = user?.password_hash ? await bcrypt.compare(password, user.password_hash) : false;
    if (!user || !ok) {
      const hint = user && !user.password_hash ? " This account uses email codes — choose “Email me a code”." : "";
      return res.status(401).json({ error: "Wrong email or password." + hint });
    }
    await startSession(req, res, user.id);
    res.json({ ok: true });
  }),
);

app.post(
  "/api/auth/code/request",
  h(async (req, res) => {
    if (!emailEnabled) return res.status(400).json({ error: "Email sign-in is not set up yet." });
    const email = cleanEmail(req.body?.email);
    if (!validEmail(email)) return res.status(400).json({ error: "Enter a valid email." });
    if (limited(`code:${req.ip}`, 10, 900_000) || limited(`code:${email}`, 5, 900_000))
      return res.status(429).json({ error: "Too many codes requested. Try again in a few minutes." });
    await sendCode(email);
    // A plain sign-in code never completes a pending sign-up with a password.
    await db.run("DELETE FROM pending_signups WHERE email = ?", email);
    res.json({ ok: true });
  }),
);

app.post(
  "/api/auth/code/verify",
  h(async (req, res) => {
    const email = cleanEmail(req.body?.email);
    const code = str(req.body?.code, 12).replace(/\s/g, "");
    if (limited(`verify:${email}`, 10, 900_000) || limited(`verify:${req.ip}`, 30, 900_000))
      return res.status(429).json({ error: "Too many tries. Ask for a new code in a few minutes." });
    // Count the attempt before comparing, in one statement, so parallel guesses can't skip the limit.
    const row = await db.one(
      "UPDATE login_codes SET attempts = attempts + 1 WHERE email = ? AND attempts < 5 AND expires_at > ? RETURNING code_hash",
      email,
      now(),
    );
    if (!row) return res.status(401).json({ error: "The code expired. Ask for a new one." });
    const a = Buffer.from(row.code_hash, "hex");
    const b = Buffer.from(sha(email + ":" + code), "hex");
    if (!timingSafeEqual(a, b)) return res.status(401).json({ error: "Wrong code." });
    await db.run("DELETE FROM login_codes WHERE email = ?", email);
    const signup = await db.one(
      "DELETE FROM pending_signups WHERE email = ? AND code_hash = ? AND expires_at > ? RETURNING name, password_hash",
      email,
      row.code_hash,
      now(),
    );
    const user = await db.one("SELECT id, email_verified FROM users WHERE email = ?", email);
    let id: number;
    if (!user) id = await createUser(email, signup?.name || nameFromEmail(email), signup?.password_hash || null, true);
    else {
      id = user.id;
      if (!user.email_verified) await verifyAccount(id, email, signup?.password_hash || null, signup?.name);
    }
    await startSession(req, res, id);
    res.json({ ok: true, isNew: !user });
  }),
);

app.post(
  "/api/auth/logout",
  h(async (req, res) => {
    const token = cookies(req).sid;
    if (token) await db.run("DELETE FROM sessions WHERE token_hash = ?", sha(token));
    res.setHeader("Set-Cookie", "sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
    res.json({ ok: true });
  }),
);

// ---------- Microsoft 365 calendar connection (browser redirects, session cookie) ----------
app.get("/auth/microsoft/start", async (req, res, next) => {
  try {
    const user = await sessionUser(req);
    if (!user) return res.redirect("/");
    if (limited(`ms:${user.id}`, 20, 3600_000)) return res.redirect("/?ms=error#/calendar");
    res.redirect(await ms.authUrl(user.id, baseUrl(req), { files: req.query.files === "1", back: req.query.back }));
  } catch (e) {
    if (e instanceof AppError) return res.redirect("/?ms=off#/calendar");
    next(e);
  }
});

app.get("/auth/microsoft/callback", async (req, res) => {
  const user = await sessionUser(req).catch(() => null);
  if (!user) return res.redirect("/");
  const code = typeof req.query.code === "string" ? req.query.code : "";
  const state = typeof req.query.state === "string" ? req.query.state : "";
  if (!code || !state) {
    // Microsoft sends its own error back (e.g. AADSTS50011 for a redirect address it doesn't know).
    const why = (/AADSTS\d+/.exec(String(req.query.error_description || "")) || [String(req.query.error || "")])[0].replace(/[^A-Za-z0-9_]/g, "").slice(0, 40);
    return res.redirect(`/?ms=${req.query.error === "access_denied" ? "denied" : "error"}${why ? `&code=${why}` : ""}#/calendar`);
  }
  try {
    const done = await ms.finishAuth(user.id, code, state, baseUrl(req));
    // Fill the "I'm busy" calendar in Outlook with what this person already has.
    await mirror.syncUser(user.id, { force: true });
    // Back to where the person started (a hash route of this app, checked when it was stored).
    res.redirect(`/?ms=${done.files ? "files" : "connected"}${done.back || "#/calendar"}`);
  } catch (e) {
    console.error("microsoft connect failed", (e as Error).message);
    const code = String((e as any).code || "").replace(/[^A-Za-z0-9_]/g, "");
    res.redirect(`/?ms=error${code ? `&code=${code}` : ""}#/calendar`);
  }
});

// Google Drive: sign in to Google with access to the files the person picks.
app.get("/auth/google/start", async (req, res, next) => {
  try {
    const user = await sessionUser(req);
    if (!user) return res.redirect("/");
    if (limited(`g:${user.id}`, 20, 3600_000)) return res.redirect("/?google=error");
    res.redirect(await google.authUrl(user.id, baseUrl(req), req.query.back));
  } catch (e) {
    if (e instanceof AppError) return res.redirect("/?google=off");
    next(e);
  }
});
app.get("/auth/google/callback", async (req, res) => {
  const user = await sessionUser(req).catch(() => null);
  if (!user) return res.redirect("/");
  const code = typeof req.query.code === "string" ? req.query.code : "";
  const state = typeof req.query.state === "string" ? req.query.state : "";
  if (!code || !state) return res.redirect(`/?google=${req.query.error === "access_denied" ? "denied" : "error"}`);
  try {
    const done = await google.finishAuth(user.id, code, state, baseUrl(req));
    // Back to the page the person started from (a hash route of this app, checked when stored).
    res.redirect(`/?google=connected${done.back}`);
  } catch (e) {
    console.error("google connect failed", (e as Error).message);
    res.redirect("/?google=error");
  }
});

// ---------- signed-in endpoints ----------
app.use("/api", auth);

app.get(
  "/api/me",
  h(async (req, res) => {
    const u = (await db.one(
      'SELECT id, email, name, password_hash IS NOT NULL AS "hasPassword" FROM users WHERE id = ?',
      uid(req),
    ))!;
    res.json(u);
  }),
);

app.patch(
  "/api/me",
  h(async (req, res) => {
    const name = str(req.body?.name, 60);
    if (name) await db.run("UPDATE users SET name = ? WHERE id = ?", name, uid(req));
    if (typeof req.body?.password === "string" && req.body.password) {
      if (req.body.password.length < 8 || req.body.password.length > 200)
        return res.status(400).json({ error: "Password must be at least 8 characters." });
      const u = (await db.one("SELECT password_hash FROM users WHERE id = ?", uid(req)))!;
      if (limited(`pw:${uid(req)}`, 10, 900_000)) return res.status(429).json({ error: "Too many attempts. Try again later." });
      if (u.password_hash) {
        const current = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
        if (!(await bcrypt.compare(current, u.password_hash)))
          return res.status(403).json({ error: "Your current password is wrong." });
      }
      await db.run("UPDATE users SET password_hash = ? WHERE id = ?", await bcrypt.hash(req.body.password, 11), uid(req));
      // Sign out everywhere else, including connected apps (Claude).
      const token = cookies(req).sid;
      await db.run("DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?", uid(req), sha(token || ""));
      await db.run("DELETE FROM oauth_tokens WHERE user_id = ?", uid(req));
    }
    res.json({ ok: true });
  }),
);

// Delete the account and everything in it. The person types their email to confirm.
app.delete(
  "/api/me",
  h(async (req, res) => {
    const u = (await db.one("SELECT email FROM users WHERE id = ?", uid(req)))!;
    const typed = typeof req.body?.confirm === "string" ? req.body.confirm.trim().toLowerCase() : "";
    if (typed !== String(u.email).toLowerCase()) return res.status(400).json({ error: "Type your email address to confirm." });
    // Remove the "I'm busy" calendar from Outlook while the connection still works; then everything else.
    await mirror.teardown(uid(req)).catch(() => {});
    await db.run("DELETE FROM users WHERE id = ?", uid(req));
    res.setHeader("Set-Cookie", "sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
    res.json({ ok: true });
  }),
);

// Apps connected through OAuth (Claude).
app.get(
  "/api/connections",
  h(async (req, res) => {
    res.json(await connectedApps(uid(req)));
  }),
);
app.delete(
  "/api/connections/:clientId",
  h(async (req, res) => {
    await revokeApp(uid(req), String(req.params.clientId));
    res.json({ ok: true });
  }),
);

// Microsoft 365 calendar.
app.get(
  "/api/microsoft",
  h(async (req, res) => {
    res.json({ ...(await ms.status(uid(req))), mirror: await mirror.mirrorStatus(uid(req)) });
  }),
);
app.delete(
  "/api/microsoft",
  h(async (req, res) => {
    await mirror.teardown(uid(req));
    await ms.disconnect(uid(req));
    res.json({ ok: true });
  }),
);
// Copies of I'm busy events in the person's Outlook: on/off, and a catch-up pass (at most every 15 minutes).
app.put(
  "/api/microsoft/mirror",
  h(async (req, res) => {
    await mirror.setEnabled(uid(req), req.body?.enabled === true);
    res.json(await mirror.mirrorStatus(uid(req)));
  }),
);
app.post(
  "/api/microsoft/mirror/sync",
  h(async (req, res) => {
    const r = await mirror.syncUser(uid(req), { force: req.body?.force === true });
    res.json({ ...r, status: await mirror.mirrorStatus(uid(req)) });
  }),
);
app.get(
  "/api/calendar",
  h(async (req, res) => {
    const from = String(req.query.from || "");
    const to = String(req.query.to || "");
    res.json(await cal.listAll(uid(req), from, to, String(req.query.tz || "")));
  }),
);
// I'm busy's own events.
app.post(
  "/api/cal/events",
  h(async (req, res) => {
    res.json(await cal.createNative(uid(req), req.body || {}));
  }),
);
app.patch(
  "/api/cal/events/:id",
  h(async (req, res) => {
    res.json(await cal.updateNative(uid(req), cal.parseNativeId(req.params.id), req.body || {}));
  }),
);
app.delete(
  "/api/cal/events/:id",
  h(async (req, res) => {
    const invites = await cal.deleteNative(uid(req), cal.parseNativeId(req.params.id));
    res.json({ ok: true, invites });
  }),
);
// Calendars shown in the calendar view.
app.get(
  "/api/calendar/sources",
  h(async (req, res) => {
    res.json(await cal.listSources(uid(req)));
  }),
);
app.put(
  "/api/calendar/default",
  h(async (req, res) => {
    await cal.setDefaults(uid(req), req.body || {});
    res.json(await cal.listSources(uid(req)));
  }),
);
app.post(
  "/api/calendar/sources",
  h(async (req, res) => {
    res.json(await cal.addIcsSource(uid(req), req.body || {}));
  }),
);
app.patch(
  "/api/calendar/sources/:id",
  h(async (req, res) => {
    await cal.updateSource(uid(req), req.params.id, req.body || {});
    res.json({ ok: true });
  }),
);
app.delete(
  "/api/calendar/sources/:id",
  h(async (req, res) => {
    await cal.deleteSource(uid(req), req.params.id);
    res.json({ ok: true });
  }),
);
// Microsoft 365 events (written straight to Outlook).
app.post(
  "/api/events",
  h(async (req, res) => {
    res.json(await ms.createEvent(uid(req), req.body || {}));
  }),
);
app.patch(
  "/api/events/:id",
  h(async (req, res) => {
    res.json(await ms.updateEvent(uid(req), req.params.id, req.body || {}));
  }),
);
app.delete(
  "/api/events/:id",
  h(async (req, res) => {
    await ms.deleteEvent(uid(req), req.params.id);
    res.json({ ok: true });
  }),
);
app.post(
  "/api/events/:id/respond",
  h(async (req, res) => {
    await ms.respond(uid(req), req.params.id, req.body?.answer, req.body?.comment);
    res.json({ ok: true });
  }),
);

app.get(
  "/api/domains",
  h(async (req, res) => {
    res.json(await core.listDomains(uid(req)));
  }),
);

app.post(
  "/api/domains",
  h(async (req, res) => {
    res.json({ id: await core.createDomain(uid(req), req.body || {}) });
  }),
);

app.patch(
  "/api/domains/:id",
  h(async (req, res) => {
    const id = idOf(req.params.id);
    if (!(await core.domainRole(uid(req), id))) return res.status(404).json({ error: "Not found" });
    const name = str(req.body?.name, 60);
    if (name) await db.run("UPDATE domains SET name = ? WHERE id = ?", name, id);
    if (core.COLOR.test(req.body?.color)) await db.run("UPDATE domains SET color = ? WHERE id = ?", req.body.color, id);
    if (typeof req.body?.icon === "string") await db.run("UPDATE domains SET icon = ? WHERE id = ?", str(req.body.icon, 8), id);
    if (typeof req.body?.position === "number" && Number.isFinite(req.body.position))
      await db.run("UPDATE domains SET position = ? WHERE id = ?", req.body.position, id);
    res.json({ ok: true });
  }),
);

app.delete(
  "/api/domains/:id",
  h(async (req, res) => {
    const id = idOf(req.params.id);
    if ((await core.domainRole(uid(req), id)) !== "owner") return res.status(403).json({ error: "Only the owner can delete a domain." });
    await db.run("DELETE FROM domains WHERE id = ?", id);
    res.json({ ok: true });
  }),
);

app.post(
  "/api/domains/:id/members",
  h(async (req, res) => {
    res.json({ ok: true, ...(await core.share(me(req), "domain", idOf(req.params.id), req.body?.email)) });
  }),
);

app.delete(
  "/api/domains/:id/members/:userId",
  h(async (req, res) => {
    const id = idOf(req.params.id);
    const target = idOf(req.params.userId);
    const role = await core.domainRole(uid(req), id);
    if (!role || (role !== "owner" && target !== uid(req))) return res.status(403).json({ error: "Not allowed" });
    await db.run("DELETE FROM domain_members WHERE domain_id = ? AND user_id = ?", id, target);
    res.json({ ok: true });
  }),
);

app.delete(
  "/api/domains/:id/pending",
  h(async (req, res) => {
    const id = idOf(req.params.id);
    if (!(await core.domainRole(uid(req), id))) return res.status(404).json({ error: "Not found" });
    await db.run("DELETE FROM pending_shares WHERE domain_id = ? AND email = ?", id, cleanEmail(req.body?.email));
    res.json({ ok: true });
  }),
);

app.get(
  "/api/tasks",
  h(async (req, res) => {
    res.json(await core.listTasks(uid(req)));
  }),
);

app.post(
  "/api/tasks",
  h(async (req, res) => {
    res.json({ id: await core.createTask(uid(req), req.body || {}) });
  }),
);

app.patch(
  "/api/tasks/:id",
  h(async (req, res) => {
    await core.updateTask(uid(req), idOf(req.params.id), req.body || {});
    res.json({ ok: true });
  }),
);

app.delete(
  "/api/tasks/:id",
  h(async (req, res) => {
    await core.deleteTask(uid(req), idOf(req.params.id));
    res.json({ ok: true });
  }),
);

app.post(
  "/api/tasks/:id/members",
  h(async (req, res) => {
    res.json({ ok: true, ...(await core.share(me(req), "task", idOf(req.params.id), req.body?.email)) });
  }),
);

app.delete(
  "/api/tasks/:id/members/:userId",
  h(async (req, res) => {
    const id = idOf(req.params.id);
    const target = idOf(req.params.userId);
    const acc = await core.taskAccess(uid(req), id);
    if (!acc || (!acc.viaDomain && target !== uid(req))) return res.status(403).json({ error: "Not allowed" });
    await db.run("DELETE FROM task_members WHERE task_id = ? AND user_id = ?", id, target);
    res.json({ ok: true });
  }),
);

app.delete(
  "/api/tasks/:id/pending",
  h(async (req, res) => {
    const id = idOf(req.params.id);
    if (!(await core.taskAccess(uid(req), id))) return res.status(404).json({ error: "Not found" });
    await db.run("DELETE FROM pending_shares WHERE task_id = ? AND email = ?", id, cleanEmail(req.body?.email));
    res.json({ ok: true });
  }),
);

// Attachments. The file body is sent as is (application/octet-stream); its name and type come in headers.
app.post(
  "/api/tasks/:id/attachments",
  express.raw({ type: () => true, limit: files.MAX_UPLOAD + 1024 }),
  h(async (req, res) => {
    const name = decodeURIComponent(String(req.get("x-file-name") || ""));
    const id = await files.addUpload(uid(req), idOf(req.params.id), name, req.get("x-file-type"), req.body as Buffer);
    res.json({ id, task: await core.getTask(uid(req), idOf(req.params.id)) });
  }),
);
app.post(
  "/api/tasks/:id/links",
  h(async (req, res) => {
    const id = await files.addLink(uid(req), idOf(req.params.id), req.body?.url, req.body?.name);
    res.json({ id, task: await core.getTask(uid(req), idOf(req.params.id)) });
  }),
);
// OneDrive / SharePoint picker (needs the files permission on the Microsoft connection).
app.get(
  "/api/onedrive",
  h(async (req, res) => {
    res.json(await onedrive.browse(uid(req), req.query));
  }),
);
app.post(
  "/api/tasks/:id/onedrive",
  h(async (req, res) => {
    const id = await onedrive.attach(uid(req), idOf(req.params.id), req.body?.drive, req.body?.item);
    res.json({ id, task: await core.getTask(uid(req), idOf(req.params.id)) });
  }),
);
app.get(
  "/api/google",
  h(async (req, res) => {
    res.json(await google.status(uid(req)));
  }),
);
app.delete(
  "/api/google",
  h(async (req, res) => {
    await google.disconnect(uid(req));
    res.json({ ok: true });
  }),
);
app.get(
  "/api/google/picker",
  h(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(await google.pickerConfig(uid(req)));
  }),
);
app.post(
  "/api/tasks/:id/gdrive",
  h(async (req, res) => {
    const id = await google.attach(uid(req), idOf(req.params.id), req.body?.fileId);
    res.json({ id, task: await core.getTask(uid(req), idOf(req.params.id)) });
  }),
);
app.get(
  "/api/attachments/:id",
  h(async (req, res) => {
    const f = await files.download(uid(req), idOf(req.params.id));
    const inline = files.INLINE.has(f.mime) && req.query.download === undefined;
    res.setHeader("Content-Type", f.mime);
    res.setHeader("Content-Disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    // A file is never run as a page of this site.
    res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'");
    res.setHeader("Cache-Control", "private, max-age=300");
    res.send(f.data);
  }),
);
app.delete(
  "/api/attachments/:id",
  h(async (req, res) => {
    await files.remove(uid(req), idOf(req.params.id));
    res.json({ ok: true });
  }),
);

app.post(
  "/api/tasks/:id/subtasks",
  h(async (req, res) => {
    res.json({ id: await core.addSubtask(uid(req), idOf(req.params.id), req.body?.title) });
  }),
);

app.patch(
  "/api/subtasks/:id",
  h(async (req, res) => {
    await core.updateSubtask(uid(req), idOf(req.params.id), req.body || {});
    res.json({ ok: true });
  }),
);

app.delete(
  "/api/subtasks/:id",
  h(async (req, res) => {
    const s = await core.subtaskAccess(uid(req), idOf(req.params.id));
    await db.run("DELETE FROM subtasks WHERE id = ?", s.id);
    res.json({ ok: true });
  }),
);

app.use("/api", (_req, res) => {
  res.status(404).json({ error: "Not found" });
});

// ---------- web app ----------
app.use(
  express.static(PUBLIC_DIR, {
    extensions: ["html"], // /privacy, /terms, /help
    setHeaders(res, file) {
      if (file.endsWith("sw.js") || file.endsWith(".html")) res.setHeader("Cache-Control", "no-cache");
    },
  }),
);
app.use((req, res, next) => {
  if (req.method !== "GET") return next();
  res.setHeader("Cache-Control", "no-cache");
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: "Something went wrong." });
});

migrate()
  .then(() => {
    const server = app.listen(PORT, () => {
      console.log(`I'm busy listening on :${PORT} (email sign-in ${emailEnabled ? "on" : "off"})`);
    });
    process.on("SIGTERM", () => {
      server.close(() => void pool.end());
    });
  })
  .catch((e) => {
    console.error("Database setup failed:", e.message);
    process.exit(1);
  });
