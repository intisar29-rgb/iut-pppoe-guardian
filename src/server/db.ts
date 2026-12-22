import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ActivityLogEntry,
  LogCategory,
  LogLevel,
  OperatingMode,
  PortalSession,
  RotationStrategy,
  TelegramGroupChat,
} from '../shared/types.js';
import {
  DEFAULT_PORTAL_URL,
  DEFAULT_ROUTER_ADMIN_PWD,
  DEFAULT_ROUTER_URL,
  PRELOADED_ACCOUNTS,
} from './config.js';
import { VaultCrypto, generateAccessKey, generateNtfyTopic } from './crypto.js';

export const DEFAULT_CLOUD_PAGES_URL = 'https://intisar29-rgb.github.io/iut-pppoe-guardian';

export interface AccountRow {
  id: number;
  username: string;
  passwordEnc: string;
  eligible: boolean;
  priority: number;
  fullName: string | null;
  studentId: string | null;
  accountGroup: string | null;
  portalStatus: string | null;
  settledSeconds: number;
  inFlightSeconds: number;
  extraSeconds: number;
  estimatedBillTaka: number;
  activeSessionCount: number;
  openSessionsJson: string;
  historicalHoursPerDay: number | null;
  cycleStartLabel: string | null;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
  cooldownUntil: string | null;
  nearLimitAlertCycle: string | null;
  exhaustedAlertCycle: string | null;
}

export interface PersistedSettings {
  mode: OperatingMode;
  routerUrl: string;
  routerPasswordEnc: string;
  portalUrl: string;
  monthlyLimitHours: number;
  safetyBufferHours: number;
  hardStopAtThreshold: boolean;
  nearLimitWarningHours: number;
  checkIntervalSeconds: number;
  heartbeatIntervalSeconds: number;
  rotationStrategy: RotationStrategy;
  billingCycleResetDay: number;
  externalChangeGraceMinutes: number;
  autoTunnelEnabled: boolean;
  cloudPagesUrl: string;
  cloudSyncTopic: string;
  remoteAuthEnabled: boolean;
  remoteAccessKeyEnc: string;
  ntfyEnabled: boolean;
  ntfyServer: string;
  ntfyTopic: string;
  telegramEnabled: boolean;
  telegramBotTokenEnc: string;
  telegramBotUsername: string | null;
  telegramChatId: string;
  telegramGroupChats: TelegramGroupChat[];
  telegramPairCode: string;
  webhookEnabled: boolean;
  webhookUrl: string;
}

export interface PersistedRuntimeState {
  pausedIndefinitely: boolean;
  pausedUntil: string | null;
  pauseReason: string | null;
  pinnedUsername: string | null;
  lastExpectedRouterUser: string | null;
  externalHoldUntil: string | null;
  externalHoldUsername: string | null;
  lastPortalSyncAt: string | null;
  lastRouterSyncAt: string | null;
  lastObservedCycleLabel: string | null;
  allLowAlertKey: string | null;
}

function generateCloudSyncTopic(): string {
  return `iut-guard-sync-${crypto.randomBytes(8).toString('hex')}`;
}

export class GuardianDatabase {
  public readonly db: DatabaseSync;
  public readonly vault: VaultCrypto;

  constructor(dbPath: string, vault: VaultCrypto) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.vault = vault;
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.initSchema();
    this.seedDefaults();
    this.runMigrations();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        password_enc TEXT NOT NULL,
        eligible INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 10,
        full_name TEXT,
        student_id TEXT,
        account_group TEXT,
        portal_status TEXT,
        settled_seconds INTEGER NOT NULL DEFAULT 0,
        in_flight_seconds INTEGER NOT NULL DEFAULT 0,
        extra_seconds INTEGER NOT NULL DEFAULT 0,
        estimated_bill_taka REAL NOT NULL DEFAULT 0,
        active_session_count INTEGER NOT NULL DEFAULT 0,
        open_sessions_json TEXT NOT NULL DEFAULT '[]',
        historical_hours_per_day REAL,
        cycle_start_label TEXT,
        last_synced_at TEXT,
        last_sync_error TEXT,
        cooldown_until TEXT,
        near_limit_alert_cycle TEXT,
        exhausted_alert_cycle TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS usage_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL,
        mode TEXT NOT NULL,
        effective_seconds INTEGER NOT NULL,
        settled_seconds INTEGER NOT NULL,
        in_flight_seconds INTEGER NOT NULL,
        recorded_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_snapshots_user_time
        ON usage_snapshots(username, mode, recorded_at DESC);

      CREATE TABLE IF NOT EXISTS kv_store (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS activity_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        category TEXT NOT NULL,
        level TEXT NOT NULL,
        title TEXT NOT NULL,
        details TEXT,
        account_username TEXT,
        mode TEXT NOT NULL DEFAULT 'live'
      );

      CREATE INDEX IF NOT EXISTS idx_logs_time ON activity_logs(id DESC);
    `);
  }

  private seedDefaults(): void {
    const countRow = this.db.prepare('SELECT COUNT(*) as cnt FROM accounts').get() as { cnt: number };
    if (countRow.cnt === 0 && PRELOADED_ACCOUNTS.length > 0) {
      const insert = this.db.prepare(
        'INSERT INTO accounts (username, password_enc, eligible, priority) VALUES (?, ?, 1, ?)'
      );
      for (const acc of PRELOADED_ACCOUNTS) {
        insert.run(acc.username, this.vault.encrypt(acc.password), acc.priority);
      }
    }

    if (!this.getKv('settings')) {
      const defaultMode: OperatingMode =
        process.env.GUARDIAN_DEFAULT_MODE === 'simulation' ? 'simulation' : 'live';
      const initialSettings: PersistedSettings = {
        mode: defaultMode,
        routerUrl: DEFAULT_ROUTER_URL,
        routerPasswordEnc: DEFAULT_ROUTER_ADMIN_PWD
          ? this.vault.encrypt(DEFAULT_ROUTER_ADMIN_PWD)
          : '',
        portalUrl: DEFAULT_PORTAL_URL,
        monthlyLimitHours: 200,
        safetyBufferHours: 10, // Hard stop every account at 190.0 hours
        hardStopAtThreshold: true,
        nearLimitWarningHours: 15,
        checkIntervalSeconds: 300,
        heartbeatIntervalSeconds: 30,
        rotationStrategy: 'most_remaining',
        billingCycleResetDay: 25,
        externalChangeGraceMinutes: 30,
        autoTunnelEnabled: true,
        cloudPagesUrl: DEFAULT_CLOUD_PAGES_URL,
        cloudSyncTopic: generateCloudSyncTopic(),
        remoteAuthEnabled: true,
        remoteAccessKeyEnc: this.vault.encrypt(generateAccessKey()),
        ntfyEnabled: false,
        ntfyServer: 'https://ntfy.sh',
        ntfyTopic: generateNtfyTopic(),
        telegramEnabled: false,
        telegramBotTokenEnc: '',
        telegramBotUsername: null,
        telegramChatId: '',
        telegramGroupChats: [],
        telegramPairCode: generateAccessKey().replace(/[^a-zA-Z0-9]/g, '').slice(0, 10),
        webhookEnabled: false,
        webhookUrl: '',
      };
      this.setKv('settings', JSON.stringify(initialSettings));
      this.setKv('migration_v2_190h', 'done');
      this.setKv('migration_v3_groups_cloud', 'done');
    }

    if (!this.getKv('runtime_state')) {
      const initialState: PersistedRuntimeState = {
        pausedIndefinitely: false,
        pausedUntil: null,
        pauseReason: null,
        pinnedUsername: null,
        lastExpectedRouterUser: null,
        externalHoldUntil: null,
        externalHoldUsername: null,
        lastPortalSyncAt: null,
        lastRouterSyncAt: null,
        lastObservedCycleLabel: null,
        allLowAlertKey: null,
      };
      this.setKv('runtime_state', JSON.stringify(initialState));
    }
  }

  private runMigrations(): void {
    if (!this.getKv('migration_v2_190h')) {
      const raw = this.getKv('settings');
      if (raw) {
        const s = JSON.parse(raw) as Partial<PersistedSettings>;
        s.monthlyLimitHours = s.monthlyLimitHours ?? 200;
        s.safetyBufferHours = Math.max(10, (s.monthlyLimitHours ?? 200) - 190);
        s.hardStopAtThreshold = true;
        s.autoTunnelEnabled = true;
        s.nearLimitWarningHours = 15;
        s.telegramBotUsername = s.telegramBotUsername ?? null;
        s.telegramPairCode =
          s.telegramPairCode || generateAccessKey().replace(/[^a-zA-Z0-9]/g, '').slice(0, 10);
        this.setKv('settings', JSON.stringify(s));
      }
      this.setKv('migration_v2_190h', 'done');
    }

    if (!this.getKv('migration_v3_groups_cloud')) {
      const raw = this.getKv('settings');
      if (raw) {
        const s = JSON.parse(raw) as Partial<PersistedSettings>;
        s.telegramGroupChats = s.telegramGroupChats || [];
        s.cloudPagesUrl = s.cloudPagesUrl || DEFAULT_CLOUD_PAGES_URL;
        s.cloudSyncTopic = s.cloudSyncTopic || generateCloudSyncTopic();
        this.setKv('settings', JSON.stringify(s));
      }
      this.setKv('migration_v3_groups_cloud', 'done');
    }
  }

  getKv(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM kv_store WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  setKv(key: string, value: string): void {
    this.db
      .prepare(
        'INSERT INTO kv_store (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      )
      .run(key, value);
  }

  getSettings(): PersistedSettings {
    const raw = this.getKv('settings');
    const parsed = JSON.parse(raw!) as PersistedSettings;
    return {
      ...parsed,
      hardStopAtThreshold: parsed.hardStopAtThreshold ?? true,
      autoTunnelEnabled: parsed.autoTunnelEnabled ?? true,
      cloudPagesUrl: parsed.cloudPagesUrl ?? DEFAULT_CLOUD_PAGES_URL,
      cloudSyncTopic: parsed.cloudSyncTopic || 'iut-guard-sync-default',
      telegramBotUsername: parsed.telegramBotUsername ?? null,
      telegramGroupChats: parsed.telegramGroupChats || [],
      telegramPairCode: parsed.telegramPairCode || 'pair190',
    };
  }

  saveSettings(settings: PersistedSettings): void {
    this.setKv('settings', JSON.stringify(settings));
  }

  getRuntimeState(): PersistedRuntimeState {
    const raw = this.getKv('runtime_state');
    return JSON.parse(raw!) as PersistedRuntimeState;
  }

  saveRuntimeState(state: PersistedRuntimeState): void {
    this.setKv('runtime_state', JSON.stringify(state));
  }

  listAccounts(): AccountRow[] {
    const rows = this.db
      .prepare('SELECT * FROM accounts ORDER BY priority ASC, id ASC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapAccountRow(r));
  }

  getAccountById(id: number): AccountRow | null {
    const row = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapAccountRow(row) : null;
  }

  getAccountByUsername(username: string): AccountRow | null {
    const row = this.db
      .prepare('SELECT * FROM accounts WHERE LOWER(username) = LOWER(?)')
      .get(username) as Record<string, unknown> | undefined;
    return row ? this.mapAccountRow(row) : null;
  }

  createAccount(input: {
    username: string;
    password: string;
    eligible?: boolean;
    priority?: number;
  }): AccountRow {
    const cleanUser = input.username.trim();
    const maxPrioRow = this.db
      .prepare('SELECT COALESCE(MAX(priority), 0) as maxP FROM accounts')
      .get() as { maxP: number };
    const prio = input.priority ?? maxPrioRow.maxP + 1;
    const eligible = input.eligible ?? true;
    const res = this.db
      .prepare(
        'INSERT INTO accounts (username, password_enc, eligible, priority) VALUES (?, ?, ?, ?)'
      )
      .run(cleanUser, this.vault.encrypt(input.password), eligible ? 1 : 0, prio);
    return this.getAccountById(Number(res.lastInsertRowid))!;
  }

  updateAccount(
    id: number,
    patch: {
      username?: string;
      password?: string;
      eligible?: boolean;
      priority?: number;
    }
  ): AccountRow | null {
    const existing = this.getAccountById(id);
    if (!existing) return null;
    const nextUser = patch.username !== undefined ? patch.username.trim() : existing.username;
    const nextPwdEnc =
      patch.password !== undefined && patch.password !== ''
        ? this.vault.encrypt(patch.password)
        : existing.passwordEnc;
    const nextEligible = patch.eligible !== undefined ? patch.eligible : existing.eligible;
    const nextPriority = patch.priority !== undefined ? patch.priority : existing.priority;

    this.db
      .prepare(
        'UPDATE accounts SET username = ?, password_enc = ?, eligible = ?, priority = ? WHERE id = ?'
      )
      .run(nextUser, nextPwdEnc, nextEligible ? 1 : 0, nextPriority, id);
    return this.getAccountById(id);
  }

  deleteAccount(id: number): boolean {
    const res = this.db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
    return res.changes > 0;
  }

  updateAccountUsage(
    id: number,
    usage: {
      fullName: string | null;
      studentId: string | null;
      accountGroup: string | null;
      portalStatus: string | null;
      settledSeconds: number;
      inFlightSeconds: number;
      extraSeconds: number;
      estimatedBillTaka: number;
      activeSessionCount: number;
      openSessions: PortalSession[];
      historicalHoursPerDay: number | null;
      cycleStartLabel: string | null;
      syncedAt: string;
    }
  ): void {
    this.db
      .prepare(
        `UPDATE accounts SET
          full_name = COALESCE(?, full_name),
          student_id = COALESCE(?, student_id),
          account_group = COALESCE(?, account_group),
          portal_status = COALESCE(?, portal_status),
          settled_seconds = ?,
          in_flight_seconds = ?,
          extra_seconds = ?,
          estimated_bill_taka = ?,
          active_session_count = ?,
          open_sessions_json = ?,
          historical_hours_per_day = COALESCE(?, historical_hours_per_day),
          cycle_start_label = COALESCE(?, cycle_start_label),
          last_synced_at = ?,
          last_sync_error = NULL
        WHERE id = ?`
      )
      .run(
        usage.fullName,
        usage.studentId,
        usage.accountGroup,
        usage.portalStatus,
        usage.settledSeconds,
        usage.inFlightSeconds,
        usage.extraSeconds,
        usage.estimatedBillTaka,
        usage.activeSessionCount,
        JSON.stringify(usage.openSessions),
        usage.historicalHoursPerDay,
        usage.cycleStartLabel,
        usage.syncedAt,
        id
      );
  }

  setAccountSyncError(id: number, errorMessage: string): void {
    this.db
      .prepare('UPDATE accounts SET last_sync_error = ? WHERE id = ?')
      .run(errorMessage, id);
  }

  setAccountCooldown(id: number, cooldownUntil: string | null): void {
    this.db
      .prepare('UPDATE accounts SET cooldown_until = ? WHERE id = ?')
      .run(cooldownUntil, id);
  }

  setAccountAlertLatch(
    id: number,
    field: 'near_limit_alert_cycle' | 'exhausted_alert_cycle',
    cycleKey: string | null
  ): void {
    this.db.prepare(`UPDATE accounts SET ${field} = ? WHERE id = ?`).run(cycleKey, id);
  }

  resetCycleLatches(): void {
    this.db.exec(
      'UPDATE accounts SET near_limit_alert_cycle = NULL, exhausted_alert_cycle = NULL, cooldown_until = NULL'
    );
  }

  recordUsageSnapshot(
    username: string,
    mode: OperatingMode,
    effectiveSeconds: number,
    settledSeconds: number,
    inFlightSeconds: number,
    recordedAt: string
  ): void {
    this.db
      .prepare(
        `INSERT INTO usage_snapshots
          (username, mode, effective_seconds, settled_seconds, in_flight_seconds, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(username, mode, effectiveSeconds, settledSeconds, inFlightSeconds, recordedAt);

    this.db
      .prepare(
        `DELETE FROM usage_snapshots WHERE id IN (
          SELECT id FROM usage_snapshots
          WHERE username = ? AND mode = ?
          ORDER BY id DESC LIMIT -1 OFFSET 500
        )`
      )
      .run(username, mode);
  }

  getRecentSnapshots(
    username: string,
    mode: OperatingMode,
    limit = 60
  ): Array<{ effectiveSeconds: number; recordedAt: string }> {
    return this.db
      .prepare(
        `SELECT effective_seconds as effectiveSeconds, recorded_at as recordedAt
         FROM usage_snapshots
         WHERE username = ? AND mode = ?
         ORDER BY recorded_at DESC
         LIMIT ?`
      )
      .all(username, mode, limit) as Array<{ effectiveSeconds: number; recordedAt: string }>;
  }

  addLog(entry: {
    category: LogCategory;
    level: LogLevel;
    title: string;
    details?: string | null;
    accountUsername?: string | null;
    mode: OperatingMode;
    timestamp?: string;
  }): ActivityLogEntry {
    const ts = entry.timestamp || new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT INTO activity_logs (timestamp, category, level, title, details, account_username, mode)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        ts,
        entry.category,
        entry.level,
        entry.title,
        entry.details ?? null,
        entry.accountUsername ?? null,
        entry.mode
      );

    this.db.exec(
      `DELETE FROM activity_logs WHERE id NOT IN (SELECT id FROM activity_logs ORDER BY id DESC LIMIT 1000)`
    );

    return {
      id: Number(res.lastInsertRowid),
      timestamp: ts,
      category: entry.category,
      level: entry.level,
      title: entry.title,
      details: entry.details ?? null,
      accountUsername: entry.accountUsername ?? null,
      mode: entry.mode,
    };
  }

  listLogs(limit = 150): ActivityLogEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM activity_logs ORDER BY id DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      timestamp: String(r.timestamp),
      category: r.category as LogCategory,
      level: r.level as LogLevel,
      title: String(r.title),
      details: r.details ? String(r.details) : null,
      accountUsername: r.account_username ? String(r.account_username) : null,
      mode: (r.mode as OperatingMode) || 'live',
    }));
  }

  clearLogs(): void {
    this.db.exec('DELETE FROM activity_logs');
  }

  private mapAccountRow(r: Record<string, unknown>): AccountRow {
    return {
      id: Number(r.id),
      username: String(r.username),
      passwordEnc: String(r.password_enc),
      eligible: Number(r.eligible) === 1,
      priority: Number(r.priority),
      fullName: r.full_name ? String(r.full_name) : null,
      studentId: r.student_id ? String(r.student_id) : null,
      accountGroup: r.account_group ? String(r.account_group) : null,
      portalStatus: r.portal_status ? String(r.portal_status) : null,
      settledSeconds: Number(r.settled_seconds || 0),
      inFlightSeconds: Number(r.in_flight_seconds || 0),
      extraSeconds: Number(r.extra_seconds || 0),
      estimatedBillTaka: Number(r.estimated_bill_taka || 0),
      activeSessionCount: Number(r.active_session_count || 0),
      openSessionsJson: String(r.open_sessions_json || '[]'),
      historicalHoursPerDay:
        r.historical_hours_per_day !== null && r.historical_hours_per_day !== undefined
          ? Number(r.historical_hours_per_day)
          : null,
      cycleStartLabel: r.cycle_start_label ? String(r.cycle_start_label) : null,
      lastSyncedAt: r.last_synced_at ? String(r.last_synced_at) : null,
      lastSyncError: r.last_sync_error ? String(r.last_sync_error) : null,
      cooldownUntil: r.cooldown_until ? String(r.cooldown_until) : null,
      nearLimitAlertCycle: r.near_limit_alert_cycle ? String(r.near_limit_alert_cycle) : null,
      exhaustedAlertCycle: r.exhausted_alert_cycle ? String(r.exhausted_alert_cycle) : null,
    };
  }
}
