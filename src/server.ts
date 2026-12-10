import express, { type NextFunction, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { db, tx, migrate, cleanup, pool, type Db, type Row } from "./db.js";
import { emailEnabled, sendLoginCode, sendShareNotice } from "./mail.js";

const app = express();
const PORT = Number(process.env.PORT || 8080);
const SESSION_DAYS = 60;
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

app.disable("x-powered-by");
app.set("trust proxy", true);
app.use(express.json({ limit: "100kb" }));

// ---------- security headers ----------
app.use((_req, res, next) => {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("X-Frame-Options", "DENY");
  next();
});

// State-changing API calls must be JSON: browsers can't send JSON cross-site without CORS,
// and the session cookie is SameSite=Lax, so this blocks cross-site request forgery.
app.use("/api", (req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD" && !req.is("application/json")) {
    return res.status(415).json({ error: "Expected JSON" });
  }
  next();
});

// ---------- helpers ----------
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const now = () => Date.now();
const cleanEmail = (e: unknown) => (typeof e === "string" ? e.trim().toLowerCase() : "");
const validEmail = (e: string) => e.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const isDate = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
const COLOR = /^#[0-9a-fA-F]{6}$/;

function cookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

async function startSession(req: Request, res: Response, userId: number) {
  const token = randomBytes(32).toString("base64url");
  const expires = now() + SESSION_DAYS * 86400_000;
  await db.run("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)", sha(token), userId, expires);
  const secure = req.secure ? "; Secure" : "";
  res.setHeader("Set-Cookie", `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`);
}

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

// Express 5 passes rejected promises to the error handler; this keeps handlers short.
type Handler = (req: Request, res: Response) => Promise<unknown>;
const h = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);

interface AuthedRequest extends Request {
  user: { id: number; email: string; name: string };
}

async function auth(req: Request, res: Response, next: NextFunction) {
  try {
    const token = cookies(req).sid;
    if (token) {
      const row = await db.one(
        "SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?",
        sha(token),
        now(),
      );
      if (row) {
        (req as AuthedRequest).user = row as AuthedRequest["user"];
        return next();
      }
    }
    res.status(401).json({ error: "Not signed in" });
  } catch (e) {
    next(e);
  }
}

const uid = (req: Request) => (req as AuthedRequest).user.id;

function createUser(email: string, name: string, passwordHash: string | null): Promise<number> {
  return tx(async (q) => {
    const id = (await q.one("INSERT INTO users (email, name, password_hash) VALUES (?, ?, ?) RETURNING id", email, name, passwordHash))!.id as number;
    await q.run("INSERT INTO domains (owner_id, name, color, position) VALUES (?, 'Personal', '#22a06b', 1)", id);
    // Apply shares that were sent to this email before the account existed.
    for (const p of await q.all("SELECT * FROM pending_shares WHERE email = ?", email)) {
      if (p.domain_id) await q.run("INSERT INTO domain_members (domain_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING", p.domain_id, id);
      if (p.task_id) await q.run("INSERT INTO task_members (task_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING", p.task_id, id);
    }
    await q.run("DELETE FROM pending_shares WHERE email = ?", email);
    return id;
  });
}

const nameFromEmail = (email: string) => {
  const local = email.split("@")[0] || "Me";
  return local.charAt(0).toUpperCase() + local.slice(1);
};

// ---------- access rules ----------
async function domainRole(userId: number, domainId: number, q: Db = db): Promise<"owner" | "member" | null> {
  const d = await q.one("SELECT owner_id FROM domains WHERE id = ?", domainId);
  if (!d) return null;
  if (d.owner_id === userId) return "owner";
  const m = await q.one("SELECT 1 FROM domain_members WHERE domain_id = ? AND user_id = ?", domainId, userId);
  return m ? "member" : null;
}

async function taskAccess(userId: number, taskId: number): Promise<{ task: Row; viaDomain: boolean } | null> {
  const task = await db.one("SELECT * FROM tasks WHERE id = ?", taskId);
  if (!task) return null;
  if (await domainRole(userId, task.domain_id)) return { task, viaDomain: true };
  const m = await db.one("SELECT 1 FROM task_members WHERE task_id = ? AND user_id = ?", taskId, userId);
  return m ? { task, viaDomain: false } : null;
}

const idParam = (v: unknown) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n < 2 ** 31 ? n : 0;
};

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

const userBrief = (r: Row) => ({ id: r.id, name: r.name, email: r.email });

async function domainsFor(userId: number) {
  const rows = await db.all(
    `SELECT d.*, u.name AS owner_name, u.email AS owner_email FROM domains d JOIN users u ON u.id = d.owner_id
     WHERE d.owner_id = ? OR EXISTS (SELECT 1 FROM domain_members m WHERE m.domain_id = d.id AND m.user_id = ?)
     ORDER BY d.position, d.id`,
    userId,
    userId,
  );
  const ids = rows.map((d) => d.id);
  const members = ids.length
    ? await db.all(
        "SELECT m.domain_id, u.id, u.name, u.email FROM domain_members m JOIN users u ON u.id = m.user_id WHERE m.domain_id = ANY(?::int[]) ORDER BY u.name",
        ids,
      )
    : [];
  const pending = ids.length ? await db.all("SELECT domain_id, email FROM pending_shares WHERE domain_id = ANY(?::int[])", ids) : [];
  return rows.map((d) => ({
    id: d.id,
    name: d.name,
    color: d.color,
    icon: d.icon,
    position: d.position,
    role: d.owner_id === userId ? "owner" : "member",
    owner: { id: d.owner_id, name: d.owner_name, email: d.owner_email },
    members: members.filter((m) => m.domain_id === d.id).map(userBrief),
    pending: pending.filter((p) => p.domain_id === d.id).map((p) => p.email),
  }));
}

app.get(
  "/api/domains",
  h(async (req, res) => {
    res.json(await domainsFor(uid(req)));
  }),
);

app.post(
  "/api/domains",
  h(async (req, res) => {
    const name = str(req.body?.name, 60);
    if (!name) return res.status(400).json({ error: "Name the domain." });
    const color = COLOR.test(req.body?.color) ? req.body.color : "#5b6cff";
    const icon = str(req.body?.icon, 8);
    const pos = (await db.one("SELECT COALESCE(MAX(position), 0) + 1 AS p FROM domains WHERE owner_id = ?", uid(req)))!.p;
    const row = await db.one(
      "INSERT INTO domains (owner_id, name, color, icon, position) VALUES (?, ?, ?, ?, ?) RETURNING id",
      uid(req),
      name,
      color,
      icon,
      pos,
    );
    res.json({ id: row!.id });
  }),
);

app.patch(
  "/api/domains/:id",
  h(async (req, res) => {
    const id = idParam(req.params.id);
    if (!(await domainRole(uid(req), id))) return res.status(404).json({ error: "Not found" });
    const name = str(req.body?.name, 60);
    if (name) await db.run("UPDATE domains SET name = ? WHERE id = ?", name, id);
    if (COLOR.test(req.body?.color)) await db.run("UPDATE domains SET color = ? WHERE id = ?", req.body.color, id);
    if (typeof req.body?.icon === "string") await db.run("UPDATE domains SET icon = ? WHERE id = ?", str(req.body.icon, 8), id);
    if (typeof req.body?.position === "number" && Number.isFinite(req.body.position))
      await db.run("UPDATE domains SET position = ? WHERE id = ?", req.body.position, id);
    res.json({ ok: true });
  }),
);

app.delete(
  "/api/domains/:id",
  h(async (req, res) => {
    const id = idParam(req.params.id);
    if ((await domainRole(uid(req), id)) !== "owner") return res.status(403).json({ error: "Only the owner can delete a domain." });
    await db.run("DELETE FROM domains WHERE id = ?", id);
    res.json({ ok: true });
  }),
);

// Share: add a person by email. If they have no account yet, the share waits for them.
async function share(req: Request, res: Response, kind: "domain" | "task", targetId: number, label: string) {
  const email = cleanEmail(req.body?.email);
  if (!validEmail(email)) return res.status(400).json({ error: "Enter a valid email." });
  const me = (req as AuthedRequest).user;
  if (email === me.email.toLowerCase()) return res.status(400).json({ error: "That's you 🙂" });
  const other = await db.one("SELECT id FROM users WHERE email = ?", email);
  if (other) {
    if (kind === "domain")
      await db.run("INSERT INTO domain_members (domain_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING", targetId, other.id);
    else await db.run("INSERT INTO task_members (task_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING", targetId, other.id);
  } else {
    const col = kind === "domain" ? "domain_id" : "task_id";
    if (!(await db.one(`SELECT 1 FROM pending_shares WHERE email = ? AND ${col} = ?`, email, targetId)))
      await db.run(`INSERT INTO pending_shares (email, ${col}, invited_by) VALUES (?, ?, ?)`, email, targetId, me.id);
  }
  void sendShareNotice(email, me.name, label);
  res.json({ ok: true, pending: !other });
}

app.post(
  "/api/domains/:id/members",
  h(async (req, res) => {
    const id = idParam(req.params.id);
    const d = await db.one("SELECT name FROM domains WHERE id = ?", id);
    if (!d || !(await domainRole(uid(req), id))) return res.status(404).json({ error: "Not found" });
    await share(req, res, "domain", id, d.name);
  }),
);

app.delete(
  "/api/domains/:id/members/:userId",
  h(async (req, res) => {
    const id = idParam(req.params.id);
    const target = idParam(req.params.userId);
    const role = await domainRole(uid(req), id);
    if (!role || (role !== "owner" && target !== uid(req))) return res.status(403).json({ error: "Not allowed" });
    await db.run("DELETE FROM domain_members WHERE domain_id = ? AND user_id = ?", id, target);
    res.json({ ok: true });
  }),
);

app.delete(
  "/api/domains/:id/pending",
  h(async (req, res) => {
    const id = idParam(req.params.id);
    if (!(await domainRole(uid(req), id))) return res.status(404).json({ error: "Not found" });
    await db.run("DELETE FROM pending_shares WHERE domain_id = ? AND email = ?", id, cleanEmail(req.body?.email));
    res.json({ ok: true });
  }),
);

app.get(
  "/api/tasks",
  h(async (req, res) => {
    const me = uid(req);
    const rows = await db.all(
      `SELECT t.*, d.name AS domain_name, d.color AS domain_color,
         (d.owner_id = ? OR EXISTS (SELECT 1 FROM domain_members m WHERE m.domain_id = d.id AND m.user_id = ?)) AS via_domain,
         c.name AS creator_name
       FROM tasks t JOIN domains d ON d.id = t.domain_id JOIN users c ON c.id = t.creator_id
       WHERE d.owner_id = ?
          OR EXISTS (SELECT 1 FROM domain_members m WHERE m.domain_id = d.id AND m.user_id = ?)
          OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id = t.id AND tm.user_id = ?)
       ORDER BY t.position, t.id`,
      me,
      me,
      me,
      me,
      me,
    );
    const ids = rows.map((t) => t.id);
    const [members, pending, subs] = ids.length
      ? await Promise.all([
          db.all(
            "SELECT m.task_id, u.id, u.name, u.email FROM task_members m JOIN users u ON u.id = m.user_id WHERE m.task_id = ANY(?::int[]) ORDER BY u.name",
            ids,
          ),
          db.all("SELECT task_id, email FROM pending_shares WHERE task_id = ANY(?::int[])", ids),
          db.all("SELECT id, task_id, title, done FROM subtasks WHERE task_id = ANY(?::int[]) ORDER BY position, id", ids),
        ])
      : [[], [], []];
    res.json(
      rows.map((t) => ({
        id: t.id,
        domainId: t.domain_id,
        domainName: t.domain_name,
        domainColor: t.domain_color,
        title: t.title,
        notes: t.notes,
        status: t.status,
        priority: t.priority,
        dueDate: t.due_date,
        position: t.position,
        createdAt: t.created_at,
        updatedAt: t.updated_at,
        completedAt: t.completed_at,
        creator: { id: t.creator_id, name: t.creator_name },
        sharedWithMe: !t.via_domain,
        members: members.filter((m) => m.task_id === t.id).map(userBrief),
        pending: pending.filter((p) => p.task_id === t.id).map((p) => p.email),
        subtasks: subs.filter((s) => s.task_id === t.id).map((s) => ({ id: s.id, title: s.title, done: s.done })),
      })),
    );
  }),
);

app.post(
  "/api/tasks",
  h(async (req, res) => {
    const domainId = idParam(req.body?.domainId);
    if (!(await domainRole(uid(req), domainId))) return res.status(404).json({ error: "Domain not found" });
    const title = str(req.body?.title, 300);
    if (!title) return res.status(400).json({ error: "Give the task a title." });
    const status = ["todo", "doing", "done"].includes(req.body?.status) ? req.body.status : "todo";
    const priority = [0, 1, 2, 3].includes(req.body?.priority) ? req.body.priority : 0;
    const due = isDate(req.body?.dueDate) ? req.body.dueDate : null;
    const pos = (await db.one("SELECT COALESCE(MIN(position), 0) - 1 AS p FROM tasks WHERE domain_id = ?", domainId))!.p;
    const row = await db.one(
      "INSERT INTO tasks (domain_id, creator_id, title, notes, status, priority, due_date, position, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
      domainId,
      uid(req),
      title,
      str(req.body?.notes, 5000),
      status,
      priority,
      due,
      pos,
      status === "done" ? new Date().toISOString() : null,
    );
    res.json({ id: row!.id });
  }),
);

app.patch(
  "/api/tasks/:id",
  h(async (req, res) => {
    const id = idParam(req.params.id);
    const acc = await taskAccess(uid(req), id);
    if (!acc) return res.status(404).json({ error: "Not found" });
    const b = req.body || {};
    const sets: string[] = [];
    const vals: unknown[] = [];
    const set = (col: string, v: unknown) => {
      sets.push(`${col} = ?`);
      vals.push(v);
    };
    if (typeof b.title === "string" && str(b.title, 300)) set("title", str(b.title, 300));
    if (typeof b.notes === "string") set("notes", str(b.notes, 5000));
    if (["todo", "doing", "done"].includes(b.status)) {
      set("status", b.status);
      if (b.status === "done" && acc.task.status !== "done") set("completed_at", new Date().toISOString());
      if (b.status !== "done") set("completed_at", null);
    }
    if ([0, 1, 2, 3].includes(b.priority)) set("priority", b.priority);
    if (b.dueDate === null || isDate(b.dueDate)) set("due_date", b.dueDate);
    if (typeof b.position === "number" && Number.isFinite(b.position)) set("position", b.position);
    if (b.domainId !== undefined) {
      const target = idParam(b.domainId);
      if (!acc.viaDomain || !(await domainRole(uid(req), target)))
        return res.status(403).json({ error: "You can't move this task there." });
      set("domain_id", target);
    }
    if (sets.length) {
      set("updated_at", new Date().toISOString());
      await db.run(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`, ...vals, id);
    }
    res.json({ ok: true });
  }),
);

app.delete(
  "/api/tasks/:id",
  h(async (req, res) => {
    const id = idParam(req.params.id);
    const acc = await taskAccess(uid(req), id);
    if (!acc) return res.status(404).json({ error: "Not found" });
    if (!acc.viaDomain && acc.task.creator_id !== uid(req))
      return res.status(403).json({ error: "Only people in the task's domain can delete it." });
    await db.run("DELETE FROM tasks WHERE id = ?", id);
    res.json({ ok: true });
  }),
);

app.post(
  "/api/tasks/:id/members",
  h(async (req, res) => {
    const id = idParam(req.params.id);
    const acc = await taskAccess(uid(req), id);
    if (!acc) return res.status(404).json({ error: "Not found" });
    await share(req, res, "task", id, acc.task.title);
  }),
);

app.delete(
  "/api/tasks/:id/members/:userId",
  h(async (req, res) => {
    const id = idParam(req.params.id);
    const target = idParam(req.params.userId);
    const acc = await taskAccess(uid(req), id);
    if (!acc || (!acc.viaDomain && target !== uid(req))) return res.status(403).json({ error: "Not allowed" });
    await db.run("DELETE FROM task_members WHERE task_id = ? AND user_id = ?", id, target);
    res.json({ ok: true });
  }),
);

app.delete(
  "/api/tasks/:id/pending",
  h(async (req, res) => {
    const id = idParam(req.params.id);
    if (!(await taskAccess(uid(req), id))) return res.status(404).json({ error: "Not found" });
    await db.run("DELETE FROM pending_shares WHERE task_id = ? AND email = ?", id, cleanEmail(req.body?.email));
    res.json({ ok: true });
  }),
);

app.post(
  "/api/tasks/:id/subtasks",
  h(async (req, res) => {
    const id = idParam(req.params.id);
    if (!(await taskAccess(uid(req), id))) return res.status(404).json({ error: "Not found" });
    const title = str(req.body?.title, 300);
    if (!title) return res.status(400).json({ error: "Empty item" });
    const pos = (await db.one("SELECT COALESCE(MAX(position), 0) + 1 AS p FROM subtasks WHERE task_id = ?", id))!.p;
    const row = await db.one("INSERT INTO subtasks (task_id, title, position) VALUES (?, ?, ?) RETURNING id", id, title, pos);
    res.json({ id: row!.id });
  }),
);

async function subAccess(req: Request) {
  const s = await db.one("SELECT * FROM subtasks WHERE id = ?", idParam(req.params.id));
  return s && (await taskAccess(uid(req), s.task_id)) ? s : null;
}

app.patch(
  "/api/subtasks/:id",
  h(async (req, res) => {
    const s = await subAccess(req);
    if (!s) return res.status(404).json({ error: "Not found" });
    if (typeof req.body?.done === "boolean") await db.run("UPDATE subtasks SET done = ? WHERE id = ?", req.body.done, s.id);
    const title = str(req.body?.title, 300);
    if (title) await db.run("UPDATE subtasks SET title = ? WHERE id = ?", title, s.id);
    res.json({ ok: true });
  }),
);

app.delete(
  "/api/subtasks/:id",
  h(async (req, res) => {
    const s = await subAccess(req);
    if (!s) return res.status(404).json({ error: "Not found" });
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
