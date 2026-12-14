import { useEffect } from "react";
import { applyGlassQuality } from "./springs";

const MOBILE_MQ = "(max-width: 819px)";

function isEditable(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || el.isContentEditable;
}

/**
 * Synchronizes iOS Safari / standalone PWA viewport height (`--app-h`),
 * soft-keyboard visibility (`html.is-kb-open`), and glass quality tier.
 *
 * Avoids layout jumps on iPhone when the address bar collapses, when the
 * virtual keyboard opens/closes in Practice or Atlas search, or when the
 * app returns from background / orientation change.
 */
export function useViewportSync() {
  useEffect(() => {
    const root = document.documentElement;
    applyGlassQuality();

    const mqMobile = matchMedia(MOBILE_MQ);
    const mqReduced = matchMedia("(prefers-reduced-motion: reduce)");
    let raf = 0;
    let baseHeight = window.innerHeight;
    let wasKbOpen = false;

    const update = () => {
      raf = 0;
      const mobile = mqMobile.matches;
      if (!mobile) {
        root.style.removeProperty("--app-h");
        root.classList.remove("is-kb-open");
        wasKbOpen = false;
        return;
      }

      const vv = window.visualViewport;
      const vh = vv ? Math.round(vv.height) : window.innerHeight;
      const innerH = window.innerHeight;
      if (innerH > baseHeight || !wasKbOpen) {
        baseHeight = Math.max(innerH, vh);
      }

      root.style.setProperty("--app-h", `${vh}px`);

      const heightDrop = Math.max(innerH, baseHeight) - vh;
      const kbOpen = heightDrop > 120 && isEditable(document.activeElement);
      root.classList.toggle("is-kb-open", kbOpen);

      if (kbOpen && isEditable(document.activeElement)) {
        const active = document.activeElement;
        // Keep the focused input visible inside its independent scroll container.
        requestAnimationFrame(() => {
          active.scrollIntoView({ block: "nearest", behavior: "smooth" });
        });
      } else if (wasKbOpen && !kbOpen) {
        // iOS Safari standalone sometimes leaves the visual viewport offset shifted after keyboard dismissal.
        window.scrollTo(0, 0);
      }
      wasKbOpen = kbOpen;
    };

    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };

    const onOrientation = () => {
      baseHeight = window.innerHeight;
      schedule();
      window.setTimeout(schedule, 180);
    };

    const onVis = () => {
      if (document.visibilityState === "visible") {
        baseHeight = window.innerHeight;
        schedule();
      }
    };

    const onFocusChange = () => {
      schedule();
      window.setTimeout(schedule, 120);
    };

    const onReducedChange = () => applyGlassQuality();

    update();

    const vv = window.visualViewport;
    vv?.addEventListener("resize", schedule);
    vv?.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    window.addEventListener("orientationchange", onOrientation);
    window.addEventListener("pageshow", onVis);
    document.addEventListener("visibilitychange", onVis);
    document.addEventListener("focusin", onFocusChange);
    document.addEventListener("focusout", onFocusChange);
    mqMobile.addEventListener("change", onOrientation);
    mqReduced.addEventListener("change", onReducedChange);

    return () => {
      cancelAnimationFrame(raf);
      vv?.removeEventListener("resize", schedule);
      vv?.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("orientationchange", onOrientation);
      window.removeEventListener("pageshow", onVis);
      document.removeEventListener("visibilitychange", onVis);
      document.removeEventListener("focusin", onFocusChange);
      document.removeEventListener("focusout", onFocusChange);
      mqMobile.removeEventListener("change", onOrientation);
      mqReduced.removeEventListener("change", onReducedChange);
      root.style.removeProperty("--app-h");
      root.classList.remove("is-kb-open");
    };
  }, []);
}
