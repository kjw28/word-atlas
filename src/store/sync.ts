import { loadCustomDecks, saveCustomDecks, type CustomDeckRecord } from "../atlas/custom";
import { idbAvailable, idbGet, idbPut } from "./idb";
import type { CardState } from "./srs";
import {
  emptyProgress,
  flush,
  REVLOG_MAX,
  sanitizeProgress,
  sanitizeSettings,
  SETTINGS_TS_KEY,
  store,
  type ActiveSession,
  type DayStat,
  type Progress,
  type RevLogEntry,
  type Settings,
  type TypingRound,
} from "./store";

const SYNC_CONFIG_KEY = "word-atlas:gist-sync:v1";
const DELETED_DECKS_KEY = "word-atlas:deleted-decks:v1";
const GIST_FILENAME = "word-atlas-sync.json";
const PROGRESS_PREFIX = "word-atlas:v2:";
const AWL_CANONICAL_ID = "custom:awl-570";

export interface GistSyncConfig {
  token: string;
  gistId: string;
  autoSync: boolean;
  lastSyncedAt?: number;
}

export interface SyncedLearningSettings {
  dailyNew: number;
  startLevel: number;
  retention: number;
  accent: Settings["accent"];
  spell: boolean;
  dataset: Settings["dataset"];
}

export interface SyncEnvelope {
  app: "word-atlas-sync";
  version: 1;
  updatedAt: number;
  settingsUpdatedAt?: number;
  datasets: Record<string, Progress>;
  customDecks: CustomDeckRecord[];
  deletedDecks?: Record<string, number>;
  settings?: Partial<Settings>;
}

let applyingRemoteSync = false;
export function isApplyingRemoteSync() {
  return applyingRemoteSync;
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

function loadSettingsTs(): number {
  try {
    const n = Number(localStorage.getItem(SETTINGS_TS_KEY) || "0");
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function saveSettingsTs(ts: number) {
  try {
    localStorage.setItem(SETTINGS_TS_KEY, String(ts));
  } catch {
    /* ignore */
  }
}

function loadDeletedDecks(): Record<string, number> {
  try {
    const raw = localStorage.getItem(DELETED_DECKS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function saveDeletedDecks(map: Record<string, number>) {
  try {
    localStorage.setItem(DELETED_DECKS_KEY, JSON.stringify(map));
  } catch {
    /* ignore */
  }
}

/** Record a deck deletion tombstone so two-way sync propagates deletions instead of resurrecting decks. */
export function recordDeckDeletion(id: string, at = Date.now()) {
  const map = loadDeletedDecks();
  map[id] = at;
  saveDeletedDecks(map);
}

/* ---------- lossless two-way merge ---------- */

function cardFreshness(c: CardState): number {
  return Math.max(c.last ?? 0, c.seen);
}

function sessionProgressRank(s: ActiveSession): number {
  return (s.finished ? 1_000_000 : 0) + s.index * 100 + Object.keys(s.graded).length * 10 + (s.pending ? 1 : 0);
}

/**
 * Merge in-progress learning sessions across devices so a learner can pause mid-session
 * on Mac and continue from the exact same step on iPhone.
 */
export function mergeSession(local: ActiveSession | null, remote: ActiveSession | null): ActiveSession | null {
  if (!local) return remote;
  if (!remote) return local;
  if (local.id === remote.id) {
    return sessionProgressRank(local) >= sessionProgressRank(remote) ? local : remote;
  }
  // Different sessions: keep the more recently started one
  return local.started >= remote.started ? local : remote;
}

export function mergeProgress(local: Progress, remote: Progress): Progress {
  const datasetId = local.datasetId || remote.datasetId;
  const out = emptyProgress(datasetId);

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

  out.bookmarks = [...new Set([...local.bookmarks, ...remote.bookmarks])].slice(0, 20000);
  const known = [...new Set([...(local.known ?? []), ...(remote.known ?? [])])].slice(0, 20000);
  if (known.length) out.known = known;

  out.mistakes = [...new Set([...local.mistakes, ...remote.mistakes])].slice(0, 300);

  const typingMap = new Map<number, TypingRound>();
  for (const t of [...remote.typing, ...local.typing]) typingMap.set(t.at, t);
  out.typing = [...typingMap.values()].sort((a, b) => a.at - b.at).slice(-500);

  const revMap = new Map<string, RevLogEntry>();
  for (const r of [...(remote.revlog ?? []), ...(local.revlog ?? [])]) {
    revMap.set(`${r.id}:${r.at}`, r);
  }
  const revlog = [...revMap.values()].sort((a, b) => a.at - b.at).slice(-REVLOG_MAX);
  if (revlog.length) out.revlog = revlog;

  out.session = mergeSession(local.session, remote.session);
  return out;
}

export function mergeLearningSettings(
  local: Settings,
  localTs: number,
  remote: Partial<Settings> | undefined,
  remoteTs: number,
  idAliases: Record<string, string> = {},
): { patch: Partial<Settings> | null; effectiveTs: number } {
  if (!remote || remoteTs <= localTs) {
    const mapped = idAliases[local.dataset];
    return {
      patch: mapped && mapped !== local.dataset ? { dataset: mapped } : null,
      effectiveTs: Math.max(localTs, remoteTs),
    };
  }
  const clean = sanitizeSettings({ ...local, ...remote });
  const mappedDataset = idAliases[clean.dataset] ?? clean.dataset;
  return {
    patch: {
      dailyNew: clean.dailyNew,
      startLevel: clean.startLevel,
      retention: clean.retention,
      accent: clean.accent,
      spell: clean.spell,
      dataset: mappedDataset,
    },
    effectiveTs: remoteTs,
  };
}

function isAwlDeck(d: CustomDeckRecord): boolean {
  const n = d.name.trim().toLowerCase();
  return d.id === AWL_CANONICAL_ID || n === "academic word list (awl)" || n === "awl" || n === "awl 570";
}

export function mergeCustomDecksWithAliases(
  local: CustomDeckRecord[],
  remote: CustomDeckRecord[],
  deleted: Record<string, number> = {},
): { decks: CustomDeckRecord[]; idAliases: Record<string, string> } {
  const byId = new Map<string, CustomDeckRecord>();
  for (const d of [...remote, ...local]) {
    const delAt = deleted[d.id];
    if (delAt && delAt >= d.createdAt) continue;
    const prev = byId.get(d.id);
    if (!prev || d.createdAt >= prev.createdAt) byId.set(d.id, d);
  }

  const byName = new Map<string, CustomDeckRecord>();
  const idAliases: Record<string, string> = {};

  const sorted = [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
  for (const d of sorted) {
    const nameKey = isAwlDeck(d) ? "__awl__" : d.name.trim().toLowerCase();
    const targetId = isAwlDeck(d) ? AWL_CANONICAL_ID : d.id;
    const existing = byName.get(nameKey);
    if (!existing) {
      if (d.id !== targetId) idAliases[d.id] = targetId;
      byName.set(nameKey, { ...d, id: targetId });
    } else {
      idAliases[d.id] = existing.id;
      if (d.items.length > existing.items.length) {
        byName.set(nameKey, { ...existing, items: d.items });
      }
    }
  }

  const decks = [...byName.values()].sort((a, b) => b.createdAt - a.createdAt);
  return { decks, idAliases };
}

export function mergeCustomDecks(local: CustomDeckRecord[], remote: CustomDeckRecord[]): CustomDeckRecord[] {
  return mergeCustomDecksWithAliases(local, remote).decks;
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
  const clean: Progress = { ...progress, datasetId };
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
    settingsUpdatedAt: typeof parsed.settingsUpdatedAt === "number" ? parsed.settingsUpdatedAt : parsed.updatedAt,
    datasets: parsed.datasets && typeof parsed.datasets === "object" ? parsed.datasets : {},
    customDecks: Array.isArray(parsed.customDecks) ? parsed.customDecks : [],
    deletedDecks: parsed.deletedDecks && typeof parsed.deletedDecks === "object" ? parsed.deletedDecks : {},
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

/** Two-way lossless sync with a private GitHub Gist (progress, sessions, learning settings, and custom decks). */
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

  applyingRemoteSync = true;
  try {
    const mergedDeleted: Record<string, number> = { ...(remote?.deletedDecks ?? {}) };
    for (const [id, ts] of Object.entries(loadDeletedDecks())) {
      if (!mergedDeleted[id] || ts > mergedDeleted[id]) mergedDeleted[id] = ts;
    }
    saveDeletedDecks(mergedDeleted);

    const localDecks = await loadCustomDecks();
    const { decks: mergedDecks, idAliases } = mergeCustomDecksWithAliases(localDecks, remote?.customDecks ?? [], mergedDeleted);
    const decksChanged = JSON.stringify(mergedDecks) !== JSON.stringify(localDecks);
    if (decksChanged) {
      await saveCustomDecks(mergedDecks);
      onDecksUpdated?.(mergedDecks);
    }

    // Merge core learning settings (startLevel, dailyNew, retention, accent, spell, dataset)
    const localSettings = store.get().settings;
    const localTs = loadSettingsTs();
    const remoteTs = remote?.settingsUpdatedAt ?? remote?.updatedAt ?? 0;
    const { patch: settingsPatch, effectiveTs } = mergeLearningSettings(localSettings, localTs, remote?.settings, remoteTs, idAliases);
    if (settingsPatch) {
      store.settings(settingsPatch);
      saveSettingsTs(effectiveTs);
    }

    const localIds = await collectLocalDatasetIds(localDecks);
    const rawAllIds = new Set<string>([...localIds, ...mergedDecks.map((d) => d.id), ...Object.keys(remote?.datasets ?? {})]);

    const mergedDatasets: Record<string, Progress> = {};
    for (const rawId of rawAllIds) {
      const canonicalId = idAliases[rawId] ?? rawId;
      if (mergedDeleted[canonicalId] && !mergedDecks.some((d) => d.id === canonicalId)) continue;
      const localP = await readDatasetProgress(rawId);
      const remoteRaw = remote?.datasets?.[rawId];
      const combined = remoteRaw ? mergeProgress(localP, sanitizeProgress(remoteRaw, canonicalId)) : { ...localP, datasetId: canonicalId };
      mergedDatasets[canonicalId] = mergedDatasets[canonicalId]
        ? mergeProgress(mergedDatasets[canonicalId], combined)
        : { ...combined, datasetId: canonicalId };
    }

    let totalCards = 0;
    for (const [id, prog] of Object.entries(mergedDatasets)) {
      totalCards += Object.keys(prog.cards).length;
      await writeDatasetProgress(id, prog);
    }

    const now = Date.now();
    const s = store.get().settings;
    const finalSettingsTs = effectiveTs || now;
    const envelope: SyncEnvelope = {
      app: "word-atlas-sync",
      version: 1,
      updatedAt: now,
      settingsUpdatedAt: finalSettingsTs,
      datasets: mergedDatasets,
      customDecks: mergedDecks,
      deletedDecks: mergedDeleted,
      settings: {
        dailyNew: s.dailyNew,
        startLevel: s.startLevel,
        retention: s.retention,
        accent: s.accent,
        spell: s.spell,
        dataset: s.dataset,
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
  } finally {
    applyingRemoteSync = false;
  }
}
