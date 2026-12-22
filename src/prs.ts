import type { Config, PrChannelConfig } from "./config.ts";
import type { GitHubApi, PrActivity } from "./github.ts";
import { messages, type PrWait } from "./i18n.ts";
import { CUSTOM_EMOJIS, EMOJI_ICONS, ensureEmoji, reactionName, readImage, type Icons } from "./icons.ts";
import { PostMissingError, type Chat, type ChatPost } from "./kchat.ts";
import { HttpError, RateLimitError } from "./http.ts";
import { log } from "./log.ts";
import { isFirstBusinessDay, monthOf, personStats, renderPersonStats, renderTeamStats, teamStats, zonedDate, zonedMidnight, type PrFacts } from "./prstats.ts";
import { plain } from "./render.ts";
import type { PrPostRow, RecapRow, Store } from "./store.ts";

const PR_LINK = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/i;
const PR_LINKS = new RegExp(PR_LINK.source, "gi");
/** `@name` mentions; the lookbehind skips e-mail addresses. */
const MENTION = /(?<![\w@])@([a-z0-9][a-z0-9._-]*)/gi;
const BROADCAST = new Set(["all", "channel", "here"]);
const DAY_MS = 86_400_000;

/** `[desktop-kDrive#12](url)`: the repository's short name, as GitHub writes it. */
const prLink = (pr: { url: string }) => {
  const m = /github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/.exec(pr.url);
  return `[${m ? `${m[1]}#${m[2]}` : pr.url}](${pr.url})`;
};

/** Every pull request a message links to, in order, without duplicates. */
export function prLinks(message: string): Array<{ repo: string; number: number }> {
  const seen = new Set<string>();
  return [...message.matchAll(PR_LINKS)].flatMap((m) => {
    const link = { repo: m[1]!.toLowerCase(), number: Number(m[2]) };
    const key = `${link.repo}#${link.number}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [link];
  });
}

/** The pull request an announcement is about (its first GitHub PR link), and who it asks. See also `announcement`. */
export function parseAnnouncement(message: string): { repo: string; number: number; mentions: string[] } | null {
  const link = PR_LINK.exec(message);
  if (!link) return null;
  const mentions = new Set<string>();
  for (const m of message.matchAll(MENTION)) {
    const name = m[1]!.replace(/[.-]+$/, "").toLowerCase();
    if (!BROADCAST.has(name)) mentions.add(name);
  }
  return { repo: link[1]!.toLowerCase(), number: Number(link[2]), mentions: [...mentions] };
}

export type Verdict = "approved" | "changes_requested" | "commented";

/**
 * Where the reviews stand. Each reviewer counts by their last approval or change request (a later
 * comment does not undo it; a dismissal does): one change request outweighs any approval.
 */
export function verdict(reviews: PrActivity["reviews"]): Verdict | null {
  const latest = new Map<string, Verdict | null>();
  let commented = false;
  for (const r of reviews) {
    const who = r.user.toLowerCase();
    if (r.state === "commented") commented = true;
    else latest.set(who, r.state === "dismissed" ? null : r.state);
  }
  const states = [...latest.values()];
  if (states.includes("changes_requested")) return "changes_requested";
  if (states.includes("approved")) return "approved";
  return commented ? "commented" : null;
}

export interface Turn {
  wait: PrWait;
  /** Whom it waits on. */
  on: "reviewers" | "author";
  /** Since when nothing moved. */
  since: string;
}

/**
 * Who the pull request waits on: reviewers until someone reviews, then the author until they
 * push, answer or ask again, then reviewers… Null when nobody is expected to act (draft, merged…).
 */
export function turn(pr: PrActivity, announcedAt: string): Turn | null {
  if (pr.state !== "open" || pr.draft) return null;
  const lastReview = pr.reviews.at(-1)?.at;
  // A PR announced as a draft waits on reviewers from the moment it is ready, not from its announcement.
  if (!lastReview) return { wait: "review", on: "reviewers", since: pr.readyAt && pr.readyAt > announcedAt ? pr.readyAt : announcedAt };
  if (pr.authorActiveAt && pr.authorActiveAt > lastReview) return { wait: "rereview", on: "reviewers", since: pr.authorActiveAt };
  return { wait: verdict(pr.reviews) === "approved" ? "merge" : "changes", on: "author", since: lastReview };
}

/** `from` plus `days` business days: each day landing on a weekend (in `timezone`) does not count. */
export function addBusinessDays(from: string, days: number, timezone: string): Date {
  const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: timezone });
  let t = Date.parse(from);
  for (let left = days; left > 0; ) {
    t += DAY_MS;
    if (!["Sat", "Sun"].includes(weekday.format(t))) left--;
  }
  return new Date(t);
}

/**
 * Business days from `from` to `to`, by date in `timezone`: 0 the same day, 1 the next business
 * day, whatever the time (waiting since Friday is 2 business days on Tuesday morning), 365 at most.
 */
export function businessDaysBetween(from: string, to: Date, timezone: string): number {
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" });
  // Midnight UTC of the local date: whole days apart, whatever the time zone and its DST.
  const day = (t: number) => Date.parse(`${date.format(t)}T00:00:00Z`);
  let days = 0;
  for (let d = day(Date.parse(from)) + DAY_MS, end = day(to.getTime()); d <= end && days < 365; d += DAY_MS) {
    if (![0, 6].includes(new Date(d).getUTCDay())) days++;
  }
  return days;
}

/**
 * Reactions an announcement should carry: where the reviews stand, a conflict with the base branch,
 * a failed CI, then merged or closed. None on drafts. `present` are the bot's reactions already put.
 */
export function desiredReactions(pr: PrActivity, icons: Icons, present: readonly string[] = []): string[] {
  const out: string[] = [];
  if (pr.state === "open" && pr.draft) return out;
  const v = verdict(pr.reviews);
  if (v) out.push(icons[v === "approved" ? "reviewApproved" : v === "changes_requested" ? "reviewChangesRequested" : "reviewCommented"]);
  // While GitHub works out whether it still conflicts, a conflict shown stays.
  const conflict = reactionName(icons.prConflict);
  if (pr.conflict || (pr.conflict === null && present.includes(conflict))) out.push(icons.prConflict);
  if (pr.ciFailed) out.push(icons.ciFailed);
  if (pr.state !== "open") out.push(icons[pr.state === "merged" ? "prMerged" : "prClosed"]);
  return out.map(reactionName);
}

/** How many PRs the status command asks GitHub about at once. */
const STATUS_CONCURRENCY = 8;
/** Arguments of the status command asking for the whole team, and for its usage. */
const TEAM_WORDS = new Set(["team", "équipe", "equipe", "all", "tous"]);
const HELP_WORDS = new Set(["help", "aide"]);
/** The status command's argument about the morning recap, then turning it on or off. */
const RECAP_WORDS = new Set(["recap", "récap"]);
const ON_WORDS = new Set(["on", "oui", "yes"]);
const OFF_WORDS = new Set(["off", "non", "no"]);

interface StatusLine {
  since: string;
  text: string;
}

interface StatusEntry {
  /** Null for a draft. */
  turn: Turn | null;
  /** kChat username of the author, or else of whoever announced the PR. */
  author: string;
  /** Whom it waits on, on the reviewers' turn; empty otherwise. */
  reviewers: string[];
  /** The PR's lines, with something added to its state. */
  line: (extra: string) => StatusLine;
}

/** The open announced PRs, then the unannounced ones: what every status is drawn from. */
type StatusData = [StatusEntry[], Array<{ author: string | null; login: string; line: (extra: string) => StatusLine }>];

/** A status section: its header, then its PRs, the longest waiting first, or `empty`. */
function section(header: string, lines: StatusLine[], empty: string): string {
  const sorted = lines.sort((a, b) => a.since.localeCompare(b.since)).map((l) => l.text);
  return [header, ...(sorted.length ? sorted : [empty])].join("\n");
}

/** `fn` over the items, `limit` at a time at most, results in the items' order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Follows up the pull requests people announce in chat channels: reactions on the announcement
 * show where reviews stand, and 🆙 in its thread pings whoever the PR has been waiting on for too long.
 */
export class PrFollowUp {
  private readonly icons: Icons;
  private readonly now: () => Date;
  private readonly image: (name: string) => Uint8Array<ArrayBuffer>;
  /** Merged or closed PRs, which no longer change, for the statistics. */
  private readonly finished = new Map<string, PrActivity>();

  constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly chat: Chat,
    private readonly github: GitHubApi,
    opts: { icons?: Icons; now?: () => Date; image?: (name: string) => Uint8Array<ArrayBuffer> } = {},
  ) {
    this.icons = opts.icons ?? EMOJI_ICONS;
    this.now = opts.now ?? (() => new Date());
    this.image = opts.image ?? readImage;
  }

  /**
   * Reads new announcements of every channel, then syncs each followed PR. Reminders are only
   * posted when `remind` is set, i.e. on the schedule, never at a restart in the middle of the night.
   */
  async sweep(opts: { remind: boolean; reread?: boolean }): Promise<void> {
    for (const channel of this.config.pullRequests?.channels ?? []) {
      try {
        const channelId = await this.chat.resolveChannel(channel.kchatTeam, channel.channel);
        await this.scan(channel, channelId);
        if (opts.reread) await this.reread(channel, channelId);
        const posts = this.store.activePrPosts(channelId);
        for (const post of posts) await this.sync(channel, post, opts.remind);
        log.info("pull requests followed up", { channel: channel.channel, followed: posts.length });
      } catch (err) {
        log.error("pull request follow-up failed: the bot must be a member of the channel", { channel: channel.channel, err });
      }
    }
  }

  /**
   * Refreshes the reactions of a pull request's announcements, after a webhook about it. Never
   * throws: the webhook's other work (issue threads) must not be reported as failed because of it.
   */
  async refresh(repo: string, number: number): Promise<void> {
    // A PR announced since the last run is not known yet: read the channels first.
    await this.scanAll();
    for (const post of this.store.prPostsOf(repo, number)) {
      const channel = await this.channelOf(post.channelId);
      if (channel) await this.sync(channel, post, false);
    }
  }

  /** The configured channel holding `channelId`, skipping those the bot cannot resolve. */
  private async channelOf(channelId: string): Promise<PrChannelConfig | undefined> {
    for (const c of this.config.pullRequests?.channels ?? []) {
      try {
        if ((await this.chat.resolveChannel(c.kchatTeam, c.channel)) === channelId) return c;
      } catch (err) {
        log.warn("cannot resolve pull request channel", { channel: c.channel, err });
      }
    }
    return undefined;
  }

  /**
   * Reads the announcements of every channel posted since the last scan. Never throws: a channel
   * that cannot be read keeps the announcements known so far.
   */
  private async scanAll(): Promise<void> {
    for (const channel of this.config.pullRequests?.channels ?? []) {
      try {
        await this.scan(channel, await this.chat.resolveChannel(channel.kchatTeam, channel.channel));
      } catch (err) {
        log.warn("cannot read pull request channel", { channel: channel.channel, err });
      }
    }
  }

  /** Records the announcements posted, edited or deleted since the previous scan. */
  private async scan(channel: PrChannelConfig, channelId: string): Promise<void> {
    const lookback = this.config.pullRequests!.lookbackDays * DAY_MS;
    const known = this.store.chatCursor(channelId);
    // The first scan reads past announcements: what already happened to them is not news.
    const firstScan = known === null;
    const since = known ?? this.now().getTime() - lookback;
    const posts = await this.chat.channelPosts(channelId, since);
    const me = await this.chat.me();
    let cursor = since;
    for (const post of posts.sort((a, b) => a.createAt - b.createAt)) {
      cursor = Math.max(cursor, post.updateAt, post.deleteAt);
      if (post.rootId || post.type || post.userId === me) continue;
      await this.record(channel, channelId, post, firstScan);
    }
    this.store.setChatCursor(channelId, cursor);
  }

  /**
   * Reads the announcements still followed again, as a scan would after an edit. An announcement
   * only gets read when it changes: one recorded by an older version (or before the channel's
   * repositories changed) keeps what that version read until then.
   */
  private async reread(channel: PrChannelConfig, channelId: string): Promise<void> {
    for (const row of this.store.activePrPosts(channelId)) {
      try {
        // A post gone is left to the sync, which stops following it.
        const post = await this.chat.post(row.postId);
        if (post && !post.deleteAt) await this.record(channel, channelId, post, false);
      } catch (err) {
        log.warn("cannot read pull request announcement again", { channel: channel.channel, postId: row.postId, err });
      }
    }
  }

  /**
   * The PR a post announces among the channel's repositories, and who it asks; null for any other
   * post. A post linking to several PRs ("follows up on your PR …") announces the poster's own:
   * the first whose GitHub author is them, else the first link.
   */
  private async announcement(channel: PrChannelConfig, post: ChatPost): Promise<ReturnType<typeof parseAnnouncement>> {
    const parsed = parseAnnouncement(post.message);
    const links = prLinks(post.message).filter((l) => channel.repos.includes(l.repo));
    if (!parsed || !links.length) return null;
    if (links.length > 1) {
      const poster = (await this.chat.username(post.userId)).toLowerCase();
      for (const link of links) {
        // A link to a PR GitHub does not know (or not to the bot) is nobody's.
        const author = await this.github.pullRequestPeople(link.repo, link.number).then(
          (p) => p.author,
          (err: unknown) => {
            if (err instanceof HttpError && err.status === 404) return null;
            throw err;
          },
        );
        if (author && this.config.team.get(author.toLowerCase())?.toLowerCase() === poster) return { ...parsed, ...link };
      }
    }
    return { ...parsed, ...links[0]! };
  }

  private async record(channel: PrChannelConfig, channelId: string, post: ChatPost, firstScan: boolean): Promise<void> {
    const parsed = post.deleteAt ? null : await this.announcement(channel, post);
    if (!parsed) {
      if (this.store.prPost(post.id)) this.store.deletePrPost(post.id);
      return;
    }
    const poster = (await this.chat.username(post.userId)).toLowerCase();
    const prev = this.store.prPost(post.id);
    const otherPr = prev !== null && (prev.repo !== parsed.repo || prev.number !== parsed.number);
    this.store.upsertPrPost({
      postId: post.id,
      channelId,
      repo: parsed.repo,
      number: parsed.number,
      poster,
      mentions: parsed.mentions.filter((m) => m !== poster),
      announcedAt: new Date(post.createAt).toISOString(),
      // A new announcement reports what happens from its posting on; one found by the first scan,
      // or edited to point to another PR, only from now.
      eventsAt: firstScan || otherPr ? this.now().toISOString() : new Date(post.createAt).toISOString(),
    });
  }

  /** Puts the right reactions on an announcement, then posts 🆙 if the PR waits for too long. */
  private async sync(channel: PrChannelConfig, post: PrPostRow, remind: boolean): Promise<void> {
    const at = { channel: channel.channel, pr: `${post.repo}#${post.number}`, postId: post.postId };
    // Recorded before the channel's repositories were set: no longer the channel's.
    if (!channel.repos.includes(post.repo)) {
      log.info("announced pull request outside the channel's repositories, no longer followed", at);
      return this.store.updatePrPost(post.postId, { done: true });
    }
    try {
      const pr = await this.github.pullRequestActivity(post.repo, post.number);
      if (!pr) {
        log.warn("announced pull request not found on GitHub, no longer followed", at);
        return this.store.updatePrPost(post.postId, { done: true });
      }
      await this.react(post, desiredReactions(pr, this.icons, post.reactions));
      await this.postEvents(channel, post, pr);
      this.store.updatePrPost(post.postId, { done: pr.state !== "open" });
      if (remind) await this.remind(channel, post, pr);
    } catch (err) {
      if (err instanceof PostMissingError) {
        log.info("pull request announcement deleted, no longer followed", at);
        return this.store.deletePrPost(post.postId);
      }
      log.error("pull request sync failed", { ...at, err });
    }
  }

  /**
   * Adds the missing reactions and removes the bot's outdated ones. What was done is recorded even
   * when a call fails midway, so a reaction already put is never forgotten (and left forever).
   */
  private async react(post: PrPostRow, wanted: string[]): Promise<void> {
    const present = new Set(post.reactions);
    try {
      for (const r of wanted) {
        if (present.has(r)) continue;
        await this.addReaction(post.postId, r);
        present.add(r);
      }
      for (const r of post.reactions) {
        if (wanted.includes(r)) continue;
        await this.chat.removeReaction(post.postId, r);
        present.delete(r);
      }
    } finally {
      this.store.updatePrPost(post.postId, { reactions: [...present] });
    }
  }

  /**
   * Replies in the announcement's thread for each approval, review asked again, auto-merge, then
   * the merge or closing, that happened since the last ones posted. Only a reviewer asked again is
   * mentioned (when in the team): the rest is the thread's history.
   */
  private async postEvents(channel: PrChannelConfig, post: PrPostRow, pr: PrActivity): Promise<void> {
    if (!post.eventsAt) return this.store.updatePrPost(post.postId, { eventsAt: this.now().toISOString() });
    const t = messages(channel.locale, this.icons);
    const bold = (login: string) => `**${login}**`;
    const events = pr.reviews.filter((r) => r.state === "approved").map((r) => ({ at: r.at, message: t.prApprovedBy(bold(r.user)) }));
    for (const q of pr.rerequests) {
      const name = this.config.team.get(q.reviewer.toLowerCase());
      events.push({ at: q.at, message: t.prRereviewRequested(name ? `@${name.toLowerCase()}` : bold(q.reviewer), bold(q.by)) });
    }
    if (pr.autoMerge) events.push({ at: pr.autoMerge.at, message: t.prAutoMergeBy(bold(pr.autoMerge.by)) });
    if (pr.closed) events.push({ at: pr.closed.at, message: (pr.state === "merged" ? t.prMergedBy : t.prClosedBy)(bold(pr.closed.by)) });
    for (const e of events.filter((e) => e.at > post.eventsAt!).sort((a, b) => a.at.localeCompare(b.at))) {
      await this.chat.createPost(post.channelId, e.message, post.postId);
      this.store.updatePrPost(post.postId, { eventsAt: e.at });
      log.info("pull request event posted", { channel: channel.channel, pr: `${post.repo}#${post.number}` });
    }
  }

  /**
   * Reacts with `emoji`. A custom emoji deleted since startup makes the reaction fail: it is then
   * created again from its shipped image (unless someone recreated it meanwhile), and retried once.
   */
  private async addReaction(postId: string, emoji: string): Promise<void> {
    try {
      await this.chat.addReaction(postId, emoji);
    } catch (err) {
      if (err instanceof PostMissingError || !CUSTOM_EMOJIS.has(emoji) || (await this.chat.emojiExists(emoji).catch(() => true))) throw err;
      if (!(await ensureEmoji(this.chat, emoji, this.image))) throw err;
      await this.chat.addReaction(postId, emoji);
    }
  }

  private async remind(channel: PrChannelConfig, post: PrPostRow, pr: PrActivity): Promise<void> {
    const t = turn(pr, post.announcedAt);
    if (!t) return;
    const from = post.remindedAt && post.remindedAt > t.since ? post.remindedAt : t.since;
    const { remindAfterDays } = this.config.pullRequests!;
    if (this.now() < addBusinessDays(from, remindAfterDays, this.config.reconcile.timezone)) return;
    const message = messages(channel.locale, this.icons).prReminder(
      t.wait,
      this.mentions(t, post, pr).map((m) => `@${m}`).join(" "),
      !!(pr.conflict || pr.ciFailed),
    );
    await this.chat.createPost(post.channelId, message, post.postId);
    this.store.updatePrPost(post.postId, { remindedAt: this.now().toISOString() });
    this.store.addPrReminder(post.postId, post.channelId, this.now().toISOString());
    log.info("pull request reminder posted", { channel: channel.channel, pr: `${post.repo}#${post.number}`, wait: t.wait });
  }

  /**
   * The answer to the PR status command for a kChat user: the announced PRs waiting for their
   * review, then their own, the longest waiting first. `person` says whether it is shown to them
   * ("you") or to someone else ("them").
   */
  async status(username: string, person: "you" | "them" = "you"): Promise<string> {
    return this.personalStatus(username, person, await this.statusData()).text;
  }

  private statusData(): Promise<StatusData> {
    return Promise.all([this.statusEntries(), this.unannounced()]);
  }

  /** A user's status, and how many of its PRs wait on them: to review, to address or merge, to announce. */
  private personalStatus(username: string, person: "you" | "them", [entries, unannounced]: StatusData): { text: string; todo: number } {
    const who = username.toLowerCase();
    const texts = this.statusTexts();
    const t = person === "you" ? texts : { ...texts, ...texts.other };
    const title = person === "you" ? texts.title : texts.other.title(who);
    const toReview: StatusLine[] = [];
    const mine: StatusLine[] = [];
    let todo = 0;
    for (const e of entries) {
      if (e.author === who) {
        mine.push(e.line(""));
        if (e.turn?.on === "author") todo++;
      } else if (e.reviewers.includes(who)) toReview.push(e.line(""));
    }
    const hidden = unannounced.filter((u) => u.author === who).map((u) => u.line(""));
    todo += toReview.length + hidden.length;
    if (!toReview.length && !mine.length && !hidden.length) return { text: `${title}\n${person === "you" ? texts.allClear : texts.other.allClear(who)}`, todo };
    const text = [
      title,
      section(t.toReview(toReview.length), toReview, t.nothingToReview),
      section(t.mine(mine.length), mine, t.noneOfYours),
      ...(hidden.length ? [section(texts.unannounced.title(hidden.length), hidden, "")] : []),
    ].join("\n\n");
    return { text, todo };
  }

  /**
   * Sends each subscriber their status by direct message, once a day, when a PR waits on them.
   * Nothing to those on a scheduled absence (holidays) or out of office: they will find their
   * status when back. Subscribers no longer on kChat are unsubscribed.
   */
  async morningRecap(): Promise<void> {
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: this.config.reconcile.timezone }).format(this.now());
    const due: Array<{ sub: RecapRow; username: string }> = [];
    for (const sub of this.store.recapSubscribers().filter((s) => s.sentOn !== today)) {
      try {
        const presence = await this.chat.presence(sub.userId);
        if (!presence) {
          this.store.unsubscribeRecap(sub.userId);
          log.info("morning recap subscriber gone from kChat, unsubscribed", { user: sub.username });
        } else if (presence.absent) {
          this.store.recapSent(sub.userId, today, presence.username);
          log.info("morning recap skipped, user absent", { user: presence.username });
        } else due.push({ sub, username: presence.username });
      } catch (err) {
        log.error("morning recap failed", { user: sub.username, err });
      }
    }
    if (!due.length) return;
    let data: StatusData;
    try {
      data = await this.statusData();
    } catch (err) {
      return log.error("morning recap failed", { err });
    }
    const t = this.statusTexts().recap;
    for (const { sub, username } of due) {
      try {
        const { text, todo } = this.personalStatus(username, "you", data);
        if (todo) await this.chat.createPost(await this.chat.directChannel(sub.userId), `${text}\n\n${t.footer(sub.command)}`);
        this.store.recapSent(sub.userId, today, username);
        log.info(todo ? "morning recap sent" : "morning recap skipped, nothing waits on the user", { user: username, todo });
      } catch (err) {
        log.error("morning recap failed", { user: username, err });
      }
    }
  }

  /** `/command recap [on|off]`: turns the morning recap on or off, or tells whether it is. */
  private recapCommand(userId: string, username: string, arg: string, trigger: string): string {
    const t = this.statusTexts().recap;
    if (ON_WORDS.has(arg)) {
      this.store.subscribeRecap(userId, username, trigger);
      log.info("morning recap turned on", { user: username });
      return t.on(trigger);
    }
    if (OFF_WORDS.has(arg)) {
      if (this.store.unsubscribeRecap(userId)) log.info("morning recap turned off", { user: username });
      return t.off(trigger);
    }
    if (!arg) return this.store.recapSubscribed(userId) ? t.isOn(trigger) : t.isOff(trigger);
    return this.statusTexts().usage(trigger);
  }

  /** Every announced PR still open, by whom it waits on: reviewers, authors, then drafts. */
  async teamStatus(): Promise<string> {
    const t = this.statusTexts().team;
    const groups: Record<"reviewers" | "author" | "draft", StatusLine[]> = { reviewers: [], author: [], draft: [] };
    const [entries, unannounced] = await Promise.all([this.statusEntries(), this.unannounced()]);
    for (const e of entries) {
      const group = e.turn?.on ?? "draft";
      groups[group].push(e.line(group === "reviewers" ? "" : ` · 👤 @${e.author}`));
    }
    // A GitHub login outside the team is no kChat username: shown, not mentioned.
    const hidden = unannounced.map((u) => u.line(` · 👤 ${u.author ? `@${u.author}` : u.login}`));
    if (!groups.reviewers.length && !groups.author.length && !groups.draft.length && !hidden.length) return `${t.title}\n${t.allClear}`;
    return [
      t.title,
      section(t.reviewers(groups.reviewers.length), groups.reviewers, t.none),
      section(t.authors(groups.author.length), groups.author, t.none),
      ...(groups.draft.length ? [section(t.drafts(groups.draft.length), groups.draft, "")] : []),
      ...(hidden.length ? [section(this.statusTexts().unannounced.title(hidden.length), hidden, "")] : []),
    ].join("\n\n");
  }

  /**
   * The open PRs of the announcements, each once (its oldest announcement), with where it stands.
   * GitHub is asked for several PRs at a time.
   */
  private async statusEntries(): Promise<StatusEntry[]> {
    const t = this.statusTexts();
    const icons = this.config.pullRequests?.statusIcons ?? {};
    const prIcon = icons.pr ?? this.icons.prOpen;
    const threadIcon = icons.thread ?? "💬";
    // Announcements posted since the last run count too.
    await this.scanAll();
    const announced: Array<{ channel: PrChannelConfig; post: PrPostRow }> = [];
    const seen = new Set<string>();
    for (const channel of this.config.pullRequests?.channels ?? []) {
      const channelId = await this.chat.resolveChannel(channel.kchatTeam, channel.channel);
      for (const post of this.store.activePrPosts(channelId)) {
        const key = `${post.repo}#${post.number}`;
        if (seen.has(key)) continue;
        seen.add(key);
        announced.push({ channel, post });
      }
    }
    const activities = await mapLimit(announced, STATUS_CONCURRENCY, ({ post }) => this.github.pullRequestActivity(post.repo, post.number));
    const entries: StatusEntry[] = [];
    announced.forEach(({ channel, post }, i) => {
      const pr = activities[i];
      if (!pr || pr.state !== "open") return;
      const now = turn(pr, post.announcedAt);
      const since = now?.since ?? post.announcedAt;
      const waiting = now ? ` ${t.waiting(businessDaysBetween(since, this.now(), this.config.reconcile.timezone))}` : "";
      // kChat opens a permalink of its own host in the app.
      const thread = `${this.config.kchat.url}/${channel.kchatTeam}/pl/${post.postId}`;
      // On the reviewers' turn, who is to review: in a direct message, mentions notify no one.
      const reviewers = now?.on === "reviewers" ? this.mentions(now, post, pr) : [];
      const asked = reviewers.length ? ` · 👥 ${reviewers.map((r) => `@${r}`).join(" ")}` : "";
      // Approved, but not mergeable as is: not ready.
      const blocked = pr.conflict || pr.ciFailed;
      const state = now?.wait === "merge" && blocked ? t.blocked : t.state[now?.wait ?? "draft"];
      const problems = [pr.conflict && ` · ${this.icons.prConflict} ${t.conflict}`, pr.ciFailed && ` · ${this.icons.ciFailed} ${t.ciFailed}`].filter(Boolean).join("");
      entries.push({
        turn: now,
        author: this.config.team.get(pr.author.toLowerCase())?.toLowerCase() ?? post.poster,
        reviewers,
        // The PR on its line, where it stands and its thread under it.
        line: (extra) => ({
          since,
          text: `- ${prIcon} ${prLink(pr)} ${plain(pr.title)}\n  - ${state}${waiting}${problems}${asked}${extra} · ${threadIcon} [${t.thread}](${thread})`,
        }),
      });
    });
    return entries;
  }

  /**
   * Open PRs of the repositories announced in the channels that were never announced, drafts
   * included. Only those opened since the oldest announcement known: older ones may have been
   * announced before the follow-up started.
   */
  private async unannounced(): Promise<Array<{ author: string | null; login: string; line: (extra: string) => StatusLine }>> {
    const t = this.statusTexts();
    const tz = this.config.reconcile.timezone;
    const prIcon = this.config.pullRequests?.statusIcons.pr ?? this.icons.prOpen;
    // Each repository once, from the oldest announcement known in any channel.
    const repos = new Map<string, string>();
    for (const channel of this.config.pullRequests?.channels ?? []) {
      const channelId = await this.chat.resolveChannel(channel.kchatTeam, channel.channel);
      const since = this.store.firstAnnouncedAt(channelId);
      for (const repo of channel.repos) if (since && (!repos.has(repo) || since < repos.get(repo)!)) repos.set(repo, since);
    }
    const lists = await mapLimit([...repos], STATUS_CONCURRENCY, ([repo]) => this.github.openPullRequests(repo));
    return [...repos].flatMap(([repo, since], i) =>
      lists[i]!
        .filter((pr) => pr.createdAt >= since && !this.store.prAnnounced(repo, pr.number))
        .map((pr) => ({
          author: this.config.team.get(pr.author.toLowerCase())?.toLowerCase() ?? null,
          login: pr.author,
          line: (extra: string) => ({
            since: pr.createdAt,
            text: `- ${prIcon} ${prLink(pr)} ${plain(pr.title)}\n  - ${pr.draft ? t.state.draft : t.unannounced.ready} ${t.waiting(businessDaysBetween(pr.createdAt, this.now(), tz))}${extra}`,
          }),
        })),
    );
  }

  private statusTexts() {
    return messages(this.config.pullRequests?.channels[0]?.locale ?? "en", this.icons).prStatus;
  }

  /**
   * Handles the PR status slash command: no argument for one's own PRs, `@someone` for theirs,
   * `team` for all. Answers right away, only to whoever typed it, with an acknowledgement or the
   * usage; the status itself follows as a direct message.
   */
  statusCommand(userId: string, username: string, text: string, trigger: string): string {
    const t = this.statusTexts();
    const arg = text.trim().toLowerCase();
    const [first = "", ...rest] = arg.split(/\s+/);
    if (RECAP_WORDS.has(first)) return this.recapCommand(userId, username, rest.join(" "), trigger);
    const target = /^@?([a-z0-9._-]+)$/.exec(arg)?.[1];
    if (!arg || target === username.toLowerCase()) void this.sendStatus(userId, username);
    else if (arg === "stats") void this.sendStatus(userId, username, () => this.personalStats(username));
    else if (TEAM_WORDS.has(arg)) void this.sendStatus(userId, username, () => this.teamStatus());
    else if (target && !TEAM_WORDS.has(target) && !HELP_WORDS.has(target))
      void this.sendStatus(userId, username, async () => ((await this.chat.userExists(target)) ? this.status(target, "them") : t.unknownUser(target)));
    else return t.usage(trigger);
    return t.sent;
  }

  /**
   * Posts last month's statistics in each channel, on the first business day of the month from
   * 9:00, once. Does nothing otherwise, so it can run at startup and on a daily schedule.
   */
  async monthlyReport(): Promise<void> {
    const prConfig = this.config.pullRequests;
    if (!prConfig?.monthlyReport) return;
    const tz = this.config.reconcile.timezone;
    const now = this.now();
    const { year, month, day } = zonedDate(now, tz);
    if (!isFirstBusinessDay(now, tz) || now.getTime() < zonedMidnight(year, month, day, tz).getTime() + 9 * 3_600_000) return;
    const last = monthOf(now, tz, -1);
    const before = monthOf(now, tz, -2);
    const key = zonedDate(last.from, tz);
    const id = `${key.year}-${String(key.month).padStart(2, "0")}`;
    for (const channel of prConfig.channels) {
      let channelId: string | undefined;
      try {
        channelId = await this.chat.resolveChannel(channel.kchatTeam, channel.channel);
        if (!this.store.markPrReport(channelId, id)) continue;
        const facts = await this.statsFacts([channel], before.from);
        const reminders = (p: typeof last) => this.store.prReminderCount(channelId!, p.from.toISOString(), p.to.toISOString());
        const t = messages(channel.locale, this.icons);
        const name = (p: typeof last) => new Intl.DateTimeFormat(t.dateLocale, { month: "long", timeZone: tz }).format(p.from);
        const report = renderTeamStats(t.prStats, name(last), teamStats(facts, last, tz, reminders(last)), {
          month: name(before),
          stats: teamStats(facts, before, tz, reminders(before)),
        });
        await this.chat.createPost(channelId, report);
        log.info("pull request report posted", { channel: channel.channel, month: id });
      } catch (err) {
        if (channelId) this.store.unmarkPrReport(channelId, id);
        log.error("pull request report failed", { channel: channel.channel, month: id, err });
      }
    }
  }

  /** One's own statistics, this month so far against the previous one, over every PR channel. */
  async personalStats(username: string): Promise<string> {
    const tz = this.config.reconcile.timezone;
    const t = messages(this.config.pullRequests?.channels[0]?.locale ?? "en", this.icons);
    const cur = monthOf(this.now(), tz);
    const prev = monthOf(this.now(), tz, -1);
    const facts = await this.statsFacts(this.config.pullRequests?.channels ?? [], prev.from);
    const me = username.toLowerCase();
    const prevName = new Intl.DateTimeFormat(t.dateLocale, { month: "long", timeZone: tz }).format(prev.from);
    return renderPersonStats(t.prStats, prevName, personStats(facts, me, cur, tz), personStats(facts, me, prev, tz));
  }

  /**
   * What the statistics need of the PRs announced in some channels, for activity from `from`: PRs
   * announced up to a month earlier count, as they may be reviewed or merged then. Each PR once.
   * Announcements are read from the channels' history, not from those followed: the follow-up only
   * knows what was posted since it started.
   */
  private async statsFacts(channels: PrChannelConfig[], from: Date): Promise<PrFacts[]> {
    const since = from.getTime() - 31 * DAY_MS;
    const me = await this.chat.me();
    const posts: Array<{ repo: string; number: number; poster: string; announcedAt: string }> = [];
    const seen = new Set<string>();
    for (const channel of channels) {
      const channelId = await this.chat.resolveChannel(channel.kchatTeam, channel.channel);
      // Posts changed since then: older ones edited or reacted to since come too.
      const history = (await this.chat.channelPosts(channelId, since))
        .filter((p) => p.createAt >= since && !p.rootId && !p.type && !p.deleteAt && p.userId !== me)
        .sort((a, b) => a.createAt - b.createAt);
      for (const post of history) {
        const parsed = await this.announcement(channel, post);
        const key = parsed && `${parsed.repo.toLowerCase()}#${parsed.number}`;
        if (!parsed || !key || seen.has(key)) continue;
        seen.add(key);
        posts.push({ ...parsed, poster: (await this.chat.username(post.userId)).toLowerCase(), announcedAt: new Date(post.createAt).toISOString() });
      }
    }
    const kchat = (login: string) => this.config.team.get(login.toLowerCase())?.toLowerCase();
    const activities = await mapLimit(posts, STATUS_CONCURRENCY, async (post) => {
      const key = `${post.repo.toLowerCase()}#${post.number}`;
      const known = this.finished.get(key);
      if (known) return known;
      const pr = await this.github.pullRequestActivity(post.repo, post.number);
      if (pr && pr.state !== "open") this.finished.set(key, pr);
      return pr;
    });
    const facts: PrFacts[] = [];
    posts.forEach((post, i) => {
      const pr = activities[i];
      if (!pr) return;
      const firstReview = pr.reviews[0]?.at ?? null;
      // Announced as a draft: up for review once ready, if that came before the first review.
      const ready = pr.readyAt && pr.readyAt > post.announcedAt && (!firstReview || pr.readyAt <= firstReview) ? pr.readyAt : null;
      facts.push({
        author: kchat(pr.author) ?? post.poster,
        start: ready ?? post.announcedAt,
        firstReview,
        merged: pr.state === "merged" ? (pr.closed?.at ?? null) : null,
        closed: pr.state === "closed" ? (pr.closed?.at ?? null) : null,
        reviews: pr.reviews.map((r) => ({ user: kchat(r.user) ?? r.user.toLowerCase(), at: r.at })),
      });
    });
    return facts;
  }

  /**
   * Sends a kChat user a PR status (theirs by default) as a direct message. Failures are logged
   * and, when possible, reported to them; this never throws.
   */
  async sendStatus(userId: string, username: string, render: () => Promise<string> = () => this.status(username)): Promise<void> {
    let channelId: string | undefined;
    try {
      channelId = await this.chat.directChannel(userId);
      await this.chat.createPost(channelId, await render());
      log.info("pull request status sent", { user: username });
    } catch (err) {
      log.error("pull request status failed", { user: username, err });
      const m = messages(this.config.pullRequests?.channels[0]?.locale ?? "en", this.icons);
      const at = (d: Date) => new Intl.DateTimeFormat(m.dateLocale, { hour: "2-digit", minute: "2-digit", timeZone: this.config.reconcile.timezone }).format(d);
      const message = err instanceof RateLimitError ? m.prStatus.rateLimited(err.resetAt && at(err.resetAt)) : m.prStatus.failed;
      if (channelId) await this.chat.createPost(channelId, message).catch(() => undefined);
    }
  }

  /**
   * kChat usernames to ping. Reviewers: those the announcement asked, plus the GitHub reviewers
   * known to the team. Author: their kChat name from the team, or whoever announced the PR.
   */
  private mentions(t: Turn, post: PrPostRow, pr: PrActivity): string[] {
    const kchat = (login: string) => this.config.team.get(login.toLowerCase())?.toLowerCase();
    const author = kchat(pr.author) ?? post.poster;
    if (t.on === "author") return [author];
    const out = new Set(post.mentions);
    for (const login of [...pr.requestedReviewers, ...pr.reviews.map((r) => r.user)]) {
      const name = kchat(login);
      if (name) out.add(name);
    }
    out.delete(author);
    return [...out];
  }
}
