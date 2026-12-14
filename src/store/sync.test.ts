import assert from "node:assert/strict";
import { test } from "node:test";
import type { CustomDeckRecord } from "../atlas/custom";
import type { CardState } from "./srs";
import { defaultSettings, emptyProgress, type ActiveSession } from "./store";
import { mergeCustomDecks, mergeCustomDecksWithAliases, mergeLearningSettings, mergeProgress, mergeSession } from "./sync";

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

  // Older remote does not overwrite newer local settings
  const stale = mergeLearningSettings(local, 5000, remote, 2000);
  assert.equal(stale.patch, null);
});
