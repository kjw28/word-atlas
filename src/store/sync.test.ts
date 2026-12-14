import assert from "node:assert/strict";
import { test } from "node:test";
import type { CustomDeckRecord } from "../atlas/custom";
import type { CardState } from "./srs";
import { emptyProgress } from "./store";
import { mergeCustomDecks, mergeProgress } from "./sync";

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
      w1: mkCard(1000, 5000, 3), // newer on local
      w2: mkCard(1000, 2000, 1), // older on local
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
      w1: mkCard(1000, 4000, 2), // older on remote
      w2: mkCard(1000, 9000, 4), // newer on remote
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

test("mergeCustomDecks preserves decks created on both devices without duplicates", () => {
  const d1: CustomDeckRecord = { id: "custom:awl-1", name: "AWL", createdAt: 100, items: [{ word: "analyse" }] };
  const d2: CustomDeckRecord = { id: "custom:gre-2", name: "GRE", createdAt: 200, items: [{ word: "ephemeral" }] };
  const merged = mergeCustomDecks([d1], [d1, d2]);
  assert.deepEqual(
    merged.map((d) => d.id),
    ["custom:gre-2", "custom:awl-1"],
  );
});
