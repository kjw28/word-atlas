import { Cloud, Copy, ExternalLink, KeyRound, Lock, RefreshCw, ShieldCheck, Trash2, Unlock } from "lucide-react";
import { useEffect, useState } from "react";
import type { CustomDeckRecord } from "../atlas/custom";
import { dayKey } from "../store/store";
import {
  disconnectSync,
  getEffectivePassphrase,
  getEffectiveToken,
  isSyncUnlocked,
  loadSyncConfig,
  lockEncryption,
  migratePlaintextGistToEncrypted,
  recreateEncryptedGistFromLocal,
  saveSyncConfig,
  setMemoryCredentials,
  subscribeSyncConfig,
  syncWithGist,
  type GistSyncConfig,
  type MigrationResult,
  type SecurityMode,
} from "../store/sync";
import { toast } from "./Toast";

function formatSyncTime(ts?: number) {
  if (!ts) return "尚未同步";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `上次同步 ${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function triggerBackupDownload(jsonText: string) {
  try {
    const blob = new Blob([jsonText], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `word-atlas-pre-migration-backup-${dayKey()}.json`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  } catch {
    /* ignore in non-DOM env */
  }
}

const MODE_OPTIONS: { value: SecurityMode; label: string; desc: string }[] = [
  {
    value: "safe",
    label: "安全模式（推荐）",
    desc: "Token 存本机，加密口令仅存内存；重开 App 后输入口令解锁同步。",
  },
  {
    value: "strict",
    label: "严格模式",
    desc: "Token 与加密口令均仅存内存，不写入本地存储；每次重开需重新输入。",
  },
  {
    value: "convenient",
    label: "便捷模式",
    desc: "Token 与口令均存本机以支持后台自动同步（若同源 github.io 存在其他不受信任项目，本地存储不构成独立隔离）。",
  },
];

export function CloudSync({ onDecksUpdated }: { onDecksUpdated: (decks: CustomDeckRecord[]) => void }) {
  const [savedCfg, setSavedCfg] = useState<GistSyncConfig>(() => loadSyncConfig());
  // Draft inputs stay in component state until explicitly saved / unlocked / synced (never written on every keystroke).
  const [tokenDraft, setTokenDraft] = useState(() => getEffectiveToken(savedCfg));
  const [gistIdDraft, setGistIdDraft] = useState(() => savedCfg.gistId);
  const [passDraft, setPassDraft] = useState(() => getEffectivePassphrase(savedCfg));
  const [securityMode, setSecurityMode] = useState<SecurityMode>(() => savedCfg.securityMode);
  const [encryptionEnabled, setEncryptionEnabled] = useState<boolean>(() => savedCfg.encryptionEnabled);
  const [autoSync, setAutoSync] = useState<boolean>(() => savedCfg.autoSync);

  const [busy, setBusy] = useState(false);
  const [migrationInfo, setMigrationInfo] = useState<MigrationResult | null>(null);
  const [confirmResetModal, setConfirmResetModal] = useState(false);

  useEffect(() => {
    return subscribeSyncConfig(() => {
      const next = loadSyncConfig();
      setSavedCfg(next);
      setGistIdDraft(next.gistId);
      setSecurityMode(next.securityMode);
      setEncryptionEnabled(next.encryptionEnabled);
      setAutoSync(next.autoSync);
      setTokenDraft(getEffectiveToken(next));
      setPassDraft(getEffectivePassphrase(next));
    });
  }, []);

  const unlocked = !encryptionEnabled || Boolean(getEffectivePassphrase(savedCfg) || passDraft);

  const buildCurrentConfig = (): GistSyncConfig => ({
    token: tokenDraft.trim(),
    gistId: gistIdDraft.trim(),
    autoSync: securityMode === "strict" ? false : autoSync,
    lastSyncedAt: savedCfg.lastSyncedAt,
    securityMode,
    encryptionEnabled,
    passphrase: passDraft,
  });

  const handleSaveConfig = () => {
    const next = buildCurrentConfig();
    if (!next.token) {
      toast("请先填写仅含 gist 权限的 GitHub Token。", "warn");
      return;
    }
    saveSyncConfig(next);
    toast(
      securityMode === "strict"
        ? "已在内存中启用凭据（严格模式，不写入本地存储）"
        : securityMode === "safe"
          ? "已保存配置（安全模式：口令仅存内存，不会写入本地）"
          : "已保存配置（便捷模式）",
      "ok",
    );
  };

  const handleUnlock = () => {
    if (!passDraft) {
      toast("请输入加密口令以解锁同步。", "warn");
      return;
    }
    setMemoryCredentials({ token: tokenDraft.trim(), passphrase: passDraft });
    toast("加密口令已在内存中解锁，可立即同步。", "ok");
  };

  const handleLock = () => {
    lockEncryption();
    setPassDraft("");
    toast("已锁定加密同步，内存中的口令已清除。", "ok");
  };

  const handleDisconnect = () => {
    disconnectSync();
    setTokenDraft("");
    setGistIdDraft("");
    setPassDraft("");
    setAutoSync(false);
    setEncryptionEnabled(false);
    setMigrationInfo(null);
    setConfirmResetModal(false);
    toast("已断开云同步并清除本地 Token 与内存凭据。如需彻底失效，请前往 GitHub 撤销该 Token。", "ok");
  };

  const runSync = async () => {
    const cfg = buildCurrentConfig();
    if (!cfg.token) {
      toast("请先填写仅含 gist 权限的 GitHub Token。", "warn");
      return;
    }
    if (cfg.encryptionEnabled && !cfg.passphrase) {
      toast("已开启端到端加密，请先输入加密口令解锁。", "warn");
      return;
    }
    setBusy(true);
    try {
      const r = await syncWithGist(cfg, onDecksUpdated);
      toast(
        `同步成功（${r.encrypted ? "AES-256-GCM 加密" : "明文"}）：共合并 ${r.totalCards} 词学习记录、${r.deckCount} 本自定义词书`,
        "ok",
      );
    } catch (e) {
      toast(e instanceof Error ? e.message : "同步失败，请检查网络、Token 或口令。", "warn");
    } finally {
      setBusy(false);
    }
  };

  const runMigration = async () => {
    const cfg = buildCurrentConfig();
    if (!cfg.token) {
      toast("请先填写仅含 gist 权限的 GitHub Token。", "warn");
      return;
    }
    if (!cfg.passphrase || cfg.passphrase.length < 8) {
      toast("请先设置至少 8 位的加密口令，再执行安全迁移。", "warn");
      return;
    }
    setBusy(true);
    try {
      const res = await migratePlaintextGistToEncrypted(cfg, cfg.passphrase, onDecksUpdated);
      triggerBackupDownload(res.backupJson);
      setMigrationInfo(res);
      toast(`迁移成功并已验证解密！已创建全新加密 Gist 并下载本地备份。`, "ok");
    } catch (e) {
      toast(e instanceof Error ? e.message : "安全迁移失败，本地数据与旧 Gist 均未受影响。", "warn");
    } finally {
      setBusy(false);
    }
  };

  const runForgotPassphraseRebuild = async () => {
    const cfg = buildCurrentConfig();
    if (!cfg.token) {
      toast("请先填写 GitHub Token。", "warn");
      return;
    }
    if (!cfg.passphrase || cfg.passphrase.length < 8) {
      toast("请在上方输入新的加密口令（至少 8 位）。", "warn");
      return;
    }
    setBusy(true);
    try {
      const res = await recreateEncryptedGistFromLocal(cfg, cfg.passphrase, onDecksUpdated);
      triggerBackupDownload(res.backupJson);
      setMigrationInfo(res);
      setConfirmResetModal(false);
      toast("已用本机数据重建全新加密 Gist 并下载备份，旧 Gist 未被覆盖。", "ok");
    } catch (e) {
      toast(e instanceof Error ? e.message : "重建加密 Gist 失败。", "warn");
    } finally {
      setBusy(false);
    }
  };

  const copyGistId = async () => {
    if (!gistIdDraft.trim()) return;
    try {
      await navigator.clipboard.writeText(gistIdDraft.trim());
      toast("已复制 Gist ID，可粘贴到另一台设备", "ok");
    } catch {
      toast("剪贴板不可用，请手动从上方输入框复制 Gist ID。", "warn");
    }
  };

  const effectiveUnlocked = isSyncUnlocked(savedCfg);

  return (
    <div className="cloud-sync">
      <div className="cloud-sync-head">
        <h4 className="eyebrow">跨设备云同步（手机 / Mac）</h4>
        <span className="cloud-sync-status">
          {encryptionEnabled ? (effectiveUnlocked ? "已加密 · 已解锁 · " : "已加密 · 待解锁 · ") : ""}
          {formatSyncTime(savedCfg.lastSyncedAt)}
        </span>
      </div>
      <p className="muted">
        使用你自己的私有 GitHub Gist（<code>public: false</code>）双向无损合并学习进度、FSRS 与自定义词书。建议开启{" "}
        <strong>AES-256-GCM 端到端加密</strong>，仅向 GitHub 上传密文。
      </p>

      <div className="cloud-sync-fields">
        <label>
          <span>GitHub Token（仅勾选 <code>gist</code> 权限，建议设置有效期）</span>
          <input
            type="password"
            className="deck-input"
            placeholder="ghp_xxxxxxxxxxxx"
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            value={tokenDraft}
            onChange={(e) => setTokenDraft(e.target.value)}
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
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              value={gistIdDraft}
              onChange={(e) => setGistIdDraft(e.target.value)}
            />
            {gistIdDraft.trim() && (
              <button type="button" className="btn btn-ghost" onClick={() => void copyGistId()} title="复制 Gist ID">
                <Copy size={15} /> 复制
              </button>
            )}
          </div>
        </label>

        <label className="field toggle" style={{ marginTop: 4 }}>
          <b>启用端到端加密同步（AES-256-GCM · PBKDF2 60万次）</b>
          <input
            type="checkbox"
            role="switch"
            checked={encryptionEnabled}
            onChange={(e) => setEncryptionEnabled(e.target.checked)}
          />
          <span className="switch" aria-hidden="true" />
        </label>

        {encryptionEnabled && (
          <label>
            <span>加密口令（不上传至 GitHub；请牢记，忘记无法解密云端密文）</span>
            <div className="cloud-sync-row">
              <input
                type="password"
                className="deck-input"
                style={{ flex: 1, minWidth: 180 }}
                placeholder={unlocked ? "已输入口令" : "输入口令以解锁加密同步"}
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                value={passDraft}
                onChange={(e) => setPassDraft(e.target.value)}
              />
              {effectiveUnlocked ? (
                <button type="button" className="btn btn-ghost" onClick={handleLock} title="清除内存口令">
                  <Lock size={15} /> 锁定
                </button>
              ) : (
                <button type="button" className="btn btn-ghost" onClick={handleUnlock} title="解锁内存口令">
                  <Unlock size={15} /> 解锁
                </button>
              )}
            </div>
          </label>
        )}

        <label>
          <span>凭据保存安全模式</span>
          <div className="segmented segmented-wide" role="radiogroup" aria-label="凭据保存安全模式">
            {MODE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={securityMode === opt.value ? "is-on" : ""}
                aria-pressed={securityMode === opt.value}
                onClick={() => {
                  setSecurityMode(opt.value);
                  if (opt.value === "strict") setAutoSync(false);
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <small className="muted">{MODE_OPTIONS.find((m) => m.value === securityMode)?.desc}</small>
        </label>
      </div>

      {securityMode !== "strict" && (
        <label className="field toggle" style={{ marginBottom: 12 }}>
          <b>学习进度与设置自动无感同步{encryptionEnabled && securityMode === "safe" ? "（解锁后生效）" : ""}</b>
          <input
            type="checkbox"
            role="switch"
            checked={autoSync}
            onChange={(e) => setAutoSync(e.target.checked)}
          />
          <span className="switch" aria-hidden="true" />
        </label>
      )}

      <div className="cloud-sync-row">
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void runSync()}>
          {busy ? <RefreshCw size={16} className="spin" /> : <Cloud size={16} />}
          {busy ? "正在同步…" : "立即双向同步"}
        </button>
        <button type="button" className="btn btn-ghost" disabled={busy} onClick={handleSaveConfig}>
          <ShieldCheck size={15} /> 保存配置
        </button>
        {encryptionEnabled && gistIdDraft.trim() && (
          <button
            type="button"
            className="btn btn-ghost"
            disabled={busy}
            onClick={() => void runMigration()}
            title="从旧明文 Gist 合并数据、自动下载本地备份、创建全新加密 Secret Gist 并校验解密"
          >
            <KeyRound size={15} /> 安全迁移到全新加密 Gist
          </button>
        )}
      </div>

      <div className="cloud-sync-row" style={{ marginTop: 10 }}>
        <a
          className="btn btn-ghost"
          href="https://github.com/settings/tokens/new?scopes=gist&description=Word%20Atlas%20Sync"
          target="_blank"
          rel="noreferrer"
        >
          <ExternalLink size={15} /> 去 GitHub 生成 Token
        </a>
        {(savedCfg.token || savedCfg.gistId || tokenDraft || passDraft) && (
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={handleDisconnect}>
            <Trash2 size={15} /> 断开并清除本地 Token
          </button>
        )}
        {encryptionEnabled && gistIdDraft.trim() && (
          <button
            type="button"
            className="btn btn-ghost"
            disabled={busy}
            onClick={() => setConfirmResetModal((v) => !v)}
          >
            忘记口令？
          </button>
        )}
      </div>

      {confirmResetModal && (
        <div className="cloud-sync-notice" style={{ marginTop: 12 }}>
          <p className="muted" style={{ margin: "0 0 8px" }}>
            <strong>忘记口令安全处理：</strong>
            云端密文无法找回，但你本机当前的学习进度完好无损。确认后将用本机数据 + 上方输入的新口令创建<strong>全新的加密 Gist</strong>
            并下载本地备份，不会覆盖旧 Gist。
          </p>
          <div className="cloud-sync-row">
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void runForgotPassphraseRebuild()}>
              确认用本机数据重建新加密 Gist
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setConfirmResetModal(false)}>
              取消
            </button>
          </div>
        </div>
      )}

      {migrationInfo && (
        <div className="cloud-sync-notice" style={{ marginTop: 12 }}>
          <p className="muted" style={{ margin: "0 0 6px" }}>
            <strong>已完成安全迁移并回读解密校验通过！</strong>已合并 {migrationInfo.totalCards} 词进度、
            {migrationInfo.deckCount} 本自定义词书，并自动下载了完整本地备份。
          </p>
          <p className="muted" style={{ margin: "0 0 6px" }}>
            1. 请将上方已更新的新 Gist ID 与加密口令填入你的其他设备（请先升级其他设备到最新版词光）。
          </p>
          {migrationInfo.oldGistId && (
            <p className="muted" style={{ margin: 0 }}>
              2. 确认所有设备均已切换到新加密 Gist 后，请前往 GitHub Gist 页面手动删除旧明文 Gist（
              <code>{migrationInfo.oldGistId.slice(0, 8)}…</code>），以彻底清除历史明文提交。
            </p>
          )}
        </div>
      )}

      <p className="muted" style={{ marginTop: 10, fontSize: 12 }}>
        安全提示：点击「断开并清除本地 Token」仅清除本机存储与内存凭据，不会自动撤销 GitHub 账号中的 Token；如怀疑泄露，请到 GitHub Settings →
        Tokens 手动撤销。
      </p>
    </div>
  );
}
