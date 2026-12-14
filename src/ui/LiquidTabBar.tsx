import type { LucideIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { go, type Route } from "../lib/router";
import { cue } from "../lib/sound";
import { store } from "../store/store";
import "../styles/liquid-glass.css";

export interface TabItem {
  page: Route["page"];
  label: string;
  icon: LucideIcon;
}

export function LiquidTabBar({ items, activePage }: { items: TabItem[]; activePage: Route["page"] }) {
  const navRef = useRef<HTMLElement>(null);
  const activeIdx = Math.max(
    0,
    items.findIndex((x) => x.page === activePage),
  );
  const [dragging, setDragging] = useState(false);
  const [dragPos, setDragPos] = useState<number | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number>(activeIdx);
  const dragStartRef = useRef<{ x: number; moved: boolean; pointerId: number } | null>(null);

  useEffect(() => {
    if (!dragging) setHoverIdx(activeIdx);
  }, [activeIdx, dragging]);

  const count = items.length;
  const currentPos = dragPos !== null ? dragPos : activeIdx;

  const clientXToPos = (clientX: number) => {
    const el = navRef.current;
    if (!el) return activeIdx;
    const rect = el.getBoundingClientRect();
    const innerPad = 6;
    const usable = Math.max(1, rect.width - innerPad * 2);
    const slotW = usable / count;
    const raw = (clientX - rect.left - innerPad) / slotW - 0.5;
    return Math.max(0, Math.min(count - 1, raw));
  };

  const navigateTo = (idx: number) => {
    const target = items[idx];
    if (!target) return;
    if (target.page !== activePage) {
      if (store.get().settings.sfx) void cue("tap");
      go({ page: target.page } as Route);
    }
  };

  const onPointerDown = (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    dragStartRef.current = { x: e.clientX, moved: false, pointerId: e.pointerId };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };

  const onPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const start = dragStartRef.current;
    if (!start || start.pointerId !== e.pointerId) return;
    if (!start.moved && Math.abs(e.clientX - start.x) > 6) {
      start.moved = true;
      setDragging(true);
    }
    if (start.moved) {
      const pos = clientXToPos(e.clientX);
      setDragPos(pos);
      const nearest = Math.max(0, Math.min(count - 1, Math.round(pos)));
      setHoverIdx(nearest);
    }
  };

  const finishDrag = (e: React.PointerEvent<HTMLElement>, commit: boolean) => {
    const start = dragStartRef.current;
    if (!start || start.pointerId !== e.pointerId) return;
    dragStartRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (start.moved) {
      const pos = clientXToPos(e.clientX);
      const nearest = Math.max(0, Math.min(count - 1, Math.round(pos)));
      setDragging(false);
      setDragPos(null);
      if (commit) navigateTo(nearest);
    }
  };

  return (
    <div className="liquid-tabbar-wrap">
      <nav
        ref={navRef}
        className={`liquid-tabbar ${dragging ? "is-dragging" : ""}`}
        aria-label="主导航"
        style={{ "--tab-count": count, "--tab-pos": currentPos } as React.CSSProperties}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(e) => finishDrag(e, true)}
        onPointerCancel={(e) => finishDrag(e, false)}
      >
        <span className="liquid-pill" aria-hidden="true">
          <span className="liquid-pill-specular" />
        </span>

        {items.map(({ page, label, icon: Icon }, i) => {
          const isOn = dragging ? hoverIdx === i : activePage === page;
          return (
            <a
              key={page}
              href={page === "today" ? "#/" : `#/${page}`}
              className={`liquid-tab ${isOn ? "is-on" : ""}`}
              aria-current={activePage === page ? "page" : undefined}
              draggable={false}
              onClick={(e) => {
                if (dragging) {
                  e.preventDefault();
                }
              }}
            >
              <Icon size={21} strokeWidth={isOn ? 2.2 : 1.75} />
              <span>{label}</span>
            </a>
          );
        })}
      </nav>
    </div>
  );
}
