# I'm busy

One place to see every domain (Codeport, other projects, personal) and every task in it — and to share tasks with the people you work with.

- **Overview** — a card per domain: open, in progress, overdue, done, progress bar and what's next.
- **Today** — Apple Reminders–style list across all domains: overdue, today, in progress, next 7 days.
- **Domain board** — Trello-style To do / In progress / Done, drag and drop on desktop.
- **Sharing** — share a single task or a whole domain by email. People without an account see it as soon as they sign up with that email.
- **Sign in** — email + password, or a one-time code by email (when SMTP is set).
- Installable on phones (PWA), light and dark themes.

## Run locally

```bash
npm install
DATABASE_URL=postgresql://localhost/avitasks npm run dev   # http://localhost:8080
```

Data lives in PostgreSQL. Tables are created on start. On Google Cloud, Codeport creates a Cloud SQL database for the app and sets `DATABASE_URL`.

## Configuration (all optional)

| Variable | What it does |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string (required). |
| `SMTP_USER`, `SMTP_PASS` | Turns on email sign-in codes and share emails. Gmail: your address and a Google App password. |
| `SMTP_HOST`, `SMTP_PORT` | Defaults to `smtp.gmail.com:465`. |
| `MAIL_FROM` | Sender, e.g. `"I'm busy" <tasks@example.com>`. |
| `APP_URL` | Public address, used as the link in share emails. |

## Stack

Node.js 22, Express 5, TypeScript, PostgreSQL (pg), vanilla JS front end (no build step).
