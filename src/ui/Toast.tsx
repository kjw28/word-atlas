import { AnimatePresence, m, useReducedMotion } from "motion/react";
import { useSyncExternalStore } from "react";
import { EASE_FADE, SPRING_SNAP } from "../lib/springs";

interface T {
  id: number;
  text: string;
  tone: "info" | "ok" | "warn";
}
let items: T[] = [];
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

export function toast(text: string, tone: T["tone"] = "info") {
  const id = Date.now() + Math.random();
  items = [...items.slice(-2), { id, text, tone }];
  emit();
  window.setTimeout(() => {
    items = items.filter((x) => x.id !== id);
    emit();
  }, 3200);
}

export function Toasts() {
  const reduced = useReducedMotion();
  const list = useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => items,
  );
  return (
    <div className="toasts" role="status" aria-live="polite">
      <AnimatePresence initial={false}>
        {list.map((t) => (
          <m.div
            key={t.id}
            className={`toast toast-${t.tone}`}
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 14, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.96 }}
            transition={reduced ? EASE_FADE : SPRING_SNAP}
          >
            {t.text}
          </m.div>
        ))}
      </AnimatePresence>
    </div>
  );
}
