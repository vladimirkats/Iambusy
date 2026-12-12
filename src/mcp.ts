// The Claude connector: an MCP server at /mcp (Streamable HTTP, stateless).
// Every call carries an OAuth bearer token; the tools act as that user with the same rules as the web app.
import express, { Router, type Request, type Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import * as core from "./core.js";
import * as files from "./files.js";
import { AppError, type Actor, type TaskView } from "./core.js";
import { bearerUser, baseUrl, resourceMetadataUrl } from "./oauth.js";
import * as ms from "./microsoft.js";
import * as cal from "./calendar.js";

const PRIORITY = ["none", "low", "medium", "high"] as const;
const DEFAULT_TZ = process.env.APP_TIMEZONE || "Europe/Rome";

function todayIn(tz?: string) {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz || DEFAULT_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}
const addDays = (ymd: string, n: number) => {
  const d = new Date(ymd + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const INSTRUCTIONS = `I'm busy is the user's task manager. Work is grouped into domains (projects or areas of life, e.g. "Codeport", "Personal"); each task has a status (todo, doing, done), an optional due date, a priority, notes, a checklist and people it is shared with.
- Refer to domains by name; call list_domains when unsure which exist.
- To turn a document, meeting notes or a conversation into tasks, use create_tasks (one call, many tasks) and put the useful context in each task's notes.
- To attach content to an existing task (a summary, links, a draft), use add_to_task; it appends to the notes and can add checklist items.
- Dates are YYYY-MM-DD in the user's time zone. Resolve words like "tomorrow" or "Friday" yourself before calling.
- Ask the user before delete_task, and before sharing with someone they did not name.
Calendar: I'm busy has its own calendar. Its events belong to a domain and everyone in that domain sees them. Next to them it shows the user's other calendars: Microsoft 365 (Outlook), when connected, and subscriptions by link (read-only).
- Use list_events for "what's on my calendar", meetings, availability: it merges every calendar. Combine with list_tasks (due dates) when asked about a day or a week.
- Use create_event for meetings, appointments and timed reminders ("remind me at 15:00 to call X" is an event with a reminder). Times are local, YYYY-MM-DDTHH:mm, in the user's time zone. A task with only a deadline stays a task.
- create_event writes to the calendar the user marked as default (list_events shows which; I'm busy events go to the default domain unless you pass one, and "Codeport" makes it visible to the Codeport team). Pass calendar "outlook" or "im_busy" when the user names one. Attendees work in both: Outlook sends its own invitations; for I'm busy events the app emails each attendee an invitation from its own mailbox in the user's name (Accept/Decline goes back to the user's email).
- Ask before delete_event, and before inviting attendees the user did not name. Inviting attendees sends them an email invitation.`;

function view(t: TaskView, base: string, today: string, full = false) {
  return {
    id: t.id,
    title: t.title,
    domain: t.domainName,
    status: t.status,
    priority: PRIORITY[t.priority],
    due: t.dueDate,
    ...(t.dueDate && t.status !== "done" && t.dueDate < today ? { overdue: true } : {}),
    ...(t.sharedWithMe ? { sharedBy: t.creator.name } : {}),
    ...(t.members.length || t.pending.length
      ? { people: [...t.members.map((m) => m.email), ...t.pending.map((e) => `${e} (invited)`)] }
      : {}),
    ...(t.subtasks.length
      ? full
        ? { checklist: t.subtasks.map((s) => ({ id: s.id, item: s.title, done: s.done })) }
        : { checklist: `${t.subtasks.filter((s) => s.done).length}/${t.subtasks.length} done` }
      : {}),
    ...(t.notes ? { notes: full || t.notes.length <= 160 ? t.notes : t.notes.slice(0, 160) + "…" } : {}),
    ...(t.attachments.length
      ? full
        ? {
            attachments: t.attachments.map((a) => ({
              name: a.name,
              type: a.kind === "upload" ? `file${a.mime ? ` (${a.mime})` : ""}` : a.kind === "gdrive" ? "Google Drive" : a.kind === "onedrive" ? "OneDrive" : a.kind === "dropbox" ? "Dropbox" : "link",
              url: a.url.startsWith("/") ? base + a.url : a.url,
            })),
          }
        : { attachments: t.attachments.length }
      : {}),
    ...(full ? { createdBy: t.creator.name, completedAt: t.completedAt, link: `${base}/#/d/${t.domainId}` } : {}),
  };
}

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 1) }] });
const err = (message: string) => ({ isError: true, content: [{ type: "text" as const, text: message }] });

async function run<T>(fn: () => Promise<T>) {
  try {
    return ok(await fn());
  } catch (e) {
    if (e instanceof AppError) return err(e.message);
    console.error("mcp tool failed", e);
    return err("Something went wrong in I'm busy. Try again.");
  }
}

const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .describe("Due date, YYYY-MM-DD");
const priority = z.enum(PRIORITY).describe("Priority: none, low, medium or high");
const status = z.enum(core.STATUSES).describe("todo, doing (in progress) or done");
const domainRef = z.string().min(1).max(60).describe("Domain name (or id). Defaults to the user's Personal domain.");

const newTask = {
  title: z.string().min(1).max(300).describe("Short task title"),
  domain: domainRef.optional(),
  notes: z.string().max(5000).optional().describe("Details, context, links"),
  due_date: date.optional(),
  priority: priority.optional(),
  status: status.optional(),
  checklist: z.array(z.string().min(1).max(300)).max(30).optional().describe("Checklist items"),
  share_with: z.array(z.string().email()).max(10).optional().describe("Emails to share this task with"),
};
type NewTask = { [K in keyof typeof newTask]?: z.infer<(typeof newTask)[K]> } & { title: string };

async function createOne(me: Actor, t: NewTask) {
  const domainId = await core.resolveDomain(me.id, t.domain);
  const id = await core.createTask(me.id, {
    domainId,
    title: t.title,
    notes: t.notes,
    dueDate: t.due_date,
    priority: t.priority ? PRIORITY.indexOf(t.priority) : 0,
    status: t.status,
  });
  for (const item of t.checklist || []) await core.addSubtask(me.id, id, item);
  const shared: string[] = [];
  for (const email of t.share_with || []) shared.push((await core.share(me, "task", id, email)).email);
  return id;
}

function buildServer(me: Actor, req: Request) {
  const base = baseUrl(req);
  const server = new McpServer({ name: "im-busy", title: "I'm busy", version: "1.0.0" }, { instructions: INSTRUCTIONS });
  const get = async (id: number) => view(await core.getTask(me.id, id), base, todayIn(), true);

  server.registerTool(
    "list_domains",
    {
      title: "List domains",
      description: "The user's domains (projects / areas of life) with open, overdue and done counts and who each is shared with.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      run(async () => {
        const [domains, tasks] = await Promise.all([core.listDomains(me.id), core.listTasks(me.id)]);
        const today = todayIn();
        return domains.map((d) => {
          const own = tasks.filter((t) => t.domainId === d.id);
          const open = own.filter((t) => t.status !== "done");
          return {
            id: d.id,
            name: d.name,
            role: d.role,
            open: open.length,
            inProgress: open.filter((t) => t.status === "doing").length,
            overdue: open.filter((t) => t.dueDate && t.dueDate < today).length,
            done: own.length - open.length,
            sharedWith: [d.owner, ...d.members].filter((u) => u.id !== me.id).map((u) => u.email).concat(d.pending.map((e) => `${e} (invited)`)),
          };
        });
      }),
  );

  server.registerTool(
    "list_tasks",
    {
      title: "Find tasks",
      description:
        "Find the user's tasks. By default open tasks (todo and in progress) across all domains, soonest due first. Filter by domain, status, due window, sharing or text.",
      inputSchema: {
        domain: domainRef.optional(),
        status: z.enum(["open", "todo", "doing", "done", "all"]).optional().describe("Default: open"),
        due: z
          .enum(["overdue", "today", "today_or_overdue", "tomorrow", "this_week", "no_date"])
          .optional()
          .describe("Due window, in the user's time zone"),
        shared: z.enum(["with_me", "by_me"]).optional().describe("Only tasks shared with the user, or that the user shared"),
        search: z.string().max(100).optional().describe("Text to look for in titles and notes"),
        timezone: z.string().max(60).optional().describe(`IANA time zone for 'today', default ${DEFAULT_TZ}`),
        limit: z.number().int().min(1).max(200).optional().describe("Default 50"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (a) =>
      run(async () => {
        const today = todayIn(a.timezone);
        let tasks = await core.listTasks(me.id);
        if (a.domain) {
          const id = await core.resolveDomain(me.id, a.domain);
          tasks = tasks.filter((t) => t.domainId === id);
        }
        const st = a.status || "open";
        if (st === "open") tasks = tasks.filter((t) => t.status !== "done");
        else if (st !== "all") tasks = tasks.filter((t) => t.status === st);
        if (a.due) {
          const week = addDays(today, 7);
          const due = (t: TaskView) => t.dueDate || "";
          tasks = tasks.filter((t) =>
            a.due === "overdue" ? due(t) && due(t) < today
            : a.due === "today" ? due(t) === today
            : a.due === "today_or_overdue" ? due(t) && due(t) <= today
            : a.due === "tomorrow" ? due(t) === addDays(today, 1)
            : a.due === "this_week" ? due(t) && due(t) >= today && due(t) <= week
            : !t.dueDate,
          );
        }
        if (a.shared === "with_me") tasks = tasks.filter((t) => t.sharedWithMe);
        if (a.shared === "by_me") tasks = tasks.filter((t) => !t.sharedWithMe && (t.members.length || t.pending.length));
        if (a.search) {
          const q = a.search.toLowerCase();
          tasks = tasks.filter((t) => t.title.toLowerCase().includes(q) || t.notes.toLowerCase().includes(q));
        }
        tasks.sort((x, y) => {
          if (x.dueDate && y.dueDate && x.dueDate !== y.dueDate) return x.dueDate < y.dueDate ? -1 : 1;
          if (x.dueDate && !y.dueDate) return -1;
          if (!x.dueDate && y.dueDate) return 1;
          return y.priority - x.priority;
        });
        const limit = a.limit || 50;
        return { today, count: tasks.length, tasks: tasks.slice(0, limit).map((t) => view(t, base, today)), ...(tasks.length > limit ? { more: tasks.length - limit } : {}) };
      }),
  );

  server.registerTool(
    "get_task",
    {
      title: "Open a task",
      description: "Everything about one task: notes in full, checklist with item ids, attachments (files and links), people, link.",
      inputSchema: { task_id: z.number().int().positive() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (a) => run(() => get(a.task_id)),
  );

  server.registerTool(
    "create_task",
    {
      title: "Create a task",
      description: "Create one task, optionally with notes, a checklist and people to share it with.",
      inputSchema: newTask,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (a) => run(async () => ({ created: await get(await createOne(me, a as NewTask)) })),
  );

  server.registerTool(
    "create_tasks",
    {
      title: "Create several tasks",
      description:
        "Create many tasks at once, e.g. from meeting notes, an email or a plan. Each task can go to its own domain and carry notes and a checklist.",
      inputSchema: { tasks: z.array(z.object(newTask)).min(1).max(50) },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (a) =>
      run(async () => {
        const created: unknown[] = [];
        const failed: unknown[] = [];
        for (const t of a.tasks) {
          try {
            const id = await createOne(me, t as NewTask);
            created.push({ id, title: t.title });
          } catch (e) {
            if (!(e instanceof AppError)) throw e;
            failed.push({ title: t.title, error: e.message });
          }
        }
        return { created, ...(failed.length ? { failed } : {}) };
      }),
  );

  server.registerTool(
    "update_task",
    {
      title: "Update a task",
      description:
        "Change a task's title, notes (replaces them; use add_to_task to append), due date (null clears it), priority, status, or move it to another domain.",
      inputSchema: {
        task_id: z.number().int().positive(),
        title: z.string().min(1).max(300).optional(),
        notes: z.string().max(5000).optional(),
        due_date: date.nullable().optional(),
        priority: priority.optional(),
        status: status.optional(),
        domain: domainRef.optional().describe("Move the task to this domain"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (a) =>
      run(async () => {
        await core.updateTask(me.id, a.task_id, {
          title: a.title,
          notes: a.notes,
          dueDate: a.due_date,
          priority: a.priority ? PRIORITY.indexOf(a.priority) : undefined,
          status: a.status,
          domainId: a.domain ? await core.resolveDomain(me.id, a.domain) : undefined,
        });
        return { updated: await get(a.task_id) };
      }),
  );

  server.registerTool(
    "complete_task",
    {
      title: "Complete a task",
      description: "Mark a task done (or reopen it with done=false).",
      inputSchema: { task_id: z.number().int().positive(), done: z.boolean().optional().describe("Default true") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (a) =>
      run(async () => {
        await core.updateTask(me.id, a.task_id, { status: a.done === false ? "todo" : "done" });
        return { task: await get(a.task_id) };
      }),
  );

  server.registerTool(
    "add_to_task",
    {
      title: "Add to a task",
      description:
        "Attach content to a task: append text to its notes (summaries, drafts from the conversation), attach links to files or pages (Google Drive, OneDrive, Dropbox or any https address), add checklist items, and tick or untick checklist items by id.",
      inputSchema: {
        task_id: z.number().int().positive(),
        note: z.string().min(1).max(5000).optional().describe("Text to append to the notes"),
        checklist: z.array(z.string().min(1).max(300)).max(30).optional().describe("New checklist items"),
        check: z.array(z.number().int().positive()).max(50).optional().describe("Checklist item ids to tick"),
        uncheck: z.array(z.number().int().positive()).max(50).optional().describe("Checklist item ids to untick"),
        links: z
          .array(z.object({ url: z.string().url().max(2000), name: z.string().min(1).max(200).optional() }))
          .max(20)
          .optional()
          .describe("https links to attach, e.g. a Google Drive or OneDrive file; name defaults to the end of the address"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (a) =>
      run(async () => {
        await core.getTask(me.id, a.task_id);
        if (a.note) await core.appendNotes(me.id, a.task_id, a.note);
        for (const item of a.checklist || []) await core.addSubtask(me.id, a.task_id, item);
        for (const id of a.check || []) await core.updateSubtask(me.id, id, { done: true });
        for (const id of a.uncheck || []) await core.updateSubtask(me.id, id, { done: false });
        for (const l of a.links || []) await files.addLink(me.id, a.task_id, l.url, l.name);
        return { task: await get(a.task_id) };
      }),
  );

  server.registerTool(
    "share",
    {
      title: "Share a task or domain",
      description:
        "Share one task, or a whole domain (every task in it), with someone by email. People without an account see it when they sign up with that email; they also get an email.",
      inputSchema: {
        email: z.string().email(),
        task_id: z.number().int().positive().optional(),
        domain: domainRef.optional().describe("Share this whole domain instead of one task"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (a) =>
      run(async () => {
        if (!a.task_id && !a.domain) throw new AppError(400, "Give task_id or domain.");
        const r = a.task_id
          ? await core.share(me, "task", a.task_id, a.email)
          : await core.share(me, "domain", await core.resolveDomain(me.id, a.domain), a.email);
        return { shared: true, with: r.email, invitedWithoutAccount: r.pending };
      }),
  );

  server.registerTool(
    "create_domain",
    {
      title: "Create a domain",
      description: "Create a new domain (a project or area of life) to group tasks.",
      inputSchema: {
        name: z.string().min(1).max(60),
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe("Hex colour like #5b5cf0"),
        icon: z.string().max(8).optional().describe("One emoji"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (a) => run(async () => ({ created: { id: await core.createDomain(me.id, a), name: a.name } })),
  );

  server.registerTool(
    "delete_task",
    {
      title: "Delete a task",
      description: "Delete a task for everyone it is shared with. Cannot be undone; confirm with the user first.",
      inputSchema: { task_id: z.number().int().positive() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    (a) =>
      run(async () => {
        const t = await core.getTask(me.id, a.task_id);
        await core.deleteTask(me.id, a.task_id);
        return { deleted: { id: t.id, title: t.title } };
      }),
  );

  // ---------- calendar (Microsoft 365) ----------
  const tzArg = z.string().max(60).optional().describe(`IANA time zone, default ${DEFAULT_TZ}`);
  const local = z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/, "Use YYYY-MM-DDTHH:mm, or YYYY-MM-DD for all-day")
    .describe("Local time YYYY-MM-DDTHH:mm, or YYYY-MM-DD for an all-day event");

  server.registerTool(
    "list_events",
    {
      title: "Calendar events",
      description:
        "Events between two dates (inclusive) from every calendar: I'm busy's own (by domain), Microsoft 365 and subscriptions. Default: today and the next 6 days. Times are local to the time zone.",
      inputSchema: {
        from: date.optional().describe("First day, YYYY-MM-DD. Default today"),
        to: date.optional().describe("Last day, YYYY-MM-DD. Default from + 6 days"),
        search: z.string().max(100).optional().describe("Only events whose title, location or notes contain this text"),
        domain: domainRef.optional().describe("Only I'm busy events of this domain"),
        timezone: tzArg,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (a) =>
      run(async () => {
        const tz = ms.validTz(a.timezone);
        const from = a.from || todayIn(tz);
        const to = a.to || addDays(from, 6);
        const r = await cal.listAll(me.id, from, to, tz, { onlyVisible: false });
        let events = r.events;
        if (a.domain) {
          const id = await core.resolveDomain(me.id, a.domain);
          events = events.filter((e) => e.domainId === id);
        }
        if (a.search) {
          const q = a.search.toLowerCase();
          events = events.filter((e) => (e.title + " " + e.location + " " + e.notes).toLowerCase().includes(q));
        }
        return {
          timezone: tz,
          from,
          to,
          calendars: r.sources.map((s) => (s.isDefault ? `${s.name} (default for new events)` : s.name)),
          ...(r.errors.length ? { unavailable: r.errors } : {}),
          count: events.length,
          events: events.map(({ webLink, notes, color, editable, sourceName, ...e }) => ({
            ...e,
            calendar: sourceName,
            ...(notes ? { notes: notes.slice(0, 200) } : {}),
            ...(editable ? {} : { readOnly: true }),
          })),
        };
      }),
  );

  const eventFields = {
    title: z.string().min(1).max(250),
    start: local,
    end: local.optional().describe("End (same format as start). For all-day: the last day. Default: start + duration_minutes"),
    duration_minutes: z.number().int().min(1).max(20160).optional().describe("Used when end is missing. Default 60"),
    location: z.string().max(250).optional(),
    notes: z.string().max(8000).optional(),
    reminder_minutes: z.number().int().min(0).max(40320).nullable().optional().describe("Minutes before start; null = no reminder. Default 15 (all-day: 09:00 the day before)"),
    timezone: tzArg,
  };
  const toInput = (a: Record<string, any>) => ({
    title: a.title,
    start: a.start,
    end: a.end,
    durationMinutes: a.duration_minutes,
    allDay: typeof a.start === "string" ? !a.start.includes("T") : undefined,
    location: a.location,
    notes: a.notes,
    attendees: a.attendees,
    reminderMinutes: a.reminder_minutes,
    timezone: a.timezone,
  });

  server.registerTool(
    "create_event",
    {
      title: "Create a calendar event",
      description:
        "Add an event (meeting, appointment, timed reminder) to the calendar the user marked as default, unless told otherwise: I'm busy's calendar in a domain (everyone in the domain sees it), or Outlook (Microsoft 365). Attendees get an email invitation either way.",
      inputSchema: {
        ...eventFields,
        calendar: z.enum(["im_busy", "outlook"]).optional().describe("Default: the calendar the user marked as default (list_events shows it)"),
        domain: domainRef.optional().describe("For im_busy: the domain the event belongs to. Default: the user's default domain"),
        attendees: z.array(z.string().email()).max(50).optional().describe("Emails to invite; each gets an invitation email with Accept / Decline"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (a) =>
      run(async () => {
        const d = await cal.defaults(me.id);
        const target = a.calendar === "outlook" ? "microsoft" : a.calendar === "im_busy" ? "imbusy" : d.calendar;
        if (target === "microsoft") return { created: await ms.createEvent(me.id, toInput(a)) };
        const domainId = a.domain ? await core.resolveDomain(me.id, a.domain) : d.domainId;
        if (!domainId) throw new AppError(404, "No domains yet");
        return { created: await cal.createNative(me.id, { ...toInput(a), domainId }) };
      }),
  );

  server.registerTool(
    "update_event",
    {
      title: "Change a calendar event",
      description:
        "Move, rename or change an event (id from list_events; read-only subscription events can't change). Give only what changes; with start, also give end or duration_minutes.",
      inputSchema: {
        event_id: z.string().min(3).max(400),
        title: eventFields.title.optional(),
        start: eventFields.start.optional(),
        end: eventFields.end,
        duration_minutes: eventFields.duration_minutes,
        location: eventFields.location,
        notes: eventFields.notes,
        reminder_minutes: eventFields.reminder_minutes,
        domain: domainRef.optional().describe("I'm busy events: move to this domain"),
        attendees: z.array(z.string().email()).max(30).optional().describe("I'm busy events: the full new guest list. New guests get an invitation, removed ones a cancellation"),
        timezone: tzArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (a) =>
      run(async () => {
        const { event_id, domain, ...rest } = a;
        const nid = cal.parseNativeId(event_id);
        if (nid)
          return { updated: await cal.updateNative(me.id, nid, { ...toInput(rest), ...(domain ? { domainId: await core.resolveDomain(me.id, domain) } : {}) }) };
        if (event_id.startsWith("ics-")) throw new AppError(400, "That event comes from a subscribed calendar and is read-only.");
        return { updated: await ms.updateEvent(me.id, event_id, toInput(rest)) };
      }),
  );

  server.registerTool(
    "respond_to_event",
    {
      title: "Answer an invitation",
      description: "Accept, tentatively accept or decline a meeting invitation (sends the answer to the organizer).",
      inputSchema: {
        event_id: z.string().min(10).max(400),
        answer: z.enum(["accept", "tentative", "decline"]),
        comment: z.string().max(500).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (a) =>
      run(async () => {
        await ms.respond(me.id, a.event_id, a.answer, a.comment);
        return { answered: a.answer };
      }),
  );

  server.registerTool(
    "delete_event",
    {
      title: "Delete a calendar event",
      description: "Delete an event (an I'm busy event disappears for everyone in its domain; guests it was sent to, and attendees of an Outlook event the user organized, get a cancellation). Confirm with the user first.",
      inputSchema: { event_id: z.string().min(3).max(400) },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (a) =>
      run(async () => {
        const nid = cal.parseNativeId(a.event_id);
        if (nid) return { deleted: a.event_id, invites: await cal.deleteNative(me.id, nid) };
        else if (a.event_id.startsWith("ics-")) throw new AppError(400, "That event comes from a subscribed calendar and is read-only.");
        else await ms.deleteEvent(me.id, a.event_id);
        return { deleted: a.event_id };
      }),
  );

  return server;
}

export const mcpRouter = Router();

function cors(res: Response) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, mcp-protocol-version, mcp-session-id, last-event-id");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, mcp-session-id");
}

mcpRouter.options("/mcp", (_req, res) => {
  cors(res);
  res.status(204).end();
});

mcpRouter.all("/mcp", express.json({ limit: "1mb" }), async (req, res, next) => {
  try {
    cors(res);
    const user = await bearerUser(req);
    if (!user) {
      res.setHeader("WWW-Authenticate", `Bearer resource_metadata="${resourceMetadataUrl(req)}", scope="tasks"`);
      return res.status(401).json({ error: "unauthorized", error_description: "Connect I'm busy in Claude to get a token." });
    }
    if (req.method !== "POST") return res.status(405).setHeader("Allow", "POST").json({ error: "Use POST" });
    const server = buildServer(user, req);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    next(e);
  }
});
