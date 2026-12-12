// Attachments: upload, list, download, links, access and the request guard, on top of the smoke test.
// Usage: npm run build && DATABASE_URL=... node scripts/test-files.mjs
import assert from "node:assert/strict";
import http from "node:http";
import { randomBytes } from "node:crypto";

// A stand-in for Google sign-in and the Drive API.
const gcalls = [];
const google = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    gcalls.push({ method: req.method, path: req.url.split("?")[0], body });
    const j = (code, o) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    const p = req.url.split("?")[0];
    const idToken = `x.${Buffer.from(JSON.stringify({ email: "vlad@gmail.com" })).toString("base64url")}.y`;
    if (p === "/token") {
      const f = new URLSearchParams(body);
      if (f.get("grant_type") === "authorization_code" && f.get("code") === "nodrive") return j(200, { access_token: "GA", expires_in: 3600, scope: "openid email", id_token: idToken });
      return j(200, { access_token: "GA", refresh_token: "GR", expires_in: 3600, scope: "openid email https://www.googleapis.com/auth/drive.file", id_token: idToken });
    }
    if (p === "/revoke") return j(200, {});
    if (p === "/drive/v3/files/1AbCdEfGhIjKlMnOp") return j(200, { id: "1AbCdEfGhIjKlMnOp", name: "Pitch deck", mimeType: "application/vnd.google-apps.presentation", webViewLink: "https://docs.google.com/presentation/d/1AbCdEfGhIjKlMnOp/edit" });
    if (p === "/drive/v3/files/1FolderFolderXYZ") return j(200, { id: "1FolderFolderXYZ", name: "Investors", mimeType: "application/vnd.google-apps.folder", webViewLink: "https://drive.google.com/drive/folders/1FolderFolderXYZ" });
    j(404, { error: { status: "NOT_FOUND" } });
  });
});
await new Promise((r) => google.listen(5597, "127.0.0.1", r));
const G = "http://127.0.0.1:5597";
const settings = {
  GOOGLE_CLIENT_ID: "cid.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "test-only", GOOGLE_API_KEY: "test-key", GOOGLE_APP_ID: "123456",
  TOKEN_KEY: randomBytes(32).toString("base64"), GOOGLE_AUTH_URL: `${G}/auth`, GOOGLE_TOKEN_URL: `${G}/token`, GOOGLE_REVOKE_URL: `${G}/revoke`, GOOGLE_API_BASE: G,
};

const { run } = await import("./smoke.mjs");

await run(async ({ call, BASE, cookie, setCookie }) => {
  const domainId = (await call("GET", "/api/domains")).data[0].id;
  const task = (await call("POST", "/api/tasks", { title: "Contract", domainId })).data;

  const upload = (name, type, body, headers = {}) =>
    fetch(`${BASE}/api/tasks/${task.id}/attachments`, {
      method: "POST",
      headers: { Cookie: cookie(), "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(name), "X-File-Type": type, ...headers },
      body,
    });

  // Upload: name with a path and Cyrillic is cleaned, type kept, size recorded.
  const pdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), randomBytes(2000)]);
  let res = await upload("C:\\docs\\Договор №1.pdf", "application/pdf", pdf);
  assert.equal(res.status, 200, await res.clone().text());
  let t = (await res.json()).task;
  assert.equal(t.attachments.length, 1);
  const a = t.attachments[0];
  assert.deepEqual([a.kind, a.name, a.mime, a.size], ["upload", "Договор №1.pdf", "application/pdf", pdf.length]);
  assert.equal(a.url, `/api/attachments/${a.id}`);

  // Download: same bytes; PDF opens in place, never as a page of the site.
  res = await fetch(BASE + a.url, { headers: { Cookie: cookie() } });
  assert.equal(res.status, 200);
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(pdf));
  assert.match(res.headers.get("content-disposition"), /^inline; filename\*=UTF-8''/);
  assert.match(res.headers.get("content-security-policy"), /sandbox/);
  // HTML is always a download, and an unknown type becomes a generic one.
  res = await upload("page.html", "text/html", Buffer.from("<script>alert(1)</script>"));
  const html = (await res.json()).task.attachments.find((x) => x.name === "page.html");
  res = await fetch(BASE + html.url, { headers: { Cookie: cookie() } });
  assert.match(res.headers.get("content-disposition"), /^attachment;/);
  res = await upload("x.bin", "not a type", Buffer.from("x"));
  assert.equal((await res.json()).task.attachments.find((x) => x.name === "x.bin").mime, "application/octet-stream");

  // Empty files and uploads without the file-name header are refused.
  assert.equal((await upload("empty.txt", "text/plain", Buffer.alloc(0))).status, 400);
  res = await fetch(`${BASE}/api/tasks/${task.id}/attachments`, { method: "POST", headers: { Cookie: cookie(), "Content-Type": "text/plain" }, body: "hi" });
  assert.equal(res.status, 415, "no X-File-Name: blocked by the request guard");

  // Links: cloud services are recognised; only https.
  t = (await call("POST", `/api/tasks/${task.id}/links`, { url: "https://drive.google.com/file/d/abc123/view" })).data.task;
  assert.deepEqual([t.attachments.at(-1).kind, t.attachments.at(-1).name], ["gdrive", "Google Drive file"]);
  t = (await call("POST", `/api/tasks/${task.id}/links`, { url: "https://contoso.sharepoint.com/:w:/r/sites/x/Doc.docx", name: "Spec" })).data.task;
  assert.deepEqual([t.attachments.at(-1).kind, t.attachments.at(-1).name], ["onedrive", "Spec"]);
  await call("POST", `/api/tasks/${task.id}/links`, { url: "http://example.com/a" }, { expect: 400 });
  await call("POST", `/api/tasks/${task.id}/links`, { url: "javascript:alert(1)" }, { expect: 400 });
  const link = t.attachments.at(-1);
  await call("GET", `/api/attachments/${link.id}`, undefined, { expect: 404 }); // links open at their own address

  // Someone else can't see, download or delete them.
  const mine = cookie();
  setCookie("");
  await call("POST", "/api/auth/register", { email: `other-${Date.now()}@example.com`, name: "Other", password: "pw-" + randomBytes(8).toString("hex") });
  await call("GET", `/api/attachments/${a.id}`, undefined, { expect: 404 });
  await call("DELETE", `/api/attachments/${a.id}`, undefined, { expect: 404 });
  res = await upload("sneaky.txt", "text/plain", Buffer.from("x"));
  assert.equal(res.status, 404);
  await call("POST", `/api/tasks/${task.id}/links`, { url: "https://example.com" }, { expect: 404 });
  setCookie(mine);

  // Google Drive: off until connected; the sign-in asks only for picked files and comes back to the page.
  assert.equal((await call("GET", "/api/config")).data.google, true);
  assert.equal((await call("GET", "/api/google")).data.connected, false);
  await call("GET", "/api/google/picker", undefined, { expect: 409 });
  const gstart = async (back) => new URL((await call("GET", `/auth/google/start?back=${encodeURIComponent(back)}`, undefined, { expect: 302, redirect: "manual" })).res.headers.get("location"));
  let gu = await gstart("#/d/" + domainId);
  assert.equal(gu.searchParams.get("scope"), "openid email https://www.googleapis.com/auth/drive.file");
  assert.equal(gu.searchParams.get("access_type"), "offline");
  assert.equal(gu.searchParams.get("code_challenge_method"), "S256");
  // Unticking the Drive box on Google's screen: not connected.
  let back = (await call("GET", `/auth/google/callback?code=nodrive&state=${gu.searchParams.get("state")}`, undefined, { expect: 302, redirect: "manual" })).res.headers.get("location");
  assert.equal(back, "/?google=error");
  await call("GET", "/auth/google/callback?code=c&state=forged", undefined, { expect: 302, redirect: "manual" });
  gu = await gstart("https://evil.example");
  back = (await call("GET", `/auth/google/callback?code=c&state=${gu.searchParams.get("state")}`, undefined, { expect: 302, redirect: "manual" })).res.headers.get("location");
  assert.equal(back, "/?google=connected", "a foreign return address is dropped");
  gu = await gstart("#/d/" + domainId);
  back = (await call("GET", `/auth/google/callback?code=c&state=${gu.searchParams.get("state")}`, undefined, { expect: 302, redirect: "manual" })).res.headers.get("location");
  assert.equal(back, `/?google=connected#/d/${domainId}`);
  assert.deepEqual((await call("GET", "/api/google")).data, { ...(await call("GET", "/api/google")).data, connected: true, email: "vlad@gmail.com" });
  assert.deepEqual((await call("GET", "/api/google/picker")).data, { token: "GA", apiKey: "test-key", appId: "123456" });
  // Attaching a picked file: its name and link come from Google.
  t = (await call("POST", `/api/tasks/${task.id}/gdrive`, { fileId: "1AbCdEfGhIjKlMnOp" })).data.task;
  assert.deepEqual([t.attachments.at(-1).kind, t.attachments.at(-1).name, t.attachments.at(-1).url], ["gdrive", "Pitch deck", "https://docs.google.com/presentation/d/1AbCdEfGhIjKlMnOp/edit"]);
  t = (await call("POST", `/api/tasks/${task.id}/gdrive`, { fileId: "1FolderFolderXYZ" })).data.task;
  assert.equal(t.attachments.at(-1).mime, "folder");
  await call("POST", `/api/tasks/${task.id}/gdrive`, { fileId: "1MissingMissing00" }, { expect: 404 });
  await call("POST", `/api/tasks/${task.id}/gdrive`, { fileId: "../../x" }, { expect: 400 });
  assert.ok(!gcalls.some((c) => c.path.includes("..")));
  // Disconnect revokes the token at Google.
  await call("DELETE", "/api/google");
  assert.equal((await call("GET", "/api/google")).data.connected, false);
  assert.ok(gcalls.some((c) => c.path === "/revoke" && c.body.includes("token=GR")));
  await call("DELETE", `/api/attachments/${t.attachments.at(-1).id}`);
  await call("DELETE", `/api/attachments/${t.attachments.at(-2).id}`);

  // Delete one; deleting the task removes the rest.
  await call("DELETE", `/api/attachments/${a.id}`);
  await call("GET", `/api/attachments/${a.id}`, undefined, { expect: 404 });
  assert.equal((await call("GET", "/api/tasks")).data.find((x) => x.id === task.id).attachments.length, 4);
  await call("DELETE", `/api/tasks/${task.id}`);
  await call("GET", `/api/attachments/${html.id}`, undefined, { expect: 404 });
  console.log("files: ok");
}, { port: 8097, settings });
google.close();
process.exit(0);
