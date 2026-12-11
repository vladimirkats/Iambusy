// Smoke test: starts the built server against DATABASE_URL and walks the main API.
// Usage: npm run build && DATABASE_URL=postgresql://… node scripts/smoke.mjs
// Other scripts import run() and pass a port and extra server settings as arguments.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

// A throwaway password for the test account, new on every run.
const TEST_PASSWORD = randomBytes(12).toString("base64url");
let BASE = "";
let server = null;
let exited = false;
let stopped = false;
const stop = () => { if (server && !exited && !stopped) { stopped = true; server.kill("SIGTERM"); } };
process.on("exit", stop);

function startServer(port, settings) {
  BASE = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ["dist/server.js"], {
    env: { ...process.env, PORT: String(port), SMTP_USER: "", SMTP_PASS: "", ...settings },
    stdio: ["ignore", "inherit", "inherit"],
  });
  server.on("exit", (code) => { exited = true; if (code) console.error(`server exited with ${code}`); });
}

let cookie = "";
async function call(method, path, body, { expect = 200, redirect = "follow" } = {}) {
  const res = await fetch(BASE + path, {
    method,
    redirect,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const set = res.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0];
  const text = await res.text();
  assert.equal(res.status, expect, `${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
  try { return { res, data: JSON.parse(text) }; } catch { return { res, data: text }; }
}

async function waitUp() {
  for (let i = 0; i < 60; i++) {
    if (exited) throw new Error("server exited before it was ready");
    try { if ((await fetch(BASE + "/healthz")).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("server did not start");
}

export async function run(extra, { port = 8099, settings = {} } = {}) {
  startServer(port, settings);
  await waitUp();
  const email = `smoke${Date.now()}@example.com`;
  await call("POST", "/api/auth/register", { email, name: "Smoke Test", password: TEST_PASSWORD });
  const me = (await call("GET", "/api/me")).data;
  assert.equal(me.email, email);
  const domains = (await call("GET", "/api/domains")).data;
  assert.ok(domains.some((d) => d.name === "Personal"), "new account gets a Personal domain");
  const domainId = (await call("POST", "/api/domains", { name: "Codeport", color: "#5b5cf0" })).data.id;
  const taskId = (await call("POST", "/api/tasks", { title: "Smoke task", domainId, dueDate: "2030-01-02", priority: 2 })).data.id;
  await call("POST", `/api/tasks/${taskId}/subtasks`, { title: "step one" });
  await call("PATCH", `/api/tasks/${taskId}`, { status: "doing" });
  const task = (await call("GET", "/api/tasks")).data.find((t) => t.id === taskId);
  assert.equal(task.status, "doing");
  assert.equal(task.subtasks.length, 1);
  await call("GET", "/api/tasks", undefined, { expect: 200 });
  // Not signed in → 401.
  const saved = cookie; cookie = "";
  await call("GET", "/api/tasks", undefined, { expect: 401 });
  cookie = saved;
  // The web app shell is served.
  const html = (await call("GET", "/")).data;
  assert.ok(String(html).includes("I'm busy"));
  // MCP endpoint asks for OAuth.
  await call("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, { expect: 401 });
  if (extra) await extra({ call, BASE, cookie: () => cookie, setCookie: (c) => { cookie = c; } });
  await call("DELETE", `/api/tasks/${taskId}`);
  console.log("smoke: ok");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  run().then(() => { stop(); process.exit(0); }, (e) => { console.error(e); stop(); process.exit(1); });
}
