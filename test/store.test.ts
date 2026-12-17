import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Store } from "../src/store.ts";
import { OTHER_REPO, REPO } from "./helpers.ts";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

function legacyDb(withHistory = true): string {
  const dir = mkdtempSync(join(tmpdir(), "issue-notifier-"));
  dirs.push(dir);
  const path = join(dir, "db.sqlite");
  const db = new Database(path);
  db.exec(`
    CREATE TABLE threads (issue_number INTEGER PRIMARY KEY, post_id TEXT NOT NULL, state TEXT NOT NULL, duplicate_of INTEGER,
      gone TEXT, root_message TEXT NOT NULL, snapshot TEXT NOT NULL);
    CREATE TABLE linked_prs (issue_number INTEGER NOT NULL, pr_number INTEGER NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL,
      state TEXT NOT NULL, PRIMARY KEY (issue_number, pr_number));
    INSERT INTO threads VALUES (12, 'post-12', 'open', NULL, NULL, 'root', '{"number":12}');
    INSERT INTO linked_prs VALUES (12, 40, 'fix', 'u', 'merged');
  `);
  if (withHistory)
    db.exec(`ALTER TABLE threads ADD COLUMN history_cursor INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE threads ADD COLUMN history_done INTEGER NOT NULL DEFAULT 0;
             UPDATE threads SET history_cursor = 3, history_done = 1;`);
  db.close();
  return path;
}

describe("store", () => {
  it("assigns single-repository data to the legacy repository", () => {
    const store = new Store(legacyDb(), REPO);
    expect(store.getThread({ repo: REPO, number: 12 })).toMatchObject({
      repo: REPO,
      channelId: null,
      postId: "post-12",
      historyCursor: 3,
      historyDone: true,
    });
    expect(store.linkedPrs({ repo: REPO, number: 12 })).toEqual([
      { repo: REPO, number: 40, title: "fix", url: "u", state: "merged" },
    ]);
    expect(store.getThread({ repo: OTHER_REPO, number: 12 })).toBeNull();
    store.close();
  });

  it("refuses to guess the owner of legacy data", () => {
    expect(() => new Store(legacyDb())).toThrow(/legacy repository/);
  });

  it("keeps issues and PRs of different repositories apart", () => {
    const store = new Store(":memory:");
    const pr = { repo: OTHER_REPO, number: 40, title: "fix", url: "u", state: "open" as const };
    expect(store.upsertLinkedPr({ repo: REPO, number: 12 }, pr)).toBeNull();
    expect(store.upsertLinkedPr({ repo: REPO, number: 12 }, { ...pr, state: "merged" })).toBe("open");
    expect(store.linkedPrs({ repo: OTHER_REPO, number: 12 })).toEqual([]);
    expect(store.issuesLinkedTo({ repo: "ACME/gadgets", number: 40 })).toEqual([{ repo: REPO, number: 12 }]);
    expect(store.issuesLinkedTo({ repo: REPO, number: 40 })).toEqual([]);
  });

  it("migrates databases that predate history replay too, and only once", () => {
    const path = legacyDb(false);
    new Store(path, REPO).close();
    const store = new Store(path, OTHER_REPO);
    expect(store.getThread({ repo: REPO, number: 12 })).toMatchObject({ historyCursor: 0, historyDone: false });
    expect(store.getThread({ repo: OTHER_REPO, number: 12 })).toBeNull();
    store.close();
  });

  it("keeps data across restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "issue-notifier-"));
    dirs.push(dir);
    const path = join(dir, "nested", "db.sqlite");
    const a = new Store(path);
    const snapshot = { number: 1, title: "t", url: "u", state: "open" as const, stateReason: null, type: null, labels: [], assignees: [], author: "a", milestone: null, updatedAt: null };
    a.saveThread({ repo: REPO, issueNumber: 1, channelId: "c", postId: "p", state: "open", duplicateOf: null, gone: null, rootMessage: "r", snapshot, historyCursor: 0, historyDone: false });
    a.close();
    const b = new Store(path);
    expect(b.getThread({ repo: REPO.toUpperCase(), number: 1 })).toMatchObject({ postId: "p", channelId: "c", snapshot });
    b.close();
  });

  it("tracks thread state, history progress and open threads per repository", () => {
    const store = new Store(":memory:");
    const snapshot = { number: 1, title: "t", url: "u", state: "open" as const, stateReason: null, type: null, labels: [], assignees: [], author: "a", milestone: null, updatedAt: null };
    const row = { repo: REPO, issueNumber: 1, channelId: "c", postId: "p", state: "open" as const, duplicateOf: null, gone: null, rootMessage: "r", snapshot, historyCursor: 0, historyDone: false };
    store.saveThread(row);
    store.saveThread({ ...row, issueNumber: 2, state: "closed" });
    store.saveThread({ ...row, issueNumber: 3, gone: "deleted" });
    store.saveThread({ ...row, repo: OTHER_REPO, issueNumber: 4 });
    expect(store.openThreadNumbers(REPO)).toEqual([1]);
    expect(store.openThreadNumbers(OTHER_REPO)).toEqual([4]);
    store.setHistoryProgress({ repo: REPO, number: 1 }, 5, true);
    expect(store.getThread({ repo: REPO, number: 1 })).toMatchObject({ historyCursor: 5, historyDone: true });
    store.saveThread({ ...row, postId: "p2" });
    expect(store.getThread({ repo: REPO, number: 1 })!.postId).toBe("p2");
  });

  it("keeps GitHub responses by URL, and drops those unused for a week, at most once an hour", () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-01T10:00:00Z") });
    try {
      const store = new Store(":memory:");
      expect(store.httpCached("u1")).toBeNull();
      store.setHttpCached("u1", '"a"', "{}");
      store.setHttpCached("u2", '"b"', "[]");
      store.setHttpCached("u2", '"c"', "[1]");
      expect(store.httpCached("u2")).toEqual({ etag: '"c"', body: "[1]" });

      vi.setSystemTime(Date.parse("2026-12-07T10:00:00Z"));
      expect(store.httpCached("u2")).not.toBeNull(); // used: kept a week more
      vi.setSystemTime(Date.parse("2026-12-08T10:00:01Z"));
      store.setHttpCached("u3", '"d"', "{}");
      expect(store.httpCached("u1")).toBeNull();
      expect(store.httpCached("u2")).not.toBeNull();

      // Pruned at most once an hour: what turns a week old meanwhile waits for the next.
      vi.setSystemTime(Date.parse("2026-12-15T10:30:00Z"));
      store.setHttpCached("x", '"x"', "{}"); // prunes
      vi.setSystemTime(Date.parse("2026-12-15T10:31:00Z"));
      store.setHttpCached("y", '"y"', "{}");
      vi.setSystemTime(Date.parse("2026-12-22T10:00:00Z"));
      store.setHttpCached("a", '"a"', "{}"); // prunes, before Dec 15 10:00
      vi.setSystemTime(Date.parse("2026-12-22T10:45:00Z"));
      store.setHttpCached("b", '"b"', "{}"); // within the hour: no pruning
      expect(store.httpCached("x")).not.toBeNull();
      vi.setSystemTime(Date.parse("2026-12-22T11:00:01Z"));
      store.setHttpCached("c", '"c"', "{}"); // prunes, before Dec 15 11:00:01
      expect(store.httpCached("y")).toBeNull();
      expect(store.httpCached("x")).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("deduplicates deliveries and can forget one", () => {
    const store = new Store(":memory:");
    expect(store.markDelivery("a")).toBe(true);
    expect(store.markDelivery("a")).toBe(false);
    store.forgetDelivery("a");
    expect(store.markDelivery("a")).toBe(true);
  });

  it("keeps an announcement's follow-up across edits, and starts over when it points to another PR", () => {
    const store = new Store(":memory:");
    const base = { postId: "p1", channelId: "c1", repo: "Acme/Widgets", number: 1, poster: "rob", mentions: ["jane"], announcedAt: "2026-12-01", eventsAt: "2026-12-01" };
    store.upsertPrPost(base);
    store.updatePrPost("p1", { reactions: ["eyes"], remindedAt: "2026-12-05", done: true });
    store.upsertPrPost({ ...base, mentions: [] });
    expect(store.prPost("p1")).toMatchObject({ repo: "acme/widgets", mentions: [], reactions: ["eyes"], remindedAt: "2026-12-05", done: true });
    store.upsertPrPost({ ...base, number: 2 });
    expect(store.prPost("p1")).toMatchObject({ number: 2, reactions: ["eyes"], remindedAt: null, done: false });
    store.renameRepo("acme/widgets", "acme/gizmos");
    expect(store.prPostsOf("Acme/Gizmos", 2).map((p) => p.postId)).toEqual(["p1"]);
    store.updatePrPost("missing", { done: true });
    expect(store.prPost("missing")).toBeNull();
  });

  it("tells which repositories a channel announces, since when, and whether a PR ever was", () => {
    const store = new Store(":memory:");
    expect(store.firstAnnouncedAt("c1")).toBeNull();
    const post = (postId: string, channelId: string, repo: string, number: number, announcedAt: string) =>
      store.upsertPrPost({ postId, channelId, repo, number, poster: "rob", mentions: [], announcedAt, eventsAt: announcedAt });
    post("p1", "c1", "Acme/Widgets", 1, "2026-11-20T00:00:00Z");
    post("p2", "c1", "acme/gadgets", 2, "2026-11-14T00:00:00Z");
    post("p3", "c1", "acme/widgets", 3, "2026-12-01T00:00:00Z");
    post("p4", "c2", "acme/other", 4, "2026-10-01T00:00:00Z");
    store.updatePrPost("p1", { done: true });
    expect(store.prRepos("c1")).toEqual(["acme/gadgets", "acme/widgets"]);
    expect(store.firstAnnouncedAt("c1")).toBe("2026-11-14T00:00:00Z");
    expect(store.prAnnounced("ACME/Widgets", 1)).toBe(true);
    expect(store.prAnnounced("acme/widgets", 2)).toBe(false);
  });

  it("keeps the 🆙 posted and the monthly reports, for statistics", () => {
    const store = new Store(":memory:");
    store.addPrReminder("p1", "c1", "2026-11-01T00:00:00Z");
    store.addPrReminder("p1", "c1", "2026-11-30T23:59:59Z");
    store.addPrReminder("p2", "c1", "2026-12-01T00:00:00Z");
    store.addPrReminder("p3", "c2", "2026-11-15T00:00:00Z");
    expect(store.prReminderCount("c1", "2026-11-01T00:00:00Z", "2026-12-01T00:00:00Z")).toBe(2);
    expect(store.prReminderCount("c2", "2026-11-01T00:00:00Z", "2026-12-01T00:00:00Z")).toBe(1);

    expect(store.markPrReport("c1", "2026-11")).toBe(true);
    expect(store.markPrReport("c1", "2026-11")).toBe(false);
    expect(store.markPrReport("c2", "2026-11")).toBe(true);
    store.unmarkPrReport("c1", "2026-11");
    expect(store.markPrReport("c1", "2026-11")).toBe(true);
  });

  it("adds thread events to announcements recorded by 1.5.x", () => {
    const dir = mkdtempSync(join(tmpdir(), "store-"));
    try {
      const path = join(dir, "db.sqlite");
      const old = new Database(path);
      old.exec(`CREATE TABLE pr_posts (post_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, repo TEXT NOT NULL, number INTEGER NOT NULL,
        poster TEXT NOT NULL, mentions TEXT NOT NULL, announced_at TEXT NOT NULL, reactions TEXT NOT NULL DEFAULT '[]',
        reminded_at TEXT, done INTEGER NOT NULL DEFAULT 0)`);
      old.exec(`INSERT INTO pr_posts (post_id, channel_id, repo, number, poster, mentions, announced_at) VALUES ('p1', 'c1', 'a/b', 1, 'rob', '[]', '2026-12-01')`);
      old.close();
      const store = new Store(path);
      expect(store.prPost("p1")).toMatchObject({ number: 1, eventsAt: null });
      store.updatePrPost("p1", { eventsAt: "2026-12-14" });
      expect(store.prPost("p1")!.eventsAt).toBe("2026-12-14");
      store.close();
      new Store(path).close(); // already migrated: nothing to do
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
