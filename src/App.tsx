import { BookOpen, ChevronLeft, ChevronRight, Compass, Github, Keyboard, Moon, Search, Sun, User } from "lucide-react";
import { AnimatePresence, domAnimation, LazyMotion, m, MotionConfig, useReducedMotion } from "motion/react";
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AtlasContext, useAtlas, useEntry } from "./atlas/context";
import { buildCustomAtlas, isCustomDatasetId, loadCustomDecks, saveCustomDecks, type CustomDeckRecord } from "./atlas/custom";
import { loadOpenAtlas, loadPrivateAtlas } from "./atlas/data";
import type { Atlas } from "./atlas/types";
import { REPO_URL } from "./config";
import { closeWord, currentLocation, go, isPrimaryTab, openWord, useLocation, type PrimaryTab, type Route } from "./lib/router";
import { EASE_FADE, SPRING_ROUTE, TAP_SCALE_ICON } from "./lib/springs";
import { useViewportSync } from "./lib/viewport";
import { AtlasPage } from "./pages/Atlas";
import { Me } from "./pages/Me";
import { Practice } from "./pages/Practice";
import { Today } from "./pages/Today";
import { cue } from "./lib/sound";
import { store, useStore } from "./store/store";
import { getEffectiveToken, isApplyingRemoteSync, isSyncUnlocked, loadSyncConfig, recordDeckDeletion, subscribeSyncConfig, syncWithGist } from "./store/sync";
import { LiquidTabBar } from "./ui/LiquidTabBar";
import { EntryView } from "./ui/EntryView";
import { AmbienceController, AmbiencePicker } from "./ui/Ambience";
import { Logo } from "./ui/Logo";
import { Palette } from "./ui/Palette";
import { Sheet } from "./ui/Sheet";
import { shouldShowSplash } from "./ui/splashState";
import { Toasts } from "./ui/Toast";

const About = lazy(() => import("./pages/About").then((m) => ({ default: m.About })));
const Learn = lazy(() => import("./pages/Learn").then((m) => ({ default: m.Learn })));
const Onboarding = lazy(() => import("./pages/Onboarding").then((m) => ({ default: m.Onboarding })));
const Splash = lazy(() => import("./ui/Splash").then((m) => ({ default: m.Splash })));

const MemoToday = memo(Today);
const MemoAtlas = memo(AtlasPage);
const MemoPractice = memo(Practice);
const MemoMe = memo(Me);

const NAV: { page: PrimaryTab; label: string; icon: typeof Compass }[] = [
  { page: "today", label: "今日", icon: Compass },
  { page: "atlas", label: "图鉴", icon: BookOpen },
  { page: "practice", label: "练习", icon: Keyboard },
  { page: "me", label: "我的", icon: User },
];

function useTheme() {
  const theme = useStore((s) => s.settings.theme);
  useEffect(() => {
    const root = document.documentElement;
    if (theme === "system") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", theme);
    const applyMeta = () => {
      const dark = theme === "dark" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
      const bg = dark ? "#0D1120" : "#F6F1E7";
      root.style.backgroundColor = bg;
      document.querySelector('meta[name="theme-color"]')?.setAttribute("content", bg);
    };
    applyMeta();
    if (theme === "system") {
      const mq = matchMedia("(prefers-color-scheme: dark)");
      mq.addEventListener("change", applyMeta);
      return () => mq.removeEventListener("change", applyMeta);
    }
  }, [theme]);
  return theme;
}

export default function App() {
  const [atlas, setAtlas] = useState<Atlas | null>(null);
  const [open, setOpen] = useState<Atlas | null>(null);
  const [priv, setPriv] = useState<Atlas | null>(null);
  const [customDecks, setCustomDecks] = useState<CustomDeckRecord[]>([]);
  const [decksLoaded, setDecksLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dataset = useStore((s) => s.settings.dataset);
  useTheme();
  useViewportSync();

  useEffect(() => {
    loadCustomDecks().then(
      (list) => {
        setCustomDecks(list);
        setDecksLoaded(true);
      },
      () => setDecksLoaded(true),
    );
    loadOpenAtlas().then(
      (a) => {
        setOpen(a);
        if (import.meta.env.DEV) loadPrivateAtlas(a).then(setPriv, () => null);
      },
      (e: Error) => setError(e.message),
    );
  }, []);

  const handleAddDeck = useCallback(async (deck: CustomDeckRecord) => {
    setCustomDecks((prev) => {
      const next = [deck, ...prev.filter((d) => d.id !== deck.id)];
      void saveCustomDecks(next);
      return next;
    });
  }, []);

  const handleDeleteDeck = useCallback(async (id: string) => {
    recordDeckDeletion(id);
    setCustomDecks((prev) => {
      const next = prev.filter((d) => d.id !== id);
      void saveCustomDecks(next);
      return next;
    });
    if (store.get().settings.dataset === id) {
      store.settings({ dataset: "open" });
    }
  }, []);

  const handleDecksSynced = useCallback((nextDecks: CustomDeckRecord[]) => {
    setCustomDecks(nextDecks);
  }, []);

  useEffect(() => {
    if (!open || !decksLoaded) return;
    let inflight = false;
    let pending = false;
    let debounceTimer: number | undefined;
    const canAutoSync = () => {
      const cfg = loadSyncConfig();
      if (cfg.securityMode === "strict" || !cfg.autoSync || !cfg.gistId) return null;
      if (!getEffectiveToken(cfg) || !isSyncUnlocked(cfg)) return null;
      return cfg;
    };
    const cancelPending = () => {
      pending = false;
      window.clearTimeout(debounceTimer);
      debounceTimer = undefined;
    };
    const runSync = () => {
      const cfg = canAutoSync();
      if (!cfg) {
        cancelPending();
        return;
      }
      if (inflight) {
        pending = true;
        return;
      }
      inflight = true;
      pending = false;
      void syncWithGist(cfg, handleDecksSynced)
        .catch(() => {})
        .finally(() => {
          inflight = false;
          if (pending && canAutoSync()) {
            pending = false;
            debounceTimer = window.setTimeout(runSync, 2000);
          } else {
            pending = false;
          }
        });
    };
    const scheduleSync = () => {
      if (isApplyingRemoteSync()) return;
      if (!canAutoSync()) {
        cancelPending();
        return;
      }
      window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(runSync, 4000);
    };
    runSync();
    const unsub = store.subscribe(scheduleSync);
    const unsubSync = subscribeSyncConfig(() => {
      if (!canAutoSync()) cancelPending();
    });
    const onVis = () => {
      if (document.visibilityState === "visible") runSync();
      else if (document.visibilityState === "hidden") {
        window.clearTimeout(debounceTimer);
        runSync();
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      unsub();
      unsubSync();
      cancelPending();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [open, decksLoaded, handleDecksSynced]);

  useEffect(() => {
    if (!open || !decksLoaded) return;
    let next: Atlas = open;
    if (dataset === "private" && priv) {
      next = priv;
    } else if (isCustomDatasetId(dataset)) {
      const found = customDecks.find((d) => d.id === dataset);
      if (found) {
        next = buildCustomAtlas(found, open).atlas;
      } else {
        store.settings({ dataset: "open" });
      }
    }
    if (!atlas || next.id !== atlas.id || next.count !== atlas.count) {
      store.useDataset(next.id);
      setAtlas(next);
    }
  }, [dataset, open, priv, customDecks, decksLoaded, atlas]);

  if (error)
    return (
      <div className="boot">
        <Logo />
        <p>{error}</p>
        <button className="btn btn-primary" onClick={() => location.reload()}>
          重新加载
        </button>
      </div>
    );
  if (!atlas)
    return (
      <div className="boot" aria-busy="true">
        <Logo />
        <span className="spinner" />
      </div>
    );
  return (
    <LazyMotion features={domAnimation} strict>
      <MotionConfig reducedMotion="user">
        <AtlasContext.Provider value={atlas}>
          <Shell
            privateAvailable={!!priv}
            openAtlas={open}
            customDecks={customDecks}
            onAddDeck={handleAddDeck}
            onDeleteDeck={handleDeleteDeck}
            onDecksSynced={handleDecksSynced}
          />
        </AtlasContext.Provider>
      </MotionConfig>
    </LazyMotion>
  );
}

function Shell({
  privateAvailable,
  openAtlas,
  customDecks,
  onAddDeck,
  onDeleteDeck,
  onDecksSynced,
}: {
  privateAvailable: boolean;
  openAtlas: Atlas | null;
  customDecks: CustomDeckRecord[];
  onAddDeck: (deck: CustomDeckRecord) => Promise<void>;
  onDeleteDeck: (id: string) => Promise<void>;
  onDecksSynced: (decks: CustomDeckRecord[]) => void;
}) {
  const { route, word } = useLocation();
  const onboarded = useStore((s) => s.settings.onboarded);
  const theme = useStore((s) => s.settings.theme);
  const reduced = useReducedMotion();
  const [palette, setPalette] = useState(false);
  const [splash, setSplash] = useState(shouldShowSplash);
  const focus = route.page === "learn";
  const isSecondary = route.page === "learn" || route.page === "about";

  // Mount only the initial primary tab on cold start; mount other tabs lazily on first visit.
  const [visited, setVisited] = useState<Partial<Record<PrimaryTab, boolean>>>(() => ({
    [isPrimaryTab(route.page) ? route.page : "today"]: true,
  }));

  const lastAtlasRoute = useRef<Extract<Route, { page: "atlas" }>>({ page: "atlas" });
  if (route.page === "atlas") lastAtlasRoute.current = route;

  const paneRefs = useRef<Partial<Record<PrimaryTab, HTMLDivElement | null>>>({});
  const paneScrollRef = useRef<Partial<Record<PrimaryTab, number>>>({});
  const winScrollRef = useRef<Record<string, number>>({});
  const prevPage = useRef<Route["page"]>(route.page);

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      const typing = t.tagName === "INPUT" || t.tagName === "TEXTAREA";
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => !p);
      } else if (e.key === "/" && !typing && !focus) {
        e.preventDefault();
        setPalette(true);
      }
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [focus]);

  useEffect(() => {
    if (isPrimaryTab(route.page)) {
      const page = route.page;
      setVisited((v) => (v[page] ? v : { ...v, [page]: true }));
    }
  }, [route.page]);

  // Synchronously preserve & restore independent scroll positions for both
  // mobile (.tab-pane.scrollTop) and desktop (window.scrollY).
  useLayoutEffect(() => {
    const prev = prevPage.current;
    if (prev !== route.page) {
      const isMobile = typeof matchMedia !== "undefined" && matchMedia("(max-width: 819px)").matches;
      if (isMobile) {
        if (isPrimaryTab(route.page)) {
          const el = paneRefs.current[route.page];
          const saved = paneScrollRef.current[route.page] ?? 0;
          if (el) el.scrollTop = saved;
        }
      } else {
        winScrollRef.current[prev] = window.scrollY;
        if (!word) {
          const targetY = route.page === "learn" || route.page === "about" ? 0 : (winScrollRef.current[route.page] ?? 0);
          window.scrollTo({ top: targetY, behavior: "instant" as ScrollBehavior });
        }
      }
      prevPage.current = route.page;
    }
  }, [route.page, word]);

  const onPaneScroll = useCallback((page: PrimaryTab) => {
    const el = paneRefs.current[page];
    if (el) paneScrollRef.current[page] = el.scrollTop;
  }, []);

  const dark = theme === "dark" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);

  return (
    <div className={`app ${focus ? "is-focus" : ""} ${isSecondary ? "is-secondary" : ""}`}>
      {!focus && (
        <header className="topbar">
          <a
            className="topbar-logo"
            href="#/"
            aria-label="词光 Word Atlas 首页"
            onClick={(e) => {
              e.preventDefault();
              go({ page: "today" });
            }}
          >
            <Logo />
          </a>
          <nav className="topnav" aria-label="主导航">
            {NAV.map(({ page, label }) => (
              <a
                key={page}
                href={page === "today" ? "#/" : `#/${page}`}
                className={route.page === page ? "is-on" : ""}
                aria-current={route.page === page ? "page" : undefined}
                onClick={(e) => {
                  e.preventDefault();
                  go({ page } as Route);
                }}
              >
                {label}
              </a>
            ))}
          </nav>
          <div className="topbar-tools">
            <m.button
              type="button"
              className="search-pill"
              onClick={() => setPalette(true)}
              aria-label="搜索单词"
              whileTap={reduced ? undefined : { scale: TAP_SCALE_ICON }}
            >
              <Search size={17} />
              <span>搜索单词</span>
              <kbd>⌘K</kbd>
            </m.button>
            <AmbiencePicker />
            <m.button
              type="button"
              className="icon-btn"
              onClick={() => store.settings({ theme: dark ? "light" : "dark" })}
              aria-label={dark ? "切换到浅色" : "切换到深色"}
              whileTap={reduced ? undefined : { scale: TAP_SCALE_ICON }}
            >
              {dark ? <Sun size={19} /> : <Moon size={19} />}
            </m.button>
            <a className="icon-btn hide-sm" href="#/about" aria-label="关于与开源" title="关于与开源">
              <Github size={19} />
            </a>
          </div>
        </header>
      )}

      <main className="main" id="main">
        {visited.today && (
          <div
            ref={(el) => {
              paneRefs.current.today = el;
            }}
            onScroll={() => onPaneScroll("today")}
            className={`tab-pane ${route.page === "today" ? "is-active" : "is-hidden"}`}
            aria-hidden={route.page !== "today"}
            data-tab="today"
          >
            <MemoToday paused={splash || route.page !== "today"} />
          </div>
        )}
        {visited.atlas && (
          <div
            ref={(el) => {
              paneRefs.current.atlas = el;
            }}
            onScroll={() => onPaneScroll("atlas")}
            className={`tab-pane ${route.page === "atlas" ? "is-active" : "is-hidden"}`}
            aria-hidden={route.page !== "atlas"}
            data-tab="atlas"
          >
            <MemoAtlas route={route.page === "atlas" ? route : lastAtlasRoute.current} active={route.page === "atlas" && !splash} />
          </div>
        )}
        {visited.practice && (
          <div
            ref={(el) => {
              paneRefs.current.practice = el;
            }}
            onScroll={() => onPaneScroll("practice")}
            className={`tab-pane ${route.page === "practice" ? "is-active" : "is-hidden"}`}
            aria-hidden={route.page !== "practice"}
            data-tab="practice"
          >
            <MemoPractice active={route.page === "practice"} />
          </div>
        )}
        {visited.me && (
          <div
            ref={(el) => {
              paneRefs.current.me = el;
            }}
            onScroll={() => onPaneScroll("me")}
            className={`tab-pane ${route.page === "me" ? "is-active" : "is-hidden"}`}
            aria-hidden={route.page !== "me"}
            data-tab="me"
          >
            <MemoMe
              privateAvailable={privateAvailable}
              openAtlas={openAtlas}
              customDecks={customDecks}
              onAddDeck={onAddDeck}
              onDeleteDeck={onDeleteDeck}
              onDecksSynced={onDecksSynced}
            />
          </div>
        )}

        <AnimatePresence mode="wait">
          {isSecondary && (
            <m.div
              key={route.page}
              className="secondary-pane"
              initial={reduced ? { opacity: 0 } : { opacity: 0, x: 24 }}
              animate={{ opacity: 1, x: 0 }}
              exit={reduced ? { opacity: 0 } : { opacity: 0, x: 18 }}
              transition={reduced ? EASE_FADE : SPRING_ROUTE}
            >
              <Suspense
                fallback={
                  <div className="boot" aria-busy="true">
                    <span className="spinner" />
                  </div>
                }
              >
                {route.page === "learn" && <Learn />}
                {route.page === "about" && <About />}
              </Suspense>
            </m.div>
          )}
        </AnimatePresence>
      </main>

      {!focus && (
        <footer className="footer">
          <Logo compact />
          <p>
            一词一画，点亮雅思 · 免费开源 ·{" "}
            <a href={REPO_URL} target="_blank" rel="noreferrer">
              GitHub
            </a>{" "}
            · <a href="#/about">关于</a>
          </p>
        </footer>
      )}

      {!focus && <LiquidTabBar items={NAV} activePage={route.page} />}

      <WordSheet id={word} />
      <Palette open={palette} onClose={() => setPalette(false)} />
      {!onboarded && route.page !== "about" && !splash && (
        <Suspense fallback={null}>
          <Onboarding />
        </Suspense>
      )}
      {splash && (
        <Suspense fallback={null}>
          <Splash onDone={() => setSplash(false)} />
        </Suspense>
      )}
      <Toasts />
      <AmbienceController />
    </div>
  );
}

function WordSheet({ id }: { id: string | null }) {
  const atlas = useAtlas();
  const opened = id !== null;
  useEffect(() => {
    if (opened && store.get().settings.sfx) void cue("page");
  }, [opened]);
  const { entry, error } = useEntry(id);
  const ref = id ? atlas.byId.get(id) : undefined;
  const neighbor = useCallback(
    (d: number) => {
      if (!ref) return;
      const n = atlas.words[ref.order + d];
      if (n) go(currentLocation().route, n.id, true);
    },
    [atlas, ref],
  );
  useEffect(() => {
    if (!id) return;
    const on = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).tagName === "INPUT") return;
      if (e.key === "ArrowLeft") neighbor(-1);
      if (e.key === "ArrowRight") neighbor(1);
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [id, neighbor]);
  return (
    <Sheet open={!!id} onClose={closeWord} label={ref ? `${ref.word} 词条` : "词条"} wide>
      {entry ? (
        <EntryView key={entry.id} entry={entry} />
      ) : error ? (
        <p className="sheet-error">{error}</p>
      ) : (
        <span className="spinner" />
      )}
      {ref && (
        <nav className="sheet-nav" aria-label="切换词条">
          <button className="icon-btn" onClick={() => neighbor(-1)} disabled={ref.order === 0} aria-label="上一个">
            <ChevronLeft size={20} />
          </button>
          <span>
            {(ref.order + 1).toLocaleString()} / {atlas.count.toLocaleString()}
          </span>
          <button className="icon-btn" onClick={() => neighbor(1)} disabled={ref.order >= atlas.count - 1} aria-label="下一个">
            <ChevronRight size={20} />
          </button>
        </nav>
      )}
    </Sheet>
  );
}

export { openWord };
