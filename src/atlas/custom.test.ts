import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCustomAtlas, createDeckId, isCustomDatasetId, parseWordList } from "./custom";
import { MEDIA, type Atlas, type Entry, type WordRef } from "./types";

function makeOpenAtlas(): Atlas {
  const words: WordRef[] = [
    { id: "analyze", word: "analyze", zh: "v. 分析", ipa: "/ˈænəlaɪz/", cefr: 2, topic: 0, media: MEDIA.img | MEDIA.uk | MEDIA.us, order: 0 },
    { id: "principle", word: "principle", zh: "n. 原则", ipa: "/ˈprɪnsəpəl/", cefr: 3, topic: 0, media: MEDIA.img | MEDIA.uk, order: 1 },
  ];
  const entries = new Map<string, Entry>([
    [
      "analyze",
      {
        id: "analyze",
        w: "analyze",
        uk: "/ˈænəlaɪz/",
        us: "/ˈænəlaɪz/",
        senses: [{ pos: "v.", zh: "分析", en: "Examine in detail." }],
        ex: [{ en: "We analyze the data.", zh: "我们分析数据。" }],
        col: [],
        fam: [],
        syn: [],
        ant: [],
        tip: "",
        cefr: "B1",
        topic: "thinking",
        m: MEDIA.img | MEDIA.uk | MEDIA.us,
      },
    ],
    [
      "principle",
      {
        id: "principle",
        w: "principle",
        uk: "/ˈprɪnsəpəl/",
        us: "/ˈprɪnsəpəl/",
        senses: [{ pos: "n.", zh: "原则", en: "A fundamental rule." }],
        ex: [{ en: "Stick to the principle.", zh: "坚持原则。" }],
        col: [],
        fam: [],
        syn: [],
        ant: [],
        tip: "",
        cefr: "B2",
        topic: "thinking",
        m: MEDIA.img | MEDIA.uk,
      },
    ],
  ]);
  return {
    id: "word-atlas-open",
    name: "词光开放图鉴",
    kind: "open",
    count: words.length,
    examples: 2,
    illustrated: 2,
    topics: [["thinking", "思维"]],
    cefr: ["A1", "A2", "B1", "B2", "C1", "C2"],
    words,
    byId: new Map(words.map((w) => [w.id, w])),
    byWord: new Map(words.map((w) => [w.word.toLowerCase(), w])),
    peek: (id) => entries.get(id),
    entry: async (id) => {
      const e = entries.get(id);
      if (!e) throw new Error("not found");
      return e;
    },
    img: (ref) => `img/${ref.id}.webp`,
    audio: (ref, kind) => `audio/${kind}/${ref.id}.mp3`,
  };
}

test("parseWordList parses plain text, comments, numbering, and deduplicates", () => {
  const txt = `
# Academic Word List
1. analyse
2. principle - 原则
analyse
paradigm: 范式
`;
  const { suggestedName, items } = parseWordList(txt, "awl.txt");
  assert.equal(suggestedName, "awl");
  assert.deepEqual(
    items.map((i) => [i.word, i.zh]),
    [
      ["analyse", undefined],
      ["principle", "原则"],
      ["paradigm", "范式"],
    ],
  );
});

test("parseWordList parses CSV with headers and quoted commas", () => {
  const csv = `word,pos,zh,en,ipa,tip
paradigm,n.,"范式，模式","A typical pattern, framework.",/ˈpærədaɪm/,Sublist 7
principle,,,,,Sublist 1`;
  const { items } = parseWordList(csv, "awl-570.csv");
  assert.equal(items.length, 2);
  assert.equal(items[0].zh, "范式，模式");
  assert.equal(items[0].en, "A typical pattern, framework.");
  assert.equal(items[1].word, "principle");
});

test("parseWordList parses JSON arrays and objects", () => {
  const json = JSON.stringify({
    name: "My AWL",
    words: ["principle", { word: "paradigm", zh: "范式", pos: "n." }],
  });
  const { suggestedName, items } = parseWordList(json, "list.json");
  assert.equal(suggestedName, "My AWL");
  assert.equal(items.length, 2);
  assert.equal(items[1].zh, "范式");
});

test("buildCustomAtlas reuses open atlas entries (including UK/US spelling) and synthesizes new words", async () => {
  const open = makeOpenAtlas();
  const id = createDeckId("AWL 570", 1700000000000);
  assert.equal(isCustomDatasetId(id), true);

  const { atlas, matched, customOnly } = buildCustomAtlas(
    {
      id,
      name: "AWL 570",
      createdAt: 1700000000000,
      items: [
        { word: "analyse" }, // UK spelling -> matches US "analyze" in open atlas
        { word: "paradigm", pos: "n.", zh: "范式；典范", ipa: "/ˈpærədaɪm/" },
      ],
    },
    open,
  );

  assert.equal(atlas.kind, "custom");
  assert.equal(atlas.count, 2);
  assert.equal(matched, 1);
  assert.equal(customOnly, 1);

  const matchedRef = atlas.words[0];
  assert.equal(matchedRef.id, "analyze");
  assert.equal(atlas.img(matchedRef), "img/analyze.webp");
  assert.equal(atlas.audio(matchedRef, "uk"), "audio/uk/analyze.mp3");

  const customRef = atlas.words[1];
  assert.equal(customRef.word, "paradigm");
  assert.equal(atlas.img(customRef), null);
  assert.equal(atlas.audio(customRef, "uk"), null);
  const customEntry = await atlas.entry(customRef.id);
  assert.equal(customEntry.senses[0].zh, "范式；典范");
  assert.equal(customEntry.uk, "/ˈpærədaɪm/");
});
