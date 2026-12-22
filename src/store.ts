import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Gone, IssueRef, IssueSnapshot, LinkedPr, PrState } from "./domain.ts";

export interface ThreadRow {
  repo: string;
  issueNumber: number;
  /** Channel holding the thread; null for threads created before it was recorded. */
  channelId: string | null;
  postId: string;
  /** Issue state as of the last root render. */
  state: "open" | "closed";
  duplicateOf: number | null;
  gone: Gone | null;
  /** Last message written to the root post, to skip no-op edits. */
  rootMessage: string;
  /** Issue as of the last root render, used when the issue itself is gone. */
  snapshot: IssueSnapshot;
  /** Number of history entries already replayed into the thread. */
  historyCursor: number;
  historyDone: boolean;
}

/** A pull request announced in a chat channel, followed up by the bot. */
export interface PrPostRow {
  postId: string;
  channelId: string;
  /** `owner/name`, lowercased. */
  repo: string;
  number: number;
  /** kChat username of whoever announced it. */
  poster: string;
  /** kChat usernames mentioned in the announcement, the poster excluded. */
  mentions: string[];
  announcedAt: string;
  /** Reactions the bot put on the announcement. */
  reactions: string[];
  /** When the bot last posted 🆙, if ever. */
  remindedAt: string | null;
  /** The PR was merged or closed: nothing more to follow. */
  done: boolean;
  /**
   * Thread events (approvals, merge…) up to this time are already posted or predate the
   * follow-up; null until the first sync of an announcement recorded before they existed.
   */
  eventsAt: string | null;
}

interface PrPostRecord extends Omit<PrPostRow, "mentions" | "reactions" | "done"> {
  mentions: string;
  reactions: string;
  done: 0 | 1;
}

const PR_POST_SELECT = `SELECT post_id AS postId, channel_id AS channelId, repo, number, poster, mentions,
  announced_at AS announcedAt, reactions, reminded_at AS remindedAt, done, events_at AS eventsAt FROM pr_posts`;

const toPrPost = (r: PrPostRecord): PrPostRow => ({
  ...r,
  mentions: JSON.parse(r.mentions) as string[],
  reactions: JSON.parse(r.reactions) as string[],
  done: r.done === 1,
});

interface ThreadRecord extends Omit<ThreadRow, "snapshot" | "historyDone"> {
  snapshot: string;
  historyDone: 0 | 1;
}

const key = (repo: string) => repo.toLowerCase();
const HTTP_CACHE_KEEP_MS = 7 * 86_400_000;
const HTTP_CACHE_PRUNE_EVERY_MS = 3_600_000;

export class Store {
  private readonly db: Database.Database;

  /** `legacyRepo` owns the rows written before several repositories were supported. */
  constructor(path: string, legacyRepo?: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.migrate(legacyRepo);
    // pr_posts from 1.5.0–1.5.2 predate thread events: they start from their next sync.
    if (this.columns("pr_posts").length && !this.columns("pr_posts").includes("events_at"))
      this.db.exec(`ALTER TABLE pr_posts ADD COLUMN events_at TEXT`);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS threads (
        repo TEXT NOT NULL,
        issue_number INTEGER NOT NULL,
        channel_id TEXT,
        post_id TEXT NOT NULL,
        state TEXT NOT NULL,
        duplicate_of INTEGER,
        gone TEXT,
        root_message TEXT NOT NULL,
        snapshot TEXT NOT NULL,
        history_cursor INTEGER NOT NULL DEFAULT 0,
        history_done INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (repo, issue_number)
      );
      CREATE TABLE IF NOT EXISTS linked_prs (
        repo TEXT NOT NULL,
        issue_number INTEGER NOT NULL,
        pr_repo TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        state TEXT NOT NULL,
        PRIMARY KEY (repo, issue_number, pr_repo, pr_number)
      );
      CREATE INDEX IF NOT EXISTS linked_prs_by_pr ON linked_prs (pr_repo, pr_number);
      CREATE TABLE IF NOT EXISTS posted (
        repo TEXT NOT NULL,
        issue_number INTEGER NOT NULL,
        fingerprint TEXT NOT NULL,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS posted_by_issue ON posted (repo, issue_number, fingerprint);
      CREATE TABLE IF NOT EXISTS repo_sync (
        repo TEXT PRIMARY KEY,
        synced_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pr_posts (
        post_id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        poster TEXT NOT NULL,
        mentions TEXT NOT NULL,
        announced_at TEXT NOT NULL,
        reactions TEXT NOT NULL DEFAULT '[]',
        reminded_at TEXT,
        done INTEGER NOT NULL DEFAULT 0,
        events_at TEXT
      );
      CREATE INDEX IF NOT EXISTS pr_posts_by_pr ON pr_posts (repo, number);
      CREATE TABLE IF NOT EXISTS pr_reminders (
        post_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS pr_reminders_by_channel ON pr_reminders (channel_id, at);
      CREATE TABLE IF NOT EXISTS pr_reports (
        channel_id TEXT NOT NULL,
        month TEXT NOT NULL,
        PRIMARY KEY (channel_id, month)
      );
      CREATE TABLE IF NOT EXISTS chat_cursors (
        channel_id TEXT PRIMARY KEY,
        since INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS http_cache (
        url TEXT PRIMARY KEY,
        etag TEXT NOT NULL,
        body TEXT NOT NULL,
        used_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS alerts (
        msg TEXT PRIMARY KEY,
        details TEXT,
        count INTEGER NOT NULL,
        first_at INTEGER NOT NULL,
        last_at INTEGER NOT NULL,
        sent_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS recaps (
        user_id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        command TEXT NOT NULL,
        sent_on TEXT
      );
      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY,
        received_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  }

  private columns(table: string): string[] {
    return (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
  }

  /** Upgrades a single-repository database: rows are assigned to `legacyRepo`. */
  private migrate(legacyRepo?: string): void {
    const threads = this.columns("threads");
    if (!threads.length || threads.includes("repo")) return;
    if (!legacyRepo) throw new Error("database predates multi-repository support: a legacy repository is required");
    const repo = key(legacyRepo);
    const history = threads.includes("history_cursor") ? "history_cursor, history_done" : "0, 0";
    this.db.transaction(() => {
      this.db.exec(`ALTER TABLE threads RENAME TO threads_v1; ALTER TABLE linked_prs RENAME TO linked_prs_v1;`);
      this.db.exec(`
        CREATE TABLE threads (
          repo TEXT NOT NULL, issue_number INTEGER NOT NULL, channel_id TEXT, post_id TEXT NOT NULL, state TEXT NOT NULL,
          duplicate_of INTEGER, gone TEXT, root_message TEXT NOT NULL, snapshot TEXT NOT NULL,
          history_cursor INTEGER NOT NULL DEFAULT 0, history_done INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (repo, issue_number)
        );
        CREATE TABLE linked_prs (
          repo TEXT NOT NULL, issue_number INTEGER NOT NULL, pr_repo TEXT NOT NULL, pr_number INTEGER NOT NULL,
          title TEXT NOT NULL, url TEXT NOT NULL, state TEXT NOT NULL,
          PRIMARY KEY (repo, issue_number, pr_repo, pr_number)
        );
      `);
      this.db
        .prepare(
          `INSERT INTO threads SELECT @repo, issue_number, NULL, post_id, state, duplicate_of, gone, root_message, snapshot, ${history}
           FROM threads_v1`,
        )
        .run({ repo });
      this.db
        .prepare(`INSERT INTO linked_prs SELECT @repo, issue_number, @repo, pr_number, title, url, state FROM linked_prs_v1`)
        .run({ repo });
      this.db.exec(`DROP TABLE threads_v1; DROP TABLE linked_prs_v1;`);
    })();
  }

  getThread(ref: IssueRef): ThreadRow | null {
    const row = this.db.prepare(`${THREAD_SELECT} WHERE repo = ? AND issue_number = ?`).get(key(ref.repo), ref.number) as
      | ThreadRecord
      | undefined;
    return row ? toThreadRow(row, ref.repo) : null;
  }

  /** Moves everything recorded under `from` to `to`, after GitHub renamed the repository. */
  renameRepo(from: string, to: string): void {
    this.db.transaction(() => {
      this.db.prepare(`UPDATE threads SET repo = ? WHERE repo = ?`).run(key(to), key(from));
      this.db.prepare(`UPDATE linked_prs SET repo = ? WHERE repo = ?`).run(key(to), key(from));
      this.db.prepare(`UPDATE linked_prs SET pr_repo = ? WHERE pr_repo = ?`).run(key(to), key(from));
      this.db.prepare(`UPDATE posted SET repo = ? WHERE repo = ?`).run(key(to), key(from));
      this.db.prepare(`UPDATE repo_sync SET repo = ? WHERE repo = ?`).run(key(to), key(from));
      this.db.prepare(`UPDATE pr_posts SET repo = ? WHERE repo = ?`).run(key(to), key(from));
    })();
  }

  /** Forgets an issue's thread, its linked PRs and posted replies. */
  deleteThread(ref: IssueRef): void {
    this.db.transaction(() => {
      for (const table of ["threads", "linked_prs", "posted"])
        this.db.prepare(`DELETE FROM ${table} WHERE repo = ? AND issue_number = ?`).run(key(ref.repo), ref.number);
    })();
  }

  /** Records a reply posted in an issue's thread, so the same event is never posted twice. */
  recordPosted(ref: IssueRef, fingerprint: string, at: string): void {
    this.db.prepare(`INSERT INTO posted (repo, issue_number, fingerprint, at) VALUES (?, ?, ?, ?)`).run(key(ref.repo), ref.number, fingerprint, at);
  }

  /** Whether a reply with that fingerprint was posted for an event at most `windowMs` away from `at`. */
  wasPosted(ref: IssueRef, fingerprint: string, at: string, windowMs: number): boolean {
    const rows = this.db
      .prepare(`SELECT at FROM posted WHERE repo = ? AND issue_number = ? AND fingerprint = ?`)
      .all(key(ref.repo), ref.number, fingerprint) as Array<{ at: string }>;
    const t = Date.parse(at);
    return rows.some((r) => Math.abs(Date.parse(r.at) - t) <= windowMs);
  }

  /** Forgets posted replies older than `before`: the catch-up never looks that far back. */
  prunePosted(before: string): void {
    this.db.prepare(`DELETE FROM posted WHERE at < ?`).run(before);
  }

  /** When the last successful reconcile of `repo` started, or null before the first one. */
  repoSyncedAt(repo: string): string | null {
    const row = this.db.prepare(`SELECT synced_at AS at FROM repo_sync WHERE repo = ?`).get(key(repo)) as { at: string } | undefined;
    return row?.at ?? null;
  }

  setRepoSyncedAt(repo: string, at: string): void {
    this.db
      .prepare(`INSERT INTO repo_sync (repo, synced_at) VALUES (?, ?) ON CONFLICT (repo) DO UPDATE SET synced_at = excluded.synced_at`)
      .run(key(repo), at);
  }

  /** Every thread of `repo`, by issue number. */
  threads(repo: string): ThreadRow[] {
    const rows = this.db.prepare(`${THREAD_SELECT} WHERE repo = ? ORDER BY issue_number`).all(key(repo)) as ThreadRecord[];
    return rows.map((row) => toThreadRow(row, repo));
  }

  saveThread(t: ThreadRow): void {
    this.db
      .prepare(
        `INSERT INTO threads (repo, issue_number, channel_id, post_id, state, duplicate_of, gone, root_message, snapshot,
           history_cursor, history_done)
         VALUES (@repo, @issueNumber, @channelId, @postId, @state, @duplicateOf, @gone, @rootMessage, @snapshot,
           @historyCursor, @historyDone)
         ON CONFLICT (repo, issue_number) DO UPDATE SET channel_id = excluded.channel_id, post_id = excluded.post_id,
           state = excluded.state, duplicate_of = excluded.duplicate_of, gone = excluded.gone,
           root_message = excluded.root_message, snapshot = excluded.snapshot,
           history_cursor = excluded.history_cursor, history_done = excluded.history_done`,
      )
      .run({ ...t, repo: key(t.repo), snapshot: JSON.stringify(t.snapshot), historyDone: t.historyDone ? 1 : 0 });
  }

  setHistoryProgress(ref: IssueRef, cursor: number, done: boolean): void {
    this.db
      .prepare(`UPDATE threads SET history_cursor = ?, history_done = ? WHERE repo = ? AND issue_number = ?`)
      .run(cursor, done ? 1 : 0, key(ref.repo), ref.number);
  }

  /** Issues of `repo` whose thread still shows them as open and present. */
  openThreadNumbers(repo: string): number[] {
    return (
      this.db
        .prepare(`SELECT issue_number AS n FROM threads WHERE repo = ? AND state = 'open' AND gone IS NULL`)
        .all(key(repo)) as Array<{ n: number }>
    ).map((r) => r.n);
  }

  linkedPrs(ref: IssueRef): LinkedPr[] {
    return this.db
      .prepare(
        `SELECT pr_repo AS repo, pr_number AS number, title, url, state FROM linked_prs
         WHERE repo = ? AND issue_number = ? ORDER BY pr_repo, pr_number`,
      )
      .all(key(ref.repo), ref.number) as LinkedPr[];
  }

  /** Issues linked to a PR. Repository names come back lowercased. */
  issuesLinkedTo(pr: IssueRef): IssueRef[] {
    return this.db
      .prepare(`SELECT repo, issue_number AS number FROM linked_prs WHERE pr_repo = ? AND pr_number = ?`)
      .all(key(pr.repo), pr.number) as IssueRef[];
  }

  hasLinkedPr(ref: IssueRef, pr: IssueRef): boolean {
    return !!this.db
      .prepare(`SELECT 1 FROM linked_prs WHERE repo = ? AND issue_number = ? AND pr_repo = ? AND pr_number = ?`)
      .get(key(ref.repo), ref.number, key(pr.repo), pr.number);
  }

  /** Returns the previous state, or null if the link is new. */
  upsertLinkedPr(ref: IssueRef, pr: LinkedPr): PrState | null {
    const args = [key(ref.repo), ref.number, key(pr.repo), pr.number] as const;
    const prev = this.db
      .prepare(`SELECT state FROM linked_prs WHERE repo = ? AND issue_number = ? AND pr_repo = ? AND pr_number = ?`)
      .get(...args) as { state: PrState } | undefined;
    this.db
      .prepare(
        `INSERT INTO linked_prs (repo, issue_number, pr_repo, pr_number, title, url, state) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo, issue_number, pr_repo, pr_number) DO UPDATE SET
           title = excluded.title, url = excluded.url, state = excluded.state`,
      )
      .run(...args, pr.title, pr.url, pr.state);
    return prev?.state ?? null;
  }

  /**
   * Records an announcement, or updates it after an edit. Pointing it to another PR starts its
   * follow-up over, its thread events from `eventsAt`; the reactions already put are kept, to be
   * corrected by the next sync.
   */
  upsertPrPost(p: Omit<PrPostRow, "reactions" | "remindedAt" | "done">): void {
    const prev = this.prPost(p.postId);
    const samePr = prev && prev.repo === key(p.repo) && prev.number === p.number;
    this.db
      .prepare(
        `INSERT INTO pr_posts (post_id, channel_id, repo, number, poster, mentions, announced_at, reactions, reminded_at, done, events_at)
         VALUES (@postId, @channelId, @repo, @number, @poster, @mentions, @announcedAt, @reactions, @remindedAt, @done, @eventsAt)
         ON CONFLICT (post_id) DO UPDATE SET repo = excluded.repo, number = excluded.number, poster = excluded.poster,
           mentions = excluded.mentions, reminded_at = excluded.reminded_at, done = excluded.done, events_at = excluded.events_at`,
      )
      .run({
        ...p,
        repo: key(p.repo),
        mentions: JSON.stringify(p.mentions),
        reactions: JSON.stringify(prev?.reactions ?? []),
        remindedAt: samePr ? prev.remindedAt : null,
        done: samePr && prev.done ? 1 : 0,
        eventsAt: samePr ? prev.eventsAt : p.eventsAt,
      });
  }

  prPost(postId: string): PrPostRow | null {
    const row = this.db.prepare(`${PR_POST_SELECT} WHERE post_id = ?`).get(postId) as PrPostRecord | undefined;
    return row ? toPrPost(row) : null;
  }

  /** Announcements of a channel still followed, oldest first. */
  activePrPosts(channelId: string): PrPostRow[] {
    return (
      this.db.prepare(`${PR_POST_SELECT} WHERE channel_id = ? AND done = 0 ORDER BY announced_at`).all(channelId) as PrPostRecord[]
    ).map(toPrPost);
  }

  /** The oldest announcement known in a channel: what the follow-up knows starts there. */
  firstAnnouncedAt(channelId: string): string | null {
    return (this.db.prepare(`SELECT MIN(announced_at) AS at FROM pr_posts WHERE channel_id = ?`).get(channelId) as { at: string | null }).at;
  }

  /** Whether a pull request was ever announced, in any channel, followed or not. */
  prAnnounced(repo: string, number: number): boolean {
    return !!this.db.prepare(`SELECT 1 FROM pr_posts WHERE repo = ? AND number = ? LIMIT 1`).get(key(repo), number);
  }

  /** Records a 🆙 posted under an announcement. */
  addPrReminder(postId: string, channelId: string, at: string): void {
    this.db.prepare(`INSERT INTO pr_reminders (post_id, channel_id, at) VALUES (?, ?, ?)`).run(postId, channelId, at);
  }

  /** 🆙 posted in a channel in [from, to). */
  prReminderCount(channelId: string, from: string, to: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM pr_reminders WHERE channel_id = ? AND at >= ? AND at < ?`).get(channelId, from, to) as { n: number }).n;
  }

  /** Records a channel's monthly report (month as YYYY-MM); false if it was already posted. */
  markPrReport(channelId: string, month: string): boolean {
    return this.db.prepare(`INSERT OR IGNORE INTO pr_reports (channel_id, month) VALUES (?, ?)`).run(channelId, month).changes > 0;
  }

  /** Forgets a monthly report that could not be posted, for the next try. */
  unmarkPrReport(channelId: string, month: string): void {
    this.db.prepare(`DELETE FROM pr_reports WHERE channel_id = ? AND month = ?`).run(channelId, month);
  }

  /** Announcements of a pull request still followed, in any channel. */
  prPostsOf(repo: string, number: number): PrPostRow[] {
    return (
      this.db.prepare(`${PR_POST_SELECT} WHERE repo = ? AND number = ? AND done = 0`).all(key(repo), number) as PrPostRecord[]
    ).map(toPrPost);
  }

  updatePrPost(postId: string, changes: Partial<Pick<PrPostRow, "reactions" | "remindedAt" | "done" | "eventsAt">>): void {
    const prev = this.prPost(postId);
    if (!prev) return;
    const next = { ...prev, ...changes };
    this.db
      .prepare(`UPDATE pr_posts SET reactions = ?, reminded_at = ?, done = ?, events_at = ? WHERE post_id = ?`)
      .run(JSON.stringify(next.reactions), next.remindedAt, next.done ? 1 : 0, next.eventsAt, postId);
  }

  deletePrPost(postId: string): void {
    this.db.prepare(`DELETE FROM pr_posts WHERE post_id = ?`).run(postId);
  }

  /** Where the last scan of a channel stopped (epoch ms), or null before the first one. */
  chatCursor(channelId: string): number | null {
    const row = this.db.prepare(`SELECT since FROM chat_cursors WHERE channel_id = ?`).get(channelId) as { since: number } | undefined;
    return row?.since ?? null;
  }

  setChatCursor(channelId: string, since: number): void {
    this.db
      .prepare(`INSERT INTO chat_cursors (channel_id, since) VALUES (?, ?) ON CONFLICT (channel_id) DO UPDATE SET since = excluded.since`)
      .run(channelId, since);
  }

  /** Records a webhook delivery id; false if it was already seen. */
  markDelivery(id: string): boolean {
    const res = this.db.prepare(`INSERT OR IGNORE INTO deliveries (id) VALUES (?)`).run(id);
    this.db.prepare(`DELETE FROM deliveries WHERE received_at < datetime('now', '-30 days')`).run();
    return res.changes > 0;
  }

  /** Lets a delivery be processed again, e.g. when GitHub redelivers an event that failed. */
  forgetDelivery(id: string): void {
    this.db.prepare(`DELETE FROM deliveries WHERE id = ?`).run(id);
  }

  /** A kept GitHub response, marked as used. */
  httpCached(url: string): { etag: string; body: string } | null {
    const row = this.db.prepare(`SELECT etag, body FROM http_cache WHERE url = ?`).get(url) as { etag: string; body: string } | undefined;
    if (!row) return null;
    this.db.prepare(`UPDATE http_cache SET used_at = ? WHERE url = ?`).run(Date.now(), url);
    return row;
  }

  /** Keeps a GitHub response; those unused for a week are dropped, at most once an hour. */
  setHttpCached(url: string, etag: string, body: string): void {
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO http_cache (url, etag, body, used_at) VALUES (?, ?, ?, ?) ON CONFLICT (url) DO UPDATE SET etag = excluded.etag, body = excluded.body, used_at = excluded.used_at`)
      .run(url, etag, body, now);
    if (now - this.httpCachePruned < HTTP_CACHE_PRUNE_EVERY_MS) return;
    this.httpCachePruned = now;
    this.db.prepare(`DELETE FROM http_cache WHERE used_at < ?`).run(now - HTTP_CACHE_KEEP_MS);
  }
  private httpCachePruned = 0;

  /**
   * Counts one more occurrence of a problem to alert about. The occurrences since the last alert
   * sent are counted from the first of them.
   */
  recordAlert(msg: string, details: string | null, at: number): void {
    this.db
      .prepare(
        `INSERT INTO alerts (msg, details, count, first_at, last_at) VALUES (@msg, @details, 1, @at, @at)
         ON CONFLICT (msg) DO UPDATE SET details = excluded.details, count = count + 1, last_at = excluded.last_at,
           first_at = CASE WHEN count = 0 THEN excluded.first_at ELSE first_at END`,
      )
      .run({ msg, details, at });
  }

  /** Problems with occurrences not alerted yet, oldest first. */
  pendingAlerts(): AlertRow[] {
    return this.db
      .prepare(`SELECT msg, details, count, first_at AS firstAt, last_at AS lastAt, sent_at AS sentAt FROM alerts WHERE count > 0 ORDER BY first_at`)
      .all() as AlertRow[];
  }

  /** An alert was sent: its occurrences are told; problems quiet for `forgetMs` are forgotten. */
  alertSent(msg: string, count: number, at: number, forgetMs: number): void {
    // Occurrences during the sending wait for the next alert, counted from the last of them.
    this.db
      .prepare(`UPDATE alerts SET count = count - @count, sent_at = @at, first_at = CASE WHEN count > @count THEN last_at ELSE first_at END WHERE msg = @msg`)
      .run({ count, at, msg });
    this.db.prepare(`DELETE FROM alerts WHERE count = 0 AND sent_at < ?`).run(at - forgetMs);
  }

  /** A value the bot keeps for itself, or null. */
  /** Subscribes a kChat user to the morning recap; `command` is the one they typed, to tell how to stop. */
  subscribeRecap(userId: string, username: string, command: string): void {
    this.db
      .prepare(`INSERT INTO recaps (user_id, username, command) VALUES (?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET username = excluded.username, command = excluded.command`)
      .run(userId, username, command);
  }

  /** Whether they were subscribed. */
  unsubscribeRecap(userId: string): boolean {
    return this.db.prepare(`DELETE FROM recaps WHERE user_id = ?`).run(userId).changes > 0;
  }

  recapSubscribed(userId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM recaps WHERE user_id = ?`).get(userId);
  }

  recapSubscribers(): RecapRow[] {
    return (
      this.db.prepare(`SELECT user_id, username, command, sent_on FROM recaps ORDER BY username`).all() as Array<{ user_id: string; username: string; command: string; sent_on: string | null }>
    ).map((r) => ({ userId: r.user_id, username: r.username, command: r.command, sentOn: r.sent_on }));
  }

  /** The recap of `day` (a local date) was handled: sent, or nothing to send. */
  recapSent(userId: string, day: string, username: string): void {
    this.db.prepare(`UPDATE recaps SET sent_on = ?, username = ? WHERE user_id = ?`).run(day, username, userId);
  }

  meta(key: string): string | null {
    return (this.db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as { value: string } | undefined)?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(key, value);
  }

  close(): void {
    this.db.close();
  }
}

export interface RecapRow {
  userId: string;
  /** As of the last recap or subscription. */
  username: string;
  command: string;
  /** Local date of the last recap handled; null before the first. */
  sentOn: string | null;
}

export interface AlertRow {
  msg: string;
  details: string | null;
  /** Occurrences not alerted yet. */
  count: number;
  firstAt: number;
  lastAt: number;
  /** When the last alert about it was sent; null if never. */
  sentAt: number | null;
}

const THREAD_SELECT = `SELECT repo, issue_number AS issueNumber, channel_id AS channelId, post_id AS postId, state,
  duplicate_of AS duplicateOf, gone, root_message AS rootMessage, snapshot, history_cursor AS historyCursor,
  history_done AS historyDone FROM threads`;

function toThreadRow(row: ThreadRecord, repo: string): ThreadRow {
  return { ...row, repo, snapshot: JSON.parse(row.snapshot) as IssueSnapshot, historyDone: row.historyDone === 1 };
}
