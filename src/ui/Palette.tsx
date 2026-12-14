import { CornerDownLeft, Search } from "lucide-react";
import { AnimatePresence, m, useReducedMotion } from "motion/react";
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { WordRef } from "../atlas/types";
import { useAtlas } from "../atlas/context";
import { isChinese, matchSense, searchAtlas } from "../lib/search";
import { openWord } from "../lib/router";
import { EASE_FADE, SPRING_POPOVER } from "../lib/springs";
import { Illustration } from "./Illustration";

export function Palette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const atlas = useAtlas();
  const reduced = useReducedMotion();
  const [q, setQ] = useState("");
  const deferredQ = useDeferredValue(q);
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const results = useMemo(() => searchAtlas(atlas, deferredQ, 30), [atlas, deferredQ]);
  const term = deferredQ.trim();
  const gloss = (w: WordRef) => (isChinese(term) ? (matchSense(w, term)?.sense ?? w.zh) : w.zh);

  useEffect(() => {
    if (open) {
      setQ("");
      setSel(0);
      const raf = requestAnimationFrame(() => input.current?.focus());
      return () => cancelAnimationFrame(raf);
    }
  }, [open]);

  useEffect(() => setSel(0), [deferredQ]);

  const pick = (w: WordRef) => {
    onClose();
    openWord(w.id);
  };

  const content = (
    <AnimatePresence>
      {open && (
        <m.div
          className="palette-root"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={EASE_FADE}
          onMouseDown={(e) => e.target === e.currentTarget && onClose()}
        >
          <m.div
            className="palette lg-surface"
            role="dialog"
            aria-modal="true"
            aria-label="搜索单词"
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: -10, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, y: -8, scale: 0.985 }}
            transition={reduced ? EASE_FADE : SPRING_POPOVER}
          >
            <label className="palette-input">
              <Search size={20} />
              <input
                ref={input}
                value={q}
                placeholder="搜索英文或中文，例如 serendipity / 环境"
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") onClose();
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setSel((s) => (results.length ? Math.min(results.length - 1, s + 1) : 0));
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setSel((s) => Math.max(0, s - 1));
                  }
                  if (e.key === "Enter" && results[sel]) pick(results[sel]);
                }}
                aria-controls="palette-list"
                aria-activedescendant={results[sel] ? `pal-${results[sel].id}` : undefined}
                autoComplete="off"
                spellCheck={false}
              />
              <kbd>Esc</kbd>
            </label>
            <ul id="palette-list" className="palette-list" role="listbox">
              {results.map((w, i) => (
                <li
                  key={w.id}
                  id={`pal-${w.id}`}
                  role="option"
                  aria-selected={i === sel}
                  className={i === sel ? "is-sel" : ""}
                  onMouseEnter={() => setSel(i)}
                  onClick={() => pick(w)}
                >
                  <Illustration src={atlas.img(w, "thumb")} word={w.word} topic={w.topic} className="palette-thumb" />
                  <span className="palette-word" lang="en">
                    {w.word}
                  </span>
                  <span className="palette-zh">{gloss(w)}</span>
                  {i === sel && <CornerDownLeft size={15} className="palette-enter" />}
                </li>
              ))}
              {deferredQ && !results.length && <li className="palette-empty">没有找到「{deferredQ}」</li>}
              {!q && (
                <li className="palette-hint">
                  {atlas.count.toLocaleString()} 个词条 · 支持英文前缀与全部中文义项搜索 · <kbd>↑</kbd>
                  <kbd>↓</kbd> 选择 <kbd>↵</kbd> 打开
                </li>
              )}
            </ul>
          </m.div>
        </m.div>
      )}
    </AnimatePresence>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}
