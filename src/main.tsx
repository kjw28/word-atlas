import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { applyGlassQuality } from "./lib/springs";
import "./styles/fonts.css";
import "./styles/app.css";
import "./styles/liquid-glass.css";

applyGlassQuality();

// Guard against stale chunk preload errors immediately after a new GitHub Pages deploy.
window.addEventListener("vite:preloadError", (event) => {
  event.preventDefault();
  const key = "word-atlas:preload-reload";
  try {
    const last = Number(sessionStorage.getItem(key) || "0");
    if (Date.now() - last > 15_000) {
      sessionStorage.setItem(key, String(Date.now()));
      window.location.reload();
    }
  } catch {
    window.location.reload();
  }
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    let lastCheck = Date.now();
    navigator.serviceWorker
      .register(`${import.meta.env.BASE_URL}sw.js`, { updateViaCache: "none" })
      .then((reg) => {
        const checkUpdate = () => {
          if (document.visibilityState !== "visible") return;
          if (Date.now() - lastCheck < 5 * 60_000) return;
          lastCheck = Date.now();
          reg.update().catch(() => null);
        };
        document.addEventListener("visibilitychange", checkUpdate);
      })
      .catch(() => null);
  });
}
