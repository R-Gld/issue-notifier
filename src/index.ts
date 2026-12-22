import { Cron } from "croner";
import { Alerter } from "./alerts.ts";
import { loadConfig } from "./config.ts";
import { GitHub } from "./github.ts";
import { resolveIcons } from "./icons.ts";
import { KChat } from "./kchat.ts";
import { log } from "./log.ts";
import { Notifier } from "./notifier.ts";
import { PrFollowUp } from "./prs.ts";
import { createApp } from "./server.ts";
import { Store } from "./store.ts";

const config = loadConfig();
// Rows from the single-repository era belong to the first configured repository.
const store = new Store(config.dbPath, config.repos[0]!.repo);
const kchat = new KChat(config.kchat);
// Started first: a problem at startup, even one that makes the bot exit, is alerted about.
const alerter = new Alerter(config, store, kchat, { version: process.env.APP_VERSION });
const stopAlerts = alerter.start();
for (const event of ["uncaughtException", "unhandledRejection"] as const)
  process.on(event, (err: unknown) => {
    log.error("crashed", { event, err });
    process.exit(1);
  });
const github = new GitHub(
  () => config.repos.map((r) => r.repo),
  config.github.token,
  { get: (url) => store.httpCached(url), set: (url, etag, body) => store.setHttpCached(url, etag, body) },
);
// kChat unreachable at startup (network, outage): exit, to start over once it answers again,
// instead of running with standard emojis while the octicons are there.
const icons = await resolveIcons(config.icons, kchat).catch((err: unknown) => {
  log.error("cannot reach kChat to check the custom emojis: check kchat.url and the network", { err });
  process.exit(1);
});
const prs = config.pullRequests ? new PrFollowUp(config, store, kchat, github, { icons }) : undefined;
const notifier = new Notifier(config, store, kchat, github, { icons, prs });
await notifier.resolveRepos();

// Fail fast on a wrong team/channel or token.
for (const { repo, kchatTeam, channel } of config.repos) {
  const channelId = await kchat.resolveChannel(kchatTeam, channel).catch((err: unknown) => {
    log.error("cannot resolve kChat channel: check kchat.url, the repository's team/channel and KCHAT_TOKEN", {
      repo,
      team: kchatTeam,
      channel,
      err,
    });
    process.exit(1);
  });
  log.info("kChat channel resolved", { repo, team: kchatTeam, channel, channelId });
}

const server = createApp({
  secret: config.github.webhookSecret,
  notifier,
  store,
  command: prs && config.kchat.commandTokens.length ? { tokens: config.kchat.commandTokens, prs } : undefined,
});
if (config.kchat.commandTokens.length && !prs) log.warn("KCHAT_COMMAND_TOKEN is set but no pullRequests channel is configured: the PR status command is off");
server.listen(config.port, config.host, () => {
  log.info("listening", { host: config.host, port: config.port, version: process.env.APP_VERSION });
  // Started for good: a new version is told about.
  alerter.started();
});
if (!config.github.webhookSecret) log.info("webhooks off (no GITHUB_WEBHOOK_SECRET): the reconcile alone reports activity", { cron: config.reconcile.cron });

void notifier.enqueue("startup reconcile", () => notifier.reconcile());
const cron = new Cron(config.reconcile.cron, { timezone: config.reconcile.timezone }, () => {
  void notifier.enqueue("scheduled reconcile", () => notifier.reconcile());
});
// How many requests counted on the rate limit, once an hour.
const usage = setInterval(() => github.logUsage(), 3_600_000);
log.info("reconcile scheduled", { cron: config.reconcile.cron, timezone: config.reconcile.timezone, next: cron.nextRun() });

// Startup reads the followed announcements again and refreshes reactions: reminders wait for the
// schedule (office hours by default).
let prCron: Cron | undefined;
if (prs && config.pullRequests) {
  void notifier.enqueue("startup pull request follow-up", () => prs.sweep({ remind: false, reread: true }));
  prCron = new Cron(config.pullRequests.cron, { timezone: config.reconcile.timezone }, () => {
    void notifier.enqueue("pull request follow-up", () => prs.sweep({ remind: true }));
  });
  log.info("pull request follow-up scheduled", { cron: config.pullRequests.cron, next: prCron.nextRun() });
}

// The monthly report checks for the first business day itself; at startup, it catches up a missed 9:00.
let reportCron: Cron | undefined;
if (prs && config.pullRequests?.monthlyReport) {
  void notifier.enqueue("startup pull request report", () => prs.monthlyReport());
  reportCron = new Cron("0 9 * * 1-5", { timezone: config.reconcile.timezone }, () => {
    void notifier.enqueue("pull request report", () => prs.monthlyReport());
  });
}

// Not at startup: a deploy in the afternoon would send everyone their morning recap.
let recapCron: Cron | undefined;
if (prs && config.pullRequests) {
  recapCron = new Cron(config.pullRequests.recapCron, { timezone: config.reconcile.timezone }, () => {
    void notifier.enqueue("morning recap", () => prs.morningRecap());
  });
  log.info("morning recap scheduled", { cron: config.pullRequests.recapCron, next: recapCron.nextRun() });
}

function shutdown(signal: string) {
  log.info("shutting down", { signal });
  cron.stop();
  prCron?.stop();
  reportCron?.stop();
  recapCron?.stop();
  clearInterval(usage);
  stopAlerts();
  server.close(() => {
    store.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
