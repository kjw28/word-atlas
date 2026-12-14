import { webcrypto } from "node:crypto";
if (!globalThis.crypto) Object.defineProperty(globalThis, "crypto", { value: webcrypto });
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CustomDeckRecord } from "../atlas/custom";
import { encryptPayload, MIN_KDF_ITERATIONS, SyncCryptoError } from "./crypto";
import type { CardState } from "./srs";
import { defaultSettings, emptyProgress, store, type ActiveSession } from "./store";
import {
  assertTrustedGitHubApiUrl,
  assertTrustedRawUrl,
  disconnectSync,
  ENCRYPTED_GIST_FILENAME,
  getEffectivePassphrase,
  getEffectiveToken,
  LEGACY_GIST_FILENAME,
  loadSyncConfig,
  lockEncryption,
  mergeCustomDecks,
  mergeCustomDecksWithAliases,
  mergeLearningSettings,
  mergeProgress,
  mergeSession,
  migratePlaintextGistToEncrypted,
  saveSyncConfig,
  SYNC_CONFIG_KEY,
  SyncError,
  syncWithGist,
  validateGistId,
} from "./sync";

const mkCard = (seen: number, last: number, reps: number): CardState => ({
  due: last + 86400_000,
  s: 3,
  d: 5,
  el: 0,
  sd: 1,
  ls: 0,
  reps,
  lapses: 0,
  st: 2,
  last,
  seen,
});

function installMockStorage() {
  const map = new Map<string, string>();
  const mock = {
    get length() {
      return map.size;
    },
    key(i: number) {
      return [...map.keys()][i] ?? null;
    },
    getItem(k: string) {
      return map.has(k) ? map.get(k)! : null;
    },
    setItem(k: string, v: string) {
      map.set(k, String(v));
    },
    removeItem(k: string) {
      map.delete(k);
    },
    clear() {
      map.clear();
    },
  };
  const prev = (globalThis as { localStorage?: unknown }).localStorage;
  (globalThis as { localStorage?: unknown }).localStorage = mock;
  return {
    map,
    restore() {
      (globalThis as { localStorage?: unknown }).localStorage = prev;
    },
  };
}

test("mergeProgress keeps newer card per word and unions bookmarks, known, days, and revlog", () => {
  const local = {
    ...emptyProgress("word-atlas-open"),
    cards: {
      w1: mkCard(1000, 5000, 3),
      w2: mkCard(1000, 2000, 1),
      wLocalOnly: mkCard(3000, 3000, 1),
    },
    bookmarks: ["w1"],
    known: ["k1"],
    days: { "2026-12-14": { n: 10, r: 12, c: 11, t: 300 } },
    revlog: [{ id: "w1", g: 3 as const, at: 5000 }],
  };
  const remote = {
    ...emptyProgress("word-atlas-open"),
    cards: {
      w1: mkCard(1000, 4000, 2),
      w2: mkCard(1000, 9000, 4),
      wRemoteOnly: mkCard(6000, 6000, 1),
    },
    bookmarks: ["w2"],
    known: ["k2"],
    days: { "2026-12-14": { n: 5, r: 20, c: 18, t: 120 }, "2026-12-13": { n: 8, r: 8, c: 7, t: 200 } },
    revlog: [{ id: "w2", g: 4 as const, at: 9000 }],
  };

  const merged = mergeProgress(local, remote);
  assert.equal(Object.keys(merged.cards).length, 4);
  assert.equal(merged.cards.w1.last, 5000);
  assert.equal(merged.cards.w2.last, 9000);
  assert.deepEqual(merged.bookmarks, ["w1", "w2"]);
  assert.deepEqual(merged.known, ["k1", "k2"]);
  assert.deepEqual(merged.days["2026-12-14"], { n: 10, r: 20, c: 18, t: 300 });
  assert.deepEqual(merged.days["2026-12-13"], { n: 8, r: 8, c: 7, t: 200 });
  assert.equal(merged.revlog?.length, 2);
});

test("mergeCustomDecks deduplicates AWL imported separately on Mac & iPhone and respects deletions", () => {
  const macAwl: CustomDeckRecord = { id: "custom:academic-word-list-awl-mac", name: "Academic Word List (AWL)", createdAt: 100, items: [{ word: "analyse" }] };
  const iosAwl: CustomDeckRecord = { id: "custom:academic-word-list-awl-ios", name: "Academic Word List (AWL)", createdAt: 200, items: [{ word: "analyse" }] };
  const gre: CustomDeckRecord = { id: "custom:gre-2", name: "GRE", createdAt: 300, items: [{ word: "ephemeral" }] };

  const { decks, idAliases } = mergeCustomDecksWithAliases([macAwl], [iosAwl, gre], { "custom:gre-2": 400 });
  assert.equal(decks.length, 1);
  assert.equal(decks[0].id, "custom:awl-570");
  assert.equal(idAliases[macAwl.id], "custom:awl-570");
  assert.equal(idAliases[iosAwl.id], "custom:awl-570");

  assert.equal(mergeCustomDecks([macAwl], [iosAwl, gre]).length, 2);
});

test("mergeSession resumes mid-session at the furthest step across devices", () => {
  const s1: ActiveSession = { id: "s100", started: 100, steps: [{ id: "a", kind: "intro" }, { id: "a", kind: "meaning" }], index: 1, graded: {}, newIds: ["a"], reviewIds: [] };
  const s1Further: ActiveSession = { ...s1, index: 2, graded: { a: 3 }, finished: 200 };
  const s2Newer: ActiveSession = { id: "s300", started: 300, steps: [{ id: "b", kind: "intro" }], index: 0, graded: {}, newIds: ["b"], reviewIds: [] };

  assert.equal(mergeSession(s1, s1Further)?.finished, 200);
  assert.equal(mergeSession(s1Further, s2Newer)?.id, "s300");
  assert.equal(mergeSession(null, s2Newer)?.id, "s300");
});

test("mergeLearningSettings adopts newer startLevel, dailyNew, and canonical dataset while keeping local theme", () => {
  const local = { ...defaultSettings, startLevel: 0, dailyNew: 10, theme: "dark" as const };
  const remote = { startLevel: 3, dailyNew: 25, retention: 0.95, accent: "us" as const, spell: false, dataset: "custom:old-awl" };

  const { patch } = mergeLearningSettings(local, 1000, remote, 2000, { "custom:old-awl": "custom:awl-570" });
  assert.equal(patch?.startLevel, 3);
  assert.equal(patch?.dailyNew, 25);
  assert.equal(patch?.retention, 0.95);
  assert.equal(patch?.accent, "us");
  assert.equal(patch?.spell, false);
  assert.equal(patch?.dataset, "custom:awl-570");
  assert.equal("theme" in (patch ?? {}), false);

  const stale = mergeLearningSettings(local, 5000, remote, 2000);
  assert.equal(stale.patch, null);
});

test("URL and Gist ID validators block path traversal, non-HTTPS, and untrusted hosts", () => {
  assert.equal(validateGistId("a1b2c3d4e5f60718"), "a1b2c3d4e5f60718");
  assert.throws(() => validateGistId("../users/evil"), SyncError);
  assert.throws(() => validateGistId("short"), SyncError);
  assert.throws(() => validateGistId("zzzzzzzzzzzzzzzz"), SyncError);

  assert.equal(assertTrustedGitHubApiUrl("https://api.github.com/gists"), "https://api.github.com/gists");
  assert.equal(
    assertTrustedGitHubApiUrl("https://api.github.com/gists/a1b2c3d4e5f60718"),
    "https://api.github.com/gists/a1b2c3d4e5f60718",
  );
  assert.throws(() => assertTrustedGitHubApiUrl("http://api.github.com/gists"), SyncError);
  assert.throws(() => assertTrustedGitHubApiUrl("https://evil.example/gists"), SyncError);
  assert.throws(() => assertTrustedGitHubApiUrl("https://api.github.com/user"), SyncError);

  assert.equal(
    assertTrustedRawUrl("https://gist.githubusercontent.com/user/a1b2c3d4/raw/file.json"),
    "https://gist.githubusercontent.com/user/a1b2c3d4/raw/file.json",
  );
  assert.throws(() => assertTrustedRawUrl("http://gist.githubusercontent.com/a"), SyncError);
  assert.throws(() => assertTrustedRawUrl("https://evil.example/raw.json"), SyncError);
});

test("security modes (strict / safe / convenient) and disconnectSync isolate persistence cleanly", () => {
  const ls = installMockStorage();
  try {
    disconnectSync();

    // Strict mode: neither token nor passphrase is persisted in localStorage
    saveSyncConfig({
      token: "ghp_testtoken1234567890",
      gistId: "a1b2c3d4e5f60718",
      autoSync: true,
      securityMode: "strict",
      encryptionEnabled: true,
      passphrase: "my-secret-passphrase",
    });
    const rawStrict = JSON.parse(ls.map.get(SYNC_CONFIG_KEY) || "{}");
    assert.equal(rawStrict.token, undefined);
    assert.equal(rawStrict.passphrase, undefined);
    assert.equal(rawStrict.autoSync, false);
    assert.equal(getEffectiveToken(), "ghp_testtoken1234567890");
    assert.equal(getEffectivePassphrase(), "my-secret-passphrase");

    // Safe mode: token persisted, passphrase memory-only
    saveSyncConfig({
      token: "ghp_testtoken1234567890",
      gistId: "a1b2c3d4e5f60718",
      autoSync: true,
      securityMode: "safe",
      encryptionEnabled: true,
      passphrase: "my-secret-passphrase",
    });
    const rawSafe = JSON.parse(ls.map.get(SYNC_CONFIG_KEY) || "{}");
    assert.equal(rawSafe.token, "ghp_testtoken1234567890");
    assert.equal(rawSafe.passphrase, undefined);
    lockEncryption();
    assert.equal(getEffectivePassphrase(), "");

    // Disconnect removes localStorage key completely & wipes memory
    disconnectSync();
    assert.equal(ls.map.has(SYNC_CONFIG_KEY), false);
    assert.equal(getEffectiveToken(), "");
    assert.equal(getEffectivePassphrase(), "");
    assert.equal(loadSyncConfig().token, "");
  } finally {
    disconnectSync();
    ls.restore();
  }
});

test("encrypted sync enforces anti-downgrade, never leaks token, and aborts without data loss on wrong passphrase", async () => {
  const ls = installMockStorage();
  const origFetch = globalThis.fetch;
  try {
    disconnectSync();
    store.progress(() => ({
      ...emptyProgress("word-atlas-open"),
      cards: { local_word: mkCard(1000, 2000, 1) },
    }));

    const remotePlain = JSON.stringify({
      app: "word-atlas-sync",
      version: 1,
      updatedAt: 5000,
      datasets: {
        "word-atlas-open": {
          ...emptyProgress("word-atlas-open"),
          cards: { remote_word: mkCard(3000, 4000, 2) },
        },
      },
      customDecks: [],
    });
    const remoteEncrypted = await encryptPayload(remotePlain, "correct-passphrase-1", MIN_KDF_ITERATIONS);

    let patchCalled = 0;
    const seenFetchOpts: RequestInit[] = [];
    let uploadedBody = "";

    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      seenFetchOpts.push(init ?? {});
      if (init?.method === "PATCH" || init?.method === "POST") {
        patchCalled++;
        uploadedBody = String(init.body ?? "");
        return new Response(JSON.stringify({ id: "abcdef1234567890" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          id: "abcdef1234567890",
          files: {
            [ENCRYPTED_GIST_FILENAME]: { content: JSON.stringify(remoteEncrypted) },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const baseCfg = {
      token: "ghp_secret_never_upload_123456",
      gistId: "abcdef1234567890",
      autoSync: false,
      securityMode: "safe" as const,
      encryptionEnabled: false, // Even if local flag is false, remote encrypted MUST block downgrade!
    };

    // 1. Empty passphrase -> blocked, zero PATCH, local progress untouched
    await assert.rejects(
      () => syncWithGist({ ...baseCfg, passphrase: "" }, undefined, { kdfIterations: MIN_KDF_ITERATIONS }),
      (e: unknown) => e instanceof SyncError && e.code === "ENCRYPTED_DOWNGRADE_BLOCKED",
    );
    assert.equal(patchCalled, 0);
    assert.ok(store.get().progress.cards.local_word);

    // 2. Wrong passphrase -> SyncCryptoError, zero PATCH, local progress untouched
    await assert.rejects(
      () => syncWithGist({ ...baseCfg, passphrase: "wrong-passphrase" }, undefined, { kdfIterations: MIN_KDF_ITERATIONS }),
      (e: unknown) => e instanceof SyncCryptoError && e.code === "WRONG_PASSPHRASE_OR_TAMPERED",
    );
    assert.equal(patchCalled, 0);
    assert.ok(store.get().progress.cards.local_word);

    // 3. Correct passphrase -> succeeds, merges both cards, uploads ciphertext only, zero Token in body
    const res = await syncWithGist(
      { ...baseCfg, passphrase: "correct-passphrase-1" },
      undefined,
      { kdfIterations: MIN_KDF_ITERATIONS },
    );
    assert.equal(res.encrypted, true);
    assert.equal(patchCalled, 1);
    assert.ok(store.get().progress.cards.local_word);
    assert.ok(store.get().progress.cards.remote_word);
    assert.equal(uploadedBody.includes("ghp_secret_never_upload_123456"), false);
    assert.equal(uploadedBody.includes("local_word"), false);
    assert.equal(uploadedBody.includes('"public":false'), true);

    // Verify fetch hardening options on every request
    for (const opt of seenFetchOpts) {
      assert.equal(opt.credentials, "omit");
      assert.equal(opt.referrerPolicy, "no-referrer");
      assert.equal(opt.redirect, "error");
    }
  } finally {
    disconnectSync();
    globalThis.fetch = origFetch;
    ls.restore();
  }
});

test("migratePlaintextGistToEncrypted creates brand-new Secret Gist, never modifies old Gist, verifies decryption, and exports secret-free backup", async () => {
  const ls = installMockStorage();
  const origFetch = globalThis.fetch;
  try {
    disconnectSync();
    const oldGistId = "1111111122222222";
    const newGistId = "9999999988888888";
    const legacyEnvelope = {
      app: "word-atlas-sync",
      version: 1,
      updatedAt: 7000,
      datasets: {
        "word-atlas-open": {
          ...emptyProgress("word-atlas-open"),
          cards: { legacy_word: mkCard(1000, 7000, 3) },
        },
      },
      customDecks: [],
    };

    const gists: Record<string, { files: Record<string, { content: string }> }> = {
      [oldGistId]: {
        files: { [LEGACY_GIST_FILENAME]: { content: JSON.stringify(legacyEnvelope) } },
      },
    };
    const methods: string[] = [];

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      methods.push(`${method} ${url}`);
      if (method === "POST" && url === "https://api.github.com/gists") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        assert.equal(body.public, false);
        assert.ok(body.files[ENCRYPTED_GIST_FILENAME]);
        gists[newGistId] = { files: body.files };
        return new Response(JSON.stringify({ id: newGistId }), { status: 201 });
      }
      if (method === "GET") {
        const id = url.split("/").pop()!;
        const hit = gists[id];
        if (!hit) return new Response("not found", { status: 404 });
        return new Response(JSON.stringify({ id, files: hit.files }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    }) as typeof fetch;

    const mig = await migratePlaintextGistToEncrypted(
      {
        token: "ghp_mig_token_1234567890",
        gistId: oldGistId,
        autoSync: false,
        securityMode: "safe",
        encryptionEnabled: true,
      },
      "new-e2ee-passphrase-2026",
      undefined,
      { kdfIterations: MIN_KDF_ITERATIONS },
    );

    assert.equal(mig.oldGistId, oldGistId);
    assert.equal(mig.newGistId, newGistId);
    assert.equal(mig.verified, true);
    assert.equal(methods.some((m) => m.startsWith("PATCH") || m.startsWith("DELETE")), false);
    assert.equal(mig.backupJson.includes("ghp_mig_token_1234567890"), false);
    assert.equal(mig.backupJson.includes("new-e2ee-passphrase-2026"), false);
    assert.equal(mig.backupJson.includes("legacy_word"), true);
    assert.equal(loadSyncConfig().gistId, newGistId);
    assert.equal(loadSyncConfig().encryptionEnabled, true);
  } finally {
    disconnectSync();
    globalThis.fetch = origFetch;
    ls.restore();
  }
});
