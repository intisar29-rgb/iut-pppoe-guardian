import React, { useEffect, useState } from 'react';
import {
  AccountStatus,
  AccountView,
  ActivityLogEntry,
  DashboardSnapshot,
} from '../shared/types';
import {
  absorbUrlPairingParams,
  api,
  connectAndSyncManualTunnel,
  getApiBase,
  getStoredToken,
  isStaticCloudHost,
  RemoteInfoResponse,
  resolveCloudBeacon,
} from './api';

function formatHms(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  return `${hrs}h ${String(mins).padStart(2, '0')}m ${String(secs).padStart(2, '0')}s`;
}

function formatCompact(totalSeconds: number | null): string {
  if (totalSeconds === null || totalSeconds === undefined) return '—';
  const s = Math.max(0, Math.floor(totalSeconds));
  if (s === 0) return 'Now';
  const days = Math.floor(s / 86400);
  const hrs = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (days > 0) return `${days}d ${hrs}h ${mins}m`;
  if (hrs > 0) return `${hrs}h ${mins}m`;
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}

function formatAgo(iso: string | null, nowMs: number): string {
  if (!iso) return 'Never';
  const diff = Math.max(0, Math.floor((nowMs - new Date(iso).getTime()) / 1000));
  if (diff < 5) return 'Just now';
  if (diff < 60) return `${diff}s ago`;
  const m = Math.floor(diff / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ${m % 60}m ago`;
}

function accountDotClass(st: AccountStatus, isStopped: boolean): string {
  if (st === 'Active') return 'signal-dot dot-green';
  if (isStopped || st === 'Exhausted') return 'signal-dot dot-red';
  if (st === 'Near Limit') return 'signal-dot dot-amber';
  if (st === 'Available') return 'signal-dot dot-green';
  return 'signal-dot dot-muted';
}

function systemDotClass(st: DashboardSnapshot['automationState'], parked: boolean): string {
  if (parked || st === 'Error') return 'signal-dot dot-red';
  if (st === 'Paused') return 'signal-dot dot-amber';
  if (st === 'Off-Network') return 'signal-dot dot-muted';
  return 'signal-dot dot-green';
}

export function App() {
  const [authReady, setAuthReady] = useState(false);
  const [needsLogin, setNeedsLogin] = useState(false);
  const [loginKey, setLoginKey] = useState('');
  const [loginError, setLoginError] = useState<string | null>(null);

  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [isCachedCloudOffline, setIsCachedCloudOffline] = useState(false);
  const [cachedTimestamp, setCachedTimestamp] = useState<string | null>(null);
  const [manualTunnelInput, setManualTunnelInput] = useState('');
  const [linkingTunnel, setLinkingTunnel] = useState(false);
  const [receivedAtMs, setReceivedAtMs] = useState(Date.now());
  const [tickMs, setTickMs] = useState(Date.now());

  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<{ msg: string; err?: boolean } | null>(null);
  const [pauseMenuOpen, setPauseMenuOpen] = useState(false);
  const [customPauseMins, setCustomPauseMins] = useState('90');
  const [logFilter, setLogFilter] = useState('all');

  const [accountModal, setAccountModal] = useState<{
    mode: 'add' | 'edit';
    acc?: AccountView;
  } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [remoteOpen, setRemoteOpen] = useState(false);

  const showToast = (msg: string, err = false) => {
    setToast({ msg, err });
    setTimeout(() => {
      setToast((c) => (c?.msg === msg ? null : c));
    }, 3600);
  };

  useEffect(() => {
    const id = setInterval(() => setTickMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    (async () => {
      const { accessKey } = absorbUrlPairingParams();

      let beaconCache: {
        tunnelUrl: string | null;
        updatedAt: string;
        snapshot: DashboardSnapshot;
      } | null = null;
      if (isStaticCloudHost()) {
        beaconCache = await resolveCloudBeacon();
      }

      if (accessKey && (!isStaticCloudHost() || getApiBase())) {
        try {
          await api.loginWithKey(accessKey);
        } catch {}
      }

      try {
        const st = await api.checkAuthStatus();
        if (!st.authenticated) {
          if (beaconCache?.snapshot) {
            setSnapshot(beaconCache.snapshot);
            setIsCachedCloudOffline(true);
            setCachedTimestamp(beaconCache.updatedAt);
          } else {
            setNeedsLogin(true);
          }
          setAuthReady(true);
          return;
        }
        const initial = await api.getState();
        setSnapshot(initial);
        setIsCachedCloudOffline(false);
        setReceivedAtMs(Date.now());
        setNeedsLogin(false);
      } catch (err: any) {
        if (beaconCache?.snapshot) {
          setSnapshot(beaconCache.snapshot);
          setIsCachedCloudOffline(true);
          setCachedTimestamp(beaconCache.updatedAt);
          setNeedsLogin(false);
        } else if (err?.status === 401 || err?.requiresAuth || isStaticCloudHost()) {
          setNeedsLogin(true);
        }
      } finally {
        setAuthReady(true);
      }
    })();
  }, []);

  useEffect(() => {
    if (!authReady || needsLogin || isCachedCloudOffline) return;
    const base = getApiBase();
    const token = getStoredToken();
    const url = `${base}/api/events${token ? `?token=${encodeURIComponent(token)}` : ''}`;
    const es = new EventSource(url);

    es.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data) as DashboardSnapshot;
        setSnapshot(data);
        setIsCachedCloudOffline(false);
        setReceivedAtMs(Date.now());
      } catch {}
    };

    es.onerror = () => {
      if (isStaticCloudHost()) {
        void resolveCloudBeacon().then(async (b) => {
          if (b && getApiBase()) {
            try {
              const savedKey = localStorage.getItem('guardian_raw_access_key');
              if (savedKey) await api.loginWithKey(savedKey);
              const live = await api.getState();
              setSnapshot(live);
              setIsCachedCloudOffline(false);
              setReceivedAtMs(Date.now());
              return;
            } catch {}
          }
          if (b?.snapshot && !getApiBase()) {
            setSnapshot(b.snapshot);
            setIsCachedCloudOffline(true);
            setCachedTimestamp(b.updatedAt);
          }
        });
      }
    };

    return () => es.close();
  }, [authReady, needsLogin, isCachedCloudOffline]);

  useEffect(() => {
    if (!authReady || needsLogin || !isCachedCloudOffline || !isStaticCloudHost()) return;
    const pollId = setInterval(() => {
      void resolveCloudBeacon().then(async (b) => {
        if (b && getApiBase()) {
          try {
            const savedKey = localStorage.getItem('guardian_raw_access_key');
            if (savedKey) await api.loginWithKey(savedKey);
            const live = await api.getState();
            setSnapshot(live);
            setIsCachedCloudOffline(false);
            setReceivedAtMs(Date.now());
          } catch {}
        }
      });
    }, 20000);
    return () => clearInterval(pollId);
  }, [authReady, needsLogin, isCachedCloudOffline]);

  const runAction = async (key: string, fn: () => Promise<DashboardSnapshot>) => {
    setBusy(key);
    try {
      const updated = await fn();
      setSnapshot(updated);
      setIsCachedCloudOffline(false);
      setReceivedAtMs(Date.now());
    } catch (err: any) {
      showToast(err.message || 'Action failed', true);
    } finally {
      setBusy(null);
    }
  };

  if (!authReady) {
    return (
      <div className="sheet-backdrop" style={{ background: '#000' }}>
        <span style={{ color: 'var(--label-secondary)', fontSize: '0.84rem' }}>Loading…</span>
      </div>
    );
  }

  if (needsLogin) {
    return (
      <div className="sheet-backdrop" style={{ background: '#000' }}>
        <form
          className="surface-card"
          style={{ width: '100%', maxWidth: 420 }}
          onSubmit={async (e) => {
            e.preventDefault();
            setLoginError(null);
            const rawVal = loginKey.trim();
            if (!rawVal) return;
            try {
              // Allow pasting a full https://*.trycloudflare.com/?key=... link OR just the Access Key!
              if (/trycloudflare\.com|^https?:\/\//i.test(rawVal)) {
                const live = await connectAndSyncManualTunnel(rawVal);
                setSnapshot(live);
                setIsCachedCloudOffline(false);
                setReceivedAtMs(Date.now());
                setNeedsLogin(false);
                return;
              }
              if (isStaticCloudHost()) {
                localStorage.setItem('guardian_raw_access_key', rawVal);
                if (manualTunnelInput.trim()) {
                  const live = await connectAndSyncManualTunnel(manualTunnelInput.trim());
                  setSnapshot(live);
                  setIsCachedCloudOffline(false);
                  setReceivedAtMs(Date.now());
                  setNeedsLogin(false);
                  return;
                }
                const b = await resolveCloudBeacon();
                if (b && !getApiBase()) {
                  setSnapshot(b.snapshot);
                  setIsCachedCloudOffline(true);
                  setCachedTimestamp(b.updatedAt);
                  setNeedsLogin(false);
                  return;
                }
              }
              await api.loginWithKey(rawVal);
              const st = await api.getState();
              setSnapshot(st);
              setIsCachedCloudOffline(false);
              setReceivedAtMs(Date.now());
              setNeedsLogin(false);
            } catch (err: any) {
              setLoginError(err.message || 'Invalid Access Key');
            }
          }}
        >
          <div style={{ marginBottom: 18 }}>
            <div style={{ fontWeight: 600, fontSize: '1.15rem', letterSpacing: '-0.02em' }}>
              IUT Guardian
            </div>
            <div style={{ fontSize: '0.8rem', color: 'var(--label-secondary)', marginTop: 4 }}>
              {isStaticCloudHost()
                ? 'Enter your Access Key (or paste your Cloudflare tunnel link) to unlock on this device.'
                : 'Enter your Remote Access Key to unlock.'}
            </div>
          </div>
          <div className="apple-field" style={{ marginBottom: 12 }}>
            <label>{isStaticCloudHost() ? 'Access Key or Tunnel Link' : 'Access Key'}</label>
            <input
              type="password"
              className="apple-input"
              value={loginKey}
              onChange={(e) => setLoginKey(e.target.value)}
              placeholder="••••••••••••"
              autoFocus
            />
          </div>
          {isStaticCloudHost() && (
            <div className="apple-field" style={{ marginBottom: 16 }}>
              <label>Cloudflare Link (optional — syncs all devices)</label>
              <input
                type="text"
                className="apple-input"
                value={manualTunnelInput}
                onChange={(e) => setManualTunnelInput(e.target.value)}
                placeholder="https://xxxx.trycloudflare.com"
              />
            </div>
          )}
          {loginError && (
            <div style={{ color: 'var(--red)', fontSize: '0.78rem', marginBottom: 12 }}>
              {loginError}
            </div>
          )}
          <button type="submit" className="ctrl-btn primary" style={{ width: '100%', padding: '9px 16px' }}>
            Continue
          </button>
        </form>
      </div>
    );
  }

  if (!snapshot) return null;

  const driftSec = isCachedCloudOffline
    ? 0
    : Math.max(0, Math.floor((tickMs - receivedAtMs) / 1000));
  const virtualNowMs = new Date(snapshot.serverTime).getTime() + driftSec * 1000;

  const stopAtHours = snapshot.settings.stopAtHours || 190;
  const stopAtSeconds = Math.round(stopAtHours * 3600);
  const hardLimitHours = snapshot.settings.monthlyLimitHours || 200;
  const hardLimitSeconds = Math.round(hardLimitHours * 3600);

  const activeAccount = snapshot.accounts.find((a) => a.isActiveOnRouter) || null;
  const isRouterFlowing =
    snapshot.router.connectState === 'connected' || snapshot.networkHealth === 'off_network';
  const burnFactor = isRouterFlowing ? Math.max(1, activeAccount?.activeSessionCount || 1) : 0;

  const activeLiveSecs = activeAccount
    ? activeAccount.effectiveUsedSeconds + driftSec * burnFactor
    : 0;
  const activeLiveInFlight = activeAccount
    ? activeAccount.inFlightSeconds + driftSec * burnFactor
    : 0;
  const activeSafeRemHours = Math.max(0, (stopAtSeconds - activeLiveSecs) / 3600);
  const activeStopPct = activeAccount
    ? Math.min(100, Math.round((activeLiveSecs / Math.max(1, stopAtSeconds)) * 100))
    : 0;

  const settledWidthPct = activeAccount
    ? Math.min(100, (activeAccount.settledSeconds / Math.max(1, hardLimitSeconds)) * 100)
    : 0;
  const inFlightWidthPct = activeAccount
    ? Math.min(
        100 - settledWidthPct,
        (activeLiveInFlight / Math.max(1, hardLimitSeconds)) * 100
      )
    : 0;
  const stopPinPct = Math.min(100, (stopAtSeconds / Math.max(1, hardLimitSeconds)) * 100);

  const pauseRemSec = snapshot.pausedUntil
    ? Math.max(0, Math.floor((new Date(snapshot.pausedUntil).getTime() - virtualNowMs) / 1000))
    : null;
  const isPaused = snapshot.pausedIndefinitely || pauseRemSec !== null;

  const nextCheckRemSec = snapshot.nextScheduledCheckAt
    ? Math.max(0, Math.floor((new Date(snapshot.nextScheduledCheckAt).getTime() - tickMs) / 1000))
    : null;

  const liveContinuousSwitchSec =
    snapshot.projection.continuousSecondsToThreshold !== null
      ? Math.max(0, snapshot.projection.continuousSecondsToThreshold - driftSec)
      : null;

  const totalPoolSafeHours = snapshot.accounts
    .filter((a) => a.eligible)
    .reduce((s, a) => s + a.remainingToThresholdHours, 0);

  const filteredLogs = snapshot.logs.filter((l) => {
    if (logFilter === 'all') return true;
    if (logFilter === 'switches') return l.category === 'switch';
    if (logFilter === 'manual') return l.category === 'manual';
    if (logFilter === 'checks') return l.category === 'check';
    if (logFilter === 'conflicts')
      return l.category === 'conflict' || l.category === 'network' || l.category === 'quota';
    if (logFilter === 'alerts')
      return l.level === 'warn' || l.level === 'error' || l.category === 'alert';
    return true;
  });

  const handleManualSwitch = (acc: AccountView) => {
    let pin = false;
    if (acc.effectiveUsedSeconds >= stopAtSeconds) {
      const ok = window.confirm(
        `"${acc.username}" has already reached ${(acc.effectiveUsedSeconds / 3600).toFixed(
          1
        )}h (>= ${stopAtHours}h cap).\n\nSwitch and Pin "${
          acc.username
        }" so automation doesn't immediately stop or rotate away?`
      );
      if (!ok) return;
      pin = true;
    }
    void runAction(`sw-${acc.id}`, () => api.switchAccount(acc.id, pin));
  };

  return (
    <>
      {toast && <div className={`apple-toast ${toast.err ? 'err' : ''}`}>{toast.msg}</div>}

      {/* SLIM EDGE-TO-EDGE APPLE NAVIGATION BAR */}
      <header className="apple-nav">
        <div className="apple-nav-inner">
          <div className="nav-brand">
            <h1 className="nav-title">IUT Guardian</h1>
            <div className="nav-status-line">
              <span className={systemDotClass(snapshot.automationState, snapshot.isQuotaParked)} />
              <span>
                {snapshot.isQuotaParked ? `Stopped · ${stopAtHours}h` : snapshot.automationState}
              </span>
              <span style={{ color: 'var(--label-tertiary)' }}>·</span>
              <span>
                {snapshot.router.reachable
                  ? `${snapshot.router.routerName || 'Router'} (${
                      snapshot.router.onlineDevices ?? 0
                    })`
                  : 'Offline'}
              </span>
              {snapshot.currentOperation && (
                <>
                  <span style={{ color: 'var(--label-tertiary)' }}>·</span>
                  <span style={{ color: 'var(--label-primary)' }}>{snapshot.currentOperation}</span>
                </>
              )}
            </div>
          </div>

          <div className="nav-controls">
            <div className="segmented">
              <button
                className={snapshot.mode === 'live' ? 'is-selected' : ''}
                disabled={busy !== null || isCachedCloudOffline}
                onClick={() =>
                  snapshot.mode !== 'live' && runAction('mode', () => api.setMode('live'))
                }
              >
                Live
              </button>
              <button
                className={snapshot.mode === 'simulation' ? 'is-selected' : ''}
                disabled={busy !== null || isCachedCloudOffline}
                onClick={() =>
                  snapshot.mode !== 'simulation' &&
                  runAction('mode', () => api.setMode('simulation'))
                }
              >
                Sandbox
              </button>
            </div>

            <button
              className="ctrl-btn"
              disabled={busy !== null || isCachedCloudOffline}
              onClick={() => runAction('sync', () => api.syncNow())}
            >
              {busy === 'sync' ? 'Syncing…' : 'Sync'}
            </button>

            {isPaused ? (
              <button
                className="ctrl-btn primary"
                disabled={busy !== null || isCachedCloudOffline}
                onClick={() => runAction('resume', () => api.resume())}
              >
                Resume{pauseRemSec !== null ? ` · ${formatCompact(pauseRemSec)}` : ''}
              </button>
            ) : (
              <div className="popover-wrap">
                <button
                  className="ctrl-btn"
                  disabled={isCachedCloudOffline}
                  onClick={() => setPauseMenuOpen((v) => !v)}
                >
                  Pause
                </button>
                {pauseMenuOpen && (
                  <div className="popover-menu">
                    {[
                      { label: 'Hold 30 minutes', mins: 30 },
                      { label: 'Hold 1 hour', mins: 60 },
                      { label: 'Hold 2 hours', mins: 120 },
                      { label: 'Hold 4 hours', mins: 240 },
                    ].map((o) => (
                      <button
                        key={o.mins}
                        className="popover-item"
                        onClick={() => {
                          setPauseMenuOpen(false);
                          void runAction('pause', () => api.pause(o.mins, o.label));
                        }}
                      >
                        {o.label}
                      </button>
                    ))}
                    <div style={{ display: 'flex', gap: 6, padding: '6px 8px' }}>
                      <input
                        type="number"
                        min={5}
                        max={2880}
                        className="apple-input"
                        style={{ padding: '5px 9px', fontSize: '0.77rem' }}
                        value={customPauseMins}
                        onChange={(e) => setCustomPauseMins(e.target.value)}
                      />
                      <button
                        className="ctrl-btn"
                        onClick={() => {
                          const m = parseInt(customPauseMins, 10);
                          if (m > 0) {
                            setPauseMenuOpen(false);
                            void runAction('pause', () => api.pause(m, `Held for ${m}m`));
                          }
                        }}
                      >
                        Set
                      </button>
                    </div>
                    <button
                      className="popover-item"
                      style={{ color: 'var(--amber)' }}
                      onClick={() => {
                        setPauseMenuOpen(false);
                        void runAction('pause', () => api.pause(null, 'Paused indefinitely'));
                      }}
                    >
                      Pause indefinitely
                    </button>
                  </div>
                )}
              </div>
            )}

            <button className="ctrl-btn" onClick={() => setRemoteOpen(true)}>
              {(snapshot.tunnel.publicUrl || snapshot.settings.telegramPaired) && (
                <span className="signal-dot dot-green" style={{ width: 6, height: 6 }} />
              )}
              Cloud & Bot
            </button>

            <button className="ctrl-btn" onClick={() => setSettingsOpen(true)}>
              Settings
            </button>
          </div>
        </div>
      </header>

      <main className="page-shell">
        {/* CALM CONTEXTUAL NOTICES (ONLY WHEN PRESENT) */}
        {isCachedCloudOffline && (
          <div className="notice-bar">
            <div>
              <strong>Cloud Snapshot</strong> — Dorm host tunnel not detected yet. Last sync{' '}
              {cachedTimestamp ? new Date(cachedTimestamp).toLocaleTimeString() : 'earlier'}.
            </div>
            <form
              style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
              onSubmit={async (e) => {
                e.preventDefault();
                if (!manualTunnelInput.trim()) return;
                setLinkingTunnel(true);
                try {
                  const live = await connectAndSyncManualTunnel(manualTunnelInput);
                  setSnapshot(live);
                  setIsCachedCloudOffline(false);
                  setReceivedAtMs(Date.now());
                  setManualTunnelInput('');
                  showToast('Connected live & synced GitHub link for all devices');
                } catch (err: any) {
                  showToast(err.message || 'Could not connect to tunnel link', true);
                } finally {
                  setLinkingTunnel(false);
                }
              }}
            >
              <input
                type="text"
                className="apple-input"
                style={{ width: 250, padding: '5px 11px', fontSize: '0.77rem' }}
                placeholder="Paste *.trycloudflare.com link…"
                value={manualTunnelInput}
                onChange={(e) => setManualTunnelInput(e.target.value)}
              />
              <button
                type="submit"
                className="ctrl-btn primary"
                disabled={linkingTunnel || !manualTunnelInput.trim()}
              >
                {linkingTunnel ? 'Linking…' : 'Link Live'}
              </button>
              <button
                type="button"
                className="ctrl-btn"
                disabled={linkingTunnel}
                onClick={async () => {
                  setLinkingTunnel(true);
                  try {
                    const b = await resolveCloudBeacon();
                    if (b && getApiBase()) {
                      const savedKey = localStorage.getItem('guardian_raw_access_key');
                      if (savedKey) await api.loginWithKey(savedKey);
                      const live = await api.getState();
                      setSnapshot(live);
                      setIsCachedCloudOffline(false);
                      setReceivedAtMs(Date.now());
                      showToast('Reconnected to dorm host');
                    } else {
                      showToast('No active tunnel beacon found yet — paste the Cloudflare link once', true);
                    }
                  } finally {
                    setLinkingTunnel(false);
                  }
                }}
              >
                Reconnect
              </button>
            </form>
          </div>
        )}

        {isPaused && (
          <div className="notice-bar">
            <div>
              <strong>Automatic switching paused</strong>
              {pauseRemSec !== null
                ? ` · Resumes in ${formatCompact(pauseRemSec)}`
                : ' · Manual hold active'}
            </div>
            <button
              className="ctrl-btn"
              onClick={() => runAction('resume', () => api.resume())}
            >
              Resume now
            </button>
          </div>
        )}

        {snapshot.alerts.map((al) => (
          <div key={al.id} className="notice-bar">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span
                className={`signal-dot ${
                  al.severity === 'critical' ? 'dot-red' : 'dot-amber'
                }`}
              />
              <div>
                <strong>{al.title}</strong> — {al.message}
              </div>
            </div>
            {al.id === 'external-hold' && (
              <div style={{ display: 'flex', gap: 8 }}>
                {snapshot.externalHoldUsername && (
                  <button
                    className="ctrl-btn"
                    onClick={() =>
                      runAction('pin-ext', () => api.pinAccount(snapshot.externalHoldUsername))
                    }
                  >
                    Pin
                  </button>
                )}
                <button
                  className="ctrl-btn primary"
                  onClick={() => runAction('clr-hold', () => api.clearExternalHold())}
                >
                  Resume auto
                </button>
              </div>
            )}
          </div>
        ))}

        {/* COMPACT SINGLE-ROW SANDBOX BAR (ZERO CLUTTER WHEN IN SANDBOX MODE) */}
        {snapshot.mode === 'simulation' && snapshot.simulation && (
          <div className="sandbox-bar">
            <div className="sandbox-left">
              <span style={{ fontWeight: 600, marginRight: 4 }}>Sandbox</span>
              <button
                className="ctrl-btn"
                onClick={() =>
                  runAction('ff1', () =>
                    api.runSimulation({ type: 'fast_forward', seconds: 3600 })
                  )
                }
              >
                +1h
              </button>
              <button
                className="ctrl-btn"
                onClick={() =>
                  runAction('ff10', () =>
                    api.runSimulation({ type: 'fast_forward', seconds: 36000 })
                  )
                }
              >
                +10h
              </button>
              {activeAccount && (
                <>
                  <button
                    className="ctrl-btn"
                    onClick={() =>
                      runAction('near', () =>
                        api.runSimulation({
                          type: 'set_hours',
                          username: activeAccount.username,
                          hours: Math.max(0.5, stopAtHours - 0.2),
                        })
                      )
                    }
                  >
                    {(stopAtHours - 0.2).toFixed(1)}h
                  </button>
                  <button
                    className="ctrl-btn"
                    onClick={() =>
                      runAction('hit', () =>
                        api.runSimulation({
                          type: 'set_hours',
                          username: activeAccount.username,
                          hours: stopAtHours + 0.1,
                        })
                      )
                    }
                  >
                    Hit {stopAtHours}h
                  </button>
                </>
              )}
              <button
                className="ctrl-btn"
                onClick={() =>
                  runAction('qrst', () => api.runSimulation({ type: 'quota_reset' }))
                }
              >
                25th Reset
              </button>
              <button
                className="ctrl-btn"
                onClick={() =>
                  runAction('net', () =>
                    api.runSimulation({
                      type: 'toggle_network',
                      reachable: !snapshot.simulation!.networkReachable,
                    })
                  )
                }
              >
                {snapshot.simulation.networkReachable ? 'Go Offline' : 'Go Online'}
              </button>

              <select
                className="sandbox-select"
                value=""
                onChange={(e) => {
                  const val = e.target.value;
                  if (!val) return;
                  const [kind, user] = val.split(':');
                  if (kind === 'ext') {
                    void runAction('ext', () =>
                      api.runSimulation({ type: 'external_change', username: user })
                    );
                  } else if (kind === 'fail') {
                    void runAction('fail', () =>
                      api.runSimulation({ type: 'toggle_fail_account', username: user })
                    );
                  }
                }}
              >
                <option value="">Faults & Conflicts…</option>
                {snapshot.accounts
                  .filter((a) => !a.isActiveOnRouter)
                  .map((a) => (
                    <option key={`ext-${a.id}`} value={`ext:${a.username}`}>
                      Roommate switch → {a.username}
                    </option>
                  ))}
                {snapshot.accounts.map((a) => {
                  const failing = snapshot.simulation!.failAccountUsernames.includes(
                    a.username.toLowerCase()
                  );
                  return (
                    <option key={`fail-${a.id}`} value={`fail:${a.username}`}>
                      {failing ? `Restore auth: ${a.username}` : `Simulate auth fail: ${a.username}`}
                    </option>
                  );
                })}
              </select>
            </div>

            <button
              className="ctrl-btn ghost"
              onClick={() =>
                runAction('sim-rst', () => api.runSimulation({ type: 'reset_demo' }))
              }
            >
              Reset
            </button>
          </div>
        )}

        {/* HERO 3-CARD BENTO GRID: STAT CARD + CONCENTRIC RINGS + CALENDAR */}
        <section className="hero-grid-3">
          {/* 1. ACTIVE STAT CARD */}
          <div className="surface-card">
            <div>
              <div className="hero-account-row">
                <div>
                  <div className="eyebrow">Active Connection</div>
                  <div className="hero-username">
                    <span>
                      {snapshot.isQuotaParked
                        ? `Parked at ${stopAtHours}h`
                        : snapshot.router.pppoeUsername || 'Disconnected'}
                    </span>
                    {activeAccount?.isPinned && <span className="subtle-tag">Pinned</span>}
                    {activeAccount && activeLiveSecs >= stopAtSeconds && (
                      <span className="subtle-tag" style={{ color: 'var(--red)' }}>
                        Cap Reached
                      </span>
                    )}
                  </div>
                  <div className="hero-submeta">
                    {activeAccount?.fullName || ''}
                    {activeAccount?.studentId ? ` · ${activeAccount.studentId}` : ''}
                    {snapshot.router.wanIp ? ` · ${snapshot.router.wanIp}` : ''}
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  {activeAccount && (
                    <button
                      className="ctrl-btn"
                      disabled={busy !== null || isCachedCloudOffline}
                      onClick={() =>
                        runAction('pin-hero', () =>
                          api.pinAccount(activeAccount.isPinned ? null : activeAccount.username)
                        )
                      }
                    >
                      {activeAccount.isPinned ? 'Unpin' : 'Pin'}
                    </button>
                  )}
                  <DonutGauge pct={activeStopPct} />
                </div>
              </div>

              {activeAccount ? (
                <>
                  <div className="hero-figure-row">
                    <div>
                      <div className="display-numeral">{formatHms(activeLiveSecs)}</div>
                      <div className="figure-caption">
                        Settled {formatHms(activeAccount.settledSeconds)} · Open session{' '}
                        {formatHms(activeLiveInFlight)}
                      </div>
                    </div>
                    <div style={{ textAlign: 'right' }}>
                      <div style={{ fontSize: '1.35rem', fontWeight: 600, letterSpacing: '-0.025em' }}>
                        {activeSafeRemHours.toFixed(2)}h left
                      </div>
                      <div style={{ fontSize: '0.76rem', color: 'var(--label-secondary)' }}>
                        {stopAtHours}h auto-stop · {hardLimitHours}h free limit
                      </div>
                    </div>
                  </div>

                  <div className="meter-wrap">
                    <div className="meter-track">
                      <div
                        className={`meter-settled ${
                          activeLiveSecs >= stopAtSeconds
                            ? 'meter-red'
                            : activeAccount.status === 'Near Limit'
                            ? 'meter-amber'
                            : ''
                        }`}
                        style={{ width: `${settledWidthPct}%` }}
                      />
                      <div
                        className="meter-live"
                        style={{ width: `${inFlightWidthPct}%` }}
                      />
                    </div>
                    <div
                      className="meter-tick"
                      style={{ left: `${stopPinPct}%` }}
                      title={`${stopAtHours}h auto-stop threshold`}
                    />
                    <div className="meter-scale">
                      <span>0h</span>
                      <span>{stopAtHours}h stop</span>
                      <span>{hardLimitHours}h</span>
                    </div>
                  </div>
                </>
              ) : (
                <div style={{ padding: '32px 0', color: 'var(--label-secondary)', fontSize: '0.86rem' }}>
                  {snapshot.isQuotaParked
                    ? `All eligible accounts reached ${stopAtHours}h. PPPoE dial-up is parked so zero accounts incur extra charges.`
                    : 'No managed student account is active on the router.'}
                </div>
              )}
            </div>

            <div className="hairline-specs-3">
              <div>
                <div className="spec-k">Continuous Switch</div>
                <div className="spec-v">{formatCompact(liveContinuousSwitchSec)}</div>
                <div className="spec-s">
                  {snapshot.projection.continuousThresholdEta
                    ? new Date(snapshot.projection.continuousThresholdEta).toLocaleString([], {
                        month: 'short',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      })
                    : '24/7 burn'}
                </div>
              </div>

              <div>
                <div className="spec-k">Historical Projection</div>
                <div className="spec-v">
                  {formatCompact(snapshot.projection.historicalSecondsToThreshold)}
                </div>
                <div className="spec-s">
                  {snapshot.projection.historicalHoursPerDay.toFixed(1)}h / day avg
                </div>
              </div>

              <div>
                <div className="spec-k">Total Safe Pool</div>
                <div className="spec-v">{totalPoolSafeHours.toFixed(1)} hrs</div>
                <div className="spec-s">{(totalPoolSafeHours / 24).toFixed(1)} days runway</div>
              </div>
            </div>
          </div>

          {/* 2. CONCENTRIC QUOTA RINGS + BORDERLESS ROUTER TELEMETRY */}
          <div className="surface-card">
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="eyebrow">Quota Rings & Router</span>
                <span style={{ fontSize: '0.75rem', color: 'var(--label-secondary)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span
                    className={`signal-dot ${
                      snapshot.networkHealth === 'online' ? 'dot-green' : 'dot-amber'
                    }`}
                  />
                  {snapshot.networkHealth === 'online'
                    ? 'Online'
                    : snapshot.networkHealth === 'portal_unreachable'
                    ? 'Portal Offline'
                    : 'Off-Network'}
                </span>
              </div>

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 16,
                  margin: '18px 0 4px',
                }}
              >
                {(() => {
                  const radarAccounts = [...snapshot.accounts]
                    .sort((a, b) => {
                      if (a.isActiveOnRouter !== b.isActiveOnRouter)
                        return a.isActiveOnRouter ? -1 : 1;
                      return b.effectiveUsedSeconds - a.effectiveUsedSeconds;
                    })
                    .slice(0, 4);
                  const colors = ['#30d158', '#64d2ff', '#f5f5f7', '#86868b'];
                  return (
                    <>
                      <ConcentricRings accounts={radarAccounts} stopAtSeconds={stopAtSeconds} />
                      <div
                        style={{
                          flex: 1,
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 8,
                          fontSize: '0.78rem',
                        }}
                      >
                        {radarAccounts.map((a, idx) => {
                          const pct = Math.min(
                            100,
                            Math.round((a.effectiveUsedSeconds / Math.max(1, stopAtSeconds)) * 100)
                          );
                          return (
                            <div
                              key={a.id}
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 8,
                              }}
                            >
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                                <span
                                  style={{
                                    width: 7,
                                    height: 7,
                                    borderRadius: '50%',
                                    background:
                                      a.effectiveUsedSeconds >= stopAtSeconds
                                        ? 'var(--red)'
                                        : colors[idx % 4],
                                  }}
                                />
                                <span
                                  style={{
                                    color: a.isActiveOnRouter
                                      ? 'var(--label-primary)'
                                      : 'var(--label-secondary)',
                                  }}
                                >
                                  {a.username}
                                </span>
                              </span>
                              <span style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
                                {pct}%
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </>
                  );
                })()}
              </div>
            </div>

            <div className="clean-kv-list">
              <div className="clean-kv-row">
                <span>PPPoE State</span>
                <span>
                  {snapshot.router.connectState === 'connected' ? 'Connected' : snapshot.router.connectState}
                </span>
              </div>
              <div className="clean-kv-row">
                <span>Session Uptime</span>
                <span>
                  {snapshot.router.connectState === 'connected'
                    ? formatHms(snapshot.router.wanConnectTimeSeconds + driftSec)
                    : '—'}
                </span>
              </div>
              <div className="clean-kv-row">
                <span>Next Check</span>
                <span>
                  {snapshot.networkHealth === 'off_network'
                    ? 'Probing'
                    : nextCheckRemSec !== null
                    ? formatCompact(nextCheckRemSec)
                    : 'Scheduled'}
                </span>
              </div>
              <div className="clean-kv-row">
                <span>Last Portal Sync</span>
                <span>{formatAgo(snapshot.lastPortalSyncAt, tickMs)}</span>
              </div>
              <div className="clean-kv-row">
                <span>Telegram</span>
                <span>
                  {snapshot.settings.telegramBotUsername
                    ? `@${snapshot.settings.telegramBotUsername} · ${
                        1 + (snapshot.settings.telegramGroupChats?.length || 0)
                      }`
                    : 'Unpaired'}
                </span>
              </div>
            </div>
          </div>

          {/* 3. BILLING CYCLE CALENDAR WIDGET */}
          <CycleCalendarCard
            resetDay={snapshot.settings.billingCycleResetDay}
            secondsUntilReset={Math.max(0, snapshot.projection.secondsUntilCycleReset - driftSec)}
            safeThroughReset={snapshot.projection.safeThroughCycleReset}
            nowMs={virtualNowMs}
          />
        </section>

        {/* STUDENT ACCOUNTS SECTION */}
        <div className="section-head">
          <h2>
            Accounts
            <span className="section-head-sub">
              {snapshot.accounts.length} configured · {stopAtHours}h cap
            </span>
          </h2>
          <button
            className="ctrl-btn primary"
            disabled={isCachedCloudOffline}
            onClick={() => setAccountModal({ mode: 'add' })}
          >
            + Add Account
          </button>
        </div>

        <section className="accounts-grid">
          {snapshot.accounts.map((acc) => {
            const isFlowingAcc = acc.isActiveOnRouter && isRouterFlowing;
            const liveSecs = isFlowingAcc
              ? acc.effectiveUsedSeconds + driftSec * burnFactor
              : acc.effectiveUsedSeconds;
            const liveInFlight = isFlowingAcc
              ? acc.inFlightSeconds + driftSec * burnFactor
              : acc.inFlightSeconds;
            const remStopHrs = Math.max(0, (stopAtSeconds - liveSecs) / 3600);
            const remHardHrs = Math.max(0, (hardLimitSeconds - liveSecs) / 3600);

            const sPct = Math.min(100, (acc.settledSeconds / Math.max(1, hardLimitSeconds)) * 100);
            const iPct = Math.min(100 - sPct, (liveInFlight / Math.max(1, hardLimitSeconds)) * 100);
            const isStopped = liveSecs >= stopAtSeconds;

            return (
              <div
                key={acc.id}
                className={`surface-card ${acc.isActiveOnRouter ? 'is-active-card' : ''}`}
                style={{ padding: 22 }}
              >
                <div>
                  <div className="acc-top">
                    <div>
                      <div className="acc-name">
                        <span>{acc.username}</span>
                        {acc.isPinned && <span className="subtle-tag">Pinned</span>}
                      </div>
                      <div className="acc-person">
                        {acc.fullName || 'Pending sync'}
                        {acc.studentId ? ` · ${acc.studentId}` : ''}
                      </div>
                    </div>

                    <span className="acc-status-text">
                      <span className={accountDotClass(acc.status, isStopped)} />
                      {isStopped && !acc.isActiveOnRouter ? `Stopped` : acc.status}
                    </span>
                  </div>

                  <div className="acc-number-bar">
                    <div className="acc-big-hrs">
                      {(liveSecs / 3600).toFixed(2)}
                      <small>/ {stopAtHours}h</small>
                    </div>
                    <div
                      className="acc-rem-hrs"
                      style={{ color: isStopped ? 'var(--red)' : undefined }}
                    >
                      {remStopHrs.toFixed(1)}h left
                    </div>
                  </div>

                  <div className="meter-wrap" style={{ margin: '0 0 6px' }}>
                    <div className="meter-track" style={{ height: 5 }}>
                      <div
                        className={`meter-settled ${
                          isStopped
                            ? 'meter-red'
                            : acc.status === 'Near Limit'
                            ? 'meter-amber'
                            : ''
                        }`}
                        style={{ width: `${sPct}%` }}
                      />
                      <div className="meter-live" style={{ width: `${iPct}%` }} />
                    </div>
                    <div className="meter-tick" style={{ left: `${stopPinPct}%`, height: 11 }} />
                  </div>

                  <div className="acc-specs-2x2">
                    <div>
                      <div className="acc-spec-label">Settled / Open</div>
                      <div className="acc-spec-val">
                        {(acc.settledSeconds / 3600).toFixed(1)}h + {(liveInFlight / 3600).toFixed(2)}h
                      </div>
                    </div>

                    <div>
                      <div className="acc-spec-label">
                        {acc.extraSeconds > 0 ? 'Overage Bill' : `${hardLimitHours}h Margin`}
                      </div>
                      <div
                        className="acc-spec-val"
                        style={{ color: acc.extraSeconds > 0 ? 'var(--red)' : undefined }}
                      >
                        {acc.extraSeconds > 0
                          ? `${acc.estimatedBillTaka.toFixed(2)} Taka`
                          : `${remHardHrs.toFixed(1)}h to bill`}
                      </div>
                    </div>

                    <div>
                      <div className="acc-spec-label">Session / Rate</div>
                      <div className="acc-spec-val">
                        {acc.openSessions[0]?.location ||
                          (acc.historicalHoursPerDay !== null
                            ? `${acc.historicalHoursPerDay.toFixed(1)}h / day`
                            : `Priority #${acc.priority}`)}
                      </div>
                    </div>

                    <div>
                      <div className="acc-spec-label">Last Synced</div>
                      <div className="acc-spec-val">
                        {acc.lastSyncError ? 'Auth warning' : formatAgo(acc.lastSyncedAt, tickMs)}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="acc-bar-bottom">
                  <label
                    className="ios-switch"
                    onClick={() =>
                      !isCachedCloudOffline &&
                      runAction(`el-${acc.id}`, () =>
                        api.updateAccount(acc.id, { eligible: !acc.eligible })
                      )
                    }
                  >
                    <div className={`ios-switch-track ${acc.eligible ? 'on' : ''}`}>
                      <div className="ios-switch-thumb" />
                    </div>
                    <span>Auto</span>
                  </label>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    {!acc.isActiveOnRouter ? (
                      <button
                        className="ctrl-btn"
                        disabled={busy !== null || isCachedCloudOffline}
                        onClick={() => handleManualSwitch(acc)}
                      >
                        Switch
                      </button>
                    ) : (
                      <button
                        className="ctrl-btn"
                        disabled={busy !== null || isCachedCloudOffline}
                        onClick={() =>
                          runAction('pin-c', () =>
                            api.pinAccount(acc.isPinned ? null : acc.username)
                          )
                        }
                      >
                        {acc.isPinned ? 'Unpin' : 'Pin'}
                      </button>
                    )}

                    <button
                      className="ctrl-btn ghost"
                      disabled={isCachedCloudOffline}
                      onClick={() => setAccountModal({ mode: 'edit', acc })}
                    >
                      Edit
                    </button>

                    <button
                      className="ctrl-btn ghost ghost-danger"
                      disabled={isCachedCloudOffline}
                      onClick={() => {
                        if (window.confirm(`Remove student account "${acc.username}"?`)) {
                          void runAction(`del-${acc.id}`, () => api.deleteAccount(acc.id));
                        }
                      }}
                    >
                      Remove
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </section>

        {/* HAIRLINE ACTIVITY & AUDIT LOG */}
        <section className="surface-card">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 12,
            }}
          >
            <h2 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 600, letterSpacing: '-0.02em' }}>
              Activity
            </h2>

            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <div className="segmented">
                {[
                  { id: 'all', label: 'All' },
                  { id: 'switches', label: 'Switches' },
                  { id: 'manual', label: 'Manual' },
                  { id: 'checks', label: 'Syncs' },
                  { id: 'conflicts', label: 'Network' },
                  { id: 'alerts', label: 'Alerts' },
                ].map((f) => (
                  <button
                    key={f.id}
                    className={logFilter === f.id ? 'is-selected' : ''}
                    onClick={() => setLogFilter(f.id)}
                  >
                    {f.label}
                  </button>
                ))}
              </div>

              {snapshot.logs.length > 0 && !isCachedCloudOffline && (
                <button
                  className="ctrl-btn ghost"
                  onClick={() => runAction('clr-logs', () => api.clearLogs())}
                >
                  Clear
                </button>
              )}
            </div>
          </div>

          <div className="activity-list">
            {filteredLogs.length === 0 ? (
              <div style={{ padding: '24px 0', color: 'var(--label-tertiary)', fontSize: '0.81rem' }}>
                No events recorded.
              </div>
            ) : (
              filteredLogs.map((l: ActivityLogEntry) => {
                const dot =
                  l.level === 'error'
                    ? 'dot-red'
                    : l.level === 'warn'
                    ? 'dot-amber'
                    : l.level === 'success'
                    ? 'dot-green'
                    : 'dot-muted';
                return (
                  <div key={l.id} className="activity-row">
                    <div className="activity-left">
                      <span className={`signal-dot ${dot}`} style={{ marginTop: 6 }} />
                      <div>
                        <div className="activity-title">
                          {l.mode === 'simulation' ? 'Sandbox · ' : ''}
                          {l.title}
                        </div>
                        {l.details && <div className="activity-detail">{l.details}</div>}
                      </div>
                    </div>
                    <div className="activity-time">
                      {new Date(l.timestamp).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>
      </main>

      {accountModal && (
        <AccountModal
          mode={accountModal.mode}
          account={accountModal.acc}
          onClose={() => setAccountModal(null)}
          onSaved={(s) => {
            setSnapshot(s);
            setReceivedAtMs(Date.now());
            setAccountModal(null);
            showToast('Account saved');
          }}
        />
      )}

      {settingsOpen && (
        <SettingsModal
          snapshot={snapshot}
          onClose={() => setSettingsOpen(false)}
          onSaved={(s) => {
            setSnapshot(s);
            setReceivedAtMs(Date.now());
            setSettingsOpen(false);
            showToast('Settings saved');
          }}
        />
      )}

      {remoteOpen && (
        <RemoteCloudTelegramModal
          snapshot={snapshot}
          onClose={() => setRemoteOpen(false)}
          onUpdated={(s) => {
            setSnapshot(s);
            setReceivedAtMs(Date.now());
          }}
          onToast={showToast}
        />
      )}
    </>
  );
}

/* --- Apple-Inspired Minimal SVG Components --- */

function DonutGauge({ pct }: { pct: number }) {
  const r = 22;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - Math.min(100, Math.max(0, pct)) / 100);
  const stroke = pct >= 100 ? 'var(--red)' : pct >= 90 ? 'var(--amber)' : 'var(--green)';
  return (
    <svg width="56" height="56" viewBox="0 0 56 56">
      <circle cx="28" cy="28" r={r} fill="none" stroke="var(--track)" strokeWidth="4.5" />
      <circle
        cx="28"
        cy="28"
        r={r}
        fill="none"
        stroke={stroke}
        strokeWidth="4.5"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={offset}
        transform="rotate(-90 28 28)"
      />
      <text
        x="28"
        y="31.5"
        textAnchor="middle"
        fill="var(--label-primary)"
        fontSize="11"
        fontWeight="600"
      >
        {pct}%
      </text>
    </svg>
  );
}

function ConcentricRings({
  accounts,
  stopAtSeconds,
}: {
  accounts: AccountView[];
  stopAtSeconds: number;
}) {
  const radii = [48, 37, 26, 15];
  const colors = ['#30d158', '#64d2ff', '#f5f5f7', '#86868b'];
  return (
    <svg width="112" height="112" viewBox="0 0 112 112" style={{ flexShrink: 0 }}>
      {accounts.slice(0, 4).map((acc, i) => {
        const r = radii[i];
        const c = 2 * Math.PI * r;
        const ratio = Math.min(1, acc.effectiveUsedSeconds / Math.max(1, stopAtSeconds));
        const offset = c * (1 - Math.max(ratio, acc.isActiveOnRouter ? 0.04 : 0));
        const stroke = acc.effectiveUsedSeconds >= stopAtSeconds ? 'var(--red)' : colors[i];
        return (
          <g key={acc.id}>
            <circle cx="56" cy="56" r={r} fill="none" stroke="var(--track)" strokeWidth="5.5" />
            <circle
              cx="56"
              cy="56"
              r={r}
              fill="none"
              stroke={stroke}
              strokeWidth="5.5"
              strokeLinecap="round"
              strokeDasharray={c}
              strokeDashoffset={offset}
              transform="rotate(-90 56 56)"
            />
          </g>
        );
      })}
    </svg>
  );
}

function CycleCalendarCard(props: {
  resetDay: number;
  secondsUntilReset: number;
  safeThroughReset: boolean;
  nowMs: number;
}) {
  const now = new Date(props.nowMs);
  const year = now.getFullYear();
  const month = now.getMonth();
  const today = now.getDate();
  const monthNames = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ];

  const firstDow = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const cells: Array<number | null> = [];
  for (let i = 0; i < firstDow; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(d);

  return (
    <div className="surface-card">
      <div>
        <div className="ios-cal-top">
          <div>
            <div className="eyebrow">Billing Cycle</div>
            <div className="ios-cal-month">
              {monthNames[month]} {year}
            </div>
          </div>
          <div>
            <div className="ios-cal-reset-num">{props.resetDay}</div>
            <div style={{ fontSize: '0.68rem', color: 'var(--label-tertiary)', textAlign: 'right' }}>
              Reset Day
            </div>
          </div>
        </div>

        <div className="ios-cal-grid">
          {['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((d, i) => (
            <div key={i} className="ios-cal-dow">
              {d}
            </div>
          ))}
          {cells.map((day, idx) => (
            <div
              key={idx}
              className={`ios-cal-day ${day === today ? 'today' : ''} ${
                day === props.resetDay && day !== today ? 'reset-day' : ''
              }`}
              title={
                day === props.resetDay ? `IUT Cycle Reset (Day ${props.resetDay})` : undefined
              }
            >
              {day ?? ''}
            </div>
          ))}
        </div>
      </div>

      <div className="ios-cal-foot">
        <span>Resets in {formatCompact(props.secondsUntilReset)}</span>
        <span style={{ color: 'var(--label-primary)', fontWeight: 500 }}>
          {props.safeThroughReset ? 'Safe thru reset' : 'Rotates pre-reset'}
        </span>
      </div>
    </div>
  );
}

/* --- Clean Sheet Modals --- */

function AccountModal(props: {
  mode: 'add' | 'edit';
  account?: AccountView;
  onClose: () => void;
  onSaved: (snap: DashboardSnapshot) => void;
}) {
  const [username, setUsername] = useState(props.account?.username || '');
  const [password, setPassword] = useState('');
  const [priority, setPriority] = useState(String(props.account?.priority ?? 4));
  const [eligible, setEligible] = useState(props.account?.eligible ?? true);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  return (
    <div className="sheet-backdrop" onClick={props.onClose}>
      <div className="sheet-modal" style={{ maxWidth: 460 }} onClick={(e) => e.stopPropagation()}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: 20,
          }}
        >
          <h3 style={{ margin: 0, fontSize: '1.12rem', fontWeight: 600, letterSpacing: '-0.02em' }}>
            {props.mode === 'add' ? 'New Student Account' : props.account?.username}
          </h3>
          <button className="ctrl-btn ghost" onClick={props.onClose}>
            Done
          </button>
        </div>

        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setSaving(true);
            setErr(null);
            try {
              const s =
                props.mode === 'add'
                  ? await api.createAccount({
                      username: username.trim(),
                      password,
                      eligible,
                      priority: parseInt(priority, 10) || 4,
                    })
                  : await api.updateAccount(props.account!.id, {
                      username: username.trim(),
                      password: password || undefined,
                      eligible,
                      priority: parseInt(priority, 10) || props.account!.priority,
                    });
              props.onSaved(s);
            } catch (e: any) {
              setErr(e.message || 'Save failed');
            } finally {
              setSaving(false);
            }
          }}
        >
          <div className="sheet-grid">
            <div className="apple-field">
              <label>Username</label>
              <input
                className="apple-input"
                required
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
            </div>

            <div className="apple-field">
              <label>Priority</label>
              <input
                type="number"
                min={1}
                max={99}
                className="apple-input"
                value={priority}
                onChange={(e) => setPriority(e.target.value)}
              />
            </div>

            <div className="apple-field full">
              <label>Password {props.mode === 'edit' ? '(optional)' : ''}</label>
              <input
                type="password"
                className="apple-input"
                required={props.mode === 'add'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={props.account?.passwordMasked || ''}
              />
            </div>

            <div className="apple-field full" style={{ marginTop: 4 }}>
              <label className="ios-switch" onClick={() => setEligible((v) => !v)}>
                <div className={`ios-switch-track ${eligible ? 'on' : ''}`}>
                  <div className="ios-switch-thumb" />
                </div>
                <span style={{ color: 'var(--label-primary)' }}>Eligible for automatic rotation</span>
              </label>
            </div>
          </div>

          {err && (
            <div style={{ color: 'var(--red)', fontSize: '0.79rem', marginTop: 12 }}>{err}</div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 24 }}>
            <button type="button" className="ctrl-btn" onClick={props.onClose}>
              Cancel
            </button>
            <button type="submit" className="ctrl-btn primary" disabled={saving}>
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function SettingsModal(props: {
  snapshot: DashboardSnapshot;
  onClose: () => void;
  onSaved: (snap: DashboardSnapshot) => void;
}) {
  const s = props.snapshot.settings;
  const [stopAtHours, setStopAtHours] = useState(String(s.stopAtHours));
  const [monthlyLimitHours, setMonthlyLimitHours] = useState(String(s.monthlyLimitHours));
  const [hardStopAtThreshold, setHardStopAtThreshold] = useState(s.hardStopAtThreshold);
  const [nearLimitWarningHours, setNearLimitWarningHours] = useState(
    String(s.nearLimitWarningHours)
  );
  const [checkIntervalSeconds, setCheckIntervalSeconds] = useState(String(s.checkIntervalSeconds));
  const [rotationStrategy, setRotationStrategy] = useState(s.rotationStrategy);
  const [billingCycleResetDay, setBillingCycleResetDay] = useState(String(s.billingCycleResetDay));
  const [externalChangeGraceMinutes, setExternalChangeGraceMinutes] = useState(
    String(s.externalChangeGraceMinutes)
  );
  const [routerUrl, setRouterUrl] = useState(s.routerUrl);
  const [routerAdminPassword, setRouterAdminPassword] = useState('');
  const [portalUrl, setPortalUrl] = useState(s.portalUrl);
  const [saving, setSaving] = useState(false);

  return (
    <div className="sheet-backdrop" onClick={props.onClose}>
      <div className="sheet-modal" onClick={(e) => e.stopPropagation()}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: 20,
          }}
        >
          <h3 style={{ margin: 0, fontSize: '1.12rem', fontWeight: 600, letterSpacing: '-0.02em' }}>
            Settings
          </h3>
          <button className="ctrl-btn ghost" onClick={props.onClose}>
            Done
          </button>
        </div>

        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setSaving(true);
            try {
              const updated = await api.updateSettings({
                stopAtHours: parseFloat(stopAtHours) || 190,
                monthlyLimitHours: parseFloat(monthlyLimitHours) || 200,
                hardStopAtThreshold,
                nearLimitWarningHours: parseFloat(nearLimitWarningHours) || 15,
                checkIntervalSeconds: parseInt(checkIntervalSeconds, 10) || 300,
                rotationStrategy,
                billingCycleResetDay: parseInt(billingCycleResetDay, 10) || 25,
                externalChangeGraceMinutes: parseInt(externalChangeGraceMinutes, 10) || 30,
                routerUrl,
                routerAdminPassword: routerAdminPassword || undefined,
                portalUrl,
              });
              props.onSaved(updated);
            } finally {
              setSaving(false);
            }
          }}
        >
          <div className="sheet-grid">
            <div className="apple-field">
              <label>Auto-Stop Cap (Hours)</label>
              <input
                type="number"
                step="0.5"
                min="1"
                className="apple-input"
                value={stopAtHours}
                onChange={(e) => setStopAtHours(e.target.value)}
              />
            </div>

            <div className="apple-field">
              <label>Monthly Free Quota (Hours)</label>
              <input
                type="number"
                step="1"
                min="1"
                className="apple-input"
                value={monthlyLimitHours}
                onChange={(e) => setMonthlyLimitHours(e.target.value)}
              />
            </div>

            <div className="apple-field full" style={{ margin: '4px 0' }}>
              <label
                className="ios-switch"
                onClick={() => setHardStopAtThreshold((v) => !v)}
              >
                <div className={`ios-switch-track ${hardStopAtThreshold ? 'on' : ''}`}>
                  <div className="ios-switch-thumb" />
                </div>
                <span style={{ color: 'var(--label-primary)' }}>
                  Park PPPoE dial-up when all eligible accounts reach {stopAtHours}h
                </span>
              </label>
            </div>

            <div className="apple-field">
              <label>Warning Margin (Hours)</label>
              <input
                type="number"
                min="1"
                className="apple-input"
                value={nearLimitWarningHours}
                onChange={(e) => setNearLimitWarningHours(e.target.value)}
              />
            </div>

            <div className="apple-field">
              <label>Rotation Strategy</label>
              <select
                className="apple-input"
                value={rotationStrategy}
                onChange={(e) => setRotationStrategy(e.target.value as any)}
              >
                <option value="most_remaining">Most remaining hours first</option>
                <option value="priority_order">Priority order</option>
              </select>
            </div>

            <div className="apple-field">
              <label>Portal Sync Interval (Sec)</label>
              <input
                type="number"
                min="30"
                className="apple-input"
                value={checkIntervalSeconds}
                onChange={(e) => setCheckIntervalSeconds(e.target.value)}
              />
            </div>

            <div className="apple-field">
              <label>Cycle Reset Day</label>
              <input
                type="number"
                min="1"
                max="28"
                className="apple-input"
                value={billingCycleResetDay}
                onChange={(e) => setBillingCycleResetDay(e.target.value)}
              />
            </div>

            <div className="apple-field">
              <label>External Edit Hold (Mins)</label>
              <input
                type="number"
                min="0"
                className="apple-input"
                value={externalChangeGraceMinutes}
                onChange={(e) => setExternalChangeGraceMinutes(e.target.value)}
              />
            </div>

            <div className="apple-field">
              <label>Router URL</label>
              <input
                className="apple-input"
                value={routerUrl}
                onChange={(e) => setRouterUrl(e.target.value)}
              />
            </div>

            <div className="apple-field">
              <label>Router Admin Password</label>
              <input
                type="password"
                className="apple-input"
                value={routerAdminPassword}
                onChange={(e) => setRouterAdminPassword(e.target.value)}
                placeholder={s.routerPasswordMasked || 'Unchanged'}
              />
            </div>

            <div className="apple-field">
              <label>IUSERS Portal URL</label>
              <input
                className="apple-input"
                value={portalUrl}
                onChange={(e) => setPortalUrl(e.target.value)}
              />
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 24 }}>
            <button type="button" className="ctrl-btn" onClick={props.onClose}>
              Cancel
            </button>
            <button type="submit" className="ctrl-btn primary" disabled={saving}>
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function RemoteCloudTelegramModal(props: {
  snapshot: DashboardSnapshot;
  onClose: () => void;
  onUpdated: (snap: DashboardSnapshot) => void;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [info, setInfo] = useState<RemoteInfoResponse | null>(null);
  const [botToken, setBotToken] = useState('');
  const [botBusy, setBotBusy] = useState(false);

  const refresh = async () => {
    try {
      const r = await api.getRemoteInfo();
      setInfo(r);
    } catch {}
  };

  useEffect(() => {
    void refresh();
  }, [
    props.snapshot.tunnel.publicUrl,
    props.snapshot.settings.telegramPaired,
    props.snapshot.settings.telegramGroupChats?.length,
  ]);

  return (
    <div className="sheet-backdrop" onClick={props.onClose}>
      <div className="sheet-modal" style={{ maxWidth: 680 }} onClick={(e) => e.stopPropagation()}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: 22,
          }}
        >
          <h3 style={{ margin: 0, fontSize: '1.12rem', fontWeight: 600, letterSpacing: '-0.02em' }}>
            Cloud Access & Telegram
          </h3>
          <button className="ctrl-btn ghost" onClick={props.onClose}>
            Done
          </button>
        </div>

        {/* SECTION 1: CLOUD PAIRING */}
        <div
          style={{
            display: 'flex',
            gap: 20,
            flexWrap: 'wrap',
            alignItems: 'center',
            paddingBottom: 22,
            marginBottom: 22,
            borderBottom: '1px solid var(--hairline)',
          }}
        >
          {info?.qrSvg ? (
            <div className="qr-squircle" dangerouslySetInnerHTML={{ __html: info.qrSvg }} />
          ) : (
            <div className="qr-squircle" />
          )}

          <div style={{ flex: 1, minWidth: 230 }}>
            <div style={{ fontWeight: 600, fontSize: '0.94rem', marginBottom: 4 }}>
              Off-Campus GitHub Cloud Link
            </div>
            <div style={{ fontSize: '0.8rem', color: 'var(--label-secondary)', marginBottom: 12 }}>
              Scan once on mobile data or external Wi-Fi. Automatically tracks new tunnel URLs after
              reboots and caches your latest usage snapshot when the dorm host is offline.
            </div>

            {info && (
              <div style={{ fontSize: '0.76rem', color: 'var(--label-secondary)', marginBottom: 14 }}>
                <div>
                  Cloud:{' '}
                  <a
                    href={info.pairUrl}
                    target="_blank"
                    rel="noreferrer"
                    style={{ color: 'var(--label-primary)' }}
                  >
                    {info.cloudPagesUrl || 'GitHub Pages'}
                  </a>
                </div>
                {props.snapshot.tunnel.publicUrl && (
                  <div style={{ marginTop: 3 }}>
                    Tunnel:{' '}
                    <a
                      href={info.directTunnelUrl}
                      target="_blank"
                      rel="noreferrer"
                      style={{ color: 'var(--label-secondary)' }}
                    >
                      {props.snapshot.tunnel.publicUrl}
                    </a>
                  </div>
                )}
              </div>
            )}

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {info && (
                <>
                  <button
                    className="ctrl-btn primary"
                    onClick={() => {
                      navigator.clipboard.writeText(info.pairUrl);
                      props.onToast('Copied permanent Cloud URL');
                    }}
                  >
                    Copy Cloud Link
                  </button>
                  <button
                    className="ctrl-btn"
                    onClick={() => {
                      navigator.clipboard.writeText(info.directTunnelUrl);
                      props.onToast('Copied direct tunnel link');
                    }}
                  >
                    Copy Direct Tunnel
                  </button>
                </>
              )}
            </div>
          </div>
        </div>

        {/* SECTION 2: TELEGRAM DM + GROUPS */}
        <div>
          <div style={{ fontWeight: 600, fontSize: '0.94rem', marginBottom: 4 }}>
            Telegram Bot {info?.telegram.botUsername ? `(@${info.telegram.botUsername})` : ''}
          </div>
          <div style={{ fontSize: '0.8rem', color: 'var(--label-secondary)', marginBottom: 14 }}>
            Works in your personal DM and any Dorm Group. Click <strong>Add to Group</strong> below
            or send <code>/status</code> in any group where your bot is a member.
          </div>

          {info?.telegram.botUsername && (
            <>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 16 }}>
                {info.telegram.groupDeepLink && (
                  <a
                    href={info.telegram.groupDeepLink}
                    target="_blank"
                    rel="noreferrer"
                    className="ctrl-btn primary"
                  >
                    + Add to Telegram Group
                  </a>
                )}
                {info.telegram.deepLink && (
                  <a
                    href={info.telegram.deepLink}
                    target="_blank"
                    rel="noreferrer"
                    className="ctrl-btn"
                  >
                    Open DM
                  </a>
                )}
                <button
                  type="button"
                  className="ctrl-btn"
                  onClick={async () => {
                    const r = await api.testNotifications();
                    props.onToast(
                      r.delivered.length > 0
                        ? `Sent via ${r.delivered.join(', ')}`
                        : 'No chats delivered',
                      r.delivered.length === 0
                    );
                  }}
                >
                  Send Test Alert
                </button>
              </div>

              <div className="clean-kv-list" style={{ marginBottom: 16 }}>
                {info.telegram.chatId && (
                  <div className="clean-kv-row">
                    <span>Personal DM</span>
                    <span>Chat {info.telegram.chatId}</span>
                  </div>
                )}
                {info.telegram.groupChats.map((g) => (
                  <div key={g.id} className="clean-kv-row">
                    <span>Group · {g.title}</span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
                      <span style={{ color: 'var(--label-tertiary)' }}>{g.id}</span>
                      <button
                        className="ctrl-btn ghost ghost-danger"
                        style={{ padding: '2px 8px', fontSize: '0.73rem' }}
                        onClick={async () => {
                          const s = await api.removeTelegramGroup(g.id);
                          props.onUpdated(s);
                          await refresh();
                        }}
                      >
                        Unlink
                      </button>
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}

          <form
            style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}
            onSubmit={async (e) => {
              e.preventDefault();
              if (!botToken.trim()) return;
              setBotBusy(true);
              try {
                const res = await api.setupTelegramBot(botToken.trim());
                setBotToken('');
                const s = await api.getState();
                props.onUpdated(s);
                await refresh();
                props.onToast(`Connected @${res.botUsername}`);
              } catch (err: any) {
                props.onToast(err.message || 'Bot setup failed', true);
              } finally {
                setBotBusy(false);
              }
            }}
          >
            <input
              type="password"
              className="apple-input"
              style={{ flex: 1, minWidth: 220 }}
              value={botToken}
              onChange={(e) => setBotToken(e.target.value)}
              placeholder={
                info?.telegram.botUsername
                  ? 'Replace @BotFather token (optional)…'
                  : 'Paste Bot Token from @BotFather…'
              }
            />
            <button
              type="submit"
              className="ctrl-btn"
              disabled={botBusy || !botToken.trim()}
            >
              {botBusy ? 'Connecting…' : 'Connect'}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
