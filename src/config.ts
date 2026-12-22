import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import { LOCALES, type Locale } from "./i18n.ts";
import { ICON_SETS, type IconSetName } from "./icons.ts";

/** Events that can post a reply in an issue thread. The root post is always kept up to date. */
export const REPLY_EVENTS = [
  "assigned",
  "unassigned",
  "commented",
  "pr_linked",
  "pr_merged",
  "pr_closed",
  "closed",
  "reopened",
  "renamed",
  "labeled",
  "unlabeled",
  "typed",
  "milestoned",
  "transferred",
  "deleted",
] as const;

export type ReplyEvent = (typeof REPLY_EVENTS)[number];

const DEFAULT_EVENTS: Record<ReplyEvent, boolean> = {
  assigned: true,
  unassigned: true,
  commented: true,
  pr_linked: true,
  pr_merged: true,
  pr_closed: true,
  closed: true,
  reopened: true,
  // Triage changes only update the root post by default.
  renamed: false,
  labeled: false,
  unlabeled: false,
  typed: false,
  milestoned: false,
  transferred: false,
  deleted: false,
};

const eventsSchema = z.partialRecord(z.enum(REPLY_EVENTS), z.boolean()).nullish().transform((v) => v ?? {});

const fileSchema = z.object({
  /** Language of the messages; each repository can override it. */
  locale: z.enum(LOCALES).default("en"),
  /** `github`: GitHub's octicons, created as custom emojis at startup. `emoji`: standard emojis. */
  icons: z.enum(ICON_SETS).default("github"),
  kchat: z.object({
    url: z.url(),
    /** Default kChat team of the channels. */
    team: z.string().min(1),
  }),
  /** GitHub login → kChat username. Only these users can be mentioned. */
  team: z.record(z.string(), z.string()).nullish().transform((v) => v ?? {}),
  /** Default reply events, overridable per repository. */
  events: eventsSchema,
  repos: z
    .array(
      z.object({
        repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "expected owner/name"),
        channel: z.string().min(1),
        kchatTeam: z.string().min(1).optional(),
        locale: z.enum(LOCALES).optional(),
        events: eventsSchema,
      }),
    )
    .min(1)
    .refine((r) => new Set(r.map((x) => x.repo.toLowerCase())).size === r.length, "each repository can only be listed once"),
  comments: z.object({ excerptLength: z.number().int().positive().default(300) }).default({ excerptLength: 300 }),
  reconcile: z
    .object({
      cron: z.string().default("0 6 * * *"),
      timezone: z.string().default("Europe/Zurich"),
    })
    .default({ cron: "0 6 * * *", timezone: "Europe/Zurich" }),
  /** People told in direct messages about the problems the bot logs. Off when absent. */
  alerts: z
    .object({
      /** kChat usernames. */
      notify: z.array(z.string().min(1)).min(1),
      /** `error`: errors only. `warn`: warnings too. */
      level: z.enum(["error", "warn"]).default("error"),
    })
    .optional(),
  /** Channels where people announce pull requests: the bot follows them up. Off when absent. */
  pullRequests: z
    .object({
      channels: z
        .array(
          z.union([
            z
              .string()
              .min(1)
              .transform((channel) => ({
                channel,
                kchatTeam: undefined as string | undefined,
                locale: undefined as Locale | undefined,
                repos: undefined as string[] | undefined,
              })),
            z.object({
              channel: z.string().min(1),
              kchatTeam: z.string().min(1).optional(),
              locale: z.enum(LOCALES).optional(),
              /** The repositories whose PRs the channel announces; unset, those of `repos`. */
              repos: z.array(z.string().regex(/^[\w.-]+\/[\w.-]+$/, "expected owner/name")).min(1).optional(),
            }),
          ]),
        )
        .min(1),
      /** Business days without progress before 🆙 is posted in the announcement's thread. */
      remindAfterDays: z.number().int().positive().default(5),
      /** When reactions are refreshed and reminders posted: office hours by default. */
      cron: z.string().default("0 9-17 * * 1-5"),
      /** How far back the first scan of a channel reads announcements. */
      lookbackDays: z.number().int().positive().default(30),
      /** Emojis of the status command's lines, before the PR and its thread: `:name:` or a standard emoji. */
      statusIcons: z.object({ pr: z.string().min(1).optional(), thread: z.string().min(1).optional() }).default({}),
      /** Statistics of the past month, posted in each channel on its first business day at 9:00. */
      monthlyReport: z.boolean().default(true),
      /** When those who asked for it get their status by direct message (`/command recap on`). */
      recapCron: z.string().default("0 9 * * 1-5"),
    })
    .optional(),
});

const envSchema = z.object({
  KCHAT_TOKEN: z.string().min(1),
  /** Token of the kChat slash command that asks for one's PR status; the command is off without it. */
  KCHAT_COMMAND_TOKEN: z.string().optional(),
  /** Without it, webhooks are off and the reconcile alone reports activity. */
  GITHUB_WEBHOOK_SECRET: z.string().optional(),
  GITHUB_TOKEN: z.string().optional(),
  CONFIG_PATH: z.string().default("config.yml"),
  DB_PATH: z.string().default("data/issue-notifier.db"),
  PORT: z.coerce.number().int().default(3000),
  HOST: z.string().default("0.0.0.0"),
});

export interface RepoConfig {
  /** `owner/name`, as written in the config. */
  repo: string;
  kchatTeam: string;
  channel: string;
  locale: Locale;
  events: Record<ReplyEvent, boolean>;
  /** The channel also receives other repositories: thread titles name the repository. */
  sharedChannel: boolean;
  /** GitHub's id of the repository, once known: it survives renames. */
  githubId?: number;
}

/** A channel where pull requests are announced. */
export interface PrChannelConfig {
  kchatTeam: string;
  channel: string;
  locale: Locale;
  /**
   * Repositories whose PRs it follows, lower case; by default the configured ones. Never any PR the
   * token can read: anyone in the channel could then learn about PRs of repositories they cannot see.
   */
  repos: string[];
}

export interface PrConfig {
  channels: PrChannelConfig[];
  remindAfterDays: number;
  cron: string;
  lookbackDays: number;
  /** Unset: the PR icon of the icon set, and 💬. */
  statusIcons: { pr?: string; thread?: string };
  monthlyReport: boolean;
  recapCron: string;
}

export interface Config {
  repos: RepoConfig[];
  /** Slash command tokens: one per kChat command (aliases), none for no command. */
  kchat: { url: string; token: string; commandTokens: string[] };
  icons: IconSetName;
  github: { token?: string; webhookSecret?: string };
  /** GitHub login (lowercased) → kChat username. */
  team: Map<string, string>;
  excerptLength: number;
  reconcile: { cron: string; timezone: string };
  /** Follow-up of announced pull requests; null when no channel is configured. */
  pullRequests: PrConfig | null;
  /** Who is told about problems, and which; null when nobody. */
  alerts: { notify: string[]; level: "error" | "warn" } | null;
  /** Default language, of alerts among others. */
  locale: Locale;
  dbPath: string;
  port: number;
  host: string;
}

export function buildConfig(file: unknown, env: NodeJS.ProcessEnv): Config {
  const f = fileSchema.parse(file);
  const e = envSchema.parse(env);
  const channelKey = (r: { kchatTeam?: string; channel: string }) => `${r.kchatTeam ?? f.kchat.team}/${r.channel}`.toLowerCase();
  const perChannel = new Map<string, number>();
  for (const r of f.repos) perChannel.set(channelKey(r), (perChannel.get(channelKey(r)) ?? 0) + 1);
  return {
    repos: f.repos.map((r) => ({
      repo: r.repo,
      kchatTeam: r.kchatTeam ?? f.kchat.team,
      channel: r.channel,
      locale: r.locale ?? f.locale,
      events: { ...DEFAULT_EVENTS, ...f.events, ...r.events },
      sharedChannel: perChannel.get(channelKey(r))! > 1,
    })),
    kchat: { url: f.kchat.url.replace(/\/+$/, ""), token: e.KCHAT_TOKEN, commandTokens: (e.KCHAT_COMMAND_TOKEN ?? "").split(",").map((t) => t.trim()).filter(Boolean) },
    icons: f.icons,
    github: { token: e.GITHUB_TOKEN || undefined, webhookSecret: e.GITHUB_WEBHOOK_SECRET || undefined },
    team: new Map(Object.entries(f.team).map(([gh, kchat]) => [gh.toLowerCase(), kchat.replace(/^@/, "")])),
    excerptLength: f.comments.excerptLength,
    reconcile: f.reconcile,
    pullRequests: f.pullRequests
      ? {
          ...f.pullRequests,
          channels: f.pullRequests.channels.map((c) => ({
            kchatTeam: c.kchatTeam ?? f.kchat.team,
            channel: c.channel,
            locale: c.locale ?? f.locale,
            repos: (c.repos ?? f.repos.map((r) => r.repo)).map((r) => r.toLowerCase()),
          })),
        }
      : null,
    alerts: f.alerts ? { notify: f.alerts.notify.map((u) => u.replace(/^@/, "")), level: f.alerts.level } : null,
    locale: f.locale,
    dbPath: e.DB_PATH,
    port: e.PORT,
    host: e.HOST,
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const path = env.CONFIG_PATH ?? "config.yml";
  return buildConfig(parse(readFileSync(path, "utf8")), env);
}

/** The configured repository matching `name` (case-insensitive), if any. */
export function findRepo(config: Config, name: string | null | undefined): RepoConfig | undefined {
  const n = name?.toLowerCase();
  return config.repos.find((r) => r.repo.toLowerCase() === n);
}
