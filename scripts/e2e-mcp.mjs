// End-to-end check of the Claude connector: OAuth (DCR + PKCE + consent + refresh + revoke) and every MCP tool.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const B = process.env.BASE || "http://localhost:8099";
const sid = readFileSync(process.argv[2], "utf8").split("\n").find((l) => l.includes("\tsid\t")).split("\t").pop().trim();
const vsid = readFileSync(process.argv[3], "utf8").split("\n").find((l) => l.includes("\tsid\t")).split("\t").pop().trim();
let failures = 0;
const check = (name, cond, extra = "") => { console.log(`${cond ? "✓" : "✗"} ${name}${extra ? " — " + extra : ""}`); if (!cond) failures++; };

// 1. unauthenticated
let r = await fetch(`${B}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
check("401 without token", r.status === 401 && /resource_metadata=/.test(r.headers.get("www-authenticate") || ""));
const prm = await (await fetch(`${B}/.well-known/oauth-protected-resource`)).json();
const asm = await (await fetch(`${B}/.well-known/oauth-authorization-server`)).json();
check("metadata", prm.resource === `${B}/mcp` && asm.code_challenge_methods_supported.includes("S256"));

// 2. register
r = await fetch(asm.registration_endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }) });
const client = await r.json();
check("dynamic registration", r.status === 201 && client.client_id?.startsWith("imb_"));
r = await fetch(asm.registration_endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://evil.example/cb"] }) });
check("refuses plain-http redirect", r.status === 400);

// 3. authorize
const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const q = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: client.redirect_uris[0], code_challenge: challenge, code_challenge_method: "S256", state: "xyz", scope: "tasks", resource: `${B}/mcp` });
r = await fetch(`${asm.authorization_endpoint}?${q}`, { redirect: "manual" });
check("not signed in → sign-in page", r.status === 302 && r.headers.get("location").startsWith("/?return=%2Foauth%2Fauthorize"));
r = await fetch(`${asm.authorization_endpoint}?${q}`, { headers: { Cookie: `sid=${sid}` } });
const html = await r.text();
check("consent page", r.status === 200 && html.includes("Allow <b>Claude</b>") && html.includes("claude.ai"));
const params = JSON.parse(html.match(/<script type="application\/json" id="params">(.*?)<\/script>/s)[1]);
r = await fetch(`${B}/oauth/authorize/decision`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ params, allow: true }) });
check("decision needs the session", r.status === 401);
r = await fetch(`${B}/oauth/authorize/decision`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: `sid=${sid}` }, body: JSON.stringify({ params, allow: false }) });
check("deny → access_denied", (await r.json()).redirect.includes("error=access_denied"));
r = await fetch(`${B}/oauth/authorize/decision`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: `sid=${sid}` }, body: JSON.stringify({ params, allow: true }) });
const back = new URL((await r.json()).redirect);
check("allow → code + state", back.searchParams.get("code") && back.searchParams.get("state") === "xyz");
const code = back.searchParams.get("code");

// 4. token
const form = (o) => ({ method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o) });
r = await fetch(asm.token_endpoint, form({ grant_type: "authorization_code", code, redirect_uri: client.redirect_uris[0], client_id: client.client_id, code_verifier: "wrong" + verifier.slice(5) }));
check("wrong PKCE verifier refused", r.status === 400);
// that attempt used the code up; get a fresh one
r = await fetch(`${B}/oauth/authorize/decision`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: `sid=${sid}` }, body: JSON.stringify({ params, allow: true }) });
const code2 = new URL((await r.json()).redirect).searchParams.get("code");
r = await fetch(asm.token_endpoint, form({ grant_type: "authorization_code", code: code2, redirect_uri: client.redirect_uris[0], client_id: client.client_id, code_verifier: verifier }));
let tok = await r.json();
check("token exchange", r.status === 200 && tok.access_token?.startsWith("imb_at_") && tok.refresh_token);
r = await fetch(asm.token_endpoint, form({ grant_type: "authorization_code", code: code2, redirect_uri: client.redirect_uris[0], client_id: client.client_id, code_verifier: verifier }));
check("code works once", r.status === 400);

// 5. MCP tools
const connect = async (token) => {
  const c = new Client({ name: "e2e", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${B}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return c;
};
const mcp = await connect(tok.access_token);
const tools = (await mcp.listTools()).tools.map((t) => t.name).sort();
check("tools listed", tools.length === 11, tools.join(", "));
check("delete marked destructive", (await mcp.listTools()).tools.find((t) => t.name === "delete_task").annotations.destructiveHint === true);
const call = async (name, args = {}) => {
  const res = await mcp.callTool({ name, arguments: args });
  const text = res.content[0].text;
  return { error: res.isError, data: res.isError ? text : JSON.parse(text) };
};
let x = await call("list_domains");
check("list_domains", !x.error && x.data.some((d) => d.name === "Codeport" && d.sharedWith.includes("vlad@example.com")), x.data.map((d) => `${d.name}:${d.open}`).join(" "));
x = await call("list_tasks", { due: "today_or_overdue" });
check("list_tasks today_or_overdue", !x.error && x.data.count >= 3 && x.data.tasks.some((t) => t.overdue), x.data.tasks.map((t) => t.title).join(" | "));
x = await call("list_tasks", { shared: "with_me" });
check("list_tasks shared with me", x.data.tasks.length === 1 && x.data.tasks[0].title === "Sign NDA");
x = await call("create_tasks", { tasks: [
  { title: "Draft term sheet questions", domain: "codeport", notes: "From the meeting with the fund", due_date: "2026-12-15", priority: "high", checklist: ["Valuation cap", "Board seat"] },
  { title: "Renew car insurance", domain: "Personal" },
  { title: "Ghost task", domain: "Nope" },
] });
check("create_tasks bulk (+ one bad domain)", x.data.created.length === 2 && x.data.failed?.length === 1, JSON.stringify(x.data.failed));
const tid = x.data.created[0].id;
x = await call("add_to_task", { task_id: tid, note: "Summary from Claude: ask about pro-rata rights.\nhttps://example.com/termsheet", checklist: ["Pro-rata"] });
const items = x.data.task.checklist;
check("add_to_task note + checklist", x.data.task.notes.includes("pro-rata") && items.length === 3);
x = await call("add_to_task", { task_id: tid, check: [items[0].id] });
check("tick checklist item", x.data.task.checklist[0].done === true);
x = await call("update_task", { task_id: tid, domain: "Consulting", due_date: null, priority: "low" });
check("update_task move + clear date", x.data.updated.domain === "Consulting" && x.data.updated.due === null && x.data.updated.priority === "low");
x = await call("complete_task", { task_id: tid });
check("complete_task", x.data.task.status === "done");
x = await call("share", { task_id: tid, email: "new.person@example.com" });
check("share task (invite)", x.data.invitedWithoutAccount === true);
x = await call("create_domain", { name: "Family", icon: "🏡" });
check("create_domain", x.data.created.name === "Family");
x = await call("create_task", { title: "Book dentist", domain: "Family", due_date: "2026-12-20" });
check("create_task in new domain", x.data.created.domain === "Family" && x.data.created.link.includes("/#/d/"));
x = await call("delete_task", { task_id: x.data.created.id });
check("delete_task", x.data.deleted.title === "Book dentist");

// someone else's task is invisible
const vt = await fetch(`${B}/api/tasks`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: `sid=${vsid}` }, body: JSON.stringify({ domainId: 2, title: "Vlad private" }) }).then((r) => r.json());
x = await call("get_task", { task_id: vt.id });
check("other user's private task hidden", x.error && /not found/i.test(x.data));
x = await call("update_task", { task_id: vt.id, title: "hacked" });
check("can't edit other user's task", x.error);
x = await call("list_tasks", { search: "Vlad private", status: "all" });
check("not in search either", x.data.count === 0);
x = await call("create_task", { title: "x", due_date: "tomorrow" });
check("bad date rejected by schema", x.error);
await mcp.close();

// 6. refresh rotation
r = await fetch(asm.token_endpoint, form({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: client.client_id }));
const tok2 = await r.json();
check("refresh", r.status === 200 && tok2.access_token !== tok.access_token);
r = await fetch(asm.token_endpoint, form({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: client.client_id }));
check("old refresh token used up", r.status === 400);

// 7. connected apps + revoke
let apps = await fetch(`${B}/api/connections`, { headers: { Cookie: `sid=${sid}` } }).then((r) => r.json());
check("listed in Account", apps.length === 1 && apps[0].name === "Claude" && apps[0].host === "claude.ai");
check("other user sees none", (await fetch(`${B}/api/connections`, { headers: { Cookie: `sid=${vsid}` } }).then((r) => r.json())).length === 0);
r = await fetch(`${B}/api/connections/${client.client_id}`, { method: "DELETE", headers: { Cookie: `sid=${sid}` } });
check("disconnect", r.status === 200);
r = await fetch(`${B}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${tok2.access_token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
check("token dead after disconnect", r.status === 401);

console.log(failures ? `\n${failures} FAILED` : "\nALL PASSED");
process.exit(failures ? 1 : 0);
