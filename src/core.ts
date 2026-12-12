// Business logic shared by the web app's REST API and the Claude connector (MCP).
// Every function takes the acting user's id and applies the same access rules.
import { db, type Db, type Row } from "./db.js";
import { forTasks as attachmentsFor } from "./files.js";
import { sendShareNotice } from "./mail.js";

export class AppError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface Actor {
  id: number;
  email: string;
  name: string;
}

export const cleanEmail = (e: unknown) => (typeof e === "string" ? e.trim().toLowerCase() : "");
export const validEmail = (e: string) => e.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
export const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
export const isDate = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
export const COLOR = /^#[0-9a-fA-F]{6}$/;
export const STATUSES = ["todo", "doing", "done"] as const;
export type Status = (typeof STATUSES)[number];
export const idOf = (v: unknown) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n < 2 ** 31 ? n : 0;
};

// ---------- access rules ----------
export async function domainRole(userId: number, domainId: number, q: Db = db): Promise<"owner" | "member" | null> {
  const d = await q.one("SELECT owner_id FROM domains WHERE id = ?", domainId);
  if (!d) return null;
  if (d.owner_id === userId) return "owner";
  const m = await q.one("SELECT 1 FROM domain_members WHERE domain_id = ? AND user_id = ?", domainId, userId);
  return m ? "member" : null;
}

export async function taskAccess(userId: number, taskId: number): Promise<{ task: Row; viaDomain: boolean } | null> {
  const task = await db.one("SELECT * FROM tasks WHERE id = ?", taskId);
  if (!task) return null;
  if (await domainRole(userId, task.domain_id)) return { task, viaDomain: true };
  const m = await db.one("SELECT 1 FROM task_members WHERE task_id = ? AND user_id = ?", taskId, userId);
  return m ? { task, viaDomain: false } : null;
}

async function mustTask(userId: number, taskId: number) {
  const acc = await taskAccess(userId, taskId);
  if (!acc) throw new AppError(404, "Task not found");
  return acc;
}

const userBrief = (r: Row) => ({ id: r.id as number, name: r.name as string, email: r.email as string });

// ---------- domains ----------
export async function listDomains(userId: number) {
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
    id: d.id as number,
    name: d.name as string,
    color: d.color as string,
    icon: d.icon as string,
    position: d.position as number,
    role: (d.owner_id === userId ? "owner" : "member") as "owner" | "member",
    owner: { id: d.owner_id as number, name: d.owner_name as string, email: d.owner_email as string },
    members: members.filter((m) => m.domain_id === d.id).map(userBrief),
    pending: pending.filter((p) => p.domain_id === d.id).map((p) => p.email as string),
  }));
}

export async function createDomain(userId: number, input: { name?: unknown; color?: unknown; icon?: unknown }) {
  const name = str(input.name, 60);
  if (!name) throw new AppError(400, "Name the domain.");
  const color = typeof input.color === "string" && COLOR.test(input.color) ? input.color : "#5b6cff";
  const icon = str(input.icon, 8);
  const pos = (await db.one("SELECT COALESCE(MAX(position), 0) + 1 AS p FROM domains WHERE owner_id = ?", userId))!.p;
  const row = await db.one(
    "INSERT INTO domains (owner_id, name, color, icon, position) VALUES (?, ?, ?, ?, ?) RETURNING id",
    userId,
    name,
    color,
    icon,
    pos,
  );
  return row!.id as number;
}

/** Finds a domain the user can see by id or by name (case-insensitive). */
export async function resolveDomain(userId: number, ref: unknown): Promise<number> {
  const domains = await listDomains(userId);
  if (typeof ref === "number" || (typeof ref === "string" && /^\d+$/.test(ref))) {
    const d = domains.find((x) => x.id === Number(ref));
    if (d) return d.id;
  }
  if (typeof ref === "string" && ref.trim()) {
    const n = ref.trim().toLowerCase();
    const d = domains.find((x) => x.name.toLowerCase() === n) || domains.find((x) => x.name.toLowerCase().includes(n));
    if (d) return d.id;
    throw new AppError(404, `No domain called "${ref}". Domains: ${domains.map((x) => x.name).join(", ")}`);
  }
  if (!domains.length) throw new AppError(404, "No domains yet");
  return (domains.find((x) => x.role === "owner" && x.name === "Personal") || domains[0]).id;
}

// ---------- tasks ----------
export type TaskView = Awaited<ReturnType<typeof listTasks>>[number];

export async function listTasks(userId: number, opts: { ids?: number[] } = {}) {
  const me = userId;
  const rows = await db.all(
    `SELECT t.*, d.name AS domain_name, d.color AS domain_color,
       (d.owner_id = ? OR EXISTS (SELECT 1 FROM domain_members m WHERE m.domain_id = d.id AND m.user_id = ?)) AS via_domain,
       c.name AS creator_name
     FROM tasks t JOIN domains d ON d.id = t.domain_id JOIN users c ON c.id = t.creator_id
     WHERE (d.owner_id = ?
        OR EXISTS (SELECT 1 FROM domain_members m WHERE m.domain_id = d.id AND m.user_id = ?)
        OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id = t.id AND tm.user_id = ?))
       ${opts.ids ? "AND t.id = ANY(?::int[])" : ""}
     ORDER BY t.position, t.id`,
    me,
    me,
    me,
    me,
    me,
    ...(opts.ids ? [opts.ids] : []),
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
  const files = await attachmentsFor(ids);
  return rows.map((t) => ({
    id: t.id as number,
    domainId: t.domain_id as number,
    domainName: t.domain_name as string,
    domainColor: t.domain_color as string,
    title: t.title as string,
    notes: t.notes as string,
    status: t.status as Status,
    priority: t.priority as number,
    dueDate: t.due_date as string | null,
    position: t.position as number,
    createdAt: t.created_at as Date,
    updatedAt: t.updated_at as Date,
    completedAt: t.completed_at as string | null,
    creator: { id: t.creator_id as number, name: t.creator_name as string },
    sharedWithMe: !t.via_domain,
    members: members.filter((m) => m.task_id === t.id).map(userBrief),
    pending: pending.filter((p) => p.task_id === t.id).map((p) => p.email as string),
    subtasks: subs.filter((s) => s.task_id === t.id).map((s) => ({ id: s.id as number, title: s.title as string, done: Boolean(s.done) })),
    attachments: files.get(t.id) || [],
  }));
}

export async function getTask(userId: number, taskId: number) {
  await mustTask(userId, taskId);
  return (await listTasks(userId, { ids: [taskId] }))[0];
}

export interface TaskInput {
  domainId?: unknown;
  title?: unknown;
  notes?: unknown;
  status?: unknown;
  priority?: unknown;
  dueDate?: unknown;
}

export async function createTask(userId: number, input: TaskInput) {
  const domainId = idOf(input.domainId);
  if (!(await domainRole(userId, domainId))) throw new AppError(404, "Domain not found");
  const title = str(input.title, 300);
  if (!title) throw new AppError(400, "Give the task a title.");
  const status = STATUSES.includes(input.status as Status) ? (input.status as Status) : "todo";
  const priority = [0, 1, 2, 3].includes(input.priority as number) ? (input.priority as number) : 0;
  const due = isDate(input.dueDate) ? (input.dueDate as string) : null;
  const pos = (await db.one("SELECT COALESCE(MIN(position), 0) - 1 AS p FROM tasks WHERE domain_id = ?", domainId))!.p;
  const row = await db.one(
    "INSERT INTO tasks (domain_id, creator_id, title, notes, status, priority, due_date, position, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
    domainId,
    userId,
    title,
    str(input.notes, 5000),
    status,
    priority,
    due,
    pos,
    status === "done" ? new Date().toISOString() : null,
  );
  return row!.id as number;
}

export interface TaskPatch extends TaskInput {
  position?: unknown;
}

export async function updateTask(userId: number, taskId: number, b: TaskPatch) {
  const acc = await mustTask(userId, taskId);
  const sets: string[] = [];
  const vals: unknown[] = [];
  const set = (col: string, v: unknown) => {
    sets.push(`${col} = ?`);
    vals.push(v);
  };
  if (typeof b.title === "string" && str(b.title, 300)) set("title", str(b.title, 300));
  if (typeof b.notes === "string") set("notes", str(b.notes, 5000));
  if (STATUSES.includes(b.status as Status)) {
    set("status", b.status);
    if (b.status === "done" && acc.task.status !== "done") set("completed_at", new Date().toISOString());
    if (b.status !== "done") set("completed_at", null);
  }
  if ([0, 1, 2, 3].includes(b.priority as number)) set("priority", b.priority);
  if (b.dueDate === null || isDate(b.dueDate)) set("due_date", b.dueDate);
  if (typeof b.position === "number" && Number.isFinite(b.position)) set("position", b.position);
  if (b.domainId !== undefined) {
    const target = idOf(b.domainId);
    if (!acc.viaDomain || !(await domainRole(userId, target))) throw new AppError(403, "You can't move this task there.");
    set("domain_id", target);
  }
  if (sets.length) {
    set("updated_at", new Date().toISOString());
    await db.run(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`, ...vals, taskId);
  }
}

/** Adds text to the end of a task's notes (keeps what is there). */
export async function appendNotes(userId: number, taskId: number, text: string) {
  const acc = await mustTask(userId, taskId);
  const add = str(text, 5000);
  if (!add) throw new AppError(400, "Nothing to add.");
  const notes = (acc.task.notes ? acc.task.notes + "\n\n" : "") + add;
  if (notes.length > 5000) throw new AppError(400, "Notes would be longer than 5000 characters. Shorten the text.");
  await db.run("UPDATE tasks SET notes = ?, updated_at = now() WHERE id = ?", notes, taskId);
}

export async function deleteTask(userId: number, taskId: number) {
  const acc = await mustTask(userId, taskId);
  if (!acc.viaDomain && acc.task.creator_id !== userId)
    throw new AppError(403, "Only people in the task's domain can delete it.");
  await db.run("DELETE FROM tasks WHERE id = ?", taskId);
}

export async function addSubtask(userId: number, taskId: number, titleIn: unknown) {
  await mustTask(userId, taskId);
  const title = str(titleIn, 300);
  if (!title) throw new AppError(400, "Empty item");
  const pos = (await db.one("SELECT COALESCE(MAX(position), 0) + 1 AS p FROM subtasks WHERE task_id = ?", taskId))!.p;
  const row = await db.one("INSERT INTO subtasks (task_id, title, position) VALUES (?, ?, ?) RETURNING id", taskId, title, pos);
  return row!.id as number;
}

export async function subtaskAccess(userId: number, subId: number) {
  const s = await db.one("SELECT * FROM subtasks WHERE id = ?", subId);
  if (!s || !(await taskAccess(userId, s.task_id))) throw new AppError(404, "Checklist item not found");
  return s;
}

export async function updateSubtask(userId: number, subId: number, b: { done?: unknown; title?: unknown }) {
  const s = await subtaskAccess(userId, subId);
  if (typeof b.done === "boolean") await db.run("UPDATE subtasks SET done = ? WHERE id = ?", b.done, s.id);
  const title = str(b.title, 300);
  if (title) await db.run("UPDATE subtasks SET title = ? WHERE id = ?", title, s.id);
}

// ---------- sharing ----------
/** Adds a person by email. Without an account yet, the share waits for them. */
export async function share(me: Actor, kind: "domain" | "task", targetId: number, emailIn: unknown) {
  const email = cleanEmail(emailIn);
  if (!validEmail(email)) throw new AppError(400, "Enter a valid email.");
  if (email === me.email.toLowerCase()) throw new AppError(400, "That's you 🙂");
  let label: string;
  if (kind === "domain") {
    const d = await db.one("SELECT name FROM domains WHERE id = ?", targetId);
    if (!d || !(await domainRole(me.id, targetId))) throw new AppError(404, "Domain not found");
    label = d.name;
  } else {
    label = (await mustTask(me.id, targetId)).task.title;
  }
  // An account whose owner never confirmed the email is treated like no account: the share waits
  // until someone proves they own the address.
  const other = await db.one("SELECT id FROM users WHERE email = ? AND email_verified", email);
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
  return { pending: !other, email };
}
