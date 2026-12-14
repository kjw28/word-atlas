import { loadCustomDecks, saveCustomDecks, type CustomDeckRecord } from "../atlas/custom";
import {
  DEFAULT_KDF_ITERATIONS,
  decryptPayload,
  encryptPayload,
  isEncryptedEnvelope,
  SyncCryptoError,
  type EncryptedSyncEnvelope,
} from "./crypto";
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

export const SYNC_CONFIG_KEY = "word-atlas:gist-sync:v1";
const DELETED_DECKS_KEY = "word-atlas:deleted-decks:v1";
export const LEGACY_GIST_FILENAME = "word-atlas-sync.json";
export const ENCRYPTED_GIST_FILENAME = "word-atlas-sync-v2.enc.json";
const ENCRYPTED_README_FILENAME = "README-WORD-ATLAS-ENCRYPTED.txt";
const PROGRESS_PREFIX = "word-atlas:v2:";
const AWL_CANONICAL_ID = "custom:awl-570";

const GIST_ID_RE = /^[a-f0-9]{8,64}$/i;
const GITHUB_API_ORIGIN = "https://api.github.com";
const GITHUB_RAW_ORIGIN = "https://gist.githubusercontent.com";

export type SecurityMode = "safe" | "strict" | "convenient";

export interface GistSyncConfig {
  token: string;
  gistId: string;
  autoSync: boolean;
  lastSyncedAt?: number;
  securityMode: SecurityMode;
  encryptionEnabled: boolean;
  /** Only persisted in localStorage when securityMode === "convenient". */
  passphrase?: string;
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

export type SyncErrorCode =
  | "INVALID_GIST_ID"
  | "UNTRUSTED_URL"
  | "AUTH_FAILED"
  | "NOT_FOUND"
  | "NETWORK_OR_HTTP"
  | "LEGACY_MIGRATION_REQUIRED"
  | "ENCRYPTED_DOWNGRADE_BLOCKED"
  | "UNSUPPORTED_REMOTE_FORMAT"
  | "DISCONNECTED_DURING_SYNC"
  | "VERIFICATION_FAILED";

export class SyncError extends Error {
  readonly code: SyncErrorCode;
  constructor(code: SyncErrorCode, message: string) {
    super(message);
    this.name = "SyncError";
    this.code = code;
  }
}

/* ---------- in-memory credential store & lifecycle isolation ---------- */

let applyingRemoteSync = false;
let memoryToken = "";
let memoryPassphrase = "";
let syncEpoch = 0;
let activeSyncLock: Promise<unknown> | null = null;
const configListeners = new Set<() => void>();

export function isApplyingRemoteSync() {
  return applyingRemoteSync;
}

export function subscribeSyncConfig(fn: () => void): () => void {
  configListeners.add(fn);
  return () => {
    configListeners.delete(fn);
  };
}

function notifyConfigListeners() {
  for (const fn of configListeners) {
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
}

export function getMemoryCredentials(): { token: string; passphrase: string } {
  return { token: memoryToken, passphrase: memoryPassphrase };
}

export function setMemoryCredentials(patch: { token?: string; passphrase?: string }) {
  if (typeof patch.token === "string") memoryToken = patch.token.trim();
  if (typeof patch.passphrase === "string") memoryPassphrase = patch.passphrase;
  notifyConfigListeners();
}

export function lockEncryption() {
  memoryPassphrase = "";
  notifyConfigListeners();
}

export function isSyncUnlocked(cfg?: GistSyncConfig): boolean {
  const c = cfg ?? loadSyncConfig();
  if (!c.encryptionEnabled) return true;
  return Boolean(getEffectivePassphrase(c));
}

export function getEffectiveToken(cfg?: GistSyncConfig): string {
  const c = cfg ?? loadSyncConfig();
  if (memoryToken) return memoryToken;
  if (c.securityMode === "strict") return "";
  return c.token.trim();
}

export function getEffectivePassphrase(cfg?: GistSyncConfig): string {
  const c = cfg ?? loadSyncConfig();
  if (memoryPassphrase) return memoryPassphrase;
  if (c.securityMode === "convenient" && c.passphrase) return c.passphrase;
  return "";
}

function normalizeSecurityMode(v: unknown): SecurityMode {
  return v === "strict" || v === "convenient" || v === "safe" ? v : "safe";
}

export function loadSyncConfig(): GistSyncConfig {
  try {
    const raw = localStorage.getItem(SYNC_CONFIG_KEY);
    if (!raw) {
      return {
        token: memoryToken,
        gistId: "",
        autoSync: false,
        securityMode: "safe",
        encryptionEnabled: false,
        passphrase: memoryPassphrase || undefined,
      };
    }
    const p = JSON.parse(raw) as Partial<GistSyncConfig>;
    const mode = normalizeSecurityMode(p.securityMode);
    const persistedToken = mode === "strict" ? "" : typeof p.token === "string" ? p.token.trim() : "";
    const persistedPass = mode === "convenient" && typeof p.passphrase === "string" ? p.passphrase : "";
    return {
      token: memoryToken || persistedToken,
      gistId: typeof p.gistId === "string" ? p.gistId.trim() : "",
      autoSync: Boolean(p.autoSync),
      lastSyncedAt: typeof p.lastSyncedAt === "number" ? p.lastSyncedAt : undefined,
      securityMode: mode,
      encryptionEnabled: Boolean(p.encryptionEnabled),
      passphrase: memoryPassphrase || persistedPass || undefined,
    };
  } catch {
    return {
      token: memoryToken,
      gistId: "",
      autoSync: false,
      securityMode: "safe",
      encryptionEnabled: false,
    };
  }
}

/**
 * Persist sync config strictly honoring the chosen SecurityMode:
 * - "strict": NEVER writes token or passphrase to localStorage (memory only).
 * - "safe": persists token, NEVER writes passphrase to localStorage (memory only).
 * - "convenient": persists token and passphrase locally for seamless auto-sync.
 */
export function saveSyncConfig(cfg: GistSyncConfig) {
  const mode = normalizeSecurityMode(cfg.securityMode);
  const cleanToken = cfg.token.trim();
  const cleanPass = cfg.passphrase ?? "";

  memoryToken = cleanToken;
  memoryPassphrase = cleanPass;

  const toPersist: Record<string, unknown> = {
    gistId: cfg.gistId.trim(),
    autoSync: mode === "strict" ? false : Boolean(cfg.autoSync),
    lastSyncedAt: cfg.lastSyncedAt,
    securityMode: mode,
    encryptionEnabled: Boolean(cfg.encryptionEnabled),
  };

  if (mode !== "strict" && cleanToken) {
    toPersist.token = cleanToken;
  }
  if (mode === "convenient" && cleanPass) {
    toPersist.passphrase = cleanPass;
  }

  try {
    localStorage.setItem(SYNC_CONFIG_KEY, JSON.stringify(toPersist));
  } catch {
    /* ignore */
  }
  notifyConfigListeners();
}

/**
 * Fully disconnect cloud sync:
 * 1. Advances syncEpoch so any in-flight sync aborts before persisting anything.
 * 2. Wipes in-memory token and passphrase.
 * 3. Removes the localStorage sync config key completely.
 * 4. Notifies listeners (App.tsx cancels auto-sync timers; UI resets state).
 */
export function disconnectSync() {
  syncEpoch++;
  memoryToken = "";
  memoryPassphrase = "";
  try {
    localStorage.removeItem(SYNC_CONFIG_KEY);
  } catch {
    /* ignore */
  }
  notifyConfigListeners();
}

/* ---------- strict URL & Gist ID validation ---------- */

export function validateGistId(gistId: string): string {
  const clean = gistId.trim();
  if (!GIST_ID_RE.test(clean)) {
    throw new SyncError("INVALID_GIST_ID", "Gist ID 格式无效（应为 8–64 位十六进制字符）。");
  }
  return clean;
}

export function assertTrustedGitHubApiUrl(urlStr: string): string {
  let u: URL;
  try {
    u = new URL(urlStr);
  } catch {
    throw new SyncError("UNTRUSTED_URL", "无效的 GitHub API 地址。");
  }
  if (u.protocol !== "https:" || u.origin !== GITHUB_API_ORIGIN) {
    throw new SyncError("UNTRUSTED_URL", "已阻止向非 GitHub 官方 API 域名发送凭据。");
  }
  if (u.pathname !== "/gists" && !/^\/gists\/[a-f0-9]{8,64}$/i.test(u.pathname)) {
    throw new SyncError("UNTRUSTED_URL", "已阻止非预期的 GitHub API 路径请求。");
  }
  return u.toString();
}

export function assertTrustedRawUrl(rawUrl: string): string {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new SyncError("UNTRUSTED_URL", "无效的 Gist 原始内容链接。");
  }
  if (u.protocol !== "https:" || u.origin !== GITHUB_RAW_ORIGIN || !u.pathname.startsWith("/")) {
    throw new SyncError("UNTRUSTED_URL", "已阻止访问非受信任的 Gist raw_url 域名。");
  }
  return u.toString();
}

function sanitizeErrorText(msg: string, secrets: string[]): string {
  let out = msg;
  for (const s of secrets) {
    if (s && s.length >= 4 && out.includes(s)) {
      out = out.split(s).join("[REDACTED]");
    }
  }
  return out;
}

/* ---------- local metadata helpers ---------- */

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

export function mergeSession(local: ActiveSession | null, remote: ActiveSession | null): ActiveSession | null {
  if (!local) return remote;
  if (!remote) return local;
  if (local.id === remote.id) {
    return sessionProgressRank(local) >= sessionProgressRank(remote) ? local : remote;
  }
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

/* ---------- GitHub Gist API (hardened) ---------- */

function authHeaders(token: string) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

interface GistFileEntry {
  content?: string;
  truncated?: boolean;
  raw_url?: string;
}

async function readGistFileContent(file: GistFileEntry): Promise<string> {
  let content = file.content ?? "";
  if (file.truncated && file.raw_url) {
    const safeRawUrl = assertTrustedRawUrl(file.raw_url);
    // Deliberately omit Authorization header when fetching raw_url.
    const rawRes = await fetch(safeRawUrl, {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
    });
    if (!rawRes.ok) {
      throw new SyncError("NETWORK_OR_HTTP", `拉取完整云端文件失败（HTTP ${rawRes.status}）。`);
    }
    content = await rawRes.text();
  }
  return content;
}

function parsePlaintextEnvelope(rawObj: unknown): SyncEnvelope {
  if (typeof rawObj !== "object" || rawObj === null) {
    throw new SyncError("UNSUPPORTED_REMOTE_FORMAT", "云端同步文件格式损坏，同步已中止。");
  }
  const parsed = rawObj as Partial<SyncEnvelope>;
  if (parsed.app !== "word-atlas-sync") {
    throw new SyncError("UNSUPPORTED_REMOTE_FORMAT", "该 Gist 文件不是词光同步格式，同步已中止。");
  }
  if (parsed.version !== 1) {
    throw new SyncError(
      "UNSUPPORTED_REMOTE_FORMAT",
      `云端同步数据版本（v${String(parsed.version)}）不受支持，请先升级词光后再同步。`,
    );
  }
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

export interface RemoteGistRead {
  kind: "encrypted" | "plaintext" | "empty";
  envelope: SyncEnvelope | null;
}

async function fetchRemoteGist(token: string, gistId: string, passphrase: string): Promise<RemoteGistRead> {
  const validId = validateGistId(gistId);
  const url = assertTrustedGitHubApiUrl(`${GITHUB_API_ORIGIN}/gists/${validId}`);
  const res = await fetch(url, {
    method: "GET",
    headers: authHeaders(token),
    cache: "no-store",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
  });
  if (res.status === 404) throw new SyncError("NOT_FOUND", "未找到对应的 Gist ID，请检查是否填写正确。");
  if (res.status === 401 || res.status === 403) {
    throw new SyncError("AUTH_FAILED", "GitHub Token 无效或缺少 gist 权限。");
  }
  if (!res.ok) throw new SyncError("NETWORK_OR_HTTP", `拉取云端数据失败（HTTP ${res.status}）。`);

  const data = (await res.json()) as { files?: Record<string, GistFileEntry> };
  const encFile = data.files?.[ENCRYPTED_GIST_FILENAME];
  const legacyFile = data.files?.[LEGACY_GIST_FILENAME];

  // Priority 1: Dedicated encrypted v2 file — NEVER downgrade to plaintext.
  if (encFile) {
    const rawText = await readGistFileContent(encFile);
    if (!rawText.trim()) {
      throw new SyncError("UNSUPPORTED_REMOTE_FORMAT", "云端加密文件为空或已损坏，同步已中止。");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new SyncError("UNSUPPORTED_REMOTE_FORMAT", "云端加密 JSON 损坏，同步已中止。");
    }
    if (!passphrase) {
      throw new SyncError(
        "ENCRYPTED_DOWNGRADE_BLOCKED",
        "该 Gist 已启用端到端加密，请输入加密口令解锁后再同步（不会降级为明文或覆盖数据）。",
      );
    }
    const decryptedText = await decryptPayload(parsed, passphrase);
    let inner: unknown;
    try {
      inner = JSON.parse(decryptedText);
    } catch {
      throw new SyncError("UNSUPPORTED_REMOTE_FORMAT", "解密后的同步数据格式异常，同步已中止。");
    }
    return { kind: "encrypted", envelope: parsePlaintextEnvelope(inner) };
  }

  // Priority 2: Legacy file (plaintext v1 or inline encrypted envelope).
  if (legacyFile) {
    const rawText = await readGistFileContent(legacyFile);
    if (!rawText.trim()) return { kind: "empty", envelope: null };
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new SyncError("UNSUPPORTED_REMOTE_FORMAT", "云端同步文件 JSON 损坏，同步已中止。");
    }
    if (isEncryptedEnvelope(parsed)) {
      if (!passphrase) {
        throw new SyncError(
          "ENCRYPTED_DOWNGRADE_BLOCKED",
          "该 Gist 已启用端到端加密，请输入加密口令解锁后再同步。",
        );
      }
      const decryptedText = await decryptPayload(parsed, passphrase);
      return { kind: "encrypted", envelope: parsePlaintextEnvelope(JSON.parse(decryptedText)) };
    }
    return { kind: "plaintext", envelope: parsePlaintextEnvelope(parsed) };
  }

  return { kind: "empty", envelope: null };
}

async function uploadPlaintextEnvelope(token: string, gistId: string, env: SyncEnvelope): Promise<string> {
  const isUpdate = Boolean(gistId);
  const url = assertTrustedGitHubApiUrl(
    isUpdate ? `${GITHUB_API_ORIGIN}/gists/${validateGistId(gistId)}` : `${GITHUB_API_ORIGIN}/gists`,
  );
  const payload = {
    description: "Word Atlas (词光) 跨设备学习进度同步",
    public: false,
    files: {
      [LEGACY_GIST_FILENAME]: {
        content: JSON.stringify(env),
      },
    },
  };
  const res = await fetch(url, {
    method: isUpdate ? "PATCH" : "POST",
    headers: authHeaders(token),
    body: JSON.stringify(payload),
    cache: "no-store",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
  });
  if (res.status === 401 || res.status === 403) {
    throw new SyncError("AUTH_FAILED", "GitHub Token 无效或缺少 gist 权限。");
  }
  if (!res.ok) throw new SyncError("NETWORK_OR_HTTP", `上传云端数据失败（HTTP ${res.status}）。`);
  const created = (await res.json()) as { id: string };
  return validateGistId(created.id || gistId);
}

async function uploadEncryptedEnvelope(
  token: string,
  gistId: string,
  encEnv: EncryptedSyncEnvelope,
): Promise<string> {
  const isUpdate = Boolean(gistId);
  const url = assertTrustedGitHubApiUrl(
    isUpdate ? `${GITHUB_API_ORIGIN}/gists/${validateGistId(gistId)}` : `${GITHUB_API_ORIGIN}/gists`,
  );
  const files: Record<string, { content: string }> = {
    [ENCRYPTED_GIST_FILENAME]: {
      content: JSON.stringify(encEnv),
    },
  };
  if (!isUpdate) {
    files[ENCRYPTED_README_FILENAME] = {
      content:
        "Word Atlas Encrypted Sync (v2 · AES-256-GCM).\n" +
        "This Secret Gist contains end-to-end encrypted learning progress.\n" +
        "Please upgrade Word Atlas on all devices before connecting them to this Gist ID.\n",
    };
  }
  const payload = {
    description: "Word Atlas (词光) 端到端加密学习进度同步 (v2)",
    public: false,
    files,
  };
  const res = await fetch(url, {
    method: isUpdate ? "PATCH" : "POST",
    headers: authHeaders(token),
    body: JSON.stringify(payload),
    cache: "no-store",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
  });
  if (res.status === 401 || res.status === 403) {
    throw new SyncError("AUTH_FAILED", "GitHub Token 无效或缺少 gist 权限。");
  }
  if (!res.ok) throw new SyncError("NETWORK_OR_HTTP", `上传加密同步数据失败（HTTP ${res.status}）。`);
  const created = (await res.json()) as { id: string };
  return validateGistId(created.id || gistId);
}

/* ---------- shared merge & backup builder ---------- */

async function mergeLocalAndRemote(
  remote: SyncEnvelope | null,
  onDecksUpdated?: (decks: CustomDeckRecord[]) => void,
): Promise<{
  envelope: SyncEnvelope;
  totalCards: number;
  deckCount: number;
  decksChanged: boolean;
}> {
  applyingRemoteSync = true;
  try {
    const mergedDeleted: Record<string, number> = { ...(remote?.deletedDecks ?? {}) };
    for (const [id, ts] of Object.entries(loadDeletedDecks())) {
      if (!mergedDeleted[id] || ts > mergedDeleted[id]) mergedDeleted[id] = ts;
    }
    saveDeletedDecks(mergedDeleted);

    const localDecks = await loadCustomDecks();
    const { decks: mergedDecks, idAliases } = mergeCustomDecksWithAliases(
      localDecks,
      remote?.customDecks ?? [],
      mergedDeleted,
    );
    const decksChanged = JSON.stringify(mergedDecks) !== JSON.stringify(localDecks);
    if (decksChanged) {
      await saveCustomDecks(mergedDecks);
      onDecksUpdated?.(mergedDecks);
    }

    const localSettings = store.get().settings;
    const localTs = loadSettingsTs();
    const remoteTs = remote?.settingsUpdatedAt ?? remote?.updatedAt ?? 0;
    const { patch: settingsPatch, effectiveTs } = mergeLearningSettings(
      localSettings,
      localTs,
      remote?.settings,
      remoteTs,
      idAliases,
    );
    if (settingsPatch) {
      store.settings(settingsPatch);
      saveSettingsTs(effectiveTs);
    }

    const localIds = await collectLocalDatasetIds(localDecks);
    const rawAllIds = new Set<string>([
      ...localIds,
      ...mergedDecks.map((d) => d.id),
      ...Object.keys(remote?.datasets ?? {}),
    ]);

    const mergedDatasets: Record<string, Progress> = {};
    for (const rawId of rawAllIds) {
      const canonicalId = idAliases[rawId] ?? rawId;
      if (mergedDeleted[canonicalId] && !mergedDecks.some((d) => d.id === canonicalId)) continue;
      const localP = await readDatasetProgress(rawId);
      const remoteRaw = remote?.datasets?.[rawId];
      const combined = remoteRaw
        ? mergeProgress(localP, sanitizeProgress(remoteRaw, canonicalId))
        : { ...localP, datasetId: canonicalId };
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

    return {
      envelope,
      totalCards,
      deckCount: mergedDecks.length,
      decksChanged,
    };
  } finally {
    applyingRemoteSync = false;
  }
}

function runSerialized<T>(task: () => Promise<T>): Promise<T> {
  const prev = activeSyncLock ?? Promise.resolve();
  const next = prev.then(task, task);
  activeSyncLock = next.catch(() => {});
  return next;
}

/* ---------- primary two-way sync ---------- */

export interface SyncResult {
  gistId: string;
  syncedAt: number;
  totalCards: number;
  deckCount: number;
  decksChanged: boolean;
  encrypted: boolean;
}

/**
 * Two-way lossless sync with a private GitHub Gist.
 * Enforces anti-downgrade, concurrency serialization, and disconnect epoch guards.
 */
export async function syncWithGist(
  cfg: GistSyncConfig,
  onDecksUpdated?: (decks: CustomDeckRecord[]) => void,
  options?: { kdfIterations?: number },
): Promise<SyncResult> {
  return runSerialized(async () => {
    const startEpoch = syncEpoch;
    const token = cfg.token.trim() || getEffectiveToken(cfg);
    const passphrase = cfg.passphrase ?? getEffectivePassphrase(cfg);
    const gistId = cfg.gistId.trim();

    if (!token) throw new SyncError("AUTH_FAILED", "请先填写 GitHub Token（仅勾选 gist 权限）。");
    flush();

    try {
      let remoteRead: RemoteGistRead = { kind: "empty", envelope: null };
      if (gistId) {
        remoteRead = await fetchRemoteGist(token, gistId, passphrase);
      }

      if (syncEpoch !== startEpoch) {
        throw new SyncError("DISCONNECTED_DURING_SYNC", "同步已被断开操作取消。");
      }

      // Prevent silently overwriting a legacy plaintext Gist with ciphertext (Git history would stay plaintext).
      if (cfg.encryptionEnabled && remoteRead.kind === "plaintext") {
        throw new SyncError(
          "LEGACY_MIGRATION_REQUIRED",
          "当前 Gist 包含旧版明文历史记录。为防止历史提交残留明文，请使用「安全迁移到全新加密 Gist」功能。",
        );
      }

      const useEncryption = remoteRead.kind === "encrypted" || cfg.encryptionEnabled;
      if (useEncryption && !passphrase) {
        throw new SyncError("ENCRYPTED_DOWNGRADE_BLOCKED", "已启用端到端加密，请输入加密口令后再同步。");
      }

      const { envelope, totalCards, deckCount, decksChanged } = await mergeLocalAndRemote(
        remoteRead.envelope,
        onDecksUpdated,
      );

      if (syncEpoch !== startEpoch) {
        throw new SyncError("DISCONNECTED_DURING_SYNC", "同步已被断开操作取消。");
      }

      let finalGistId: string;
      if (useEncryption) {
        const encrypted = await encryptPayload(
          JSON.stringify(envelope),
          passphrase,
          options?.kdfIterations ?? DEFAULT_KDF_ITERATIONS,
        );
        finalGistId = await uploadEncryptedEnvelope(token, gistId, encrypted);
      } else {
        finalGistId = await uploadPlaintextEnvelope(token, gistId, envelope);
      }

      if (syncEpoch !== startEpoch) {
        throw new SyncError("DISCONNECTED_DURING_SYNC", "同步已被断开操作取消。");
      }

      saveSyncConfig({
        ...cfg,
        token,
        passphrase,
        gistId: finalGistId,
        encryptionEnabled: useEncryption,
        lastSyncedAt: envelope.updatedAt,
      });

      return {
        gistId: finalGistId,
        syncedAt: envelope.updatedAt,
        totalCards,
        deckCount,
        decksChanged,
        encrypted: useEncryption,
      };
    } catch (e) {
      if (e instanceof SyncError || e instanceof SyncCryptoError) throw e;
      const msg = e instanceof Error ? e.message : "同步失败，请检查网络连接。";
      throw new SyncError("NETWORK_OR_HTTP", sanitizeErrorText(msg, [token, passphrase]));
    }
  });
}

/* ---------- safe 8-step legacy plaintext -> brand-new encrypted Gist migration ---------- */

export interface MigrationResult {
  oldGistId: string;
  newGistId: string;
  syncedAt: number;
  totalCards: number;
  deckCount: number;
  /** Complete local backup JSON (contains zero Token or passphrase). */
  backupJson: string;
  verified: boolean;
}

/**
 * Safely migrate a legacy plaintext Gist to a brand-new Secret Gist whose commit #1 is ciphertext:
 * 1. Read old plaintext Gist (never modifies or deletes it).
 * 2. Losslessly merge with local progress, custom decks, and settings.
 * 3. Produce a complete local backup snapshot (no secrets).
 * 4. Encrypt with AES-256-GCM (PBKDF2-HMAC-SHA256, 600,000 iterations).
 * 5. Create a brand-new Secret Gist (`public: false`).
 * 6. Verify by fetching the new Gist back from GitHub, decrypting, and confirming integrity.
 * 7. Update local config to the new Gist ID with encryptionEnabled = true.
 */
export async function migratePlaintextGistToEncrypted(
  cfg: GistSyncConfig,
  passphrase: string,
  onDecksUpdated?: (decks: CustomDeckRecord[]) => void,
  options?: { kdfIterations?: number },
): Promise<MigrationResult> {
  return runSerialized(async () => {
    const startEpoch = syncEpoch;
    const token = cfg.token.trim() || getEffectiveToken(cfg);
    const oldGistId = cfg.gistId.trim();
    if (!token) throw new SyncError("AUTH_FAILED", "请先填写 GitHub Token（仅勾选 gist 权限）。");
    if (!passphrase) throw new SyncCryptoError("PASSPHRASE_REQUIRED", "请先设置用于端到端加密的口令。");
    flush();

    try {
      let remoteEnvelope: SyncEnvelope | null = null;
      if (oldGistId) {
        const read = await fetchRemoteGist(token, oldGistId, passphrase);
        remoteEnvelope = read.envelope;
      }

      if (syncEpoch !== startEpoch) {
        throw new SyncError("DISCONNECTED_DURING_SYNC", "迁移已被断开操作取消。");
      }

      const { envelope, totalCards, deckCount } = await mergeLocalAndRemote(remoteEnvelope, onDecksUpdated);

      // Step 3: Complete local backup JSON (guaranteed zero Token/passphrase).
      const backupJson = JSON.stringify(
        {
          app: "word-atlas-full-backup",
          version: 1,
          exportedAt: new Date(envelope.updatedAt).toISOString(),
          datasets: envelope.datasets,
          customDecks: envelope.customDecks,
          settings: envelope.settings,
        },
        null,
        2,
      );

      // Step 4: Encrypt merged payload with AES-256-GCM.
      const encrypted = await encryptPayload(
        JSON.stringify(envelope),
        passphrase,
        options?.kdfIterations ?? DEFAULT_KDF_ITERATIONS,
      );

      if (syncEpoch !== startEpoch) {
        throw new SyncError("DISCONNECTED_DURING_SYNC", "迁移已被断开操作取消。");
      }

      // Step 5: Create a BRAND-NEW Secret Gist (pass empty gistId -> POST /gists, public: false).
      const newGistId = await uploadEncryptedEnvelope(token, "", encrypted);

      // Step 6: Verify round-trip download & decryption from the newly created Gist.
      const verifyRead = await fetchRemoteGist(token, newGistId, passphrase);
      if (
        verifyRead.kind !== "encrypted" ||
        !verifyRead.envelope ||
        verifyRead.envelope.updatedAt !== envelope.updatedAt ||
        Object.keys(verifyRead.envelope.datasets).length !== Object.keys(envelope.datasets).length
      ) {
        throw new SyncError(
          "VERIFICATION_FAILED",
          "新加密 Gist 回读解密校验失败，已保留本地数据与旧 Gist，未切换 Gist ID。",
        );
      }

      if (syncEpoch !== startEpoch) {
        throw new SyncError("DISCONNECTED_DURING_SYNC", "迁移已被断开操作取消。");
      }

      // Step 7: Switch local config to the verified new encrypted Gist ID.
      saveSyncConfig({
        ...cfg,
        token,
        passphrase,
        gistId: newGistId,
        encryptionEnabled: true,
        lastSyncedAt: envelope.updatedAt,
      });

      return {
        oldGistId,
        newGistId,
        syncedAt: envelope.updatedAt,
        totalCards,
        deckCount,
        backupJson,
        verified: true,
      };
    } catch (e) {
      if (e instanceof SyncError || e instanceof SyncCryptoError) throw e;
      const msg = e instanceof Error ? e.message : "迁移失败，请检查网络连接。";
      throw new SyncError("NETWORK_OR_HTTP", sanitizeErrorText(msg, [token, passphrase]));
    }
  });
}

/**
 * Forgot-passphrase safe recovery: never overwrites the old unreadable encrypted Gist.
 * Creates a brand-new encrypted Secret Gist from verified local data using a new passphrase.
 */
export async function recreateEncryptedGistFromLocal(
  cfg: GistSyncConfig,
  newPassphrase: string,
  onDecksUpdated?: (decks: CustomDeckRecord[]) => void,
  options?: { kdfIterations?: number },
): Promise<MigrationResult> {
  return migratePlaintextGistToEncrypted({ ...cfg, gistId: "" }, newPassphrase, onDecksUpdated, options);
}
