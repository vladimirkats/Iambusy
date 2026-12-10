// Browser sessions (cookie "sid") and accounts. Shared by the web app and the OAuth pages.
import type { Request, Response } from "express";
import { createHash, randomBytes } from "node:crypto";
import { db, tx, type Db } from "./db.js";
import type { Actor } from "./core.js";

export const SESSION_DAYS = 60;
export const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export function cookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) {
      try {
        out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        // ignore a malformed cookie
      }
    }
  }
  return out;
}

export async function startSession(req: Request, res: Response, userId: number) {
  const token = randomBytes(32).toString("base64url");
  const expires = Date.now() + SESSION_DAYS * 86400_000;
  await db.run("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)", sha(token), userId, expires);
  const secure = req.secure ? "; Secure" : "";
  res.setHeader("Set-Cookie", `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`);
}

/** The signed-in user of a browser request, or null. */
export async function sessionUser(req: Request): Promise<Actor | null> {
  const token = cookies(req).sid;
  if (!token) return null;
  const row = await db.one(
    "SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?",
    sha(token),
    Date.now(),
  );
  return (row as Actor) || null;
}

/** Gives a verified user what was shared with their email before they had (or verified) an account. */
export async function applyPendingShares(q: Db, userId: number, email: string) {
  for (const p of await q.all("SELECT * FROM pending_shares WHERE email = ?", email)) {
    if (p.domain_id) await q.run("INSERT INTO domain_members (domain_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING", p.domain_id, userId);
    if (p.task_id) await q.run("INSERT INTO task_members (task_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING", p.task_id, userId);
  }
  await q.run("DELETE FROM pending_shares WHERE email = ?", email);
}

export function createUser(email: string, name: string, passwordHash: string | null, verified: boolean): Promise<number> {
  return tx(async (q) => {
    const id = (await q.one(
      "INSERT INTO users (email, name, password_hash, email_verified) VALUES (?, ?, ?, ?) RETURNING id",
      email,
      name,
      passwordHash,
      verified,
    ))!.id as number;
    await q.run("INSERT INTO domains (owner_id, name, color, position) VALUES (?, 'Personal', '#22a06b', 1)", id);
    // Only someone who proved they own the email gets what was shared with it.
    if (verified) await applyPendingShares(q, id, email);
    return id;
  });
}

/**
 * The owner of the email just proved it with a code. If the account was unverified, whoever made it
 * may not have been them: their password and every session and app token are dropped.
 */
export function verifyAccount(userId: number, email: string, newPasswordHash: string | null, name?: string) {
  return tx(async (q) => {
    const u = (await q.one("SELECT email_verified FROM users WHERE id = ?", userId))!;
    if (!u.email_verified) {
      await q.run(
        "UPDATE users SET email_verified = true, password_hash = ?, name = COALESCE(?, name) WHERE id = ?",
        newPasswordHash,
        name || null,
        userId,
      );
      await q.run("DELETE FROM sessions WHERE user_id = ?", userId);
      await q.run("DELETE FROM oauth_tokens WHERE user_id = ?", userId);
      await applyPendingShares(q, userId, email);
    }
  });
}

export const nameFromEmail = (email: string) => {
  const local = email.split("@")[0] || "Me";
  return local.charAt(0).toUpperCase() + local.slice(1);
};
