/**
 * Centralized Motion physics & Liquid Glass performance configuration.
 * Keep springs natural, restrained, and consistent across the entire app.
 */
import type { Transition } from "motion/react";

export const SPRING_PILL: Transition = {
  type: "spring",
  stiffness: 420,
  damping: 32,
  mass: 0.78,
};

export const SPRING_SNAP: Transition = {
  type: "spring",
  stiffness: 460,
  damping: 34,
  mass: 0.72,
};

export const SPRING_SHEET: Transition = {
  type: "spring",
  stiffness: 380,
  damping: 34,
  mass: 0.85,
};

export const SPRING_POPOVER: Transition = {
  type: "spring",
  stiffness: 480,
  damping: 34,
  mass: 0.65,
};

export const SPRING_ROUTE: Transition = {
  type: "spring",
  stiffness: 400,
  damping: 36,
  mass: 0.8,
};

export const EASE_FADE: Transition = {
  duration: 0.18,
  ease: [0.2, 0.8, 0.2, 1],
};

export const TAP_SCALE = 0.97;
export const TAP_SCALE_ICON = 0.92;

export type GlassQuality = "full" | "reduced";

const GLASS_QUALITY_KEY = "word-atlas:glass-quality";

export function detectGlassQuality(): GlassQuality {
  if (typeof window === "undefined") return "full";
  try {
    const saved = localStorage.getItem(GLASS_QUALITY_KEY);
    if (saved === "full" || saved === "reduced") return saved;
  } catch {
    /* ignore storage errors */
  }
  if (typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches) {
    return "reduced";
  }
  const nav = navigator as Navigator & { deviceMemory?: number };
  if ((nav.deviceMemory !== undefined && nav.deviceMemory <= 2) || (nav.hardwareConcurrency !== undefined && nav.hardwareConcurrency <= 2)) {
    return "reduced";
  }
  return "full";
}

export function applyGlassQuality(quality: GlassQuality = detectGlassQuality()): GlassQuality {
  if (typeof document !== "undefined") {
    if (quality === "reduced") {
      document.documentElement.setAttribute("data-glass-quality", "reduced");
    } else {
      document.documentElement.removeAttribute("data-glass-quality");
    }
  }
  return quality;
}
