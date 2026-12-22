import { TelegramGroupChat } from '../../shared/types.js';
import { generateAccessKey } from '../crypto.js';
import { GuardianDatabase } from '../db.js';

export interface NotificationPayload {
  title: string;
  message: string;
  severity: 'info' | 'warn' | 'critical';
  tags?: string[];
  includeControls?: boolean;
}

export interface RemoteCommandHandlers {
  getStatusSummary: () => string;
  getRemoteDashboardLink: () => string;
  getAccountUsernames: () => string[];
  triggerSync: () => Promise<string>;
  triggerSwitch: (username: string) => Promise<string>;
  triggerPause: (minutes: number | null) => Promise<string>;
  triggerResume: () => Promise<string>;
  triggerPin: (username: string | null) => Promise<string>;
  onStateMutated?: () => void;
}

const TELEGRAM_COMMANDS = [
  { command: 'status', description: 'Live usage, active account & 190h cap status' },
  { command: 'link', description: 'Get off-campus remote dashboard link' },
  { command: 'sync', description: 'Force immediate router & IUSERS portal sync' },
  { command: 'switch', description: 'Switch account: /switch <username>' },
  { command: 'pause', description: 'Pause auto-switch: /pause [minutes]' },
  { command: 'resume', description: 'Resume automatic 190h switching' },
  { command: 'pin', description: 'Pin/lock account: /pin <username>' },
  { command: 'unpin', description: 'Release pinned account lock' },
];

/**
 * Full DM + Multi-Group Telegram Bot Controller:
 * - Registers commands for BOTH private DMs AND all_group_chats scopes.
 * - Auto-authorizes any Telegram Group / Supergroup where:
 *    (a) the paired owner sends a command or adds the bot, OR
 *    (b) any roommate sends a command in a group where the paired owner is a member (verified via getChatMember!), OR
 *    (c) added via ?startgroup=<pairCode> / /pair <pairCode>.
 * - Attaches interactive Inline Keyboard Buttons (callback_query) so roommates in groups can
 *   tap [Sync], [Switch Account], [Pause 1h], [Resume], or [Open Dashboard] even with Group Privacy ON!
 */
export class NotifierService {
  private readonly db: GuardianDatabase;
  private handlers?: RemoteCommandHandlers;
  private telegramPollTimer: NodeJS.Timeout | null = null;
  private telegramOffset = 0;
  private pollingActive = false;
  private commandsRegisteredForToken: string | null = null;

  constructor(db: GuardianDatabase) {
    this.db = db;
  }

  attachCommandHandlers(handlers: RemoteCommandHandlers): void {
    this.handlers = handlers;
    this.refreshTelegramPolling();
  }

  stop(): void {
    this.pollingActive = false;
    if (this.telegramPollTimer) {
      clearTimeout(this.telegramPollTimer);
      this.telegramPollTimer = null;
    }
  }

  private async registerScopesAndCommands(token: string): Promise<void> {
    const scopes = [
      undefined,
      { type: 'all_private_chats' },
      { type: 'all_group_chats' },
      { type: 'all_chat_administrators' },
    ];
    for (const scope of scopes) {
      await fetch(`https://api.telegram.org/bot${token}/setMyCommands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          scope ? { commands: TELEGRAM_COMMANDS, scope } : { commands: TELEGRAM_COMMANDS }
        ),
        signal: AbortSignal.timeout(7000),
      }).catch(() => {});
    }
    this.commandsRegisteredForToken = token;
  }

  async setupTelegramBotToken(rawToken: string): Promise<{
    botUsername: string;
    deepLink: string;
    groupDeepLink: string;
    paired: boolean;
  }> {
    const token = rawToken.trim();
    if (!token || !token.includes(':')) {
      throw new Error('Invalid Bot Token format (expected 123456789:ABC... from @BotFather).');
    }

    const meRes = await fetch(`https://api.telegram.org/bot${token}/getMe`, {
      signal: AbortSignal.timeout(8000),
    });
    const meJson = (await meRes.json().catch(() => ({}))) as {
      ok?: boolean;
      description?: string;
      result?: { username?: string };
    };
    if (!meRes.ok || !meJson.ok || !meJson.result?.username) {
      throw new Error(meJson.description || 'Telegram rejected this Bot Token.');
    }

    const botUsername = meJson.result.username;
    await this.registerScopesAndCommands(token);

    await fetch(`https://api.telegram.org/bot${token}/deleteWebhook`, {
      method: 'POST',
      signal: AbortSignal.timeout(6000),
    }).catch(() => {});

    const settings = this.db.getSettings();
    const tokenChanged =
      !settings.telegramBotTokenEnc ||
      this.db.vault.decrypt(settings.telegramBotTokenEnc) !== token;

    settings.telegramEnabled = true;
    settings.telegramBotTokenEnc = this.db.vault.encrypt(token);
    settings.telegramBotUsername = botUsername;
    if (tokenChanged) {
      settings.telegramPairCode = generateAccessKey().replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
    }
    this.db.saveSettings(settings);

    this.stop();
    this.refreshTelegramPolling();
    this.handlers?.onStateMutated?.();

    return {
      botUsername,
      deepLink: `https://t.me/${botUsername}?start=${settings.telegramPairCode}`,
      groupDeepLink: `https://t.me/${botUsername}?startgroup=${settings.telegramPairCode}`,
      paired: Boolean(settings.telegramChatId || settings.telegramGroupChats.length > 0),
    };
  }

  getTelegramPairingInfo(): {
    botUsername: string | null;
    paired: boolean;
    chatId: string;
    groupChats: TelegramGroupChat[];
    deepLink: string | null;
    groupDeepLink: string | null;
  } {
    const s = this.db.getSettings();
    const deepLink = s.telegramBotUsername
      ? `https://t.me/${s.telegramBotUsername}?start=${s.telegramPairCode}`
      : null;
    const groupDeepLink = s.telegramBotUsername
      ? `https://t.me/${s.telegramBotUsername}?startgroup=${s.telegramPairCode}`
      : null;
    return {
      botUsername: s.telegramBotUsername,
      paired: Boolean(
        s.telegramEnabled &&
          s.telegramBotTokenEnc &&
          (s.telegramChatId || s.telegramGroupChats.length > 0)
      ),
      chatId: s.telegramChatId,
      groupChats: s.telegramGroupChats || [],
      deepLink,
      groupDeepLink,
    };
  }

  removeTelegramGroup(groupId: string): void {
    const s = this.db.getSettings();
    s.telegramGroupChats = (s.telegramGroupChats || []).filter((g) => g.id !== groupId);
    this.db.saveSettings(s);
    this.handlers?.onStateMutated?.();
  }

  refreshTelegramPolling(): void {
    const settings = this.db.getSettings();
    const token = settings.telegramBotTokenEnc
      ? this.db.vault.decrypt(settings.telegramBotTokenEnc)
      : '';
    const shouldPoll = Boolean(settings.telegramEnabled && token && this.handlers);

    if (shouldPoll && !this.pollingActive) {
      this.pollingActive = true;
      void this.pollTelegramLoop();
    } else if (!shouldPoll) {
      this.stop();
    }
  }

  private buildInlineKeyboard(): Record<string, unknown> | undefined {
    if (!this.handlers) return undefined;
    const remoteUrl = this.handlers.getRemoteDashboardLink();
    const isPublicHttps = remoteUrl.startsWith('https://');
    const accounts = this.handlers.getAccountUsernames().slice(0, 4);

    const rows: Array<Array<Record<string, string>>> = [];

    const topRow: Array<Record<string, string>> = [
      { text: '🔄 Sync Now', callback_data: 'cmd:sync' },
      { text: '📊 Status', callback_data: 'cmd:status' },
    ];
    if (isPublicHttps) {
      topRow.push({ text: '🌐 Dashboard', url: remoteUrl });
    }
    rows.push(topRow);

    if (accounts.length > 0) {
      rows.push(
        accounts.map((u) => ({
          text: `⚡ ${u}`,
          callback_data: `cmd:switch:${u}`.slice(0, 64),
        }))
      );
    }

    rows.push([
      { text: '⏸ Pause 1h', callback_data: 'cmd:pause:60' },
      { text: '▶ Resume', callback_data: 'cmd:resume' },
    ]);

    return { inline_keyboard: rows };
  }

  private getAllAuthorizedChatIds(): string[] {
    const s = this.db.getSettings();
    const ids = new Set<string>();
    if (s.telegramChatId?.trim()) ids.add(s.telegramChatId.trim());
    for (const g of s.telegramGroupChats || []) {
      if (g.id?.trim()) ids.add(g.id.trim());
    }
    return Array.from(ids);
  }

  async notify(payload: NotificationPayload): Promise<{ delivered: string[]; errors: string[] }> {
    const settings = this.db.getSettings();
    const delivered: string[] = [];
    const errors: string[] = [];

    const tasks: Array<Promise<void>> = [];

    if (settings.ntfyEnabled && settings.ntfyTopic) {
      tasks.push(
        (async () => {
          try {
            const base = (settings.ntfyServer || 'https://ntfy.sh').replace(/\/+$/, '');
            const priority =
              payload.severity === 'critical' ? '5' : payload.severity === 'warn' ? '4' : '3';
            const res = await fetch(`${base}/${encodeURIComponent(settings.ntfyTopic)}`, {
              method: 'POST',
              headers: {
                Title: payload.title,
                Priority: priority,
                Tags: (payload.tags || ['satellite']).join(','),
              },
              body: payload.message,
              signal: AbortSignal.timeout(6000),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            delivered.push('ntfy');
          } catch (err) {
            errors.push(`ntfy: ${err instanceof Error ? err.message : String(err)}`);
          }
        })()
      );
    }

    const tgToken = settings.telegramBotTokenEnc
      ? this.db.vault.decrypt(settings.telegramBotTokenEnc)
      : '';
    const targetChats = this.getAllAuthorizedChatIds();

    if (settings.telegramEnabled && tgToken && targetChats.length > 0) {
      tasks.push(
        (async () => {
          const icon =
            payload.severity === 'critical' ? '🚨 ' : payload.severity === 'warn' ? '⚠️ ' : 'ℹ️ ';
          const text = `${icon}${payload.title}\n\n${payload.message}`;
          const replyMarkup = payload.includeControls ? this.buildInlineKeyboard() : undefined;

          let anySent = false;
          for (const cid of targetChats) {
            try {
              const res = await fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  chat_id: cid,
                  text,
                  disable_web_page_preview: true,
                  ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
                }),
                signal: AbortSignal.timeout(6000),
              });
              if (res.ok) anySent = true;
            } catch (err) {
              errors.push(`telegram(${cid}): ${err instanceof Error ? err.message : String(err)}`);
            }
          }
          if (anySent) delivered.push(`telegram(${targetChats.length} chat${targetChats.length > 1 ? 's' : ''})`);
        })()
      );
    }

    if (settings.webhookEnabled && settings.webhookUrl) {
      tasks.push(
        (async () => {
          try {
            const isDiscord = settings.webhookUrl.includes('discord.com/api/webhooks');
            const body = isDiscord
              ? { content: `**${payload.title}**\n${payload.message}` }
              : {
                  title: payload.title,
                  message: payload.message,
                  severity: payload.severity,
                  timestamp: new Date().toISOString(),
                };
            const res = await fetch(settings.webhookUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(6000),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            delivered.push('webhook');
          } catch (err) {
            errors.push(`webhook: ${err instanceof Error ? err.message : String(err)}`);
          }
        })()
      );
    }

    await Promise.all(tasks);
    return { delivered, errors };
  }

  /**
   * Verifies whether the paired DM owner (user_id === settings.telegramChatId)
   * is currently a member/admin/creator of the target Telegram Group!
   */
  private async isOwnerMemberOfGroup(
    token: string,
    groupChatId: string,
    ownerUserId: string
  ): Promise<boolean> {
    if (!ownerUserId || ownerUserId.startsWith('-')) return false;
    try {
      const res = await fetch(
        `https://api.telegram.org/bot${token}/getChatMember?chat_id=${encodeURIComponent(
          groupChatId
        )}&user_id=${encodeURIComponent(ownerUserId)}`,
        { signal: AbortSignal.timeout(6000) }
      );
      if (!res.ok) return false;
      const json = (await res.json()) as {
        ok?: boolean;
        result?: { status?: string };
      };
      const st = json.result?.status || '';
      return st === 'creator' || st === 'administrator' || st === 'member' || st === 'restricted';
    } catch {
      return false;
    }
  }

  private registerGroupChat(groupId: string, title: string): boolean {
    const s = this.db.getSettings();
    const list = s.telegramGroupChats || [];
    const existing = list.find((g) => g.id === groupId);
    if (existing) {
      if (title && existing.title !== title) {
        existing.title = title;
        s.telegramGroupChats = list;
        this.db.saveSettings(s);
      }
      return false;
    }
    list.push({ id: groupId, title: title || `Group ${groupId}` });
    s.telegramGroupChats = list;
    s.telegramEnabled = true;
    this.db.saveSettings(s);

    this.db.addLog({
      category: 'network',
      level: 'success',
      title: `Telegram Group paired automatically: "${title || groupId}"`,
      details: `Group ${groupId} now receives 190h alerts and accepts roommate commands & inline buttons.`,
      mode: s.mode,
    });
    this.handlers?.onStateMutated?.();
    return true;
  }

  private async pollTelegramLoop(): Promise<void> {
    while (this.pollingActive) {
      const settings = this.db.getSettings();
      const token = settings.telegramBotTokenEnc
        ? this.db.vault.decrypt(settings.telegramBotTokenEnc)
        : '';
      if (!settings.telegramEnabled || !token) {
        this.pollingActive = false;
        return;
      }

      // Ensure group command scopes are registered on existing bots (e.g. @wifi515bot) right on boot!
      if (this.commandsRegisteredForToken !== token) {
        await this.registerScopesAndCommands(token);
      }

      try {
        const allowed = encodeURIComponent(
          JSON.stringify(['message', 'edited_message', 'my_chat_member', 'callback_query'])
        );
        const res = await fetch(
          `https://api.telegram.org/bot${token}/getUpdates?timeout=15&offset=${this.telegramOffset}&allowed_updates=${allowed}`,
          { signal: AbortSignal.timeout(20000) }
        );
        if (res.ok) {
          const json = (await res.json()) as {
            ok: boolean;
            result?: Array<{
              update_id: number;
              message?: {
                from?: { id?: number | string; first_name?: string; username?: string };
                chat?: {
                  id?: number | string;
                  type?: string;
                  title?: string;
                  first_name?: string;
                };
                text?: string;
                new_chat_members?: Array<{ id?: number | string; username?: string; is_bot?: boolean }>;
              };
              edited_message?: {
                from?: { id?: number | string };
                chat?: { id?: number | string; type?: string; title?: string };
                text?: string;
              };
              my_chat_member?: {
                from?: { id?: number | string };
                chat?: { id?: number | string; type?: string; title?: string };
                new_chat_member?: { status?: string };
              };
              callback_query?: {
                id: string;
                from?: { id?: number | string; first_name?: string };
                message?: { chat?: { id?: number | string; type?: string; title?: string } };
                data?: string;
              };
            }>;
          };

          for (const upd of json.result || []) {
            this.telegramOffset = upd.update_id + 1;

            // 1. Handle Inline Button Clicks (callback_query) in both DMs and Groups!
            if (upd.callback_query) {
              await this.handleCallbackQuery(token, upd.callback_query);
              continue;
            }

            // 2. Handle Bot Added to a Telegram Group (my_chat_member)
            if (upd.my_chat_member) {
              const chat = upd.my_chat_member.chat;
              const chatId = String(chat?.id ?? '');
              const chatType = chat?.type || '';
              const newStatus = upd.my_chat_member.new_chat_member?.status || '';
              const actorId = String(upd.my_chat_member.from?.id ?? '');
              const curSettings = this.db.getSettings();
              const ownerId = curSettings.telegramChatId.trim();

              if (
                chatId &&
                (chatType === 'group' || chatType === 'supergroup') &&
                (newStatus === 'member' || newStatus === 'administrator')
              ) {
                const isAuthorized =
                  !ownerId ||
                  actorId === ownerId ||
                  (await this.isOwnerMemberOfGroup(token, chatId, ownerId));

                if (isAuthorized) {
                  this.registerGroupChat(chatId, chat?.title || 'Dorm Group');
                  await this.sendTelegramDirect(
                    token,
                    chatId,
                    this.buildWelcomeCardText(chat?.title),
                    true
                  );
                }
              }
              continue;
            }

            // 3. Handle Text Commands & Group Messages
            const msg = upd.message || upd.edited_message;
            if (!msg) continue;

            const chatId = String(msg.chat?.id ?? '');
            const chatType = msg.chat?.type || 'private';
            const chatTitle = msg.chat?.title || '';
            const senderId = String(msg.from?.id ?? '');
            const isGroup = chatType === 'group' || chatType === 'supergroup';
            const curSettings = this.db.getSettings();
            const ownerId = curSettings.telegramChatId.trim();

            // Also detect new_chat_members join event in groups
            if (
              isGroup &&
              upd.message?.new_chat_members?.some(
                (m) =>
                  m.is_bot &&
                  (!curSettings.telegramBotUsername ||
                    m.username?.toLowerCase() === curSettings.telegramBotUsername.toLowerCase())
              )
            ) {
              const ok =
                !ownerId ||
                senderId === ownerId ||
                (await this.isOwnerMemberOfGroup(token, chatId, ownerId));
              if (ok) {
                this.registerGroupChat(chatId, chatTitle);
                await this.sendTelegramDirect(
                  token,
                  chatId,
                  this.buildWelcomeCardText(chatTitle),
                  true
                );
              }
              continue;
            }

            const rawText = (msg.text || '').trim();
            if (!chatId || !rawText) continue;

            // Normalize command: allow "/status", "/status@wifi515bot", or "@wifi515bot status" in groups!
            let normalizedCmdText = rawText;
            const botMention = curSettings.telegramBotUsername
              ? `@${curSettings.telegramBotUsername.toLowerCase()}`
              : null;

            if (!normalizedCmdText.startsWith('/') && botMention && normalizedCmdText.toLowerCase().startsWith(botMention)) {
              const rest = normalizedCmdText.slice(botMention.length).trim();
              normalizedCmdText = rest ? `/${rest}` : '/status';
            }

            if (!normalizedCmdText.startsWith('/')) continue;

            const parts = normalizedCmdText.split(/\s+/);
            const rawCmdWithBot = parts[0].toLowerCase();
            if (
              rawCmdWithBot.includes('@') &&
              curSettings.telegramBotUsername &&
              !rawCmdWithBot.endsWith(`@${curSettings.telegramBotUsername.toLowerCase()}`)
            ) {
              // Command explicitly addressed to a different bot in the same group
              continue;
            }

            const cmd = rawCmdWithBot.split('@')[0];
            const arg = parts[1] || '';

            const matchesPairCode =
              (cmd === '/start' || cmd === '/pair') &&
              arg &&
              arg === curSettings.telegramPairCode;

            // Case A: Private DM
            if (!isGroup) {
              const firstUnpairedDm = cmd === '/start' && !ownerId;
              if (matchesPairCode || firstUnpairedDm) {
                curSettings.telegramChatId = chatId;
                curSettings.telegramEnabled = true;
                this.db.saveSettings(curSettings);
                this.db.addLog({
                  category: 'network',
                  level: 'success',
                  title: `Telegram DM paired (Chat ${chatId})`,
                  mode: curSettings.mode,
                });
                this.handlers?.onStateMutated?.();
                await this.sendTelegramDirect(token, chatId, this.buildWelcomeCardText(), true);
                continue;
              }

              if (chatId === ownerId) {
                const reply = await this.handleTelegramCommand(cmd, arg);
                await this.sendTelegramDirect(token, chatId, reply, true);
              }
              continue;
            }

            // Case B: Group or Supergroup!
            const alreadyAuthorizedGroup = (curSettings.telegramGroupChats || []).some(
              (g) => g.id === chatId
            );

            let groupAllowed = alreadyAuthorizedGroup;
            if (!groupAllowed) {
              if (
                matchesPairCode ||
                (ownerId && senderId === ownerId) ||
                (!ownerId && cmd === '/start') ||
                (ownerId && (await this.isOwnerMemberOfGroup(token, chatId, ownerId)))
              ) {
                this.registerGroupChat(chatId, chatTitle);
                groupAllowed = true;
              }
            }

            if (groupAllowed) {
              if ((cmd === '/start' || cmd === '/pair') && (!arg || matchesPairCode)) {
                await this.sendTelegramDirect(
                  token,
                  chatId,
                  this.buildWelcomeCardText(chatTitle),
                  true
                );
              } else {
                const reply = await this.handleTelegramCommand(cmd, arg);
                await this.sendTelegramDirect(token, chatId, reply, true);
              }
            }
          }
        }
      } catch {
        await new Promise((r) => {
          this.telegramPollTimer = setTimeout(r, 6000);
        });
      }
    }
  }

  private async handleCallbackQuery(
    token: string,
    cb: {
      id: string;
      from?: { id?: number | string; first_name?: string };
      message?: { chat?: { id?: number | string; type?: string; title?: string } };
      data?: string;
    }
  ): Promise<void> {
    const chatId = String(cb.message?.chat?.id ?? '');
    const chatType = cb.message?.chat?.type || 'private';
    const isGroup = chatType === 'group' || chatType === 'supergroup';
    const senderId = String(cb.from?.id ?? '');
    const s = this.db.getSettings();
    const ownerId = s.telegramChatId.trim();

    let authorized =
      chatId === ownerId || (s.telegramGroupChats || []).some((g) => g.id === chatId);

    if (!authorized && isGroup && ownerId) {
      if (senderId === ownerId || (await this.isOwnerMemberOfGroup(token, chatId, ownerId))) {
        this.registerGroupChat(chatId, cb.message?.chat?.title || 'Dorm Group');
        authorized = true;
      }
    }

    if (!authorized) {
      await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          callback_query_id: cb.id,
          text: 'Unauthorized chat.',
          show_alert: true,
        }),
        signal: AbortSignal.timeout(5000),
      }).catch(() => {});
      return;
    }

    const data = cb.data || '';
    const [, action, param] = data.split(':');

    await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        callback_query_id: cb.id,
        text: `Running ${action || 'action'}...`,
      }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => {});

    const reply = await this.handleTelegramCommand(`/${action}`, param);
    await this.sendTelegramDirect(token, chatId, reply, true);
  }

  private buildWelcomeCardText(groupTitle?: string): string {
    return [
      groupTitle
        ? `✅ IUT PPPoE Guardian Active in "${groupTitle}"`
        : '✅ IUT PPPoE Guardian Paired & Active',
      'Every student account stops automatically at 190.0 hrs (zero overage).',
      '',
      this.handlers?.getStatusSummary() || '',
      '',
      `🌐 Cloud Dashboard:\n${this.handlers?.getRemoteDashboardLink() || ''}`,
      '',
      'Tap any button below or use /status /link /sync /switch /pause /resume',
    ].join('\n');
  }

  private async sendTelegramDirect(
    token: string,
    chatId: string,
    text: string,
    withKeyboard = false
  ): Promise<void> {
    const replyMarkup = withKeyboard ? this.buildInlineKeyboard() : undefined;
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      }),
      signal: AbortSignal.timeout(6000),
    }).catch(() => {});
  }

  private async handleTelegramCommand(cmd: string, arg?: string): Promise<string> {
    if (!this.handlers) return 'Engine not ready.';

    try {
      switch (cmd) {
        case '/start':
        case '/help':
          return [
            'IUT PPPoE Guardian Commands (DM & Group):',
            '/status — Live usage, active account & 190h cap',
            '/link — Permanent Cloud / Off-campus HTTPS dashboard link',
            '/sync — Force router & IUSERS portal sync',
            '/switch <username> — Switch router to student account',
            '/pause [minutes] — Hold auto-switch during exam/game',
            '/resume — Resume automatic 190h switching',
            '/pin <username> — Lock account on router',
            '/unpin — Release pinned account lock',
          ].join('\n');
        case '/status':
          return this.handlers.getStatusSummary();
        case '/link':
          return `🌐 Remote Dashboard:\n${this.handlers.getRemoteDashboardLink()}`;
        case '/sync':
        case '/check':
          return await this.handlers.triggerSync();
        case '/switch':
          if (!arg) {
            return `Tap a button below or type: /switch <username>\nAccounts: ${this.handlers
              .getAccountUsernames()
              .join(', ')}`;
          }
          return await this.handlers.triggerSwitch(arg);
        case '/pause': {
          const mins = arg ? parseInt(arg, 10) : null;
          if (arg && (Number.isNaN(mins!) || mins! <= 0)) {
            return 'Usage: /pause or /pause <minutes>';
          }
          return await this.handlers.triggerPause(mins);
        }
        case '/resume':
          return await this.handlers.triggerResume();
        case '/pin':
          if (!arg) return 'Usage: /pin <username>';
          return await this.handlers.triggerPin(arg);
        case '/unpin':
          return await this.handlers.triggerPin(null);
        default:
          return 'Unknown command. Tap a button below or send /help.';
      }
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
}
