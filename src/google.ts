// Google Drive for attachments: a Google sign-in with access to the files the person picks
// (drive.file) and Google's own file picker in the browser. Only the name and link of a picked
// file are kept in I'm busy; the file stays in Google Drive with its own sharing.
//
// Setup (Google Cloud): enable the Drive API and the Picker API; an OAuth client (web) with the
// redirect URI <APP_URL>/auth/google/callback and the JavaScript origin <APP_URL>; an API key
// limited to the Picker API. Settings: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_API_KEY and
// GOOGLE_APP_ID (the project number). TOKEN_KEY (shared with Microsoft) encrypts the tokens.
import { createHash, randomBytes } from "node:crypto";
import { db } from "./db.js";
import { AppError } from "./core.js";
import { canSeal, sealSecret as seal, openSecret as open } from "./microsoft.js";
import { attachExternal } from "./files.js";

const CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || "").trim();
const CLIENT_SECRET = (process.env.GOOGLE_CLIENT_SECRET || "").trim();
const API_KEY = (process.env.GOOGLE_API_KEY || "").trim();
const APP_ID = (process.env.GOOGLE_APP_ID || "").trim();
const AUTH = process.env.GOOGLE_AUTH_URL || "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN = process.env.GOOGLE_TOKEN_URL || "https://oauth2.googleapis.com/token";
const REVOKE = process.env.GOOGLE_REVOKE_URL || "https://oauth2.googleapis.com/revoke";
const API = process.env.GOOGLE_API_BASE || "https://www.googleapis.com";
const SCOPES = "openid email https://www.googleapis.com/auth/drive.file";

export const googleEnabled = Boolean(CLIENT_ID && CLIENT_SECRET && API_KEY && APP_ID && canSeal());

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const redirectUri = (base: string) => `${base}/auth/google/callback`;
const cleanBack = (v: unknown) => (typeof v === "string" && /^#\/[a-z]+(\/\d+)?$/.test(v) ? v : "");

function mustEnabled() {
  if (!googleEnabled) throw new AppError(400, "Google Drive is not set up on this server.");
}

export async function authUrl(userId: number, base: string, back?: unknown) {
  mustEnabled();
  const state = randomBytes(24).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  await db.run(
    "INSERT INTO google_auth_states (state_hash, user_id, verifier, back, expires_at) VALUES (?, ?, ?, ?, ?)",
    sha(state),
    userId,
    seal(verifier),
    cleanBack(back),
    Date.now() + 600_000,
  );
  const q = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: redirectUri(base),
    response_type: "code",
    scope: SCOPES,
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    access_type: "offline",
    include_granted_scopes: "true",
    prompt: "consent select_account",
  });
  return `${AUTH}?${q}`;
}

async function tokenRequest(params: Record<string, string>) {
  const res = await fetch(TOKEN, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, ...params }),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    console.error("google token error", data.error, String(data.error_description || "").slice(0, 120));
    const e = new AppError(data.error === "invalid_grant" ? 401 : 502, "Google refused the sign-in. Connect Google Drive again.");
    (e as any).grant = data.error === "invalid_grant";
    throw e;
  }
  return data as { access_token: string; refresh_token?: string; expires_in: number; id_token?: string; scope?: string };
}

// The email from Google's signed id_token. It came straight from Google's token endpoint over
// HTTPS in answer to our own request, so reading its payload is enough here.
function emailFrom(idToken?: string) {
  try {
    const payload = JSON.parse(Buffer.from(String(idToken).split(".")[1], "base64url").toString("utf8"));
    return String(payload.email || "").toLowerCase();
  } catch {
    return "";
  }
}

export async function finishAuth(userId: number, code: string, state: string, base: string) {
  mustEnabled();
  const row = await db.one(
    "DELETE FROM google_auth_states WHERE state_hash = ? AND user_id = ? AND expires_at > ? RETURNING verifier, back",
    sha(state),
    userId,
    Date.now(),
  );
  if (!row) throw new AppError(400, "The connection link expired. Try again.");
  const t = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri(base), code_verifier: open(row.verifier) });
  if (!t.scope?.includes("drive.file")) throw new AppError(400, "Google Drive access wasn't allowed. Try again and tick the Drive box.");
  const old = await db.one("SELECT refresh_token FROM google_accounts WHERE user_id = ?", userId);
  const refresh = t.refresh_token ? seal(t.refresh_token) : old?.refresh_token;
  if (!refresh) throw new AppError(502, "Google didn't allow offline access. Try again.");
  await db.run(
    `INSERT INTO google_accounts (user_id, email, refresh_token, access_token, access_expires) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET email = excluded.email, refresh_token = excluded.refresh_token,
       access_token = excluded.access_token, access_expires = excluded.access_expires, connected_at = now()`,
    userId,
    emailFrom(t.id_token),
    refresh,
    seal(t.access_token),
    Date.now() + (t.expires_in - 120) * 1000,
  );
  return { back: (row.back as string) || "" };
}

async function accessToken(userId: number) {
  mustEnabled();
  const a = await db.one("SELECT * FROM google_accounts WHERE user_id = ?", userId);
  if (!a) throw new AppError(409, "Google Drive isn't connected.");
  if (a.access_token && Number(a.access_expires) > Date.now()) return open(a.access_token);
  try {
    const t = await tokenRequest({ grant_type: "refresh_token", refresh_token: open(a.refresh_token) });
    await db.run(
      "UPDATE google_accounts SET access_token = ?, access_expires = ? WHERE user_id = ?",
      seal(t.access_token),
      Date.now() + (t.expires_in - 120) * 1000,
      userId,
    );
    return t.access_token;
  } catch (e) {
    // Access was removed in the Google account: forget the connection so the app offers it again.
    if ((e as any).grant) await db.run("DELETE FROM google_accounts WHERE user_id = ?", userId);
    throw e;
  }
}

export async function status(userId: number) {
  const a = await db.one("SELECT email, connected_at FROM google_accounts WHERE user_id = ?", userId);
  return { available: googleEnabled, connected: Boolean(a), email: a?.email || null, since: a?.connected_at || null };
}

/** What Google's file picker in the browser needs: a short-lived token and the app's public ids. */
export async function pickerConfig(userId: number) {
  return { token: await accessToken(userId), apiKey: API_KEY, appId: APP_ID };
}

export async function disconnect(userId: number) {
  const a = await db.one("SELECT refresh_token FROM google_accounts WHERE user_id = ?", userId);
  if (a) {
    // Best effort: also remove I'm busy's access in the Google account.
    await fetch(REVOKE, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: open(a.refresh_token) }),
    }).catch(() => {});
  }
  await db.run("DELETE FROM google_accounts WHERE user_id = ?", userId);
}

const FILE_ID = /^[A-Za-z0-9_-]{10,200}$/;

/** Attaches a file the person just picked in Google's picker; its details come from Google. */
export async function attach(userId: number, taskId: number, fileIdIn: unknown) {
  if (typeof fileIdIn !== "string" || !FILE_ID.test(fileIdIn)) throw new AppError(400, "Pick a file.");
  const token = await accessToken(userId);
  const res = await fetch(`${API}/drive/v3/files/${encodeURIComponent(fileIdIn)}?fields=id,name,mimeType,size,webViewLink&supportsAllDrives=true`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const f = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    console.error("google drive error", res.status, f.error?.status);
    if (res.status === 404) throw new AppError(404, "That file wasn't found in Google Drive, or I'm busy can't see it.");
    if (res.status === 401 || res.status === 403) throw new AppError(409, "Google refused access to the file. Connect Google Drive again.");
    throw new AppError(502, "Google Drive didn't answer. Try again.");
  }
  const folder = f.mimeType === "application/vnd.google-apps.folder";
  return attachExternal(userId, taskId, {
    kind: "gdrive",
    name: String(f.name || "Google Drive file"),
    url: String(f.webViewLink || `https://drive.google.com/file/d/${f.id}/view`),
    mime: folder ? "folder" : String(f.mimeType || ""),
    size: folder || f.size === undefined ? null : Number(f.size),
    externalId: String(f.id),
  });
}
