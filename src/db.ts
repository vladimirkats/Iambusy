import pg from "pg";

// PostgreSQL. On Google Cloud, Codeport creates the database and sets DATABASE_URL
// (through the Cloud SQL socket). Locally: DATABASE_URL=postgresql://localhost/avitasks
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is not set");

export const pool = new pg.Pool({ connectionString, max: 5 });

export type Row = Record<string, any>;

interface Queryable {
  query: (text: string, values?: unknown[]) => Promise<pg.QueryResult>;
}

// Write SQL with ? placeholders; they become $1, $2, … for Postgres.
const toPg = (sql: string) => {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
};

export function bind(c: Queryable) {
  return {
    one: async (sql: string, ...params: unknown[]): Promise<Row | undefined> =>
      (await c.query(toPg(sql), params)).rows[0],
    all: async (sql: string, ...params: unknown[]): Promise<Row[]> => (await c.query(toPg(sql), params)).rows,
    run: async (sql: string, ...params: unknown[]) => c.query(toPg(sql), params),
  };
}

export const db = bind(pool);
export type Db = typeof db;

/** Runs fn in one transaction. */
export async function tx<T>(fn: (q: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(bind(client));
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS login_codes (
  email TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS domains (
  id SERIAL PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#5b6cff',
  icon TEXT NOT NULL DEFAULT '',
  position DOUBLE PRECISION NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS domain_members (
  domain_id INTEGER NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (domain_id, user_id)
);

CREATE TABLE IF NOT EXISTS tasks (
  id SERIAL PRIMARY KEY,
  domain_id INTEGER NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
  creator_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','doing','done')),
  priority INTEGER NOT NULL DEFAULT 0 CHECK (priority BETWEEN 0 AND 3),
  due_date TEXT,
  position DOUBLE PRECISION NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS tasks_domain ON tasks(domain_id);

CREATE TABLE IF NOT EXISTS task_members (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, user_id)
);

-- Files and links attached to tasks. Uploaded files keep their bytes in attachment_blobs.
CREATE TABLE IF NOT EXISTS attachments (
  id SERIAL PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('upload', 'gdrive', 'onedrive', 'dropbox', 'link')),
  name TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT '',
  size BIGINT,
  url TEXT,
  added_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS attachments_task ON attachments(task_id);
ALTER TABLE attachments ADD COLUMN IF NOT EXISTS external_id TEXT;
CREATE TABLE IF NOT EXISTS attachment_blobs (
  attachment_id INTEGER PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
  data BYTEA NOT NULL
);

CREATE TABLE IF NOT EXISTS subtasks (
  id SERIAL PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  done BOOLEAN NOT NULL DEFAULT false,
  position DOUBLE PRECISION NOT NULL DEFAULT 0
);

-- Shares sent to an email that has no account yet: applied when that person signs up.
CREATE TABLE IF NOT EXISTS pending_shares (
  id SERIAL PRIMARY KEY,
  email TEXT NOT NULL,
  domain_id INTEGER REFERENCES domains(id) ON DELETE CASCADE,
  task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
  invited_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS pending_shares_email ON pending_shares(email);

-- Whether the user proved they own their email (by a code sent to it). Accounts made before
-- this column existed count as verified; new ones start unverified.
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE users ALTER COLUMN email_verified SET DEFAULT false;

-- Sign-ups with a password wait here until the emailed code confirms the address.
CREATE TABLE IF NOT EXISTS pending_signups (
  email TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);

-- Claude connector: OAuth clients registered by Claude (dynamic client registration),
-- one-time authorization codes and access/refresh tokens. Codes and tokens are stored hashed.
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('access','refresh')),
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS oauth_tokens_user ON oauth_tokens(user_id, client_id);

-- Microsoft 365 calendar connection per user (tokens encrypted with TOKEN_KEY) and pending sign-ins.
CREATE TABLE IF NOT EXISTS ms_accounts (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  ms_email TEXT NOT NULL,
  ms_name TEXT NOT NULL DEFAULT '',
  refresh_token TEXT NOT NULL,
  access_token TEXT,
  access_expires BIGINT NOT NULL DEFAULT 0,
  connected_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- I'm busy's own calendar: events belong to a domain and are seen by everyone in it.
CREATE TABLE IF NOT EXISTS events (
  id SERIAL PRIMARY KEY,
  domain_id INTEGER NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
  creator_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  all_day BOOLEAN NOT NULL DEFAULT false,
  start_at TIMESTAMPTZ,
  end_at TIMESTAMPTZ,
  start_date TEXT,
  end_date TEXT,
  tz TEXT NOT NULL DEFAULT 'Europe/Rome',
  reminder_minutes INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((all_day AND start_date IS NOT NULL AND end_date IS NOT NULL) OR (NOT all_day AND start_at IS NOT NULL AND end_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS events_domain_start ON events(domain_id, start_at);
-- People invited by email to an I'm busy event, and the iCalendar SEQUENCE for updates.
ALTER TABLE events ADD COLUMN IF NOT EXISTS attendees TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE events ADD COLUMN IF NOT EXISTS sequence INTEGER NOT NULL DEFAULT 0;
-- Copies of I'm busy events in each person's Outlook (calendar "I'm busy"). No foreign key to events:
-- the row has to outlive a deleted event so its copies can be removed.
ALTER TABLE ms_accounts ADD COLUMN IF NOT EXISTS mirror BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE ms_accounts ADD COLUMN IF NOT EXISTS mirror_calendar_id TEXT;
ALTER TABLE ms_accounts ADD COLUMN IF NOT EXISTS mirror_synced_at BIGINT NOT NULL DEFAULT 0;
ALTER TABLE ms_accounts ADD COLUMN IF NOT EXISTS mirror_error TEXT NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS event_mirrors (
  event_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ms_event_id TEXT NOT NULL,
  fp TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (event_id, user_id)
);

-- Other calendars shown next to I'm busy's own: a Microsoft 365 row only keeps display settings;
-- 'ics' rows are subscriptions by link (the link is kept encrypted when TOKEN_KEY is set).
CREATE TABLE IF NOT EXISTS calendar_sources (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('microsoft','ics')),
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#0e9fb8',
  visible BOOLEAN NOT NULL DEFAULT true,
  url TEXT NOT NULL DEFAULT '',
  url_sealed TEXT,
  last_error TEXT NOT NULL DEFAULT '',
  fetched_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS calendar_sources_user ON calendar_sources(user_id);

-- Where new events go unless the person picks otherwise: 'imbusy' (in default_domain_id) or 'microsoft'.
ALTER TABLE users ADD COLUMN IF NOT EXISTS default_calendar TEXT NOT NULL DEFAULT 'imbusy';
ALTER TABLE users ADD COLUMN IF NOT EXISTS default_domain_id INTEGER REFERENCES domains(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS ms_auth_states (
  state_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  verifier TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);
-- What a Microsoft connection was granted (OneDrive files are an opt-in on top of the calendar),
-- and where to return after connecting.
-- Google Drive connections (for attachments) and their sign-in states.
CREATE TABLE IF NOT EXISTS google_accounts (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL DEFAULT '',
  refresh_token TEXT NOT NULL,
  access_token TEXT,
  access_expires BIGINT NOT NULL DEFAULT 0,
  connected_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS google_auth_states (
  state_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  verifier TEXT NOT NULL,
  back TEXT NOT NULL DEFAULT '',
  expires_at BIGINT NOT NULL
);
ALTER TABLE ms_auth_states ADD COLUMN IF NOT EXISTS scopes TEXT NOT NULL DEFAULT '';
ALTER TABLE ms_auth_states ADD COLUMN IF NOT EXISTS back TEXT NOT NULL DEFAULT '';
ALTER TABLE ms_accounts ADD COLUMN IF NOT EXISTS scopes TEXT NOT NULL DEFAULT 'offline_access User.Read Calendars.ReadWrite';
`;

/** Creates the tables if missing. Several instances may start at once, so it holds a lock. */
export async function migrate() {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(727001)");
    await client.query(SCHEMA);
  } finally {
    await client.query("SELECT pg_advisory_unlock(727001)").catch(() => {});
    client.release();
  }
}

// Remove expired sessions and codes from time to time.
export async function cleanup() {
  const now = Date.now();
  await db.run("DELETE FROM sessions WHERE expires_at < ?", now);
  await db.run("DELETE FROM login_codes WHERE expires_at < ?", now);
  await db.run("DELETE FROM oauth_codes WHERE expires_at < ?", now);
  await db.run("DELETE FROM oauth_tokens WHERE expires_at < ?", now);
  await db.run("DELETE FROM pending_signups WHERE expires_at < ?", now);
  await db.run("DELETE FROM ms_auth_states WHERE expires_at < ?", now);
  await db.run("DELETE FROM google_auth_states WHERE expires_at < ?", now);
  // Apps that registered but were never connected.
  await db.run(
    `DELETE FROM oauth_clients c WHERE c.created_at < now() - interval '1 day'
       AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id = c.client_id)
       AND NOT EXISTS (SELECT 1 FROM oauth_codes o WHERE o.client_id = c.client_id)`,
  );
}
