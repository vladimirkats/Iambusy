import express, { type NextFunction, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { db, cleanup } from "./db.js";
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
type Row = Record<string, any>;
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

function startSession(req: Request, res: Response, userId: number) {
  const token = randomBytes(32).toString("base64url");
  const expires = now() + SESSION_DAYS * 86400_000;
  db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(sha(token), userId, expires);
  const secure = req.secure ? "; Secure" : "";
  res.setHeader(
    "Set-Cookie",
    `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`,
  );
}

// Very small in-memory rate limiter for sign-in endpoints.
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
  cleanup();
}, 600_000).unref();

interface AuthedRequest extends Request {
  user: { id: number; email: string; name: string };
}

function auth(req: Request, res: Response, next: NextFunction) {
  const token = cookies(req).sid;
  if (token) {
    const row = db
      .prepare(
        "SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?",
      )
      .get(sha(token), now()) as Row | undefined;
    if (row) {
      (req as AuthedRequest).user = row as AuthedRequest["user"];
      return next();
    }
  }
  res.status(401).json({ error: "Not signed in" });
}

const uid = (req: Request) => (req as AuthedRequest).user.id;

function createUser(email: string, name: string, passwordHash: string | null): number {
  const tx = db.transaction(() => {
    const id = Number(
      db.prepare("INSERT INTO users (email, name, password_hash) VALUES (?, ?, ?)").run(email, name, passwordHash)
        .lastInsertRowid,
    );
    db.prepare("INSERT INTO domains (owner_id, name, color, position) VALUES (?, 'Personal', '#22a06b', 1)").run(id);
    // Apply shares that were sent to this email before the account existed.
    const pend = db.prepare("SELECT * FROM pending_shares WHERE email = ?").all(email) as Row[];
    for (const p of pend) {
      if (p.domain_id) db.prepare("INSERT OR IGNORE INTO domain_members (domain_id, user_id) VALUES (?, ?)").run(p.domain_id, id);
      if (p.task_id) db.prepare("INSERT OR IGNORE INTO task_members (task_id, user_id) VALUES (?, ?)").run(p.task_id, id);
    }
    db.prepare("DELETE FROM pending_shares WHERE email = ?").run(email);
    return id;
  });
  return tx();
}

const nameFromEmail = (email: string) => {
  const local = email.split("@")[0] || "Me";
  return local.charAt(0).toUpperCase() + local.slice(1);
};

// ---------- access rules ----------
function domainRole(userId: number, domainId: number): "owner" | "member" | null {
  const d = db.prepare("SELECT owner_id FROM domains WHERE id = ?").get(domainId) as Row | undefined;
  if (!d) return null;
  if (d.owner_id === userId) return "owner";
  const m = db.prepare("SELECT 1 FROM domain_members WHERE domain_id = ? AND user_id = ?").get(domainId, userId);
  return m ? "member" : null;
}

function taskAccess(userId: number, taskId: number): { task: Row; viaDomain: boolean } | null {
  const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as Row | undefined;
  if (!task) return null;
  if (domainRole(userId, task.domain_id)) return { task, viaDomain: true };
  const m = db.prepare("SELECT 1 FROM task_members WHERE task_id = ? AND user_id = ?").get(taskId, userId);
  return m ? { task, viaDomain: false } : null;
}

const idParam = (v: unknown) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : 0;
};

// ---------- public endpoints ----------
app.get("/healthz", (_req, res) => {
  res.json({ ok: true });
});

app.get("/api/config", (_req, res) => {
  res.json({ emailLogin: emailEnabled });
});

app.post("/api/auth/register", async (req, res) => {
  const email = cleanEmail(req.body?.email);
  const name = str(req.body?.name, 60) || nameFromEmail(email);
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (limited(`reg:${req.ip}`, 10, 3600_000)) return res.status(429).json({ error: "Too many attempts. Try again later." });
  if (!validEmail(email)) return res.status(400).json({ error: "Enter a valid email." });
  if (password.length < 8 || password.length > 200)
    return res.status(400).json({ error: "Password must be at least 8 characters." });
  const existing = db.prepare("SELECT id, password_hash FROM users WHERE email = ?").get(email) as Row | undefined;
  if (existing) return res.status(409).json({ error: "This email already has an account. Sign in instead." });
  const id = createUser(email, name, await bcrypt.hash(password, 11));
  startSession(req, res, id);
  res.json({ ok: true });
});

app.post("/api/auth/login", async (req, res) => {
  const email = cleanEmail(req.body?.email);
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (limited(`login:${req.ip}`, 20, 900_000) || limited(`login:${email}`, 10, 900_000))
    return res.status(429).json({ error: "Too many attempts. Try again in a few minutes." });
  const user = db.prepare("SELECT id, password_hash FROM users WHERE email = ?").get(email) as Row | undefined;
  const ok = user?.password_hash ? await bcrypt.compare(password, user.password_hash) : false;
  if (!user || !ok) {
    const hint =
      user && !user.password_hash ? " This account uses email codes — choose “Email me a code”." : "";
    return res.status(401).json({ error: "Wrong email or password." + hint });
  }
  startSession(req, res, user.id);
  res.json({ ok: true });
});

app.post("/api/auth/code/request", async (req, res) => {
  if (!emailEnabled) return res.status(400).json({ error: "Email sign-in is not set up yet." });
  const email = cleanEmail(req.body?.email);
  if (!validEmail(email)) return res.status(400).json({ error: "Enter a valid email." });
  if (limited(`code:${req.ip}`, 10, 900_000) || limited(`code:${email}`, 5, 900_000))
    return res.status(429).json({ error: "Too many codes requested. Try again in a few minutes." });
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  db.prepare(
    "INSERT INTO login_codes (email, code_hash, expires_at, attempts) VALUES (?, ?, ?, 0) ON CONFLICT(email) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0",
  ).run(email, sha(email + ":" + code), now() + 600_000);
  try {
    await sendLoginCode(email, code);
  } catch (e) {
    console.error("code email failed", (e as Error).message);
    return res.status(502).json({ error: "Couldn't send the email. Try again." });
  }
  res.json({ ok: true });
});

app.post("/api/auth/code/verify", (req, res) => {
  const email = cleanEmail(req.body?.email);
  const code = str(req.body?.code, 12).replace(/\s/g, "");
  const row = db.prepare("SELECT * FROM login_codes WHERE email = ?").get(email) as Row | undefined;
  if (!row || row.expires_at < now() || row.attempts >= 5)
    return res.status(401).json({ error: "The code expired. Ask for a new one." });
  const a = Buffer.from(row.code_hash, "hex");
  const b = Buffer.from(sha(email + ":" + code), "hex");
  if (!timingSafeEqual(a, b)) {
    db.prepare("UPDATE login_codes SET attempts = attempts + 1 WHERE email = ?").run(email);
    return res.status(401).json({ error: "Wrong code." });
  }
  db.prepare("DELETE FROM login_codes WHERE email = ?").run(email);
  const user = db.prepare("SELECT id FROM users WHERE email = ?").get(email) as Row | undefined;
  const id = user ? user.id : createUser(email, nameFromEmail(email), null);
  startSession(req, res, id);
  res.json({ ok: true, isNew: !user });
});

app.post("/api/auth/logout", (req, res) => {
  const token = cookies(req).sid;
  if (token) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha(token));
  res.setHeader("Set-Cookie", "sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
  res.json({ ok: true });
});

// ---------- signed-in endpoints ----------
app.use("/api", auth);

app.get("/api/me", (req, res) => {
  const u = db.prepare("SELECT id, email, name, password_hash IS NOT NULL AS hasPassword FROM users WHERE id = ?").get(uid(req)) as Row;
  res.json({ ...u, hasPassword: Boolean(u.hasPassword) });
});

app.patch("/api/me", async (req, res) => {
  const name = str(req.body?.name, 60);
  if (name) db.prepare("UPDATE users SET name = ? WHERE id = ?").run(name, uid(req));
  if (typeof req.body?.password === "string" && req.body.password) {
    if (req.body.password.length < 8 || req.body.password.length > 200)
      return res.status(400).json({ error: "Password must be at least 8 characters." });
    db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(await bcrypt.hash(req.body.password, 11), uid(req));
  }
  res.json({ ok: true });
});

const userBrief = (r: Row) => ({ id: r.id, name: r.name, email: r.email });

function domainsFor(userId: number) {
  const rows = db
    .prepare(
      `SELECT d.*, u.name AS owner_name, u.email AS owner_email FROM domains d JOIN users u ON u.id = d.owner_id
       WHERE d.owner_id = ? OR EXISTS (SELECT 1 FROM domain_members m WHERE m.domain_id = d.id AND m.user_id = ?)
       ORDER BY d.position, d.id`,
    )
    .all(userId, userId) as Row[];
  const membersQ = db.prepare(
    "SELECT u.id, u.name, u.email FROM domain_members m JOIN users u ON u.id = m.user_id WHERE m.domain_id = ? ORDER BY u.name",
  );
  const pendingQ = db.prepare("SELECT email FROM pending_shares WHERE domain_id = ?");
  return rows.map((d) => ({
    id: d.id,
    name: d.name,
    color: d.color,
    icon: d.icon,
    position: d.position,
    role: d.owner_id === userId ? "owner" : "member",
    owner: { id: d.owner_id, name: d.owner_name, email: d.owner_email },
    members: (membersQ.all(d.id) as Row[]).map(userBrief),
    pending: (pendingQ.all(d.id) as Row[]).map((p) => p.email),
  }));
}

app.get("/api/domains", (req, res) => {
  res.json(domainsFor(uid(req)));
});

app.post("/api/domains", (req, res) => {
  const name = str(req.body?.name, 60);
  if (!name) return res.status(400).json({ error: "Name the domain." });
  const color = COLOR.test(req.body?.color) ? req.body.color : "#5b6cff";
  const icon = str(req.body?.icon, 8);
  const pos = (db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS p FROM domains WHERE owner_id = ?").get(uid(req)) as Row).p;
  const id = db
    .prepare("INSERT INTO domains (owner_id, name, color, icon, position) VALUES (?, ?, ?, ?, ?)")
    .run(uid(req), name, color, icon, pos).lastInsertRowid;
  res.json({ id: Number(id) });
});

app.patch("/api/domains/:id", (req, res) => {
  const id = idParam(req.params.id);
  if (!domainRole(uid(req), id)) return res.status(404).json({ error: "Not found" });
  const name = str(req.body?.name, 60);
  if (name) db.prepare("UPDATE domains SET name = ? WHERE id = ?").run(name, id);
  if (COLOR.test(req.body?.color)) db.prepare("UPDATE domains SET color = ? WHERE id = ?").run(req.body.color, id);
  if (typeof req.body?.icon === "string") db.prepare("UPDATE domains SET icon = ? WHERE id = ?").run(str(req.body.icon, 8), id);
  if (typeof req.body?.position === "number") db.prepare("UPDATE domains SET position = ? WHERE id = ?").run(req.body.position, id);
  res.json({ ok: true });
});

app.delete("/api/domains/:id", (req, res) => {
  const id = idParam(req.params.id);
  if (domainRole(uid(req), id) !== "owner") return res.status(403).json({ error: "Only the owner can delete a domain." });
  db.prepare("DELETE FROM domains WHERE id = ?").run(id);
  res.json({ ok: true });
});

// Share: add a person by email. If they have no account yet, the share waits for them.
function share(req: Request, res: Response, kind: "domain" | "task", targetId: number, label: string) {
  const email = cleanEmail(req.body?.email);
  if (!validEmail(email)) return res.status(400).json({ error: "Enter a valid email." });
  const me = (req as AuthedRequest).user;
  if (email === me.email.toLowerCase()) return res.status(400).json({ error: "That's you 🙂" });
  const other = db.prepare("SELECT id FROM users WHERE email = ?").get(email) as Row | undefined;
  if (other) {
    if (kind === "domain") db.prepare("INSERT OR IGNORE INTO domain_members (domain_id, user_id) VALUES (?, ?)").run(targetId, other.id);
    else db.prepare("INSERT OR IGNORE INTO task_members (task_id, user_id) VALUES (?, ?)").run(targetId, other.id);
  } else {
    const col = kind === "domain" ? "domain_id" : "task_id";
    const exists = db.prepare(`SELECT 1 FROM pending_shares WHERE email = ? AND ${col} = ?`).get(email, targetId);
    if (!exists)
      db.prepare(`INSERT INTO pending_shares (email, ${col}, invited_by) VALUES (?, ?, ?)`).run(email, targetId, me.id);
  }
  void sendShareNotice(email, me.name, label);
  res.json({ ok: true, pending: !other });
}

app.post("/api/domains/:id/members", (req, res) => {
  const id = idParam(req.params.id);
  const d = db.prepare("SELECT name FROM domains WHERE id = ?").get(id) as Row | undefined;
  if (!d || !domainRole(uid(req), id)) return res.status(404).json({ error: "Not found" });
  share(req, res, "domain", id, d.name);
});

app.delete("/api/domains/:id/members/:userId", (req, res) => {
  const id = idParam(req.params.id);
  const target = idParam(req.params.userId);
  const role = domainRole(uid(req), id);
  if (!role || (role !== "owner" && target !== uid(req))) return res.status(403).json({ error: "Not allowed" });
  db.prepare("DELETE FROM domain_members WHERE domain_id = ? AND user_id = ?").run(id, target);
  res.json({ ok: true });
});

app.delete("/api/domains/:id/pending", (req, res) => {
  const id = idParam(req.params.id);
  if (!domainRole(uid(req), id)) return res.status(404).json({ error: "Not found" });
  db.prepare("DELETE FROM pending_shares WHERE domain_id = ? AND email = ?").run(id, cleanEmail(req.body?.email));
  res.json({ ok: true });
});

app.get("/api/tasks", (req, res) => {
  const me = uid(req);
  const rows = db
    .prepare(
      `SELECT t.*, d.name AS domain_name, d.color AS domain_color,
         (d.owner_id = ? OR EXISTS (SELECT 1 FROM domain_members m WHERE m.domain_id = d.id AND m.user_id = ?)) AS via_domain,
         c.name AS creator_name
       FROM tasks t JOIN domains d ON d.id = t.domain_id JOIN users c ON c.id = t.creator_id
       WHERE d.owner_id = ?
          OR EXISTS (SELECT 1 FROM domain_members m WHERE m.domain_id = d.id AND m.user_id = ?)
          OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id = t.id AND tm.user_id = ?)
       ORDER BY t.position, t.id`,
    )
    .all(me, me, me, me, me) as Row[];
  const membersQ = db.prepare(
    "SELECT u.id, u.name, u.email FROM task_members m JOIN users u ON u.id = m.user_id WHERE m.task_id = ? ORDER BY u.name",
  );
  const pendingQ = db.prepare("SELECT email FROM pending_shares WHERE task_id = ?");
  const subsQ = db.prepare("SELECT id, title, done FROM subtasks WHERE task_id = ? ORDER BY position, id");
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
      members: (membersQ.all(t.id) as Row[]).map(userBrief),
      pending: (pendingQ.all(t.id) as Row[]).map((p) => p.email),
      subtasks: (subsQ.all(t.id) as Row[]).map((s) => ({ id: s.id, title: s.title, done: Boolean(s.done) })),
    })),
  );
});

app.post("/api/tasks", (req, res) => {
  const domainId = idParam(req.body?.domainId);
  if (!domainRole(uid(req), domainId)) return res.status(404).json({ error: "Domain not found" });
  const title = str(req.body?.title, 300);
  if (!title) return res.status(400).json({ error: "Give the task a title." });
  const status = ["todo", "doing", "done"].includes(req.body?.status) ? req.body.status : "todo";
  const priority = [0, 1, 2, 3].includes(req.body?.priority) ? req.body.priority : 0;
  const due = isDate(req.body?.dueDate) ? req.body.dueDate : null;
  const pos = (db.prepare("SELECT COALESCE(MIN(position), 0) - 1 AS p FROM tasks WHERE domain_id = ?").get(domainId) as Row).p;
  const id = db
    .prepare(
      "INSERT INTO tasks (domain_id, creator_id, title, notes, status, priority, due_date, position, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(domainId, uid(req), title, str(req.body?.notes, 5000), status, priority, due, pos, status === "done" ? new Date().toISOString() : null)
    .lastInsertRowid;
  res.json({ id: Number(id) });
});

app.patch("/api/tasks/:id", (req, res) => {
  const id = idParam(req.params.id);
  const acc = taskAccess(uid(req), id);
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
    if (!acc.viaDomain || !domainRole(uid(req), target))
      return res.status(403).json({ error: "You can't move this task there." });
    set("domain_id", target);
  }
  if (sets.length) {
    set("updated_at", new Date().toISOString());
    db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).run(...vals, id);
  }
  res.json({ ok: true });
});

app.delete("/api/tasks/:id", (req, res) => {
  const id = idParam(req.params.id);
  const acc = taskAccess(uid(req), id);
  if (!acc) return res.status(404).json({ error: "Not found" });
  if (!acc.viaDomain && acc.task.creator_id !== uid(req))
    return res.status(403).json({ error: "Only people in the task's domain can delete it." });
  db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
  res.json({ ok: true });
});

app.post("/api/tasks/:id/members", (req, res) => {
  const id = idParam(req.params.id);
  const acc = taskAccess(uid(req), id);
  if (!acc) return res.status(404).json({ error: "Not found" });
  share(req, res, "task", id, acc.task.title);
});

app.delete("/api/tasks/:id/members/:userId", (req, res) => {
  const id = idParam(req.params.id);
  const target = idParam(req.params.userId);
  const acc = taskAccess(uid(req), id);
  if (!acc || (!acc.viaDomain && target !== uid(req))) return res.status(403).json({ error: "Not allowed" });
  db.prepare("DELETE FROM task_members WHERE task_id = ? AND user_id = ?").run(id, target);
  res.json({ ok: true });
});

app.delete("/api/tasks/:id/pending", (req, res) => {
  const id = idParam(req.params.id);
  if (!taskAccess(uid(req), id)) return res.status(404).json({ error: "Not found" });
  db.prepare("DELETE FROM pending_shares WHERE task_id = ? AND email = ?").run(id, cleanEmail(req.body?.email));
  res.json({ ok: true });
});

app.post("/api/tasks/:id/subtasks", (req, res) => {
  const id = idParam(req.params.id);
  if (!taskAccess(uid(req), id)) return res.status(404).json({ error: "Not found" });
  const title = str(req.body?.title, 300);
  if (!title) return res.status(400).json({ error: "Empty item" });
  const pos = (db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS p FROM subtasks WHERE task_id = ?").get(id) as Row).p;
  const sid = db.prepare("INSERT INTO subtasks (task_id, title, position) VALUES (?, ?, ?)").run(id, title, pos).lastInsertRowid;
  res.json({ id: Number(sid) });
});

function subAccess(req: Request) {
  const s = db.prepare("SELECT * FROM subtasks WHERE id = ?").get(idParam(req.params.id)) as Row | undefined;
  return s && taskAccess(uid(req), s.task_id) ? s : null;
}

app.patch("/api/subtasks/:id", (req, res) => {
  const s = subAccess(req);
  if (!s) return res.status(404).json({ error: "Not found" });
  if (typeof req.body?.done === "boolean") db.prepare("UPDATE subtasks SET done = ? WHERE id = ?").run(req.body.done ? 1 : 0, s.id);
  const title = str(req.body?.title, 300);
  if (title) db.prepare("UPDATE subtasks SET title = ? WHERE id = ?").run(title, s.id);
  res.json({ ok: true });
});

app.delete("/api/subtasks/:id", (req, res) => {
  const s = subAccess(req);
  if (!s) return res.status(404).json({ error: "Not found" });
  db.prepare("DELETE FROM subtasks WHERE id = ?").run(s.id);
  res.json({ ok: true });
});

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

app.listen(PORT, () => {
  console.log(`Avi Tasks listening on :${PORT} (email sign-in ${emailEnabled ? "on" : "off"})`);
});
