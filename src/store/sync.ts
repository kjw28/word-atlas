import { loadCustomDecks, saveCustomDecks, type CustomDeckRecord } from "../atlas/custom";
import { idbAvailable, idbGet, idbPut } from "./idb";
import type { CardState } from "./srs";
import {
  emptyProgress,
  flush,
  REVLOG_MAX,
  sanitizeProgress,
  sanitizeSettings,
  store,
  type DayStat,
  type Progress,
  type RevLogEntry,
  type Settings,
  type TypingRound,
} from "./store";

const SYNC_CONFIG_KEY = "word-atlas:gist-sync:v1";
const GIST_FILENAME = "word-atlas-sync.json";
const PROGRESS_PREFIX = "word-atlas:v2:";

export interface GistSyncConfig {
  token: string;
  gistId: string;
  autoSync: boolean;
  lastSyncedAt?: number;
}

export interface SyncEnvelope {
  app: "word-atlas-sync";
  version: 1;
  updatedAt: number;
  datasets: Record<string, Progress>;
  customDecks: CustomDeckRecord[];
  settings?: Partial<Settings>;
}

export function loadSyncConfig(): GistSyncConfig {
  try {
    const raw = localStorage.getItem(SYNC_CONFIG_KEY);
    if (!raw) return { token: "", gistId: "", autoSync: false };
    const p = JSON.parse(raw) as Partial<GistSyncConfig>;
    return {
      token: typeof p.token === "string" ? p.token.trim() : "",
      gistId: typeof p.gistId === "string" ? p.gistId.trim() : "",
      autoSync: Boolean(p.autoSync),
      lastSyncedAt: typeof p.lastSyncedAt === "number" ? p.lastSyncedAt : undefined,
    };
  } catch {
    return { token: "", gistId: "", autoSync: false };
  }
}

export function saveSyncConfig(cfg: GistSyncConfig) {
  try {
    localStorage.setItem(SYNC_CONFIG_KEY, JSON.stringify(cfg));
  } catch {
    /* ignore */
  }
}

/* ---------- lossless two-way merge ---------- */

function cardFreshness(c: CardState): number {
  return Math.max(c.last ?? 0, c.seen);
}

export function mergeProgress(local: Progress, remote: Progress): Progress {
  const datasetId = local.datasetId || remote.datasetId;
  const out = emptyProgress(datasetId);

  // 1. Cards: keep the more recently reviewed state per word
  const allIds = new Set([...Object.keys(local.cards), ...Object.keys(remote.cards)]);
  for (const id of allIds) {
    const a = local.cards[id];
    const b = remote.cards[id];
    if (!a) out.cards[id] = b;
    else if (!b) out.cards[id] = a;
    else {
      const fa = cardFreshness(a);
      const fb = cardFreshness(b);
      if (fa !== fb) out.cards[id] = fa > fb ? a : b;
      else out.cards[id] = a.reps >= b.reps ? a : b;
    }
  }

  // 2. Days: max per metric so neither device's study count is lost
  const allDays = new Set([...Object.keys(local.days), ...Object.keys(remote.days)]);
  for (const d of allDays) {
    const a: DayStat | undefined = local.days[d];
    const b: DayStat | undefined = remote.days[d];
    if (!a && b) out.days[d] = b;
    else if (a && !b) out.days[d] = a;
    else if (a && b) {
      out.days[d] = {
        n: Math.max(a.n, b.n),
        r: Math.max(a.r, b.r),
        c: Math.max(a.c, b.c),
        t: Math.max(a.t, b.t),
      };
    }
  }

  // 3. Bookmarks & Known: union
  out.bookmarks = [...new Set([...local.bookmarks, ...remote.bookmarks])].slice(0, 20000);
  const known = [...new Set([...(local.known ?? []), ...(remote.known ?? [])])].slice(0, 20000);
  if (known.length) out.known = known;

  // 4. Mistakes: union preserving most recent order
  out.mistakes = [...new Set([...local.mistakes, ...remote.mistakes])].slice(0, 300);

  // 5. Typing rounds: dedupe by timestamp
  const typingMap = new Map<number, TypingRound>();
  for (const t of [...remote.typing, ...local.typing]) typingMap.set(t.at, t);
  out.typing = [...typingMap.values()].sort((a, b) => a.at - b.at).slice(-500);

  // 6. Revlog: dedupe by (id, at)
  const revMap = new Map<string, RevLogEntry>();
  for (const r of [...(remote.revlog ?? []), ...(local.revlog ?? [])]) {
    revMap.set(`${r.id}:${r.at}`, r);
  }
  const revlog = [...revMap.values()].sort((a, b) => a.at - b.at).slice(-REVLOG_MAX);
  if (revlog.length) out.revlog = revlog;

  // Keep local active session intact
  out.session = local.session;
  return out;
}

export function mergeCustomDecks(local: CustomDeckRecord[], remote: CustomDeckRecord[]): CustomDeckRecord[] {
  const map = new Map<string, CustomDeckRecord>();
  for (const d of remote) map.set(d.id, d);
  for (const d of local) {
    const prev = map.get(d.id);
    if (!prev || d.createdAt >= prev.createdAt) map.set(d.id, d);
  }
  return [...map.values()].sort((a, b) => b.createdAt - a.createdAt);
}

/* ---------- collect & apply across all datasets ---------- */

async function readDatasetProgress(datasetId: string): Promise<Progress> {
  const active = store.get().progress;
  if (active.datasetId === datasetId) return active;
  const key = `${PROGRESS_PREFIX}${datasetId}`;
  let local: Progress = emptyProgress(datasetId);
  try {
    const raw = localStorage.getItem(key);
    if (raw) local = sanitizeProgress(JSON.parse(raw), datasetId);
  } catch {
    /* ignore */
  }
  if (idbAvailable()) {
    const fromIdb = await idbGet<unknown>(key);
    if (fromIdb != null) {
      local = mergeProgress(local, sanitizeProgress(fromIdb, datasetId));
    }
  }
  return local;
}

async function writeDatasetProgress(datasetId: string, progress: Progress) {
  const key = `${PROGRESS_PREFIX}${datasetId}`;
  const clean = { ...progress, session: store.get().progress.datasetId === datasetId ? store.get().progress.session : null };
  try {
    localStorage.setItem(key, JSON.stringify(clean));
  } catch {
    /* fallback to idb */
  }
  if (idbAvailable()) {
    await idbPut(key, clean);
  }
  if (store.get().progress.datasetId === datasetId) {
    store.progress(() => clean);
    flush();
  }
}

async function collectLocalDatasetIds(customDecks: CustomDeckRecord[]): Promise<string[]> {
  const ids = new Set<string>(["word-atlas-open", store.get().progress.datasetId]);
  for (const d of customDecks) ids.add(d.id);
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(PROGRESS_PREFIX)) ids.add(k.slice(PROGRESS_PREFIX.length));
    }
  } catch {
    /* ignore */
  }
  return [...ids].filter(Boolean);
}

/* ---------- GitHub Gist API ---------- */

function authHeaders(token: string) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

async function fetchRemoteEnvelope(token: string, gistId: string): Promise<SyncEnvelope | null> {
  const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
    headers: authHeaders(token),
    cache: "no-store",
  });
  if (res.status === 404) throw new Error("未找到对应的 Gist ID，请检查是否填写正确。");
  if (res.status === 401 || res.status === 403) throw new Error("GitHub Token 无效或缺少 gist 权限。");
  if (!res.ok) throw new Error(`拉取云端数据失败（HTTP ${res.status}）`);
  const data = (await res.json()) as { files?: Record<string, { content?: string; truncated?: boolean; raw_url?: string }> };
  const file = data.files?.[GIST_FILENAME];
  if (!file) return null;
  let content = file.content ?? "";
  if (file.truncated && file.raw_url) {
    const rawRes = await fetch(file.raw_url, { cache: "no-store" });
    if (rawRes.ok) content = await rawRes.text();
  }
  if (!content.trim()) return null;
  const parsed = JSON.parse(content) as Partial<SyncEnvelope>;
  if (parsed.app !== "word-atlas-sync" || parsed.version !== 1) return null;
  return {
    app: "word-atlas-sync",
    version: 1,
    updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
    datasets: parsed.datasets && typeof parsed.datasets === "object" ? parsed.datasets : {},
    customDecks: Array.isArray(parsed.customDecks) ? parsed.customDecks : [],
    settings: parsed.settings,
  };
}

async function uploadEnvelope(token: string, gistId: string, env: SyncEnvelope): Promise<string> {
  const payload = {
    description: "Word Atlas (词光) 跨设备学习进度同步",
    public: false,
    files: {
      [GIST_FILENAME]: {
        content: JSON.stringify(env),
      },
    },
  };
  const isUpdate = Boolean(gistId);
  const url = isUpdate ? `https://api.github.com/gists/${encodeURIComponent(gistId)}` : "https://api.github.com/gists";
  const res = await fetch(url, {
    method: isUpdate ? "PATCH" : "POST",
    headers: authHeaders(token),
    body: JSON.stringify(payload),
  });
  if (res.status === 401 || res.status === 403) throw new Error("GitHub Token 无效或缺少 gist 权限。");
  if (!res.ok) throw new Error(`上传云端数据失败（HTTP ${res.status}）`);
  const created = (await res.json()) as { id: string };
  return created.id || gistId;
}

export interface SyncResult {
  gistId: string;
  syncedAt: number;
  totalCards: number;
  deckCount: number;
  decksChanged: boolean;
}

/** Two-way lossless sync with a private GitHub Gist. */
export async function syncWithGist(
  cfg: GistSyncConfig,
  onDecksUpdated?: (decks: CustomDeckRecord[]) => void,
): Promise<SyncResult> {
  const token = cfg.token.trim();
  if (!token) throw new Error("请先填写 GitHub Token（勾选 gist 权限）。");
  flush();

  let remote: SyncEnvelope | null = null;
  if (cfg.gistId.trim()) {
    remote = await fetchRemoteEnvelope(token, cfg.gistId.trim());
  }

  const localDecks = await loadCustomDecks();
  const mergedDecks = remote ? mergeCustomDecks(localDecks, remote.customDecks) : localDecks;
  const decksChanged = JSON.stringify(mergedDecks) !== JSON.stringify(localDecks);
  if (decksChanged) {
    await saveCustomDecks(mergedDecks);
    onDecksUpdated?.(mergedDecks);
  }

  const localIds = await collectLocalDatasetIds(mergedDecks);
  const allIds = new Set<string>([...localIds, ...Object.keys(remote?.datasets ?? {})]);
  const mergedDatasets: Record<string, Progress> = {};
  let totalCards = 0;

  for (const id of allIds) {
    const localP = await readDatasetProgress(id);
    const remoteRaw = remote?.datasets?.[id];
    const mergedP = remoteRaw ? mergeProgress(localP, sanitizeProgress(remoteRaw, id)) : localP;
    mergedDatasets[id] = { ...mergedP, session: null };
    totalCards += Object.keys(mergedP.cards).length;
    await writeDatasetProgress(id, mergedP);
  }

  // Merge non-device-specific settings gently if local is un-onboarded
  if (remote?.settings && !store.get().settings.onboarded) {
    const s = sanitizeSettings(remote.settings);
    store.settings({ dailyNew: s.dailyNew, retention: s.retention, accent: s.accent });
  }

  const now = Date.now();
  const envelope: SyncEnvelope = {
    app: "word-atlas-sync",
    version: 1,
    updatedAt: now,
    datasets: mergedDatasets,
    customDecks: mergedDecks,
    settings: {
      dailyNew: store.get().settings.dailyNew,
      retention: store.get().settings.retention,
      accent: store.get().settings.accent,
      spell: store.get().settings.spell,
    },
  };

  const finalGistId = await uploadEnvelope(token, cfg.gistId.trim(), envelope);
  saveSyncConfig({ ...cfg, token, gistId: finalGistId, lastSyncedAt: now });

  return {
    gistId: finalGistId,
    syncedAt: now,
    totalCards,
    deckCount: mergedDecks.length,
    decksChanged,
  };
}
