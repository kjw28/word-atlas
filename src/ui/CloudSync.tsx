import { Cloud, Copy, ExternalLink, RefreshCw } from "lucide-react";
import { useState } from "react";
import type { CustomDeckRecord } from "../atlas/custom";
import { loadSyncConfig, saveSyncConfig, syncWithGist, type GistSyncConfig } from "../store/sync";
import { toast } from "./Toast";

function formatSyncTime(ts?: number) {
  if (!ts) return "尚未同步";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `上次同步 ${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function CloudSync({ onDecksUpdated }: { onDecksUpdated: (decks: CustomDeckRecord[]) => void }) {
  const [cfg, setCfg] = useState<GistSyncConfig>(() => loadSyncConfig());
  const [busy, setBusy] = useState(false);

  const update = (patch: Partial<GistSyncConfig>) => {
    const next = { ...cfg, ...patch };
    setCfg(next);
    saveSyncConfig(next);
  };

  const runSync = async () => {
    if (!cfg.token.trim()) {
      toast("请先填写仅含 gist 权限的 GitHub Token。", "warn");
      return;
    }
    setBusy(true);
    try {
      const r = await syncWithGist(cfg, onDecksUpdated);
      setCfg((prev) => ({ ...prev, gistId: r.gistId, lastSyncedAt: r.syncedAt }));
      toast(`同步成功：共合并 ${r.totalCards} 词学习记录、${r.deckCount} 本自定义词书`, "ok");
    } catch (e) {
      toast(e instanceof Error ? e.message : "同步失败，请检查网络或 Token。", "warn");
    } finally {
      setBusy(false);
    }
  };

  const copyGistId = async () => {
    if (!cfg.gistId) return;
    try {
      await navigator.clipboard.writeText(cfg.gistId);
      toast("已复制 Gist ID，可粘贴到另一台设备", "ok");
    } catch {
      toast(`Gist ID: ${cfg.gistId}`);
    }
  };

  return (
    <div className="cloud-sync">
      <div className="cloud-sync-head">
        <h4 className="eyebrow">跨设备云同步（手机 / Mac）</h4>
        <span className="cloud-sync-status">{formatSyncTime(cfg.lastSyncedAt)}</span>
      </div>
      <p className="muted">
        使用你自己的私有 GitHub Gist 双向无损合并学习进度与自定义词书。首次同步把 Gist ID 留空会自动创建；在另一台设备填入同一 Token 与 Gist ID 即可互通。
      </p>

      <div className="cloud-sync-fields">
        <label>
          <span>GitHub Token（仅需勾选 <code>gist</code> 权限）</span>
          <input
            type="password"
            className="deck-input"
            placeholder="ghp_xxxxxxxxxxxx"
            autoComplete="off"
            value={cfg.token}
            onChange={(e) => update({ token: e.target.value })}
          />
        </label>
        <label>
          <span>Gist ID（首次留空自动生成；第二台设备填入此处）</span>
          <div className="cloud-sync-row">
            <input
              type="text"
              className="deck-input"
              style={{ flex: 1, minWidth: 180 }}
              placeholder="首次同步留空自动创建私有 Gist"
              value={cfg.gistId}
              onChange={(e) => update({ gistId: e.target.value })}
            />
            {cfg.gistId && (
              <button type="button" className="btn btn-ghost" onClick={() => void copyGistId()} title="复制 Gist ID">
                <Copy size={15} /> 复制
              </button>
            )}
          </div>
        </label>
      </div>

      <label className="field toggle" style={{ marginBottom: 12 }}>
        <b>打开页面 / 切回前台时自动同步</b>
        <input type="checkbox" role="switch" checked={cfg.autoSync} onChange={(e) => update({ autoSync: e.target.checked })} />
        <span className="switch" aria-hidden="true" />
      </label>

      <div className="cloud-sync-row">
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void runSync()}>
          {busy ? <RefreshCw size={16} className="spin" /> : <Cloud size={16} />}
          {busy ? "正在同步…" : "立即双向同步"}
        </button>
        <a
          className="btn btn-ghost"
          href="https://github.com/settings/tokens/new?scopes=gist&description=Word%20Atlas%20Sync"
          target="_blank"
          rel="noreferrer"
        >
          <ExternalLink size={15} /> 去 GitHub 生成 Token
        </a>
      </div>
    </div>
  );
}
