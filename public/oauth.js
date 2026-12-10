// Consent page for connecting an app (Claude) to I'm busy.
const params = JSON.parse(document.getElementById("params")?.textContent || "null");
document.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-decision]");
  if (!btn || !params) return;
  document.querySelectorAll("[data-decision]").forEach((b) => (b.disabled = true));
  try {
    const res = await fetch("/oauth/authorize/decision", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ params, allow: btn.dataset.decision === "allow" }),
    });
    const data = await res.json();
    if (!res.ok || !data.redirect) throw new Error(data.error || "Something went wrong");
    if (btn.dataset.decision === "allow") btn.textContent = "Connecting…";
    location.href = data.redirect;
  } catch (err) {
    document.getElementById("err").textContent = err.message;
    document.querySelectorAll("[data-decision]").forEach((b) => (b.disabled = false));
  }
});
