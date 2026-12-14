import { BookOpen, ChevronLeft, ChevronRight, Compass, Github, Keyboard, Moon, Search, Sun, User } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { AtlasContext, useAtlas, useEntry } from "./atlas/context";
import { buildCustomAtlas, isCustomDatasetId, loadCustomDecks, saveCustomDecks, type CustomDeckRecord } from "./atlas/custom";
import { loadOpenAtlas, loadPrivateAtlas } from "./atlas/data";
import type { Atlas } from "./atlas/types";
import { REPO_URL } from "./config";
import { closeWord, currentLocation, go, openWord, useLocation, type Route } from "./lib/router";
import { Today } from "./pages/Today";
import { cue } from "./lib/sound";
import { store, useStore } from "./store/store";
import { isApplyingRemoteSync, loadSyncConfig, recordDeckDeletion, syncWithGist } from "./store/sync";
import { LiquidTabBar } from "./ui/LiquidTabBar";
import { EntryView } from "./ui/EntryView";
import { AmbienceController, AmbiencePicker } from "./ui/Ambience";
import { Logo } from "./ui/Logo";
import { Palette } from "./ui/Palette";
import { Sheet } from "./ui/Sheet";
import { shouldShowSplash } from "./ui/splashState";
import { Toasts } from "./ui/Toast";

const AtlasPage = lazy(() => import("./pages/Atlas").then((m) => ({ default: m.AtlasPage })));
const About = lazy(() => import("./pages/About").then((m) => ({ default: m.About })));
const Learn = lazy(() => import("./pages/Learn").then((m) => ({ default: m.Learn })));
const Me = lazy(() => import("./pages/Me").then((m) => ({ default: m.Me })));
const Onboarding = lazy(() => import("./pages/Onboarding").then((m) => ({ default: m.Onboarding })));
const Practice = lazy(() => import("./pages/Practice").then((m) => ({ default: m.Practice })));
const Splash = lazy(() => import("./ui/Splash").then((m) => ({ default: m.Splash })));

const NAV: { page: Route["page"]; label: string; icon: typeof Compass }[] = [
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
    const dark = theme === "dark" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#0D1120" : "#F6F1E7");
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
    const runSync = () => {
      const cfg = loadSyncConfig();
      if (!cfg.autoSync || !cfg.token || !cfg.gistId) return;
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
          if (pending) {
            pending = false;
            debounceTimer = window.setTimeout(runSync, 2000);
          }
        });
    };
    const scheduleSync = () => {
      if (isApplyingRemoteSync()) return;
      const cfg = loadSyncConfig();
      if (!cfg.autoSync || !cfg.token || !cfg.gistId) return;
      window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(runSync, 4000);
    };
    runSync();
    const unsub = store.subscribe(scheduleSync);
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
      window.clearTimeout(debounceTimer);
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
    <AtlasContext.Provider value={atlas}>
      <Shell privateAvailable={!!priv} openAtlas={open} customDecks={customDecks} onAddDeck={handleAddDeck} onDeleteDeck={handleDeleteDeck} onDecksSynced={handleDecksSynced} />
    </AtlasContext.Provider>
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
  const [palette, setPalette] = useState(false);
  const [splash, setSplash] = useState(shouldShowSplash);
  const focus = route.page === "learn";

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
    if (!word) window.scrollTo({ top: 0 });
  }, [route.page]); // eslint-disable-line react-hooks/exhaustive-deps

  const dark = theme === "dark" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);

  return (
    <div className={`app ${focus ? "is-focus" : ""}`}>
      {!focus && (
        <header className="topbar">
          <a className="topbar-logo" href="#/" aria-label="词光 Word Atlas 首页">
            <Logo />
          </a>
          <nav className="topnav" aria-label="主导航">
            {NAV.map(({ page, label }) => (
              <a key={page} href={page === "today" ? "#/" : `#/${page}`} className={route.page === page ? "is-on" : ""} aria-current={route.page === page ? "page" : undefined}>
                {label}
              </a>
            ))}
          </nav>
          <div className="topbar-tools">
            <button className="search-pill" onClick={() => setPalette(true)} aria-label="搜索单词">
              <Search size={17} />
              <span>搜索单词</span>
              <kbd>⌘K</kbd>
            </button>
            <AmbiencePicker />
            <button className="icon-btn" onClick={() => store.settings({ theme: dark ? "light" : "dark" })} aria-label={dark ? "切换到浅色" : "切换到深色"}>
              {dark ? <Sun size={19} /> : <Moon size={19} />}
            </button>
            <a className="icon-btn hide-sm" href="#/about" aria-label="关于与开源" title="关于与开源">
              <Github size={19} />
            </a>
          </div>
        </header>
      )}

      <main className="main" id="main">
        <Suspense
          fallback={
            <div className="boot" aria-busy="true">
              <span className="spinner" />
            </div>
          }
        >
          {route.page === "today" && <Today paused={splash} />}
          {route.page === "atlas" && <AtlasPage route={route} />}
          {route.page === "learn" && <Learn />}
          {route.page === "practice" && <Practice />}
          {route.page === "me" && <Me privateAvailable={privateAvailable} openAtlas={openAtlas} customDecks={customDecks} onAddDeck={onAddDeck} onDeleteDeck={onDeleteDeck} onDecksSynced={onDecksSynced} />}
          {route.page === "about" && <About />}
        </Suspense>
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
