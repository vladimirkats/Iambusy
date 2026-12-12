// Attachments on tasks: files uploaded from the device (kept in the database) and links to files
// in cloud storage (Google Drive, OneDrive / SharePoint, Dropbox, anything https). Whoever can
// see a task sees and manages its attachments, the same as its notes and checklist.
import { db, type Row } from "./db.js";
import { AppError } from "./core.js";

export const MAX_UPLOAD = 15 * 1024 * 1024;
const MAX_PER_TASK = 50;

export interface Attachment {
  id: number;
  kind: "upload" | "gdrive" | "onedrive" | "dropbox" | "link";
  name: string;
  mime: string;
  size: number | null;
  url: string; // where to open it: our download address for uploads, the cloud link otherwise
  createdAt: Date;
  addedBy: string | null;
}

// The same rule as tasks: the domain's owner and members, and people the task is shared with.
async function canSee(userId: number, taskId: number) {
  const r = await db.one(
    `SELECT 1 FROM tasks t JOIN domains d ON d.id = t.domain_id WHERE t.id = ? AND (
       d.owner_id = ? OR EXISTS (SELECT 1 FROM domain_members m WHERE m.domain_id = d.id AND m.user_id = ?)
       OR EXISTS (SELECT 1 FROM task_members tm WHERE tm.task_id = t.id AND tm.user_id = ?))`,
    taskId,
    userId,
    userId,
    userId,
  );
  if (!r) throw new AppError(404, "Task not found");
}

const view = (r: Row): Attachment => ({
  id: r.id,
  kind: r.kind,
  name: r.name,
  mime: r.mime,
  size: r.size === null ? null : Number(r.size),
  url: r.kind === "upload" ? `/api/attachments/${r.id}` : r.url,
  createdAt: r.created_at,
  addedBy: r.added_by_name ?? null,
});

/** Attachments of several tasks at once (for task lists), oldest first. */
export async function forTasks(taskIds: number[]) {
  if (!taskIds.length) return new Map<number, Attachment[]>();
  const rows = await db.all(
    `SELECT a.*, u.name AS added_by_name FROM attachments a LEFT JOIN users u ON u.id = a.added_by
     WHERE a.task_id = ANY(?::int[]) ORDER BY a.created_at, a.id`,
    taskIds,
  );
  const out = new Map<number, Attachment[]>();
  for (const r of rows) {
    if (!out.has(r.task_id)) out.set(r.task_id, []);
    out.get(r.task_id)!.push(view(r));
  }
  return out;
}

async function roomFor(taskId: number) {
  const n = (await db.one("SELECT count(*)::int AS n FROM attachments WHERE task_id = ?", taskId))!.n;
  if (n >= MAX_PER_TASK) throw new AppError(409, `A task can have at most ${MAX_PER_TASK} attachments.`);
}

// File names: no path parts, no control characters, sensible length.
function cleanName(v: unknown, fallback = "file") {
  const s = typeof v === "string" ? v : "";
  const base = s.split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return (base || fallback).slice(0, 200);
}

const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i;

export async function addUpload(userId: number, taskId: number, nameIn: unknown, mimeIn: unknown, data: Buffer) {
  await canSee(userId, taskId);
  if (!data?.length) throw new AppError(400, "The file is empty.");
  if (data.length > MAX_UPLOAD) throw new AppError(413, "Files can be up to 15 MB.");
  await roomFor(taskId);
  const mime = typeof mimeIn === "string" && MIME.test(mimeIn) ? mimeIn.toLowerCase() : "application/octet-stream";
  const row = await db.one(
    "INSERT INTO attachments (task_id, kind, name, mime, size, added_by) VALUES (?, 'upload', ?, ?, ?, ?) RETURNING id",
    taskId,
    cleanName(nameIn),
    mime,
    data.length,
    userId,
  );
  await db.run("INSERT INTO attachment_blobs (attachment_id, data) VALUES (?, ?)", row!.id, data);
  return row!.id as number;
}

/** What a link points to, from its address. */
export function linkKind(url: URL): Attachment["kind"] {
  const h = url.hostname.toLowerCase();
  if (h === "drive.google.com" || h === "docs.google.com") return "gdrive";
  if (h === "onedrive.live.com" || h === "1drv.ms" || h.endsWith(".sharepoint.com") || h === "onedrive.cloud.microsoft") return "onedrive";
  if (h === "dropbox.com" || h.endsWith(".dropbox.com") || h === "db.tt") return "dropbox";
  return "link";
}

export async function addLink(userId: number, taskId: number, urlIn: unknown, nameIn: unknown) {
  await canSee(userId, taskId);
  let url: URL;
  try {
    url = new URL(String(urlIn ?? "").trim());
  } catch {
    throw new AppError(400, "That doesn't look like a link.");
  }
  if (url.protocol !== "https:" || url.username || url.password) throw new AppError(400, "Only https links can be attached.");
  if (url.href.length > 2000) throw new AppError(400, "The link is too long.");
  await roomFor(taskId);
  const kind = linkKind(url);
  // Cloud links rarely end in a file name ("…/view", "…/edit"), so they get a readable default.
  const last = (() => {
    try {
      return decodeURIComponent(url.pathname.split("/").filter(Boolean).pop() || "");
    } catch {
      return "";
    }
  })();
  const fallback =
    kind === "gdrive"
      ? url.hostname === "docs.google.com"
        ? ({ document: "Google Doc", spreadsheets: "Google Sheet", presentation: "Google Slides", forms: "Google Form" } as Record<string, string>)[url.pathname.split("/")[1]] || "Google Drive file"
        : url.pathname.includes("/folders/") ? "Google Drive folder" : "Google Drive file"
      : kind === "onedrive"
        ? /\.[a-z0-9]{2,5}$/i.test(last) ? last : "OneDrive file"
        : kind === "dropbox"
          ? /\.[a-z0-9]{2,5}$/i.test(last) ? last : "Dropbox file"
          : last && last.length > 2 ? last : url.hostname;
  const row = await db.one(
    "INSERT INTO attachments (task_id, kind, name, mime, url, added_by) VALUES (?, ?, ?, '', ?, ?) RETURNING id",
    taskId,
    kind,
    cleanName(nameIn, fallback),
    url.href,
    userId,
  );
  return row!.id as number;
}

/** A file from a connected cloud drive, picked in I'm busy: its link, name and details. */
export async function attachExternal(
  userId: number,
  taskId: number,
  f: { kind: "gdrive" | "onedrive"; name: string; url: string; mime: string; size: number | null; externalId: string },
) {
  await canSee(userId, taskId);
  let url: URL;
  try {
    url = new URL(f.url);
  } catch {
    throw new AppError(502, "The file has no link.");
  }
  if (url.protocol !== "https:") throw new AppError(502, "The file has no https link.");
  await roomFor(taskId);
  const row = await db.one(
    "INSERT INTO attachments (task_id, kind, name, mime, size, url, external_id, added_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
    taskId,
    f.kind,
    cleanName(f.name),
    f.mime.slice(0, 200),
    f.size,
    url.href,
    f.externalId.slice(0, 600),
    userId,
  );
  return row!.id as number;
}

async function mustAttachment(userId: number, id: number) {
  const a = await db.one("SELECT * FROM attachments WHERE id = ?", id);
  if (!a) throw new AppError(404, "Attachment not found");
  await canSee(userId, a.task_id).catch(() => {
    throw new AppError(404, "Attachment not found");
  });
  return a;
}

export async function download(userId: number, id: number) {
  const a = await mustAttachment(userId, id);
  // Links open at their own address; only uploaded files are served from here.
  if (a.kind !== "upload") throw new AppError(404, "Attachment not found");
  const b = await db.one("SELECT data FROM attachment_blobs WHERE attachment_id = ?", id);
  if (!b) throw new AppError(404, "Attachment not found");
  return { name: a.name as string, mime: a.mime as string, data: b.data as Buffer };
}

export async function remove(userId: number, id: number) {
  await mustAttachment(userId, id);
  await db.run("DELETE FROM attachments WHERE id = ?", id);
}

// Types a browser may show in place without risk; everything else downloads.
export const INLINE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/heic", "application/pdf", "text/plain"]);
