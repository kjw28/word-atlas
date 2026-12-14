import type { LucideIcon } from "lucide-react";
import { m, useMotionValue, useReducedMotion, useSpring } from "motion/react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { go, type Route } from "../lib/router";
import { cue } from "../lib/sound";
import { SPRING_PILL, SPRING_SNAP } from "../lib/springs";
import { store } from "../store/store";
import "../styles/liquid-glass.css";

export interface TabItem {
  page: Route["page"];
  label: string;
  icon: LucideIcon;
}

const INNER_PAD = 6;
const DRAG_SLOP = 6;

export function LiquidTabBar({ items, activePage }: { items: TabItem[]; activePage: Route["page"] }) {
  const navRef = useRef<HTMLElement>(null);
  const reduced = useReducedMotion();
  const count = items.length;
  const activeIdx = Math.max(
    0,
    items.findIndex((x) => x.page === activePage),
  );

  const [slotW, setSlotW] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [hoverIdx, setHoverIdx] = useState(activeIdx);

  const slotWRef = useRef(0);
  const draggingRef = useRef(false);
  const suppressClickRef = useRef(false);
  const hoverIdxRef = useRef(activeIdx);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    lastX: number;
    lastT: number;
    moved: boolean;
    rectLeft: number;
    rectWidth: number;
  } | null>(null);

  // High-frequency MotionValues: zero React re-renders during pointermove.
  const rawX = useMotionValue(0);
  const pillX = useSpring(rawX, SPRING_PILL);

  const rawScaleX = useMotionValue(1);
  const rawScaleY = useMotionValue(1);
  const pillScaleX = useSpring(rawScaleX, SPRING_SNAP);
  const pillScaleY = useSpring(rawScaleY, SPRING_SNAP);

  const sheenX = useMotionValue(0);
  const rawSheenOpacity = useMotionValue(0);
  const sheenOpacity = useSpring(rawSheenOpacity, { stiffness: 320, damping: 28, mass: 0.6 });

  const hasMounted = useRef(false);

  // Measure slot width cleanly via ResizeObserver (handles orientation & screen changes).
  useLayoutEffect(() => {
    const el = navRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.getBoundingClientRect().width;
      const nextSlot = Math.max(0, (w - INNER_PAD * 2) / count);
      if (Math.abs(nextSlot - slotWRef.current) > 0.25) {
        slotWRef.current = nextSlot;
        setSlotW(nextSlot);
        const target = activeIdx * nextSlot;
        if (!hasMounted.current || reduced) {
          rawX.jump(target);
          pillX.jump(target);
          hasMounted.current = true;
        } else if (!draggingRef.current) {
          rawX.set(target);
        }
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [count, activeIdx, pillX, rawX, reduced]);

  // Move droplet whenever activePage changes (supports rapid clicks seamlessly from current velocity).
  useEffect(() => {
    if (draggingRef.current) return;
    hoverIdxRef.current = activeIdx;
    setHoverIdx(activeIdx);
    const target = activeIdx * slotWRef.current;
    if (reduced) {
      rawX.jump(target);
      pillX.jump(target);
    } else {
      rawX.set(target);
    }
  }, [activeIdx, pillX, rawX, reduced]);

  const navigateTo = useCallback(
    (idx: number) => {
      const target = items[idx];
      if (!target) return;
      if (target.page !== activePage) {
        if (store.get().settings.sfx) void cue("tap");
        go({ page: target.page } as Route);
      }
    },
    [items, activePage],
  );

  const clientXToClampedPx = (clientX: number, rectLeft: number, rectWidth: number) => {
    const usable = Math.max(1, rectWidth - INNER_PAD * 2);
    const sw = usable / count;
    const maxPx = sw * (count - 1);
    const raw = clientX - rectLeft - INNER_PAD - sw * 0.5;
    return {
      px: Math.max(0, Math.min(maxPx, raw)),
      relX: Math.max(0, Math.min(rectWidth, clientX - rectLeft)),
      sw,
    };
  };

  const resetInteraction = (commit: boolean, clientX?: number) => {
    const st = dragRef.current;
    if (!st) return;
    dragRef.current = null;
    draggingRef.current = false;

    rawScaleX.set(1);
    rawScaleY.set(1);
    rawSheenOpacity.set(0);

    if (st.moved) {
      setDragging(false);
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 60);

      const finalClientX = clientX ?? st.lastX;
      const { px, sw } = clientXToClampedPx(finalClientX, st.rectLeft, st.rectWidth);
      const nearest = Math.max(0, Math.min(count - 1, Math.round(px / Math.max(1, sw))));
      const targetIdx = commit ? nearest : activeIdx;
      hoverIdxRef.current = targetIdx;
      setHoverIdx(targetIdx);

      const snapPx = targetIdx * slotWRef.current;
      if (reduced) {
        rawX.jump(snapPx);
        pillX.jump(snapPx);
      } else {
        rawX.set(snapPx);
      }
      if (commit) navigateTo(nearest);
    }
  };

  const onPointerDown = (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const el = navRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      lastX: e.clientX,
      lastT: performance.now(),
      moved: false,
      rectLeft: rect.left,
      rectWidth: rect.width,
    };

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }

    if (!reduced) {
      sheenX.set(Math.max(0, Math.min(rect.width, e.clientX - rect.left)));
      rawSheenOpacity.set(1);
      rawScaleX.set(1.045);
      rawScaleY.set(1.035);
    }
  };

  const onPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const st = dragRef.current;
    if (!st || st.pointerId !== e.pointerId) return;

    const now = performance.now();
    const dx = e.clientX - st.lastX;
    const dt = Math.max(1, now - st.lastT);
    st.lastX = e.clientX;
    st.lastT = now;

    if (!st.moved && Math.abs(e.clientX - st.startX) > DRAG_SLOP) {
      st.moved = true;
      draggingRef.current = true;
      setDragging(true);
    }

    const { px, relX, sw } = clientXToClampedPx(e.clientX, st.rectLeft, st.rectWidth);
    if (!reduced) {
      sheenX.set(relX);
    }

    if (st.moved) {
      rawX.set(px);
      if (!reduced) {
        const speed = Math.min(1.8, Math.abs(dx) / dt);
        rawScaleX.set(1.06 + speed * 0.055);
        rawScaleY.set(Math.max(0.94, 1.02 - speed * 0.045));
      }
      const nearest = Math.max(0, Math.min(count - 1, Math.round(px / Math.max(1, sw))));
      if (nearest !== hoverIdxRef.current) {
        hoverIdxRef.current = nearest;
        setHoverIdx(nearest);
      }
    }
  };

  const onPointerUp = (e: React.PointerEvent<HTMLElement>) => {
    const st = dragRef.current;
    if (!st || st.pointerId !== e.pointerId) return;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      /* ignore */
    }
    resetInteraction(true, e.clientX);
  };

  const onPointerCancel = (e: React.PointerEvent<HTMLElement>) => {
    const st = dragRef.current;
    if (!st || st.pointerId !== e.pointerId) return;
    resetInteraction(false);
  };

  const onLostPointerCapture = () => {
    if (dragRef.current) resetInteraction(false);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    const dir = e.key === "ArrowRight" ? 1 : -1;
    const next = (activeIdx + dir + count) % count;
    e.preventDefault();
    navigateTo(next);
    const links = navRef.current?.querySelectorAll<HTMLAnchorElement>(".liquid-tab");
    links?.[next]?.focus();
  };

  return (
    <div className="liquid-tabbar-wrap">
      <nav
        ref={navRef}
        className={`liquid-tabbar ${dragging ? "is-dragging" : ""}`}
        aria-label="主导航"
        style={{ "--tab-count": count } as React.CSSProperties}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onLostPointerCapture={onLostPointerCapture}
        onKeyDown={onKeyDown}
      >
        {/* Pointer-following dynamic specular highlight layer (GPU transform only) */}
        <span className="liquid-sheen-clip" aria-hidden="true">
          <m.span
            className="liquid-bar-sheen"
            style={{
              x: sheenX,
              opacity: sheenOpacity,
            }}
          />
        </span>

        {/* Specular liquid glass droplet indicator */}
        <m.span
          className="liquid-pill"
          aria-hidden="true"
          style={{
            width: slotW > 0 ? slotW : `calc((100% - ${INNER_PAD * 2}px) / ${count})`,
            x: pillX,
            scaleX: reduced ? 1 : pillScaleX,
            scaleY: reduced ? 1 : pillScaleY,
          }}
        >
          <span className="liquid-pill-specular" />
          <span className="liquid-pill-rim" />
        </m.span>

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
                if (suppressClickRef.current || draggingRef.current) {
                  e.preventDefault();
                  return;
                }
                e.preventDefault();
                navigateTo(i);
              }}
            >
              <span className="liquid-tab-icon">
                <Icon size={21} strokeWidth={isOn ? 2.25 : 1.75} />
              </span>
              <span className="liquid-tab-label">{label}</span>
            </a>
          );
        })}
      </nav>
    </div>
  );
}
