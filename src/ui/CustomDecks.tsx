import { BookMarked, Check, ClipboardPaste, Sparkles, Trash2, Upload } from "lucide-react";
import { useRef, useState } from "react";
import {
  buildCustomAtlas,
  createDeckId,
  parseWordList,
  type CustomDeckRecord,
} from "../atlas/custom";
import type { Atlas } from "../atlas/types";
import { store, useStore } from "../store/store";
import { toast } from "./Toast";

export interface CustomDeckSummary {
  record: CustomDeckRecord;
  matched: number;
  customOnly: number;
}

export function CustomDecks({
  openAtlas,
  decks,
  onAddDeck,
  onDeleteDeck,
}: {
  openAtlas: Atlas | null;
  decks: CustomDeckRecord[];
  onAddDeck: (deck: CustomDeckRecord) => Promise<void>;
  onDeleteDeck: (id: string) => Promise<void>;
}) {
  const dataset = useStore((s) => s.settings.dataset);
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteName, setPasteName] = useState("");
  const [pasteText, setPasteText] = useState("");

  const importParsed = async (rawText: string, defaultName: string, filename?: string, fixedId?: string) => {
    if (!openAtlas) return;
    const { suggestedName, items } = parseWordList(rawText, filename);
    if (!items.length) {
      toast("没有解析到有效单词，请检查文件格式。", "warn");
      return;
    }
    const name = (defaultName || suggestedName).trim() || "自定义词书";
    const existingByName = decks.find((d) => d.name.trim().toLowerCase() === name.toLowerCase());
    const record: CustomDeckRecord = {
      id: fixedId || existingByName?.id || createDeckId(name),
      name,
      createdAt: existingByName?.createdAt ?? Date.now(),
      items,
    };
    const { matched, customOnly } = buildCustomAtlas(record, openAtlas);
    await onAddDeck(record);
    store.settings({ dataset: record.id });
    toast(`已导入「${name}」（${items.length} 词，${matched} 词匹配原版插画发音，${customOnly} 词为自定义）`, "ok");
  };

  const handleFile = async (f: File) => {
    if (f.size > 15 * 1024 * 1024) {
      toast("词典文件过大（上限 15 MB）。", "warn");
      return;
    }
    setBusy(true);
    try {
      const text = await f.text();
      const base = f.name.replace(/\.[^.]+$/, "").trim();
      const customName = prompt("给这本自定义词书起个名字：", base || "我的词书");
      if (customName === null) return;
      await importParsed(text, customName || base, f.name);
    } catch (e) {
      toast(`导入失败：${e instanceof Error ? e.message : String(e)}`, "warn");
    } finally {
      setBusy(false);
    }
  };

  const handleImportAwl = async () => {
    if (!openAtlas) return;
    const existing = decks.find((d) => d.name.includes("Academic Word List") || d.name.toUpperCase().includes("AWL"));
    if (existing) {
      store.settings({ dataset: existing.id });
      toast(`已切换到「${existing.name}」`, "ok");
      return;
    }
    setBusy(true);
    try {
      const base = import.meta.env.BASE_URL.replace(/\/$/, "");
      const res = await fetch(`${base}/wordlists/awl-570.csv`);
      if (!res.ok) throw new Error(`词表加载失败（${res.status}）`);
      const text = await res.text();
      await importParsed(text, "Academic Word List (AWL)", "awl-570.csv", "custom:awl-570");
    } catch (e) {
      toast(`导入 AWL 失败：${e instanceof Error ? e.message : String(e)}`, "warn");
    } finally {
      setBusy(false);
    }
  };

  const handlePasteSubmit = async () => {
    if (!pasteText.trim()) return toast("请先粘贴单词列表。", "warn");
    setBusy(true);
    try {
      await importParsed(pasteText, pasteName.trim() || "粘贴词书");
      setPasteText("");
      setPasteName("");
      setPasteOpen(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel custom-decks">
      <div className="custom-decks-head">
        <div>
          <h3 className="eyebrow">词书与自定义词典</h3>
          <p className="muted">导入任意词表（如 AWL）并用 FSRS 间隔复习。内置词库已有的词会自动复用原版插画与英美发音，新词使用设备语音朗读。</p>
        </div>
      </div>

      <div className="deck-list" role="list">
        <div className={`deck-card ${dataset === "open" ? "is-active" : ""}`} role="listitem">
          <button
            type="button"
            className="deck-select"
            onClick={() => {
              store.settings({ dataset: "open" });
              toast("已切换到「词光开放图鉴」");
            }}
          >
            <div className="deck-title-row">
              <BookMarked size={16} />
              <strong>词光开放图鉴（内置雅思）</strong>
              {dataset === "open" && (
                <span className="deck-badge">
                  <Check size={12} /> 当前学习
                </span>
              )}
            </div>
            <small>{openAtlas ? `${openAtlas.count.toLocaleString()} 词 · 全部含插画与英美发音` : "加载中…"}</small>
          </button>
        </div>

        {decks.map((d) => {
          const active = dataset === d.id;
          const summary = openAtlas ? buildCustomAtlas(d, openAtlas) : null;
          return (
            <div key={d.id} className={`deck-card ${active ? "is-active" : ""}`} role="listitem">
              <button
                type="button"
                className="deck-select"
                onClick={() => {
                  store.settings({ dataset: d.id });
                  toast(`已切换到「${d.name}」`);
                }}
              >
                <div className="deck-title-row">
                  <BookMarked size={16} />
                  <strong>{d.name}</strong>
                  {active && (
                    <span className="deck-badge">
                      <Check size={12} /> 当前学习
                    </span>
                  )}
                </div>
                <small>
                  {d.items.length.toLocaleString()} 词
                  {summary ? ` · ${summary.matched} 词带原版插画发音` : ""}
                </small>
              </button>
              <button
                type="button"
                className="icon-btn deck-del"
                aria-label={`删除 ${d.name}`}
                title="删除词书"
                onClick={() => {
                  if (confirm(`确定删除自定义词书「${d.name}」？`)) {
                    void onDeleteDeck(d.id);
                  }
                }}
              >
                <Trash2 size={16} />
              </button>
            </div>
          );
        })}
      </div>

      <div className="data-actions custom-decks-actions">
        <button type="button" className="btn btn-primary" disabled={busy || !openAtlas} onClick={() => void handleImportAwl()}>
          <Sparkles size={17} /> 一键导入 AWL (570 词)
        </button>
        <button type="button" className="btn btn-ghost" disabled={busy || !openAtlas} onClick={() => fileRef.current?.click()}>
          <Upload size={17} /> 导入词典 (.txt / .csv / .json)
        </button>
        <button type="button" className="btn btn-ghost" disabled={busy || !openAtlas} onClick={() => setPasteOpen((v) => !v)}>
          <ClipboardPaste size={17} /> 粘贴单词创建
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".txt,.csv,.tsv,.json,text/plain,text/csv,application/json"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleFile(f).finally(() => (e.target.value = ""));
          }}
        />
      </div>

      {pasteOpen && (
        <div className="deck-paste-box">
          <input
            type="text"
            className="deck-input"
            placeholder="词书名称（例如：论文高频词）"
            value={pasteName}
            onChange={(e) => setPasteName(e.target.value)}
          />
          <textarea
            className="deck-textarea"
            rows={5}
            placeholder={"每行一个单词，或用“单词 - 释义” / CSV 格式，例如：\nparadigm - 范式；典范\nhypothesis\nempirical,adj.,经验的；实证的"}
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
          />
          <div className="deck-paste-foot">
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void handlePasteSubmit()}>
              创建并切换
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setPasteOpen(false)}>
              取消
            </button>
          </div>
        </div>
      )}

      <p className="muted deck-hint">
        支持格式：纯文本每行一词（或 <code>word - 释义</code>）、CSV/TSV（表头支持 <code>word,pos,zh,en,ipa,example,example_zh,tip</code>）以及 JSON。每个词书的学习进度独立保存在本机。
      </p>
    </section>
  );
}
