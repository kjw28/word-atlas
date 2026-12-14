import { idbAvailable, idbGet, idbPut } from "../store/idb";
import type { Atlas, Entry, Sense, WordRef } from "./types";

export const CUSTOM_PREFIX = "custom:";
const DECKS_KEY = "word-atlas:custom-decks:v1";

export interface CustomWordItem {
  word: string;
  pos?: string;
  zh?: string;
  en?: string;
  ipa?: string;
  example?: string;
  exampleZh?: string;
  tip?: string;
  cefr?: string;
  topic?: string;
}

export interface CustomDeckRecord {
  id: string;
  name: string;
  createdAt: number;
  items: CustomWordItem[];
}

export interface CustomBuildResult {
  atlas: Atlas;
  matched: number;
  customOnly: number;
}

export function isCustomDatasetId(id: string): boolean {
  return id.startsWith(CUSTOM_PREFIX) && id.length > CUSTOM_PREFIX.length && id.length <= 80;
}

const UK_US_FALLBACK: Record<string, string> = {
  analyse: "analyze",
  analyze: "analyse",
  labour: "labor",
  labor: "labour",
  maximise: "maximize",
  maximize: "maximise",
  minimise: "minimize",
  minimize: "minimise",
  licence: "license",
  license: "licence",
  utilise: "utilize",
  utilize: "utilise",
  colour: "color",
  color: "colour",
  behaviour: "behavior",
  behavior: "behaviour",
  centre: "center",
  center: "centre",
  programme: "program",
  program: "programme",
  organise: "organize",
  organize: "organise",
  recognise: "recognize",
  recognize: "recognise",
  realise: "realize",
  realize: "realise",
  emphasise: "emphasize",
  emphasize: "emphasise",
  prioritise: "prioritize",
  prioritize: "prioritise",
};

function findInOpen(open: Atlas, rawWord: string): WordRef | undefined {
  const key = rawWord.trim().toLowerCase();
  if (!key) return undefined;
  const direct = open.byWord.get(key);
  if (direct) return direct;
  const alt = UK_US_FALLBACK[key];
  if (alt) {
    const hit = open.byWord.get(alt);
    if (hit) return hit;
  }
  if (key.endsWith("ise")) {
    const hit = open.byWord.get(`${key.slice(0, -3)}ize`);
    if (hit) return hit;
  } else if (key.endsWith("ize")) {
    const hit = open.byWord.get(`${key.slice(0, -3)}ise`);
    if (hit) return hit;
  }
  return undefined;
}

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 36) || "deck"
  );
}

export function createDeckId(name: string, now = Date.now()): string {
  return `${CUSTOM_PREFIX}${slugify(name)}-${now.toString(36)}`;
}

/* ---------- CSV / TSV / TXT / JSON parser ---------- */

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

const HEADER_ALIASES: Record<string, keyof CustomWordItem> = {
  word: "word",
  w: "word",
  headword: "word",
  term: "word",
  vocab: "word",
  vocabulary: "word",
  pos: "pos",
  partofspeech: "pos",
  zh: "zh",
  meaning: "zh",
  cn: "zh",
  chinese: "zh",
  translation: "zh",
  gloss: "zh",
  en: "en",
  definition: "en",
  english: "en",
  ipa: "ipa",
  phonetic: "ipa",
  uk: "ipa",
  us: "ipa",
  example: "example",
  sentence: "example",
  ex: "example",
  examplezh: "exampleZh",
  example_zh: "exampleZh",
  sentencezh: "exampleZh",
  sentence_zh: "exampleZh",
  tip: "tip",
  note: "tip",
  notes: "tip",
  sublist: "tip",
  cefr: "cefr",
  level: "cefr",
  topic: "topic",
  category: "topic",
};

function dedupeItems(items: CustomWordItem[]): CustomWordItem[] {
  const seen = new Set<string>();
  const out: CustomWordItem[] = [];
  for (const raw of items) {
    const word = raw.word.trim();
    if (!word) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      word,
      pos: raw.pos?.trim() || undefined,
      zh: raw.zh?.trim() || undefined,
      en: raw.en?.trim() || undefined,
      ipa: raw.ipa?.trim() || undefined,
      example: raw.example?.trim() || undefined,
      exampleZh: raw.exampleZh?.trim() || undefined,
      tip: raw.tip?.trim() || undefined,
      cefr: raw.cefr?.trim() || undefined,
      topic: raw.topic?.trim() || undefined,
    });
  }
  return out;
}

function parseJsonDeck(raw: string): { name?: string; items: CustomWordItem[] } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  let name: string | undefined;
  let arr: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    arr = parsed;
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.name === "string" && obj.name.trim()) name = obj.name.trim();
    if (Array.isArray(obj.items)) arr = obj.items;
    else if (Array.isArray(obj.words)) arr = obj.words;
  }
  if (!arr) return null;

  const items: CustomWordItem[] = [];
  for (const row of arr) {
    if (typeof row === "string") {
      items.push({ word: row });
      continue;
    }
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const word = String(r.word ?? r.w ?? r.headword ?? r.term ?? "").trim();
    if (!word) continue;
    // Support native Word Atlas Entry shape as well as flat CustomWordItem
    const senses = Array.isArray(r.senses) ? (r.senses as Sense[]) : null;
    const exArr = Array.isArray(r.ex) ? (r.ex as { en?: string; zh?: string }[]) : null;
    items.push({
      word,
      pos: typeof r.pos === "string" ? r.pos : senses?.[0]?.pos,
      zh: typeof r.zh === "string" ? r.zh : typeof r.meaning === "string" ? r.meaning : senses?.[0]?.zh,
      en: typeof r.en === "string" ? r.en : typeof r.definition === "string" ? r.definition : senses?.[0]?.en,
      ipa: typeof r.ipa === "string" ? r.ipa : typeof r.uk === "string" ? r.uk : typeof r.us === "string" ? r.us : undefined,
      example: typeof r.example === "string" ? r.example : exArr?.[0]?.en,
      exampleZh: typeof r.exampleZh === "string" ? r.exampleZh : exArr?.[0]?.zh,
      tip: typeof r.tip === "string" ? r.tip : typeof r.note === "string" ? r.note : undefined,
      cefr: typeof r.cefr === "string" ? r.cefr : undefined,
      topic: typeof r.topic === "string" ? r.topic : undefined,
    });
  }
  return { name, items: dedupeItems(items) };
}

export function parseWordList(rawText: string, filename?: string): { suggestedName: string; items: CustomWordItem[] } {
  const clean = rawText.replace(/^\uFEFF/, "").trim();
  const baseName = filename ? filename.replace(/\.[^.]+$/, "").trim() : "自定义词书";

  if (!clean) return { suggestedName: baseName || "自定义词书", items: [] };

  if (clean.startsWith("[") || clean.startsWith("{")) {
    const fromJson = parseJsonDeck(clean);
    if (fromJson) return { suggestedName: fromJson.name || baseName || "自定义词书", items: fromJson.items };
  }

  const lines = clean
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("//"));

  if (!lines.length) return { suggestedName: baseName || "自定义词书", items: [] };

  const isTsv = lines[0].includes("\t");
  const isCsv = !isTsv && (lines[0].includes(",") || (filename ? /\.csv$/i.test(filename) : false));

  if (isTsv || isCsv) {
    const splitRow = (line: string) => (isTsv ? line.split("\t").map((c) => c.trim()) : parseCsvLine(line));
    const firstCols = splitRow(lines[0]);
    const mappedHeaders = firstCols.map((c) => HEADER_ALIASES[c.toLowerCase().replace(/[^a-z0-9_]/g, "")]);
    const hasHeader = mappedHeaders.includes("word");
    const dataLines = hasHeader ? lines.slice(1) : lines;

    const items: CustomWordItem[] = [];
    for (const line of dataLines) {
      const cols = splitRow(line);
      if (hasHeader) {
        const item: CustomWordItem = { word: "" };
        for (let i = 0; i < mappedHeaders.length; i++) {
          const field = mappedHeaders[i];
          if (field && cols[i]) item[field] = cols[i];
        }
        if (item.word) items.push(item);
      } else {
        const [word = "", zh = "", ipa = "", example = "", exampleZh = ""] = cols;
        if (word) items.push({ word, zh, ipa, example, exampleZh });
      }
    }
    return { suggestedName: baseName || "自定义词书", items: dedupeItems(items) };
  }

  // Plain text: one word per line, optionally "1. word - meaning" or "word: meaning"
  const items: CustomWordItem[] = [];
  for (const rawLine of lines) {
    const stripped = rawLine.replace(/^\d+[.)、\s]+/, "").trim();
    if (!stripped) continue;
    const sepMatch = stripped.match(/^([A-Za-z][A-Za-z' -]*?)\s*(?:[-–—:|｜])\s*(.+)$/);
    if (sepMatch) {
      items.push({ word: sepMatch[1].trim(), zh: sepMatch[2].trim() });
    } else {
      items.push({ word: stripped });
    }
  }
  return { suggestedName: baseName || "自定义词书", items: dedupeItems(items) };
}

/* ---------- build Atlas from CustomDeckRecord + open Atlas ---------- */

export function buildCustomAtlas(record: CustomDeckRecord, open: Atlas): CustomBuildResult {
  const customEntries = new Map<string, Entry>();
  const matchedIds = new Set<string>();
  const usedIds = new Set<string>();
  const words: WordRef[] = [];
  let matched = 0;
  let customOnly = 0;

  const cefrList = open.cefr.length ? open.cefr : ["A1", "A2", "B1", "B2", "C1", "C2"];
  const topicList = open.topics.length ? open.topics : ([["custom", "自定义"]] as [string, string][]);

  for (const item of record.items) {
    const hit = findInOpen(open, item.word);
    if (hit && !usedIds.has(hit.id)) {
      usedIds.add(hit.id);
      matchedIds.add(hit.id);
      matched++;
      words.push({
        ...hit,
        order: words.length,
      });
      continue;
    }

    // Create a clean synthetic entry for words not in the open atlas
    let baseId = `c-${slugify(item.word)}`;
    let id = baseId;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${baseId}-${suffix++}`;
    }
    usedIds.add(id);
    customOnly++;

    const pos = item.pos ?? "";
    const zh = item.zh || "（自定义词条）";
    const en = item.en ?? "";
    const cefrIdx = item.cefr ? Math.max(0, cefrList.indexOf(item.cefr.toUpperCase())) : Math.min(3, cefrList.length - 1);
    const topicIdx = item.topic
      ? Math.max(0, topicList.findIndex(([k, label]) => k === item.topic || label === item.topic))
      : 0;

    const entry: Entry = {
      id,
      w: item.word,
      uk: item.ipa ?? "",
      us: item.ipa ?? "",
      senses: [{ pos, zh, en }],
      ex: item.example ? [{ en: item.example, zh: item.exampleZh ?? "" }] : [],
      col: [],
      fam: [],
      syn: [],
      ant: [],
      tip: item.tip ?? "",
      cefr: cefrList[cefrIdx] ?? "B2",
      topic: topicList[topicIdx]?.[0] ?? "custom",
      m: 0,
    };
    customEntries.set(id, entry);

    words.push({
      id,
      word: item.word,
      zh: `${pos} ${zh}`.trim(),
      ipa: item.ipa ?? "",
      cefr: cefrIdx,
      topic: topicIdx,
      media: 0,
      order: words.length,
    });
  }

  const byId = new Map(words.map((w) => [w.id, w]));
  const byWord = new Map<string, WordRef>();
  for (const w of words) {
    const k = w.word.toLowerCase();
    if (!byWord.has(k)) byWord.set(k, w);
  }

  const atlas: Atlas = {
    id: record.id,
    name: record.name,
    kind: "custom",
    count: words.length,
    examples: words.length,
    illustrated: matched,
    topics: topicList,
    cefr: cefrList,
    words,
    byId,
    byWord,
    peek: (id) => (matchedIds.has(id) ? open.peek(id) : customEntries.get(id)),
    entry: async (id) => {
      if (matchedIds.has(id)) return open.entry(id);
      const hit = customEntries.get(id);
      if (!hit) throw new Error(`没有找到词条 ${id}`);
      return hit;
    },
    img: (ref, size) => (matchedIds.has(ref.id) ? open.img(ref, size) : null),
    audio: (ref, kind) => (matchedIds.has(ref.id) ? open.audio(ref, kind) : null),
  };

  return { atlas, matched, customOnly };
}

/* ---------- persistence (localStorage + IndexedDB) ---------- */

function sanitizeDecks(raw: unknown): CustomDeckRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: CustomDeckRecord[] = [];
  for (const d of raw) {
    if (!d || typeof d !== "object") continue;
    const obj = d as Record<string, unknown>;
    if (typeof obj.id !== "string" || !isCustomDatasetId(obj.id)) continue;
    if (typeof obj.name !== "string" || !obj.name.trim()) continue;
    if (!Array.isArray(obj.items)) continue;
    const items = dedupeItems(
      obj.items
        .filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && typeof (x as Record<string, unknown>).word === "string")
        .map((x) => ({
          word: String(x.word),
          pos: typeof x.pos === "string" ? x.pos : undefined,
          zh: typeof x.zh === "string" ? x.zh : undefined,
          en: typeof x.en === "string" ? x.en : undefined,
          ipa: typeof x.ipa === "string" ? x.ipa : undefined,
          example: typeof x.example === "string" ? x.example : undefined,
          exampleZh: typeof x.exampleZh === "string" ? x.exampleZh : undefined,
          tip: typeof x.tip === "string" ? x.tip : undefined,
          cefr: typeof x.cefr === "string" ? x.cefr : undefined,
          topic: typeof x.topic === "string" ? x.topic : undefined,
        })),
    );
    if (!items.length) continue;
    out.push({
      id: obj.id,
      name: obj.name.trim().slice(0, 60),
      createdAt: typeof obj.createdAt === "number" && Number.isFinite(obj.createdAt) ? obj.createdAt : Date.now(),
      items,
    });
  }
  return out;
}

export async function loadCustomDecks(): Promise<CustomDeckRecord[]> {
  let lsDecks: CustomDeckRecord[] = [];
  try {
    const raw = localStorage.getItem(DECKS_KEY);
    if (raw) lsDecks = sanitizeDecks(JSON.parse(raw));
  } catch {
    /* ignore */
  }
  if (idbAvailable()) {
    const fromIdb = await idbGet<unknown>(DECKS_KEY);
    if (fromIdb != null) {
      const idbDecks = sanitizeDecks(fromIdb);
      if (idbDecks.length >= lsDecks.length) return idbDecks;
    }
  }
  return lsDecks;
}

export async function saveCustomDecks(decks: CustomDeckRecord[]): Promise<void> {
  const clean = sanitizeDecks(decks);
  try {
    localStorage.setItem(DECKS_KEY, JSON.stringify(clean));
  } catch {
    /* quota fallback to IndexedDB */
  }
  if (idbAvailable()) {
    await idbPut(DECKS_KEY, clean);
  }
}
