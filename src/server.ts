import express, { type NextFunction, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import { randomInt, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { db, migrate, cleanup, pool } from "./db.js";
import { emailEnabled, sendLoginCode } from "./mail.js";
import { cookies, createUser, nameFromEmail, sessionUser, sha, startSession } from "./session.js";
import * as core from "./core.js";
import { AppError, cleanEmail, validEmail, str, idOf, type Actor } from "./core.js";
import { oauthRouter, connectedApps, revokeApp } from "./oauth.js";
import { mcpRouter } from "./mcp.js";

const app = express();
const PORT = Number(process.env.PORT || 8080);
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

app.disable("x-powered-by");
app.set("trust proxy", true);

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
  if (req.method !== "GET" && req.method !== "HEAD" && hasBody && !req.is("application/json")) {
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

app.get("/api/config", (_req, res) => {
  res.json({ emailLogin: emailEnabled });
});

app.post(
  "/api/auth/register",
  h(async (req, res) => {
    const email = cleanEmail(req.body?.email);
    const name = str(req.body?.name, 60) || nameFromEmail(email);
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (limited(`reg:${req.ip}`, 10, 3600_000)) return res.status(429).json({ error: "Too many attempts. Try again later." });
    if (!validEmail(email)) return res.status(400).json({ error: "Enter a valid email." });
    if (password.length < 8 || password.length > 200)
      return res.status(400).json({ error: "Password must be at least 8 characters." });
    if (await db.one("SELECT id FROM users WHERE email = ?", email))
      return res.status(409).json({ error: "This email already has an account. Sign in instead." });
    const id = await createUser(email, name, await bcrypt.hash(password, 11));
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
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    await db.run(
      "INSERT INTO login_codes (email, code_hash, expires_at, attempts) VALUES (?, ?, ?, 0) ON CONFLICT (email) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0",
      email,
      sha(email + ":" + code),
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
      return res.status(502).json({ error: `Couldn't send the email. ${why}`, code: err.code || null });
    }
    res.json({ ok: true });
  }),
);

app.post(
  "/api/auth/code/verify",
  h(async (req, res) => {
    const email = cleanEmail(req.body?.email);
    const code = str(req.body?.code, 12).replace(/\s/g, "");
    const row = await db.one("SELECT * FROM login_codes WHERE email = ?", email);
    if (!row || Number(row.expires_at) < now() || row.attempts >= 5)
      return res.status(401).json({ error: "The code expired. Ask for a new one." });
    const a = Buffer.from(row.code_hash, "hex");
    const b = Buffer.from(sha(email + ":" + code), "hex");
    if (!timingSafeEqual(a, b)) {
      await db.run("UPDATE login_codes SET attempts = attempts + 1 WHERE email = ?", email);
      return res.status(401).json({ error: "Wrong code." });
    }
    await db.run("DELETE FROM login_codes WHERE email = ?", email);
    const user = await db.one("SELECT id FROM users WHERE email = ?", email);
    const id = user ? user.id : await createUser(email, nameFromEmail(email), null);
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
      await db.run("UPDATE users SET password_hash = ? WHERE id = ?", await bcrypt.hash(req.body.password, 11), uid(req));
    }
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
