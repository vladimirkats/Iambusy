// OAuth 2.1 for the Claude connector (authorization code + PKCE, dynamic client registration,
// refresh-token rotation). Claude registers itself, sends the user to /oauth/authorize, the user
// signs in to I'm busy and presses "Allow", and Claude gets a token for /mcp.
import express, { type Request, type Response, Router } from "express";
import { createHash, randomBytes } from "node:crypto";
import { db } from "./db.js";
import { sessionUser, sha } from "./session.js";
import type { Actor } from "./core.js";

const ACCESS_TTL = 3600; // seconds
const REFRESH_TTL = 60 * 86400;
const CODE_TTL = 300;
export const SCOPE = "tasks";

export function baseUrl(req: Request) {
  const fixed = (process.env.APP_URL || "").trim().replace(/\/+$/, "");
  return fixed || `${req.protocol}://${req.get("host")}`;
}
export const resourceMetadataUrl = (req: Request) => `${baseUrl(req)}/.well-known/oauth-protected-resource`;

const b64url = (buf: Buffer) => buf.toString("base64url");
const newSecret = (prefix: string) => prefix + b64url(randomBytes(32));
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

// A redirect URI is https, or http on this machine (for desktop and command-line clients).
function okRedirect(u: unknown): u is string {
  if (typeof u !== "string" || u.length > 500) return false;
  try {
    const url = new URL(u);
    if (url.hash) return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

// Where Claude's apps return after sign-in. An app with another return address may still connect,
// but the consent page names it by that address and warns, since anyone can register a name.
const CLAUDE_HOSTS = ["claude.ai", "claude.com"];
const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];
function knownApp(redirectUri: string): string | null {
  try {
    const u = new URL(redirectUri);
    if (u.protocol === "https:" && CLAUDE_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith("." + h))) return "Claude";
    if (u.protocol === "http:" && LOOPBACK.includes(u.hostname)) return "an app on this computer";
  } catch {
    // fall through
  }
  return null;
}

const hits = new Map<string, number[]>();
function limited(key: string, max: number, windowMs: number) {
  const t = Date.now();
  const list = (hits.get(key) || []).filter((x) => t - x < windowMs);
  list.push(t);
  hits.set(key, list);
  if (hits.size > 5000) hits.clear();
  return list.length > max;
}

async function getClient(clientId: unknown) {
  if (typeof clientId !== "string" || clientId.length > 100) return null;
  const c = await db.one("SELECT * FROM oauth_clients WHERE client_id = ?", clientId);
  return c ? { id: c.client_id as string, name: c.name as string, redirectUris: JSON.parse(c.redirect_uris) as string[] } : null;
}

async function issueTokens(clientId: string, userId: number) {
  const access = newSecret("imb_at_");
  const refresh = newSecret("imb_rt_");
  const now = Date.now();
  await db.run(
    "INSERT INTO oauth_tokens (token_hash, kind, client_id, user_id, expires_at) VALUES (?, 'access', ?, ?, ?), (?, 'refresh', ?, ?, ?)",
    sha(access),
    clientId,
    userId,
    now + ACCESS_TTL * 1000,
    sha(refresh),
    clientId,
    userId,
    now + REFRESH_TTL * 1000,
  );
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refresh, scope: SCOPE };
}

/** The user behind a bearer token on /mcp, or null. */
export async function bearerUser(req: Request): Promise<(Actor & { clientId: string }) | null> {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || "");
  if (!m) return null;
  const row = await db.one(
    `SELECT u.id, u.email, u.name, t.client_id FROM oauth_tokens t JOIN users u ON u.id = t.user_id
     WHERE t.token_hash = ? AND t.kind = 'access' AND t.expires_at > ?`,
    sha(m[1]),
    Date.now(),
  );
  return row ? { id: row.id, email: row.email, name: row.name, clientId: row.client_id } : null;
}

export async function connectedApps(userId: number) {
  const rows = await db.all(
    `SELECT c.client_id, c.name, c.redirect_uris, MIN(t.created_at) AS since, MAX(t.created_at) AS last_used
     FROM oauth_tokens t JOIN oauth_clients c ON c.client_id = t.client_id
     WHERE t.user_id = ? AND t.kind = 'refresh' AND t.expires_at > ?
     GROUP BY c.client_id, c.name, c.redirect_uris ORDER BY MAX(t.created_at) DESC`,
    userId,
    Date.now(),
  );
  return rows.map((r) => ({
    clientId: r.client_id as string,
    name: r.name as string,
    host: hostOf(JSON.parse(r.redirect_uris)[0]),
    since: r.since,
    lastUsed: r.last_used,
  }));
}

export async function revokeApp(userId: number, clientId: string) {
  await db.run("DELETE FROM oauth_tokens WHERE user_id = ? AND client_id = ?", userId, clientId);
  await db.run("DELETE FROM oauth_codes WHERE user_id = ? AND client_id = ?", userId, clientId);
}

const hostOf = (u: string) => {
  try {
    return new URL(u).host;
  } catch {
    return "";
  }
};

// ---------- routes ----------
export const oauthRouter = Router();

// Discovery and token endpoints are called by Claude's servers and by browser-based tools;
// they use no cookies, so any origin may call them.
function cors(res: Response) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, mcp-protocol-version");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
}
oauthRouter.options(["/.well-known/*path", "/oauth/register", "/oauth/token", "/oauth/revoke"], (_req, res) => {
  cors(res);
  res.status(204).end();
});

const protectedResource = (req: Request, res: Response) => {
  cors(res);
  const base = baseUrl(req);
  res.json({
    resource: `${base}/mcp`,
    authorization_servers: [base],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "I'm busy",
  });
};
oauthRouter.get("/.well-known/oauth-protected-resource", protectedResource);
oauthRouter.get("/.well-known/oauth-protected-resource/mcp", protectedResource);

const authServer = (req: Request, res: Response) => {
  cors(res);
  const base = baseUrl(req);
  res.json({
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE],
  });
};
oauthRouter.get("/.well-known/oauth-authorization-server", authServer);
oauthRouter.get("/.well-known/oauth-authorization-server/mcp", authServer);

const jsonBody = express.json({ limit: "20kb" });
const formBody = express.urlencoded({ extended: false, limit: "20kb" });

// Dynamic client registration (RFC 7591): public clients only.
oauthRouter.post("/oauth/register", jsonBody, formBody, async (req, res, next) => {
  try {
    cors(res);
    if (limited(`reg:${req.ip}`, 20, 3600_000)) return res.status(429).json({ error: "too_many_requests" });
    const uris = req.body?.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every(okRedirect))
      return res.status(400).json({ error: "invalid_redirect_uri", error_description: "redirect_uris must be https (or http on localhost)" });
    const name = (typeof req.body?.client_name === "string" ? req.body.client_name.trim() : "").slice(0, 80) || "AI app";
    const clientId = "imb_" + b64url(randomBytes(18));
    await db.run("INSERT INTO oauth_clients (client_id, name, redirect_uris) VALUES (?, ?, ?)", clientId, name, JSON.stringify(uris));
    res.status(201).json({
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: name,
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: SCOPE,
    });
  } catch (e) {
    next(e);
  }
});

interface AuthParams {
  client_id: string;
  redirect_uri: string;
  state: string;
  code_challenge: string;
}

/** Checks an authorization request. Problems with the client or redirect are shown, never redirected. */
async function checkAuthRequest(q: Record<string, unknown>) {
  const client = await getClient(q.client_id);
  if (!client) return { error: "This app is not registered. Remove the connector in Claude and add it again." };
  const redirect = typeof q.redirect_uri === "string" ? q.redirect_uri : client.redirectUris.length === 1 ? client.redirectUris[0] : "";
  if (!client.redirectUris.includes(redirect)) return { error: "The app's return address doesn't match its registration." };
  const params: AuthParams = {
    client_id: client.id,
    redirect_uri: redirect,
    state: typeof q.state === "string" ? q.state.slice(0, 500) : "",
    code_challenge: typeof q.code_challenge === "string" ? q.code_challenge : "",
  };
  const back = (error: string) => {
    const u = new URL(redirect);
    u.searchParams.set("error", error);
    if (params.state) u.searchParams.set("state", params.state);
    return u.toString();
  };
  if (q.response_type !== "code") return { redirectError: back("unsupported_response_type") };
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(params.code_challenge) || q.code_challenge_method !== "S256")
    return { redirectError: back("invalid_request") };
  return { client, params, back };
}

function page(title: string, inner: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · I'm busy</title><link rel="icon" href="/favicon.png"><link rel="stylesheet" href="/styles.css"><script src="/theme.js"></script></head>
<body><div class="auth"><div class="auth-card consent">${inner}</div></div><script src="/oauth.js"></script></body></html>`;
}

oauthRouter.get("/oauth/authorize", async (req, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const check = await checkAuthRequest(req.query as Record<string, unknown>);
    if ("error" in check) return res.status(400).send(page("Can't connect", `<h2>Can't connect</h2><p class="muted">${esc(check.error!)}</p>`));
    // Errors before the user has done anything are shown here, never sent to the app's address:
    // registration is open to anyone, so that would make this page an open redirect.
    if ("redirectError" in check)
      return res.status(400).send(page("Can't connect", `<h2>Can't connect</h2><p class="muted">The app sent an incomplete request (PKCE S256 is required). Try connecting again from the app.</p>`));
    const user = await sessionUser(req);
    if (!user) return res.redirect(302, `/?return=${encodeURIComponent(req.originalUrl)}`);
    const { client, params } = check;
    const host = hostOf(params.redirect_uri);
    const known = knownApp(params.redirect_uri);
    const label = known === "Claude" ? "Claude" : known ? `${client.name} (${known})` : `an app at ${host}`;
    const warning = known
      ? ""
      : `<div class="consent-warn"><b>I'm busy doesn't recognise this app.</b> It calls itself “${esc(client.name)}”, but anyone can pick a name. Allow it only if you just added I'm busy as a connector yourself.</div>`;
    res.send(
      page(
        "Allow access",
        `<div class="auth-hero"><span class="mascot" style="--s:84px"><span class="m-bg"></span><img src="/mascot.webp" alt=""></span></div>
        <h2 class="consent-title">Allow <b>${esc(label)}</b> to use your I'm busy?</h2>
        <p class="muted consent-host">It will return to <b>${esc(host)}</b></p>
        ${warning}
        <ul class="consent-list">
          <li>See your domains and tasks, including ones shared with you</li>
          <li>Create, update, complete and delete tasks</li>
          <li>Add notes and checklist items</li>
          <li>Share tasks and domains with other people by email</li>
        </ul>
        <p class="muted consent-who">Signed in as <b>${esc(user.email)}</b>. You can disconnect it any time in Account.</p>
        <div class="voice-actions"><button class="btn" data-decision="deny">Cancel</button><button class="btn primary" data-decision="allow">Allow</button></div>
        <p class="form-error" id="err"></p>
        <script type="application/json" id="params">${JSON.stringify(params).replace(/</g, "\\u003c")}</script>`,
      ),
    );
  } catch (e) {
    next(e);
  }
});

// The consent page posts here with fetch (JSON + session cookie, which is SameSite=Lax:
// another site can't send it), then follows the returned address.
oauthRouter.post("/oauth/authorize/decision", express.json({ limit: "10kb" }), async (req, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    if (!req.is("application/json")) return res.status(415).json({ error: "Expected JSON" });
    const user = await sessionUser(req);
    if (!user) return res.status(401).json({ error: "Sign in again." });
    const check = await checkAuthRequest({ ...req.body?.params, response_type: "code", code_challenge_method: "S256" });
    if ("error" in check) return res.status(400).json({ error: check.error });
    if ("redirectError" in check) return res.json({ redirect: check.redirectError });
    const { params, back } = check;
    if (req.body?.allow !== true) return res.json({ redirect: back("access_denied") });
    const code = b64url(randomBytes(32));
    await db.run(
      "INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      sha(code),
      params.client_id,
      user.id,
      params.redirect_uri,
      params.code_challenge,
      Date.now() + CODE_TTL * 1000,
    );
    const u = new URL(params.redirect_uri);
    u.searchParams.set("code", code);
    if (params.state) u.searchParams.set("state", params.state);
    res.json({ redirect: u.toString() });
  } catch (e) {
    next(e);
  }
});

oauthRouter.post("/oauth/token", jsonBody, formBody, async (req, res, next) => {
  try {
    cors(res);
    res.setHeader("Cache-Control", "no-store");
    const b = req.body || {};
    const fail = (error: string, description?: string) =>
      res.status(400).json({ error, ...(description ? { error_description: description } : {}) });
    if (limited(`tok:${req.ip}`, 120, 600_000)) return res.status(429).json({ error: "too_many_requests" });

    if (b.grant_type === "authorization_code") {
      if (typeof b.code !== "string" || typeof b.code_verifier !== "string") return fail("invalid_request");
      // A code works once: take it out first.
      const row = await db.one("DELETE FROM oauth_codes WHERE code_hash = ? RETURNING *", sha(b.code));
      if (!row || Number(row.expires_at) < Date.now()) return fail("invalid_grant", "Code expired or already used");
      if (b.client_id && b.client_id !== row.client_id) return fail("invalid_grant");
      if (b.redirect_uri && b.redirect_uri !== row.redirect_uri) return fail("invalid_grant", "redirect_uri mismatch");
      const challenge = b64url(createHash("sha256").update(b.code_verifier).digest());
      if (challenge !== row.code_challenge) return fail("invalid_grant", "PKCE check failed");
      return res.json(await issueTokens(row.client_id, row.user_id));
    }

    if (b.grant_type === "refresh_token") {
      if (typeof b.refresh_token !== "string") return fail("invalid_request");
      // Rotation: the old refresh token is used up.
      const row = await db.one(
        "DELETE FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh' RETURNING client_id, user_id, expires_at",
        sha(b.refresh_token),
      );
      if (!row || Number(row.expires_at) < Date.now()) return fail("invalid_grant", "Refresh token expired or revoked");
      if (b.client_id && b.client_id !== row.client_id) return fail("invalid_grant");
      return res.json(await issueTokens(row.client_id, row.user_id));
    }
    return fail("unsupported_grant_type");
  } catch (e) {
    next(e);
  }
});

oauthRouter.post("/oauth/revoke", jsonBody, formBody, async (req, res, next) => {
  try {
    cors(res);
    if (typeof req.body?.token === "string") await db.run("DELETE FROM oauth_tokens WHERE token_hash = ?", sha(req.body.token));
    res.status(200).end();
  } catch (e) {
    next(e);
  }
});
