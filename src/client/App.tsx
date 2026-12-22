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
  if (s === 0) return 'Now (0m)';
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

function statusPillClass(st: AccountStatus): string {
  if (st === 'Active') return 'pill pill-mint';
  if (st === 'Near Limit') return 'pill pill-amber';
  if (st === 'Exhausted') return 'pill pill-coral';
  if (st === 'Available') return 'pill pill-mint';
  return 'pill pill-neutral';
}

function statePillClass(st: DashboardSnapshot['automationState']): string {
  if (st === 'Active' || st === 'Checking' || st === 'Switching') return 'pill pill-mint';
  if (st === 'Paused') return 'pill pill-amber';
  if (st === 'Error') return 'pill pill-coral';
  return 'pill pill-neutral';
}

export function App() {
  const [authReady, setAuthReady] = useState(false);
  const [needsLogin, setNeedsLogin] = useState(false);
  const [loginKey, setLoginKey] = useState('');
  const [loginError, setLoginError] = useState<string | null>(null);

  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [isCachedCloudOffline, setIsCachedCloudOffline] = useState(false);
  const [cachedTimestamp, setCachedTimestamp] = useState<string | null>(null);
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
    }, 4000);
  };

  useEffect(() => {
    const id = setInterval(() => setTickMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    (async () => {
      const { accessKey } = absorbUrlPairingParams();

      // If hosted on free static GitHub Pages, discover live dorm tunnel & cached stats via encrypted beacon!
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
          // Dorm PC is offline/restarting, but GitHub Pages decrypts & renders the last synced stats!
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

  // Connect live SSE stream (works both locally and cross-origin from GitHub Pages!)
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
      // On GitHub Pages, if the dorm PC rebooted and got a new tunnel URL, re-discover via encrypted beacon!
      if (isStaticCloudHost()) {
        void resolveCloudBeacon().then((b) => {
          if (b?.snapshot && !b.tunnelUrl) {
            setSnapshot(b.snapshot);
            setIsCachedCloudOffline(true);
            setCachedTimestamp(b.updatedAt);
          }
        });
      }
    };

    return () => es.close();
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
      <div className="modal-mask" style={{ background: 'var(--bg-canvas)' }}>
        <div style={{ color: 'var(--text-sub)', fontSize: '0.88rem' }}>
          Connecting to IUT PPPoE Guardian...
        </div>
      </div>
    );
  }

  if (needsLogin) {
    return (
      <div className="modal-mask" style={{ background: 'var(--bg-canvas)' }}>
        <form
          className="bento-card glow-mint"
          style={{ width: '100%', maxWidth: 420 }}
          onSubmit={async (e) => {
            e.preventDefault();
            setLoginError(null);
            try {
              if (isStaticCloudHost()) {
                localStorage.setItem('guardian_raw_access_key', loginKey.trim());
                const b = await resolveCloudBeacon();
                if (b && !getApiBase()) {
                  setSnapshot(b.snapshot);
                  setIsCachedCloudOffline(true);
                  setCachedTimestamp(b.updatedAt);
                  setNeedsLogin(false);
                  return;
                }
              }
              await api.loginWithKey(loginKey.trim());
              const st = await api.getState();
              setSnapshot(st);
              setReceivedAtMs(Date.now());
              setNeedsLogin(false);
            } catch (err: any) {
              setLoginError(err.message || 'Invalid Access Key');
            }
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
            <div className="brand-mark">
              <ShieldSvg />
            </div>
            <div>
              <div style={{ fontWeight: 700, fontSize: '1.05rem' }}>IUT PPPoE Guardian</div>
              <div style={{ fontSize: '0.76rem', color: 'var(--text-sub)' }}>
                {isStaticCloudHost()
                  ? 'GitHub Cloud Console — Pair via Dorm QR'
                  : 'Remote Access Authentication'}
              </div>
            </div>
          </div>
          <p style={{ fontSize: '0.81rem', color: 'var(--text-sub)', marginTop: 0 }}>
            {isStaticCloudHost()
              ? 'Scan the Cloud QR code from your dorm dashboard once to pair this browser permanently, or enter your Access Key.'
              : 'Enter your Remote Access Key or scan the pairing QR code from the host dashboard.'}
          </p>
          <div className="field" style={{ marginBottom: 14 }}>
            <label>Remote Access Key</label>
            <input
              type="password"
              className="field-input"
              value={loginKey}
              onChange={(e) => setLoginKey(e.target.value)}
              placeholder="Paste access key..."
              autoFocus
            />
          </div>
          {loginError && (
            <div style={{ color: 'var(--coral)', fontSize: '0.78rem', marginBottom: 12 }}>
              {loginError}
            </div>
          )}
          <button type="submit" className="btn btn-solid-mint" style={{ width: '100%' }}>
            Unlock Dashboard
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
        )}h (>= ${stopAtHours}h cap).\n\nSwitch AND Pin "${
          acc.username
        }" so automation doesn't immediately stop/rotate away?`
      );
      if (!ok) return;
      pin = true;
    }
    void runAction(`sw-${acc.id}`, () => api.switchAccount(acc.id, pin));
  };

  return (
    <div className="dashboard-wrap">
      {toast && <div className={`toast-pill ${toast.err ? 'err' : ''}`}>{toast.msg}</div>}

      {/* TOP COMMAND HEADER */}
      <header className="top-header">
        <div className="brand-cluster">
          <div className="brand-mark">
            <ShieldSvg />
          </div>
          <div>
            <h1 className="brand-heading">
              IUT PPPoE Guardian
              <span className={statePillClass(snapshot.automationState)}>
                <span className="pill-dot" />
                {snapshot.isQuotaParked ? `Stopped at ${stopAtHours}h` : snapshot.automationState}
              </span>
              <span className="pill pill-neutral">{stopAtHours}h Stop Cap</span>
            </h1>
            <div className="brand-meta">
              <span>
                {snapshot.router.reachable
                  ? `${snapshot.router.routerName || 'Tenda Router'} · ${
                      snapshot.router.onlineDevices ?? 0
                    } devices online`
                  : 'Router Unreachable'}
              </span>
              {snapshot.router.wanIp && (
                <>
                  <span>·</span>
                  <span>WAN {snapshot.router.wanIp}</span>
                </>
              )}
              <span>·</span>
              <span>
                Cycle: {snapshot.accounts[0]?.cycleStartLabel || `Day ${snapshot.settings.billingCycleResetDay}`}
              </span>
              {snapshot.currentOperation && (
                <>
                  <span>·</span>
                  <span style={{ color: 'var(--mint)', fontWeight: 600 }}>
                    {snapshot.currentOperation}...
                  </span>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="header-actions">
          <div className="seg-control">
            <button
              className={`seg-btn ${snapshot.mode === 'live' ? 'active-live' : ''}`}
              disabled={busy !== null || isCachedCloudOffline}
              onClick={() =>
                snapshot.mode !== 'live' && runAction('mode', () => api.setMode('live'))
              }
            >
              Live Network
            </button>
            <button
              className={`seg-btn ${snapshot.mode === 'simulation' ? 'active-sim' : ''}`}
              disabled={busy !== null || isCachedCloudOffline}
              onClick={() =>
                snapshot.mode !== 'simulation' &&
                runAction('mode', () => api.setMode('simulation'))
              }
            >
              Simulation
            </button>
          </div>

          <button
            className="btn"
            disabled={busy !== null || isCachedCloudOffline}
            onClick={() => runAction('sync', () => api.syncNow())}
          >
            {busy === 'sync' ? 'Syncing...' : 'Sync Now'}
          </button>

          {isPaused ? (
            <button
              className="btn btn-mint"
              disabled={busy !== null || isCachedCloudOffline}
              onClick={() => runAction('resume', () => api.resume())}
            >
              ▶ Resume{pauseRemSec !== null ? ` (${formatCompact(pauseRemSec)})` : ''}
            </button>
          ) : (
            <div className="dropdown-anchor">
              <button
                className="btn btn-amber"
                disabled={isCachedCloudOffline}
                onClick={() => setPauseMenuOpen((v) => !v)}
              >
                ❚❚ Pause
              </button>
              {pauseMenuOpen && (
                <div className="dropdown-box">
                  {[
                    { label: '30 Mins (Quiz / Call)', mins: 30 },
                    { label: '1 Hour (Match / Meeting)', mins: 60 },
                    { label: '2 Hours (Online Exam)', mins: 120 },
                    { label: '4 Hours (Long Session)', mins: 240 },
                  ].map((o) => (
                    <button
                      key={o.mins}
                      className="dropdown-opt"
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
                      className="field-input"
                      style={{ padding: '5px 8px', fontSize: '0.76rem' }}
                      value={customPauseMins}
                      onChange={(e) => setCustomPauseMins(e.target.value)}
                    />
                    <button
                      className="btn btn-sm"
                      onClick={() => {
                        const m = parseInt(customPauseMins, 10);
                        if (m > 0) {
                          setPauseMenuOpen(false);
                          void runAction('pause', () => api.pause(m, `Paused for ${m}m`));
                        }
                      }}
                    >
                      Set
                    </button>
                  </div>
                  <button
                    className="dropdown-opt"
                    style={{ color: '#fbbf24' }}
                    onClick={() => {
                      setPauseMenuOpen(false);
                      void runAction('pause', () => api.pause(null, 'Paused indefinitely'));
                    }}
                  >
                    Pause Indefinitely
                  </button>
                </div>
              )}
            </div>
          )}

          <button className="btn btn-mint" onClick={() => setRemoteOpen(true)}>
            Cloud & Telegram
            {(snapshot.tunnel.publicUrl || snapshot.settings.telegramPaired) && ' ●'}
          </button>

          <button className="btn" onClick={() => setSettingsOpen(true)}>
            Settings
          </button>
        </div>
      </header>

      {/* BANNERS */}
      <div className="banners-list">
        {isCachedCloudOffline && (
          <div className="banner-item warn">
            <div>
              <strong>GitHub Cloud Snapshot Mode</strong> — Dorm PC is currently offline or
              restarting. Displaying last encrypted sync from{' '}
              {cachedTimestamp ? new Date(cachedTimestamp).toLocaleString() : 'earlier'}. Live
              controls reconnect automatically when your dorm PC is online.
            </div>
            <button
              className="btn btn-sm btn-mint"
              onClick={async () => {
                await resolveCloudBeacon();
                window.location.reload();
              }}
            >
              Retry Live Connection
            </button>
          </div>
        )}

        {isPaused && (
          <div className="banner-item warn">
            <div>
              <strong>Automation Paused</strong>{' '}
              {pauseRemSec !== null
                ? `— Auto-resumes in ${formatCompact(pauseRemSec)}`
                : '(Indefinite)'}{' '}
              · {snapshot.pauseReason || 'Internet will not switch mid-session.'}
            </div>
            <button
              className="btn btn-sm btn-mint"
              onClick={() => runAction('resume', () => api.resume())}
            >
              Resume Now
            </button>
          </div>
        )}

        {snapshot.alerts.map((al) => (
          <div key={al.id} className={`banner-item ${al.severity}`}>
            <div>
              <strong>{al.title}</strong> — {al.message}
            </div>
            {al.id === 'external-hold' && (
              <div style={{ display: 'flex', gap: 6 }}>
                {snapshot.externalHoldUsername && (
                  <button
                    className="btn btn-sm"
                    onClick={() =>
                      runAction('pin-ext', () => api.pinAccount(snapshot.externalHoldUsername))
                    }
                  >
                    Keep Pinned
                  </button>
                )}
                <button
                  className="btn btn-sm btn-mint"
                  onClick={() => runAction('clr-hold', () => api.clearExternalHold())}
                >
                  Resume Auto
                </button>
              </div>
            )}
          </div>
        ))}
      </div>

      {/* SIMULATION SANDBOX STRIP */}
      {snapshot.mode === 'simulation' && snapshot.simulation && (
        <section className="sim-bento">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 10,
            }}
          >
            <div>
              <div className="card-label" style={{ color: 'var(--violet)' }}>
                Off-Network Simulation Sandbox ({stopAtHours}h Cap)
              </div>
              <div style={{ fontSize: '0.79rem', color: 'var(--text-sub)' }}>
                Test {stopAtHours}h auto-switching, failover, external router conflicts, 25th quota
                resets, and offline handling safely.
              </div>
            </div>
            <button
              className="btn btn-sm"
              onClick={() =>
                runAction('sim-rst', () => api.runSimulation({ type: 'reset_demo' }))
              }
            >
              Reset Demo Scenario
            </button>
          </div>

          <div className="sim-cols">
            <div className="sim-group">
              <div className="sim-group-title">Time & {stopAtHours}h Cap Triggers</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                <button
                  className="btn btn-sm"
                  onClick={() =>
                    runAction('ff1', () =>
                      api.runSimulation({ type: 'fast_forward', seconds: 3600 })
                    )
                  }
                >
                  +1h
                </button>
                <button
                  className="btn btn-sm"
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
                      className="btn btn-sm btn-amber"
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
                      Set {(stopAtHours - 0.2).toFixed(1)}h
                    </button>
                    <button
                      className="btn btn-sm btn-mint"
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
                      Hit {stopAtHours}h Stop
                    </button>
                  </>
                )}
              </div>
            </div>

            <div className="sim-group">
              <div className="sim-group-title">Conflicts & Monthly Cycle Reset</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {snapshot.accounts
                  .filter((a) => !a.isActiveOnRouter)
                  .slice(0, 2)
                  .map((a) => (
                    <button
                      key={a.id}
                      className="btn btn-sm"
                      onClick={() =>
                        runAction('ext', () =>
                          api.runSimulation({ type: 'external_change', username: a.username })
                        )
                      }
                    >
                      Roommate → {a.username}
                    </button>
                  ))}
                <button
                  className="btn btn-sm btn-mint"
                  onClick={() =>
                    runAction('qrst', () => api.runSimulation({ type: 'quota_reset' }))
                  }
                >
                  25th Quota Reset
                </button>
              </div>
            </div>

            <div className="sim-group">
              <div className="sim-group-title">Offline & Multi-Account Failover</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                <button
                  className={`btn btn-sm ${
                    snapshot.simulation.networkReachable ? 'btn-coral' : 'btn-mint'
                  }`}
                  onClick={() =>
                    runAction('net', () =>
                      api.runSimulation({
                        type: 'toggle_network',
                        reachable: !snapshot.simulation!.networkReachable,
                      })
                    )
                  }
                >
                  {snapshot.simulation.networkReachable ? 'Disconnect Router' : 'Reconnect Router'}
                </button>
                {snapshot.accounts.map((a) => {
                  const failing = snapshot.simulation!.failAccountUsernames.includes(
                    a.username.toLowerCase()
                  );
                  return (
                    <button
                      key={a.id}
                      className={`btn btn-sm ${failing ? 'btn-coral' : ''}`}
                      onClick={() =>
                        runAction(`fail-${a.id}`, () =>
                          api.runSimulation({
                            type: 'toggle_fail_account',
                            username: a.username,
                          })
                        )
                      }
                    >
                      {failing ? `Restore ${a.username}` : `Fail ${a.username}`}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </section>
      )}

      {/* HERO 3-CARD BENTO ROW */}
      <section className="hero-bento">
        {/* CARD 1: ACTIVE ACCOUNT & FULL PROJECTION STATS */}
        <div className="bento-card glow-mint">
          <div className="hero-main-top">
            <div>
              <div className="card-label">Currently Dialed PPPoE Account</div>
              <div className="hero-account-title">
                <span>
                  {snapshot.isQuotaParked
                    ? `Parked (${stopAtHours}h Cap Reached)`
                    : snapshot.router.pppoeUsername || 'Not Connected'}
                </span>
                {activeAccount && (
                  <span className={statusPillClass(activeAccount.status)}>
                    {activeAccount.status}
                  </span>
                )}
                {activeAccount?.subBadges.map((b) => (
                  <span key={b} className="pill pill-violet">
                    {b}
                  </span>
                ))}
              </div>
              <div className="hero-student-sub">
                {activeAccount?.fullName || ''}
                {activeAccount?.studentId ? ` · ID ${activeAccount.studentId}` : ''}
                {snapshot.router.wanIp ? ` · WAN ${snapshot.router.wanIp}` : ''}
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              {activeAccount && (
                <button
                  className={`btn btn-sm ${activeAccount.isPinned ? 'btn-amber' : ''}`}
                  disabled={busy !== null || isCachedCloudOffline}
                  onClick={() =>
                    runAction('pin-hero', () =>
                      api.pinAccount(activeAccount.isPinned ? null : activeAccount.username)
                    )
                  }
                >
                  {activeAccount.isPinned ? 'Unpin Account' : 'Pin Account'}
                </button>
              )}
              <DonutGauge pct={activeStopPct} />
            </div>
          </div>

          {activeAccount ? (
            <>
              <div className="hero-stats-mid">
                <div>
                  <div className="big-timer">{formatHms(activeLiveSecs)}</div>
                  <div className="settled-note">
                    Settled on IUSERS: <strong>{formatHms(activeAccount.settledSeconds)}</strong> +
                    Live Open Session: <strong>{formatHms(activeLiveInFlight)}</strong>
                    {activeAccount.activeSessionCount > 1
                      ? ` (${activeAccount.activeSessionCount} concurrent sessions)`
                      : ''}
                  </div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div style={{ fontSize: '1.28rem', fontWeight: 700, color: 'var(--mint)' }}>
                    {activeSafeRemHours.toFixed(2)} hrs left
                  </div>
                  <div style={{ fontSize: '0.75rem', color: 'var(--text-sub)' }}>
                    Stops automatically at {stopAtHours}h ({hardLimitHours - stopAtHours}h buffer
                    before {hardLimitHours}h bill)
                  </div>
                </div>
              </div>

              <div className="dual-bar-wrap">
                <div className="dual-bar-track">
                  <div
                    className={`dual-bar-settled ${
                      activeLiveSecs >= stopAtSeconds
                        ? 'dual-bar-stop'
                        : activeAccount.status === 'Near Limit'
                        ? 'dual-bar-warn'
                        : ''
                    }`}
                    style={{ width: `${settledWidthPct}%` }}
                  />
                  <div
                    className="dual-bar-inflight"
                    style={{ width: `${inFlightWidthPct}%` }}
                  />
                </div>
                <div
                  className="stop-pin-line"
                  style={{ left: `${stopPinPct}%` }}
                  title={`Auto-stop cap: ${stopAtHours}h`}
                />
                <div className="bar-legend">
                  <span>0h</span>
                  <span style={{ color: 'var(--mint)' }}>● Settled + ○ Live Session</span>
                  <span style={{ color: '#ffffff' }}>▲ {stopAtHours}h Auto-Stop</span>
                  <span>{hardLimitHours}h Limit</span>
                </div>
              </div>

              <div className="sub-tiles-3">
                <div className="sub-tile">
                  <div className="sub-tile-k">Continuous Switch Countdown</div>
                  <div className="sub-tile-v">{formatCompact(liveContinuousSwitchSec)}</div>
                  <div className="sub-tile-s">
                    {snapshot.projection.continuousThresholdEta
                      ? `ETA ${new Date(
                          snapshot.projection.continuousThresholdEta
                        ).toLocaleString([], {
                          month: 'short',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}`
                      : 'At continuous 24/7 burn'}
                  </div>
                </div>

                <div className="sub-tile">
                  <div className="sub-tile-k">Historical Rate Projection</div>
                  <div className="sub-tile-v">
                    {formatCompact(snapshot.projection.historicalSecondsToThreshold)}
                  </div>
                  <div className="sub-tile-s">
                    Avg {snapshot.projection.historicalHoursPerDay.toFixed(1)}h/day (
                    {snapshot.projection.burnRateHoursPerHour.toFixed(1)}x live burn)
                  </div>
                </div>

                <div className="sub-tile">
                  <div className="sub-tile-k">Combined Eligible Safe Pool</div>
                  <div className="sub-tile-v" style={{ color: 'var(--mint)' }}>
                    {totalPoolSafeHours.toFixed(1)} hrs
                  </div>
                  <div className="sub-tile-s">
                    {(totalPoolSafeHours / 24).toFixed(1)} days continuous runway
                  </div>
                </div>
              </div>
            </>
          ) : (
            <div style={{ padding: '26px 0', color: 'var(--text-sub)', fontSize: '0.88rem' }}>
              {snapshot.isQuotaParked
                ? `All eligible accounts reached the ${stopAtHours}h stop cap. PPPoE is safely parked so zero accounts get billed extra. Add a fresh account or click Switch Now below to override.`
                : 'No managed student account is currently active on the router. Click Sync Now or Switch Now on an account card below.'}
            </div>
          )}
        </div>

        {/* CARD 2: CONCENTRIC MULTI-RING QUOTA RADAR + ROUTER TELEMETRY */}
        <div className="bento-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span className="card-label">Multi-Account Radar & Router</span>
            <span
              className={`pill ${
                snapshot.networkHealth === 'online' ? 'pill-mint' : 'pill-amber'
              }`}
            >
              {snapshot.networkHealth === 'online'
                ? 'Campus Online'
                : snapshot.networkHealth === 'portal_unreachable'
                ? 'Portal Down'
                : 'Off-Network'}
            </span>
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 18,
              margin: '12px 0 8px',
            }}
          >
            {(() => {
              const radarAccounts = [...snapshot.accounts]
                .sort((a, b) => {
                  if (a.isActiveOnRouter !== b.isActiveOnRouter) return a.isActiveOnRouter ? -1 : 1;
                  return b.effectiveUsedSeconds - a.effectiveUsedSeconds;
                })
                .slice(0, 4);
              const colors = ['#2dd4bf', '#14b8a6', '#5eead4', '#38bdf8'];
              return (
                <>
                  <ConcentricRings accounts={radarAccounts} stopAtSeconds={stopAtSeconds} />
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: '0.76rem' }}>
                    {radarAccounts.map((a, idx) => {
                      const pct = Math.min(
                        100,
                        Math.round((a.effectiveUsedSeconds / Math.max(1, stopAtSeconds)) * 100)
                      );
                      return (
                        <div key={a.id} style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                          <span
                            style={{
                              width: 8,
                              height: 8,
                              borderRadius: '50%',
                              background:
                                a.effectiveUsedSeconds >= stopAtSeconds ? '#fb7185' : colors[idx % 4],
                            }}
                          />
                          <span style={{ color: a.isActiveOnRouter ? 'var(--text-main)' : 'var(--text-sub)' }}>
                            {a.username}
                          </span>
                          <strong>{pct}%</strong>
                        </div>
                      );
                    })}
                  </div>
                </>
              );
            })()}
          </div>

          <div className="telem-rows">
            <div className="telem-row">
              <span>Router PPPoE State</span>
              <span
                style={{
                  color:
                    snapshot.router.connectState === 'connected'
                      ? 'var(--mint)'
                      : 'var(--amber)',
                }}
              >
                {snapshot.router.connectState.toUpperCase()} ({snapshot.router.statusCode || '—'})
              </span>
            </div>
            <div className="telem-row">
              <span>PPPoE Session Uptime</span>
              <span>
                {snapshot.router.connectState === 'connected'
                  ? formatHms(snapshot.router.wanConnectTimeSeconds + driftSec)
                  : '0h 00m 00s'}
              </span>
            </div>
            <div className="telem-row">
              <span>Next Auto Check</span>
              <span>
                {snapshot.networkHealth === 'off_network'
                  ? 'Probing 15s'
                  : nextCheckRemSec !== null
                  ? `in ${formatCompact(nextCheckRemSec)}`
                  : 'Scheduled'}
              </span>
            </div>
            <div className="telem-row">
              <span>Last IUSERS Sync</span>
              <span>{formatAgo(snapshot.lastPortalSyncAt, tickMs)}</span>
            </div>
            <div className="telem-row">
              <span>Telegram Bot</span>
              <span>
                {snapshot.settings.telegramBotUsername
                  ? `@${snapshot.settings.telegramBotUsername} (${
                      1 + (snapshot.settings.telegramGroupChats?.length || 0)
                    } chat${(snapshot.settings.telegramGroupChats?.length || 0) > 0 ? 's' : ''})`
                  : 'Not paired'}
              </span>
            </div>
          </div>
        </div>

        {/* CARD 3: 25TH BILLING CYCLE MINI-CALENDAR WIDGET */}
        <CycleCalendarCard
          resetDay={snapshot.settings.billingCycleResetDay}
          secondsUntilReset={Math.max(0, snapshot.projection.secondsUntilCycleReset - driftSec)}
          safeThroughReset={snapshot.projection.safeThroughCycleReset}
          nowMs={virtualNowMs}
        />
      </section>

      {/* STUDENT ACCOUNTS ROSTER CARDS */}
      <div className="sec-bar">
        <h2 className="sec-title">
          Configured Student Accounts ({snapshot.accounts.length}) · Auto-Stop at {stopAtHours}h
        </h2>
        <button
          className="btn btn-solid-mint btn-sm"
          disabled={isCachedCloudOffline}
          onClick={() => setAccountModal({ mode: 'add' })}
        >
          + Add Student Account
        </button>
      </div>

      <section className="accounts-bento">
        {snapshot.accounts.map((acc, idx) => {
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
              className={`bento-card ${
                acc.isActiveOnRouter
                  ? 'glow-mint active-outline'
                  : isStopped
                  ? 'glow-coral'
                  : acc.status === 'Near Limit'
                  ? 'glow-amber'
                  : ''
              }`}
            >
              <div className="acc-head">
                <div className="acc-identity">
                  <div
                    className="acc-avatar"
                    style={{
                      color: isStopped
                        ? 'var(--coral)'
                        : acc.status === 'Near Limit'
                        ? 'var(--amber)'
                        : 'var(--mint)',
                    }}
                  >
                    {acc.username.slice(0, 2).toUpperCase()}
                  </div>
                  <div>
                    <div style={{ fontWeight: 700, fontSize: '1.02rem' }}>
                      {acc.username}{' '}
                      <span style={{ fontSize: '0.72rem', color: 'var(--text-dim)' }}>
                        #{acc.priority}
                      </span>
                    </div>
                    <div style={{ fontSize: '0.76rem', color: 'var(--text-sub)' }}>
                      {acc.fullName || 'Awaiting portal sync'}
                      {acc.studentId ? ` · ${acc.studentId}` : ''}
                    </div>
                  </div>
                </div>

                <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                  <span className={statusPillClass(acc.status)}>
                    {isStopped && !acc.isActiveOnRouter ? `Stopped >=${stopAtHours}h` : acc.status}
                  </span>
                  {acc.subBadges.map((sb) => (
                    <span key={sb} className="pill pill-violet">
                      {sb}
                    </span>
                  ))}
                </div>
              </div>

              {/* Dual Progress Bar + Sparkline Row */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginTop: 14 }}>
                <div className="dual-bar-wrap" style={{ flex: 1, margin: 0 }}>
                  <div className="dual-bar-track">
                    <div
                      className={`dual-bar-settled ${
                        isStopped
                          ? 'dual-bar-stop'
                          : acc.status === 'Near Limit'
                          ? 'dual-bar-warn'
                          : ''
                      }`}
                      style={{ width: `${sPct}%` }}
                    />
                    <div className="dual-bar-inflight" style={{ width: `${iPct}%` }} />
                  </div>
                  <div className="stop-pin-line" style={{ left: `${stopPinPct}%` }} />
                </div>
                <MiniWaveSparkline
                  seed={idx + 1}
                  color={isStopped ? '#fb7185' : acc.status === 'Near Limit' ? '#f59e0b' : '#2dd4bf'}
                />
              </div>

              <div className="acc-metrics-4">
                <div>
                  <div className="m-k">Total Effective Usage</div>
                  <div className="m-v">{(liveSecs / 3600).toFixed(2)} hrs</div>
                  <div style={{ fontSize: '0.68rem', color: 'var(--text-dim)' }}>
                    {formatHms(liveSecs)}
                  </div>
                </div>

                <div>
                  <div className="m-k">Remaining to {stopAtHours}h / {hardLimitHours}h</div>
                  <div className="m-v" style={{ color: isStopped ? 'var(--coral)' : 'var(--mint)' }}>
                    {remStopHrs.toFixed(1)}h{' '}
                    <span style={{ color: 'var(--text-dim)', fontWeight: 500 }}>
                      / {remHardHrs.toFixed(1)}h
                    </span>
                  </div>
                  <div style={{ fontSize: '0.68rem', color: 'var(--text-dim)' }}>
                    {isStopped ? 'At/Past 190h Stop Cap' : 'Zero-overage safe hrs'}
                  </div>
                </div>

                <div>
                  <div className="m-k">Settled vs Open Session</div>
                  <div className="m-v">
                    {(acc.settledSeconds / 3600).toFixed(1)}h{' '}
                    <span style={{ color: 'var(--text-sub)', fontWeight: 500 }}>
                      + {(liveInFlight / 3600).toFixed(2)}h
                    </span>
                  </div>
                </div>

                <div>
                  <div className="m-k">Last Sync & Avg Rate</div>
                  <div className="m-v">
                    {formatAgo(acc.lastSyncedAt, tickMs)}
                    {acc.historicalHoursPerDay !== null && (
                      <span style={{ color: 'var(--text-sub)', fontWeight: 500 }}>
                        {' '}
                        · {acc.historicalHoursPerDay.toFixed(1)}h/d
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {acc.extraSeconds > 0 && (
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    padding: '7px 11px',
                    borderRadius: 9,
                    background: 'var(--coral-soft)',
                    color: '#fda4af',
                    fontSize: '0.76rem',
                    fontWeight: 600,
                    marginBottom: 10,
                  }}
                >
                  <span>Overage (+{formatHms(acc.extraSeconds)})</span>
                  <span>Est. Bill: {acc.estimatedBillTaka.toFixed(2)} Taka</span>
                </div>
              )}

              {acc.openSessions.length > 0 && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
                  {acc.openSessions.map((s, si) => (
                    <span key={si} className="pill pill-mint" style={{ fontSize: '0.7rem' }}>
                      ● {s.location || 'Active Session'} · {s.usedMb.toFixed(0)} MB
                    </span>
                  ))}
                </div>
              )}

              {acc.lastSyncError && (
                <div style={{ fontSize: '0.74rem', color: 'var(--coral)', marginBottom: 8 }}>
                  {acc.lastSyncError}
                </div>
              )}

              <div className="acc-footer">
                <label
                  className="sw-toggle"
                  onClick={() =>
                    !isCachedCloudOffline &&
                    runAction(`el-${acc.id}`, () =>
                      api.updateAccount(acc.id, { eligible: !acc.eligible })
                    )
                  }
                >
                  <div className={`sw-track ${acc.eligible ? 'on' : ''}`}>
                    <div className="sw-knob" />
                  </div>
                  <span>Auto-Rotate</span>
                </label>

                <div style={{ display: 'flex', gap: 6 }}>
                  {!acc.isActiveOnRouter ? (
                    <button
                      className="btn btn-sm btn-mint"
                      disabled={busy !== null || isCachedCloudOffline}
                      onClick={() => handleManualSwitch(acc)}
                    >
                      Switch Now
                    </button>
                  ) : (
                    <button
                      className={`btn btn-sm ${acc.isPinned ? 'btn-amber' : ''}`}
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
                    className="btn btn-sm"
                    disabled={isCachedCloudOffline}
                    onClick={() => setAccountModal({ mode: 'edit', acc })}
                  >
                    Edit
                  </button>

                  <button
                    className="btn btn-sm btn-coral"
                    disabled={isCachedCloudOffline}
                    onClick={() => {
                      if (window.confirm(`Delete student account "${acc.username}"?`)) {
                        void runAction(`del-${acc.id}`, () => api.deleteAccount(acc.id));
                      }
                    }}
                  >
                    Delete
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </section>

      {/* ACTIVITY & AUDIT TIMELINE CARD */}
      <section className="bento-card">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 12,
          }}
        >
          <h2 className="sec-title">Activity & Audit Timeline</h2>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <div className="chip-row">
              {[
                { id: 'all', label: 'All' },
                { id: 'switches', label: 'Auto-Switches' },
                { id: 'manual', label: 'Manual' },
                { id: 'checks', label: 'Sync Checks' },
                { id: 'conflicts', label: 'Network & Conflicts' },
                { id: 'alerts', label: 'Warnings & Errors' },
              ].map((f) => (
                <button
                  key={f.id}
                  className={`chip ${logFilter === f.id ? 'active' : ''}`}
                  onClick={() => setLogFilter(f.id)}
                >
                  {f.label}
                </button>
              ))}
            </div>
            {snapshot.logs.length > 0 && !isCachedCloudOffline && (
              <button
                className="btn btn-sm"
                onClick={() => runAction('clr-logs', () => api.clearLogs())}
              >
                Clear
              </button>
            )}
          </div>
        </div>

        <div className="timeline-scroll">
          {filteredLogs.length === 0 ? (
            <div style={{ padding: '22px 0', textAlign: 'center', color: 'var(--text-dim)' }}>
              No matching events recorded yet.
            </div>
          ) : (
            filteredLogs.map((l: ActivityLogEntry) => {
              const dotColor =
                l.level === 'error'
                  ? 'var(--coral)'
                  : l.level === 'warn'
                  ? 'var(--amber)'
                  : l.level === 'success'
                  ? 'var(--mint)'
                  : '#64748b';
              return (
                <div key={l.id} className="timeline-item">
                  <div style={{ display: 'flex', gap: 11 }}>
                    <span className="tl-dot" style={{ background: dotColor }} />
                    <div>
                      <div style={{ fontWeight: 600 }}>
                        {l.mode === 'simulation' && (
                          <span className="pill pill-violet" style={{ marginRight: 6 }}>
                            SIM
                          </span>
                        )}
                        {l.title}
                      </div>
                      {l.details && (
                        <div style={{ fontSize: '0.75rem', color: 'var(--text-sub)', marginTop: 2 }}>
                          {l.details}
                        </div>
                      )}
                    </div>
                  </div>
                  <div
                    style={{
                      fontSize: '0.72rem',
                      color: 'var(--text-dim)',
                      textAlign: 'right',
                      whiteSpace: 'nowrap',
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    <div>
                      {new Date(l.timestamp).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                      })}
                    </div>
                    <div>{formatAgo(l.timestamp, tickMs)}</div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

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
    </div>
  );
}

/* --- SVG Visual Components Inspired by Reference Bento Image --- */

function ShieldSvg() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      <path d="M8.5 12.5a5 5 0 0 1 7 0" strokeLinecap="round" />
      <circle cx="12" cy="15.5" r="1" fill="currentColor" />
    </svg>
  );
}

function DonutGauge({ pct }: { pct: number }) {
  const r = 24;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - Math.min(100, Math.max(0, pct)) / 100);
  const stroke = pct >= 100 ? '#fb7185' : pct >= 90 ? '#f59e0b' : '#2dd4bf';
  return (
    <svg width="62" height="62" viewBox="0 0 62 62">
      <circle cx="31" cy="31" r={r} fill="none" stroke="#232734" strokeWidth="5.5" />
      <circle
        cx="31"
        cy="31"
        r={r}
        fill="none"
        stroke={stroke}
        strokeWidth="5.5"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={offset}
        transform="rotate(-90 31 31)"
      />
      <text
        x="31"
        y="34.5"
        textAnchor="middle"
        fill="#f4f5f8"
        fontSize="11.5"
        fontWeight="700"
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
  const radii = [50, 39, 28, 17];
  const colors = ['#2dd4bf', '#14b8a6', '#5eead4', '#38bdf8'];
  return (
    <svg width="116" height="116" viewBox="0 0 116 116">
      {accounts.slice(0, 4).map((acc, i) => {
        const r = radii[i];
        const c = 2 * Math.PI * r;
        const ratio = Math.min(1, acc.effectiveUsedSeconds / Math.max(1, stopAtSeconds));
        const offset = c * (1 - Math.max(ratio, acc.isActiveOnRouter ? 0.04 : 0));
        const stroke = acc.effectiveUsedSeconds >= stopAtSeconds ? '#fb7185' : colors[i];
        return (
          <g key={acc.id}>
            <circle cx="58" cy="58" r={r} fill="none" stroke="#222633" strokeWidth="5.5" />
            <circle
              cx="58"
              cy="58"
              r={r}
              fill="none"
              stroke={stroke}
              strokeWidth="5.5"
              strokeLinecap="round"
              strokeDasharray={c}
              strokeDashoffset={offset}
              transform="rotate(-90 58 58)"
            />
          </g>
        );
      })}
    </svg>
  );
}

function MiniWaveSparkline({ seed, color }: { seed: number; color: string }) {
  const y1 = 18 - (seed % 3) * 3;
  const y2 = 8 + (seed % 2) * 5;
  const d = `M2 ${y1} C 14 ${y2}, 22 22, 34 11 S 50 18, 62 7`;
  return (
    <svg width="64" height="24" viewBox="0 0 64 24" style={{ flexShrink: 0 }}>
      <path d={d} fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" />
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
    <div className="bento-card glow-mint">
      <div className="cal-header">
        <div>
          <div className="card-label">Billing Cycle</div>
          <div style={{ fontWeight: 700, fontSize: '0.96rem', marginTop: 3 }}>
            {monthNames[month]} {year}
          </div>
          <div style={{ fontSize: '0.73rem', color: 'var(--mint)', marginTop: 2 }}>
            Resets in {formatCompact(props.secondsUntilReset)}
          </div>
        </div>
        <div>
          <div className="cal-big-day">{props.resetDay}</div>
          <div style={{ fontSize: '0.67rem', color: 'var(--text-dim)', textAlign: 'right' }}>
            Reset Date
          </div>
        </div>
      </div>

      <div className="cal-grid">
        {['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].map((d) => (
          <div key={d} className="cal-dow">
            {d}
          </div>
        ))}
        {cells.map((day, idx) => (
          <div
            key={idx}
            className={`cal-cell ${day === today ? 'is-today' : ''} ${
              day === props.resetDay && day !== today ? 'is-reset' : ''
            }`}
            title={
              day === props.resetDay
                ? `IUT 200h Billing Cycle Reset (Day ${props.resetDay})`
                : undefined
            }
          >
            {day ?? ''}
          </div>
        ))}
      </div>

      <div
        style={{
          marginTop: 12,
          padding: '7px 10px',
          borderRadius: 10,
          background: 'var(--bg-card-inset)',
          display: 'flex',
          justifyContent: 'space-between',
          fontSize: '0.75rem',
        }}
      >
        <span style={{ color: 'var(--text-sub)' }}>Active Runway</span>
        <strong style={{ color: props.safeThroughReset ? 'var(--mint)' : '#fbbf24' }}>
          {props.safeThroughReset ? 'Safe Thru Reset' : 'Rotates Pre-Reset'}
        </strong>
      </div>
    </div>
  );
}

/* --- Modals --- */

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
    <div className="modal-mask" onClick={props.onClose}>
      <div className="modal-box" style={{ maxWidth: 500 }} onClick={(e) => e.stopPropagation()}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: 18,
          }}
        >
          <h3 style={{ margin: 0, fontSize: '1.08rem' }}>
            {props.mode === 'add'
              ? 'Add Student PPPoE Account'
              : `Edit "${props.account?.username}"`}
          </h3>
          <button className="btn btn-sm" onClick={props.onClose}>
            Close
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
          <div className="form-grid-2">
            <div className="field">
              <label>IUT Dial-Up Username</label>
              <input
                className="field-input"
                required
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
            </div>

            <div className="field">
              <label>Priority Order</label>
              <input
                type="number"
                min={1}
                max={99}
                className="field-input"
                value={priority}
                onChange={(e) => setPriority(e.target.value)}
              />
            </div>

            <div className="field full">
              <label>
                Password {props.mode === 'edit' ? '(leave blank to keep current)' : ''}
              </label>
              <input
                type="password"
                className="field-input"
                required={props.mode === 'add'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={props.account?.passwordMasked || ''}
              />
            </div>

            <div className="field full">
              <label className="sw-toggle" onClick={() => setEligible((v) => !v)}>
                <div className={`sw-track ${eligible ? 'on' : ''}`}>
                  <div className="sw-knob" />
                </div>
                <span style={{ color: 'var(--text-main)', fontWeight: 600 }}>
                  Eligible for Automatic 190h Rotation
                </span>
              </label>
            </div>
          </div>

          {err && (
            <div style={{ color: 'var(--coral)', fontSize: '0.79rem', marginTop: 12 }}>{err}</div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 20 }}>
            <button type="button" className="btn" onClick={props.onClose}>
              Cancel
            </button>
            <button type="submit" className="btn btn-solid-mint" disabled={saving}>
              {saving ? 'Saving...' : 'Save Account'}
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
    <div className="modal-mask" onClick={props.onClose}>
      <div className="modal-box" onClick={(e) => e.stopPropagation()}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: 18,
          }}
        >
          <h3 style={{ margin: 0, fontSize: '1.08rem' }}>Quota, Router & Engine Settings</h3>
          <button className="btn btn-sm" onClick={props.onClose}>
            Close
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
          <div className="form-grid-2">
            <div className="field">
              <label>Auto-Stop Every Account At (Hours)</label>
              <input
                type="number"
                step="0.5"
                min="1"
                className="field-input"
                value={stopAtHours}
                onChange={(e) => setStopAtHours(e.target.value)}
              />
            </div>

            <div className="field">
              <label>IUT Free Monthly Quota (Hours)</label>
              <input
                type="number"
                step="1"
                min="1"
                className="field-input"
                value={monthlyLimitHours}
                onChange={(e) => setMonthlyLimitHours(e.target.value)}
              />
            </div>

            <div className="field full">
              <label
                className="sw-toggle"
                onClick={() => setHardStopAtThreshold((v) => !v)}
              >
                <div className={`sw-track ${hardStopAtThreshold ? 'on' : ''}`}>
                  <div className="sw-knob" />
                </div>
                <span style={{ color: 'var(--text-main)', fontWeight: 600 }}>
                  Hard-Stop PPPoE Dial-Up if ALL Eligible Accounts Reach {stopAtHours}h
                </span>
              </label>
            </div>

            <div className="field">
              <label>Near-Limit Warning Margin (Hours)</label>
              <input
                type="number"
                min="1"
                className="field-input"
                value={nearLimitWarningHours}
                onChange={(e) => setNearLimitWarningHours(e.target.value)}
              />
            </div>

            <div className="field">
              <label>Account Rotation Strategy</label>
              <select
                className="field-input"
                value={rotationStrategy}
                onChange={(e) => setRotationStrategy(e.target.value as any)}
              >
                <option value="most_remaining">Most Remaining Hours First</option>
                <option value="priority_order">Priority Order (#1, #2...)</option>
              </select>
            </div>

            <div className="field">
              <label>Portal Sync Interval (Seconds)</label>
              <input
                type="number"
                min="30"
                className="field-input"
                value={checkIntervalSeconds}
                onChange={(e) => setCheckIntervalSeconds(e.target.value)}
              />
            </div>

            <div className="field">
              <label>Billing Cycle Reset Day (IUSERS = 25)</label>
              <input
                type="number"
                min="1"
                max="28"
                className="field-input"
                value={billingCycleResetDay}
                onChange={(e) => setBillingCycleResetDay(e.target.value)}
              />
            </div>

            <div className="field">
              <label>External Router Edit Grace Hold (Mins)</label>
              <input
                type="number"
                min="0"
                className="field-input"
                value={externalChangeGraceMinutes}
                onChange={(e) => setExternalChangeGraceMinutes(e.target.value)}
              />
            </div>

            <div className="field">
              <label>Router Admin URL</label>
              <input
                className="field-input"
                value={routerUrl}
                onChange={(e) => setRouterUrl(e.target.value)}
              />
            </div>

            <div className="field">
              <label>Router Admin Password</label>
              <input
                type="password"
                className="field-input"
                value={routerAdminPassword}
                onChange={(e) => setRouterAdminPassword(e.target.value)}
                placeholder={s.routerPasswordMasked || 'Keep existing'}
              />
            </div>

            <div className="field">
              <label>IUT Usage Portal URL</label>
              <input
                className="field-input"
                value={portalUrl}
                onChange={(e) => setPortalUrl(e.target.value)}
              />
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 20 }}>
            <button type="button" className="btn" onClick={props.onClose}>
              Cancel
            </button>
            <button type="submit" className="btn btn-solid-mint" disabled={saving}>
              {saving ? 'Saving...' : 'Save Settings'}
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
    <div className="modal-mask" onClick={props.onClose}>
      <div className="modal-box" style={{ maxWidth: 720 }} onClick={(e) => e.stopPropagation()}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: 18,
          }}
        >
          <h3 style={{ margin: 0, fontSize: '1.08rem' }}>
            GitHub Cloud Dashboard, Off-Campus QR & Telegram Groups
          </h3>
          <button className="btn btn-sm" onClick={props.onClose}>
            Close
          </button>
        </div>

        {/* 1. PERMANENT GITHUB PAGES CLOUD LINK + QR */}
        <div
          style={{
            background: 'var(--bg-card-inset)',
            border: '1px solid var(--border-soft)',
            borderRadius: 16,
            padding: 16,
            marginBottom: 16,
            display: 'flex',
            gap: 18,
            flexWrap: 'wrap',
            alignItems: 'center',
          }}
        >
          {info?.qrSvg ? (
            <div className="qr-box" dangerouslySetInnerHTML={{ __html: info.qrSvg }} />
          ) : (
            <div className="qr-box" />
          )}

          <div style={{ flex: 1, minWidth: 230 }}>
            <div className="card-label" style={{ color: 'var(--mint)', marginBottom: 4 }}>
              Permanent Free GitHub Pages Cloud URL + Live Tunnel
            </div>
            <div style={{ fontSize: '0.8rem', color: 'var(--text-sub)', marginBottom: 10 }}>
              Scan once on mobile data or home Wi-Fi. Hosted free on GitHub Pages — automatically
              follows new tunnel URLs after PC reboots and caches your latest stats even when your
              dorm PC is turned off!
            </div>

            {info && (
              <div style={{ fontSize: '0.75rem', color: 'var(--text-sub)', marginBottom: 10 }}>
                <div>
                  Permanent GitHub URL:{' '}
                  <a
                    href={info.pairUrl}
                    target="_blank"
                    rel="noreferrer"
                    style={{ color: 'var(--mint)' }}
                  >
                    {info.cloudPagesUrl || 'GitHub Pages'}
                  </a>
                </div>
                {props.snapshot.tunnel.publicUrl && (
                  <div style={{ marginTop: 3 }}>
                    Live Dorm Tunnel:{' '}
                    <a
                      href={info.directTunnelUrl}
                      target="_blank"
                      rel="noreferrer"
                      style={{ color: 'var(--text-main)' }}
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
                    className="btn btn-sm btn-solid-mint"
                    onClick={() => {
                      navigator.clipboard.writeText(info.pairUrl);
                      props.onToast('Copied permanent GitHub Cloud pairing URL!');
                    }}
                  >
                    Copy Permanent Cloud Link
                  </button>
                  <button
                    className="btn btn-sm"
                    onClick={() => {
                      navigator.clipboard.writeText(info.directTunnelUrl);
                      props.onToast('Copied direct Cloudflare HTTPS tunnel link!');
                    }}
                  >
                    Copy Direct Tunnel Link
                  </button>
                </>
              )}
            </div>
          </div>
        </div>

        {/* 2. TELEGRAM DM + DORM GROUP SUPPORT */}
        <div
          style={{
            background: 'var(--bg-card-inset)',
            border: '1px solid var(--border-soft)',
            borderRadius: 16,
            padding: 16,
          }}
        >
          <div className="card-label" style={{ color: 'var(--mint)', marginBottom: 6 }}>
            Telegram Bot — DM & Dorm Groups{' '}
            {info?.telegram.botUsername ? `(@${info.telegram.botUsername})` : ''}
          </div>

          {info?.telegram.botUsername ? (
            <>
              <div style={{ fontSize: '0.8rem', color: 'var(--text-sub)', marginBottom: 12 }}>
                Works in both your personal DMs and any Dorm Group! Click{' '}
                <strong>+ Add to Telegram Group</strong> below (or simply type{' '}
                <code>/status</code> inside any group where your bot is already a member) — it
                pairs the group automatically and posts interactive 1-tap roommate buttons!
              </div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
                {info.telegram.groupDeepLink && (
                  <a
                    href={info.telegram.groupDeepLink}
                    target="_blank"
                    rel="noreferrer"
                    className="btn btn-sm btn-solid-mint"
                  >
                    + Add @{info.telegram.botUsername} to Telegram Group
                  </a>
                )}
                {info.telegram.deepLink && (
                  <a
                    href={info.telegram.deepLink}
                    target="_blank"
                    rel="noreferrer"
                    className="btn btn-sm"
                  >
                    Open DM
                  </a>
                )}
                <button
                  type="button"
                  className="btn btn-sm btn-mint"
                  onClick={async () => {
                    const r = await api.testNotifications();
                    props.onToast(
                      r.delivered.length > 0
                        ? `Test sent via ${r.delivered.join(', ')}`
                        : 'No chats delivered',
                      r.delivered.length === 0
                    );
                  }}
                >
                  Send Test Alert to DM & Groups
                </button>
              </div>

              {/* Active Paired Chats List */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 14 }}>
                {info.telegram.chatId && (
                  <div className="telem-row" style={{ background: 'var(--bg-card)' }}>
                    <span>● Owner Personal DM</span>
                    <span style={{ color: 'var(--mint)' }}>Chat {info.telegram.chatId}</span>
                  </div>
                )}
                {info.telegram.groupChats.map((g) => (
                  <div
                    key={g.id}
                    className="telem-row"
                    style={{ background: 'var(--bg-card)' }}
                  >
                    <span>● Group: {g.title}</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ color: 'var(--mint)' }}>{g.id}</span>
                      <button
                        className="btn btn-sm btn-coral"
                        style={{ padding: '2px 8px', fontSize: '0.7rem' }}
                        onClick={async () => {
                          const s = await api.removeTelegramGroup(g.id);
                          props.onUpdated(s);
                          await refresh();
                        }}
                      >
                        Unlink
                      </button>
                    </div>
                  </div>
                ))}
                {info.telegram.groupChats.length === 0 && (
                  <div style={{ fontSize: '0.75rem', color: 'var(--text-dim)' }}>
                    No group linked yet — send <code>/status</code> in your group or click &ldquo;+
                    Add to Telegram Group&rdquo; above!
                  </div>
                )}
              </div>
            </>
          ) : null}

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
                props.onToast(`Configured @${res.botUsername} for DMs & Groups!`);
              } catch (err: any) {
                props.onToast(err.message || 'Bot setup failed', true);
              } finally {
                setBotBusy(false);
              }
            }}
          >
            <input
              type="password"
              className="field-input"
              style={{ flex: 1, minWidth: 220 }}
              value={botToken}
              onChange={(e) => setBotToken(e.target.value)}
              placeholder={
                info?.telegram.botUsername
                  ? 'Replace @BotFather token (optional)...'
                  : 'Paste Telegram Bot Token from @BotFather...'
              }
            />
            <button
              type="submit"
              className="btn btn-mint"
              disabled={botBusy || !botToken.trim()}
            >
              {botBusy ? 'Configuring...' : 'Configure Bot'}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
