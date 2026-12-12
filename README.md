# I'm busy

One place to see every domain (Codeport, other projects, personal) and every task in it — and to share tasks with the people you work with.

- **Overview** — a card per domain: open, in progress, overdue, done, progress bar and what's next.
- **Today** — Apple Reminders–style list across all domains: overdue, today, in progress, next 7 days.
- **Domain board** — Trello-style To do / In progress / Done, drag and drop on desktop.
- **Sharing** — share a single task or a whole domain by email. People without an account see it as soon as they sign up with that email.
- **Sign in** — email + password, or a one-time code by email (when SMTP is set).
- **Calendar** — I'm busy's own calendar: events belong to a domain and everyone in it sees them, like tasks. Next to them: your Microsoft 365 (Outlook) calendar, with invitations to accept or decline, and any calendar by link (.ics / webcal: Google, iCloud, holidays), each with its own colour and a show/hide switch. New events go to I'm busy or straight to Outlook.
- **Voice** — say a task (“Call the notary tomorrow, urgent, in Real estate”): due date, priority and domain are picked out of the phrase. English, Italian, Russian, Hebrew; uses the browser's own speech recognition.
- **Claude connector** — add `<app address>/mcp` in Claude → Settings → Connectors → Add custom connector. Sign-in is OAuth 2.1 (dynamic client registration, PKCE, refresh-token rotation); users see and revoke connected apps in Account. Tools: list_domains, list_tasks, get_task, create_task, create_tasks, update_task, complete_task, add_to_task, share, create_domain, delete_task, and for the calendar list_events (every calendar merged), create_event (I'm busy by default, or Outlook), update_event, respond_to_event, delete_event.
- Installable on phones (PWA), light and dark themes.

## Run locally

```bash
npm install
DATABASE_URL=postgresql://localhost/avitasks npm run dev   # http://localhost:8080
```

Data lives in PostgreSQL. Tables are created on start. On Google Cloud, Codeport creates a Cloud SQL database for the app and sets `DATABASE_URL`.

## Tests

`npm run build && DATABASE_URL=… npm test` starts the server against that database and walks the main API (sign-up, domains, tasks, checklist, sign-in required, web app, connector auth), then the calendar flow against a local stand-in for Microsoft sign-in and Graph (connect, forged state refused, time zones, all-day, new events, validation, invitations, disconnect). CI runs it on every pull request with Postgres 16, plus a front-end syntax check and a Docker build.

`node scripts/e2e-mcp.mjs <cookie file of user A> <cookie file of user B>` runs the whole connector flow (OAuth and every tool) against a local server with test data.

## Configuration

| Variable | What it does |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string (required). |
| `SMTP_USER`, `SMTP_PASS` | Turns on email sign-in codes, share emails and event invitations. Gmail: your address and a Google App password. |
| `SMTP_HOST`, `SMTP_PORT` | Defaults to `smtp.gmail.com:465`. |
| `MAIL_FROM` | Sender, e.g. `"I'm busy" <tasks@example.com>`. |
| `APP_URL` | Public address: links in share emails and the OAuth issuer for the Claude connector (falls back to the request's host). |
| `APP_TIMEZONE` | Time zone for “today” in the Claude connector, default `Europe/Rome`. |
| `MS_CLIENT_ID`, `MS_CLIENT_SECRET` | Turns on the Microsoft 365 calendar. An app registration in Microsoft Entra ID with the redirect URI `<APP_URL>/auth/microsoft/callback` and the delegated permissions `offline_access`, `User.Read`, `Calendars.ReadWrite`. |
| `MS_TENANT` | `common` (default: work and personal Microsoft accounts) or one tenant id. |
| `TOKEN_KEY` | 32 random bytes, base64 (`openssl rand -base64 32`). Encrypts the stored Microsoft tokens. Required with the calendar. |

## Stack

Node.js 22, Express 5, TypeScript, PostgreSQL (pg), vanilla JS front end (no build step).
