// Attachments: upload, list, download, links, access and the request guard, on top of the smoke test.
// Usage: npm run build && DATABASE_URL=... node scripts/test-files.mjs
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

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

  // Delete one; deleting the task removes the rest.
  await call("DELETE", `/api/attachments/${a.id}`);
  await call("GET", `/api/attachments/${a.id}`, undefined, { expect: 404 });
  assert.equal((await call("GET", "/api/tasks")).data.find((x) => x.id === task.id).attachments.length, 4);
  await call("DELETE", `/api/tasks/${task.id}`);
  await call("GET", `/api/attachments/${html.id}`, undefined, { expect: 404 });
  console.log("files: ok");
}, { port: 8097 });
process.exit(0);
