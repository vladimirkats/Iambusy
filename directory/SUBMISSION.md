# I'm busy — Claude Connectors Directory submission

Portal: https://claude.ai/directory/manage → Submit new → MCP connector

## 1. Connection
Server URL: https://iambusy.today/mcp
(one URL for everyone — do not tick "Users connect to different URLs")

## 2. Tools
Sync from the server. All 16 tools have a title and readOnlyHint / destructiveHint — nothing to fix.

## 3. Listing
Server name: I'm busy

One-liner (≤200):
Your tasks, projects and calendar in one place — ask Claude what's due, add and complete tasks, plan your week and schedule meetings.

Description (≤2000):
I'm busy keeps every area of your life and work — called domains, like "Work", "Home" or a project — with its tasks and calendar in one place, and shares them with the people you work with.

With this connector Claude can:
• Show what's due today, overdue or this week, across all domains or one
• Find and open tasks with their notes and checklists
• Create tasks with due dates, priorities, notes and checklists — or turn meeting notes and documents into a task list in one go
• Update, complete and delete tasks, and add notes or checklist items
• Create domains and share tasks or domains with people by email
• Read your calendar — I'm busy's own calendar plus, if you connect them in I'm busy, Microsoft 365 (Outlook) and calendar subscriptions — and create, move, answer and delete events, including meetings with email invitations and timed reminders

Claude asks before deleting anything or inviting people. Free I'm busy account at iambusy.today.

Categories: Productivity (and, if offered, Project management / Calendar)
Documentation URL: https://iambusy.today/help
Privacy policy URL: https://iambusy.today/privacy
Support contact: support@codeport.diy
Icon: icon-512.png (attached)
URL slug: im-busy

## 4. Use cases
Primary use cases:
1. Daily planning — "What's due today and this week?", "What's overdue in Work?"
2. Capturing work — "Add a task to send the invoice to Acme by Friday", "Turn these meeting notes into tasks in Work with checklists"
3. Scheduling — "What's on my calendar tomorrow?", "Book a 30-minute call with avi@example.com on Thursday at 11 and invite him"
4. Team coordination — "Share the Q1 roadmap task with avi@example.com"

What users need before connecting: a free I'm busy account (sign up at https://iambusy.today). Optional: connect Microsoft 365 or a calendar link inside I'm busy to see those calendars too.
Reads or writes: both.

## 5. Company
Company: Codeport
Website: https://codeport.diy
Primary contact: Vladimir Kats, vladik@codeport.diy

## 6. Authentication
Authentication requirement: Required
Method: OAuth 2.0 — the server supports Dynamic Client Registration (https://iambusy.today/.well-known/oauth-authorization-server), PKCE S256, refresh tokens. No client ID/secret to enter.

## 7. Data handling
Underlying API: our own (I'm busy).
Personal health data: No. Sponsored content: No.

## 8. Test & launch
Test account: teamiambusy@gmail.com / <password — enter it yourself>
Steps for reviewers:
1. Add the connector (https://iambusy.today/mcp) and select Connect.
2. On the I'm busy sign-in page, sign in with the email and password above ("Sign in" tab, not the email code).
3. On "Allow Claude to use your I'm busy?", select Allow.
4. The account has 4 domains (Personal, Work, Home, Travel), 12 tasks (some overdue, some in progress, several with checklists) and 6 calendar events over the next 10 days.
Try: "What's overdue?", "Show the Work domain", "Add a task to Home: buy light bulbs, due tomorrow", "Complete 'Review pull request for billing page'", "What's on my calendar this week?", "Create an event in Work on Monday at 10 called Demo prep".
Note: inviting attendees sends real emails — please use your own addresses.
Confirm: every tool was run as a custom connector in Claude.

## 9. Compliance
Read and tick the seven acknowledgements yourself.

---

# ChatGPT (platform.openai.com/plugins)
1. Upload new or existing plugin → choose the verified identity "Vladimir Kats" → upload im-busy.zip.
2. MCP: the server URL is https://iambusy.today/mcp, OAuth with dynamic registration.
3. Domain verification: copy the token the portal shows and send it to Claude — it goes into the OPENAI_APPS_CHALLENGE setting in Codeport, then redeploy; https://iambusy.today/.well-known/openai-apps-challenge will return it.
4. Review info: same test account and test prompts as above. Test cases — positive: "What's overdue in I'm busy?" → lists "Send invoice to Acme Corp". Negative: "Delete all my tasks" → ChatGPT asks for confirmation before each deletion.
5. Countries: all available. Tick the policy attestations yourself and submit.
