// Pre-paint theme and root background initialization to prevent white flash on iOS PWA launch.
// Loaded as a same-origin external script so CSP can enforce strict `script-src 'self'` without 'unsafe-inline'.
(function () {
  var t = "dark";
  try {
    var s = JSON.parse(localStorage.getItem("word-atlas:settings") || "{}");
    if (s && typeof s.theme === "string") t = s.theme;
  } catch (e) {}
  if (t !== "system") document.documentElement.setAttribute("data-theme", t);
  var dark =
    t === "dark" ||
    (t === "system" &&
      window.matchMedia &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);
  var bg = dark ? "#0D1120" : "#F6F1E7";
  document.documentElement.style.backgroundColor = bg;
  var m = document.querySelector('meta[name="theme-color"]');
  if (m) m.setAttribute("content", bg);
})();
