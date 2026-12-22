import { AsyncLocalStorage } from "node:async_hooks";
import type { Config } from "./config.ts";
import { messages } from "./i18n.ts";
import { EMOJI_ICONS } from "./icons.ts";
import type { Chat } from "./kchat.ts";
import { log } from "./log.ts";
import type { Store } from "./store.ts";

/** At most one alert per problem in that time: the next one tells how many times it happened since. */
export const ALERT_COOLDOWN_MS = 3_600_000;
/** How often alerts kChat could not take are tried again. */
export const ALERT_RETRY_MS = 5 * 60_000;
/** Longest details shown under an alert. */
const DETAILS_MAX = 800;
/** Where a version's release notes are. */
const RELEASES = "https://github.com/R-Gld/issue-notifier/releases/tag";
/** The version last told about, in the database. */
const TOLD_VERSION = "toldVersion";

/**
 * Sends the problems the bot logs to the people to notify, in direct messages. Kept in the
 * database until sent: an alert logged right before exiting, or while kChat is down, is sent
 * once kChat answers again, by this run or the next.
 */
export class Alerter {
  /** Set while sending: the problems of sending itself are not alerted about. */
  private readonly sending = new AsyncLocalStorage<true>();
  private flushing: Promise<void> | null = null;
  private again = false;
  private readonly now: () => Date;

  constructor(
    private readonly config: Pick<Config, "alerts" | "locale" | "reconcile">,
    private readonly store: Store,
    private readonly chat: Pick<Chat, "userId" | "directChannel" | "createPost">,
    opts: { now?: () => Date; version?: string } = {},
  ) {
    this.now = opts.now ?? (() => new Date());
    // Only released versions are told about: not a local run nor a branch build.
    this.version = /^\d+\.\d+\.\d+/.test(opts.version ?? "") ? opts.version! : null;
  }

  /** The running version, when a released one. */
  private readonly version: string | null;

  /** The bot started: from now on, a version not told about yet is, once kChat answers. */
  started(): void {
    if (!this.config.alerts) return;
    this.running = true;
    void this.flush();
  }

  private running = false;

  /** Listens to the log and retries now and then; returns how to stop. Off without people to notify. */
  start(): () => void {
    if (!this.config.alerts) return () => {};
    const stop = log.listen((level, msg, fields) => this.record(level, msg, fields));
    const retry = setInterval(() => void this.flush(), ALERT_RETRY_MS);
    retry.unref();
    void this.flush();
    return () => {
      stop();
      clearInterval(retry);
    };
  }

  /** Counts a logged problem, then sends what is due. */
  record(level: "warn" | "error", msg: string, fields?: Record<string, unknown>): void {
    const alerts = this.config.alerts;
    if (!alerts || this.sending.getStore() || (level === "warn" && alerts.level === "error")) return;
    this.store.recordAlert(msg, details(fields), this.now().getTime());
    void this.flush();
  }

  /** Sends the alerts due, one flush at a time. Never throws. */
  flush(): Promise<void> {
    if (this.flushing) {
      this.again = true;
      return this.flushing;
    }
    this.flushing = this.sending.run(true, async () => {
      do {
        this.again = false;
        await this.sendDue();
      } while (this.again);
    }).finally(() => (this.flushing = null));
    return this.flushing;
  }

  private async sendDue(): Promise<void> {
    const now = this.now().getTime();
    const due = this.store.pendingAlerts().filter((a) => a.sentAt === null || now - a.sentAt >= ALERT_COOLDOWN_MS);
    const told = this.store.meta(TOLD_VERSION);
    const deployed = this.running && this.version && this.version !== told ? this.version : null;
    if (!due.length && !deployed) return;
    try {
      const channels: string[] = [];
      for (const username of this.config.alerts!.notify) {
        const id = await this.chat.userId(username);
        if (id) channels.push(await this.chat.directChannel(id));
        else log.warn("alert recipient not found on kChat: check alerts.notify in config.yml", { username });
      }
      if (!channels.length) return;
      if (deployed) {
        const t = messages(this.config.locale, EMOJI_ICONS);
        const notes = `[${t.releaseNotes}](${RELEASES}/v${deployed})`;
        for (const channel of channels) await this.chat.createPost(channel, `🚀 **issue-notifier**${t.colon}${t.deployed(told, deployed)} · ${notes}`);
        this.store.setMeta(TOLD_VERSION, deployed);
      }
      for (const a of due) {
        for (const channel of channels) await this.chat.createPost(channel, this.text(a));
        this.store.alertSent(a.msg, a.count, now, ALERT_COOLDOWN_MS);
      }
    } catch (err) {
      log.warn("cannot send alert: tried again later", { err });
    }
  }

  private text(a: { msg: string; details: string | null; count: number; firstAt: number; lastAt: number }): string {
    const t = messages(this.config.locale, EMOJI_ICONS);
    const at = (ms: number) =>
      new Intl.DateTimeFormat(t.dateLocale, { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: this.config.reconcile.timezone }).format(ms);
    const when = a.count > 1 ? t.alertRepeated(a.count, at(a.firstAt), at(a.lastAt)) : t.alertOnce(at(a.firstAt));
    return [`🚨 **issue-notifier**${t.colon}${a.msg}`, when, ...(a.details ? ["```", a.details, "```"] : [])].join("\n");
  }
}

/** A problem's fields, errors by name and message, cut short. */
function details(fields: Record<string, unknown> | undefined): string | null {
  if (!fields || !Object.keys(fields).length) return null;
  const text = JSON.stringify(fields, (_k, v) => (v instanceof Error ? { name: v.name, message: v.message } : v));
  return text.length > DETAILS_MAX ? `${text.slice(0, DETAILS_MAX)}…` : text;
}
