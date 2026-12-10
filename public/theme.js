// Applies the saved theme before first paint, to avoid a flash.
(function () {
  var t = "system";
  try { t = localStorage.getItem("theme") || "system"; } catch (e) {}
  var dark = t === "dark" || (t === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
})();
