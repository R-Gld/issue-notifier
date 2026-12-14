import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrActivity } from "../src/github.ts";
import { EMOJI_ICONS, GITHUB_EMOJIS, type Icons } from "../src/icons.ts";
import { Notifier } from "../src/notifier.ts";
import { addBusinessDays, desiredReactions, parseAnnouncement, PrFollowUp, turn, verdict } from "../src/prs.ts";
import { Store } from "../src/store.ts";
import { FakeChat, FakeGitHub, REPO, testConfig } from "./helpers.ts";

const TZ = "Europe/Zurich";
const review = (user: string, state: PrActivity["reviews"][number]["state"], at: string) => ({ user, state, at });
const activity = (extra: Partial<PrActivity> = {}): PrActivity => ({
  state: "open",
  draft: false,
  author: "pr-author",
  requestedReviewers: [],
  reviews: [],
  authorActiveAt: null,
  readyAt: null,
  ...extra,
});

describe("parseAnnouncement", () => {
  it("takes the first PR link and the people asked", () => {
    expect(
      parseAnnouncement(
        "PR https://github.com/Acme/Widgets/pull/42 pour @Jane.Doe et @rob-dev. Aussi https://github.com/acme/x/pull/1, @here, mail a@b.c @jane.doe",
      ),
    ).toEqual({ repo: "acme/widgets", number: 42, mentions: ["jane.doe", "rob-dev"] });
  });

  it("ignores messages without a PR link", () => {
    expect(parseAnnouncement("see https://github.com/acme/widgets/issues/3 @jane")).toBeNull();
  });
});

describe("verdict", () => {
  it("weighs each reviewer's last approval or change request", () => {
    expect(verdict([])).toBeNull();
    expect(verdict([review("a", "commented", "1")])).toBe("commented");
    expect(verdict([review("a", "approved", "1"), review("a", "commented", "2")])).toBe("approved");
    expect(verdict([review("a", "approved", "1"), review("B", "changes_requested", "2")])).toBe("changes_requested");
    expect(verdict([review("b", "changes_requested", "1"), review("B", "approved", "2")])).toBe("approved");
    expect(verdict([review("a", "approved", "1"), review("a", "dismissed", "2")])).toBeNull();
  });
});

describe("turn", () => {
  const announced = "2026-12-01T09:00:00Z";

  it("waits on nobody for drafts and finished PRs", () => {
    expect(turn(activity({ draft: true }), announced)).toBeNull();
    expect(turn(activity({ state: "merged" }), announced)).toBeNull();
  });

  it("waits on reviewers until someone reviews", () => {
    expect(turn(activity({ authorActiveAt: "2026-12-05T00:00:00Z" }), announced)).toEqual({ wait: "review", on: "reviewers", since: announced });
  });

  it("counts from when a draft became ready", () => {
    expect(turn(activity({ readyAt: "2026-12-10T00:00:00Z" }), announced)).toMatchObject({ since: "2026-12-10T00:00:00Z" });
    expect(turn(activity({ readyAt: "2026-11-10T00:00:00Z" }), announced)).toMatchObject({ since: announced });
  });

  it("then on the author, to address comments or merge", () => {
    const reviews = [review("a", "changes_requested", "2026-12-02T00:00:00Z")];
    expect(turn(activity({ reviews, authorActiveAt: "2026-12-01T00:00:00Z" }), announced)).toEqual({
      wait: "changes",
      on: "author",
      since: "2026-12-02T00:00:00Z",
    });
    expect(turn(activity({ reviews: [review("a", "approved", "2026-12-02T00:00:00Z")] }), announced)).toMatchObject({ wait: "merge" });
  });

  it("then on reviewers again once the author acted", () => {
    const reviews = [review("a", "commented", "2026-12-02T00:00:00Z")];
    expect(turn(activity({ reviews, authorActiveAt: "2026-12-03T00:00:00Z" }), announced)).toEqual({
      wait: "rereview",
      on: "reviewers",
      since: "2026-12-03T00:00:00Z",
    });
  });
});

describe("addBusinessDays", () => {
  it("skips weekends", () => {
    // Thursday 10:00 + 2 → Monday 10:00; Saturday + 1 → Monday.
    expect(addBusinessDays("2026-12-10T09:00:00Z", 2, TZ).toISOString()).toBe("2026-12-14T09:00:00.000Z");
    expect(addBusinessDays("2026-12-12T09:00:00Z", 1, TZ).toISOString()).toBe("2026-12-14T09:00:00.000Z");
    expect(addBusinessDays("2026-12-14T09:00:00Z", 5, TZ).toISOString()).toBe("2026-12-21T09:00:00.000Z");
  });
});

describe("desiredReactions", () => {
  const github = Object.fromEntries(Object.entries(GITHUB_EMOJIS).map(([k, v]) => [k, `:${v}:`])) as unknown as Icons;

  it("shows the review verdict, then the outcome", () => {
    expect(desiredReactions(activity(), github)).toEqual([]);
    expect(desiredReactions(activity({ reviews: [review("a", "commented", "1")] }), github)).toEqual(["gh-pr-reviewed"]);
    expect(desiredReactions(activity({ reviews: [review("a", "changes_requested", "1")] }), github)).toEqual(["gh-pr-changes-requested"]);
    expect(desiredReactions(activity({ state: "merged", reviews: [review("a", "approved", "1")] }), github)).toEqual([
      "gh-pr-approved",
      "gh-git-merge",
    ]);
    expect(desiredReactions(activity({ state: "closed" }), github)).toEqual(["gh-git-pull-request-closed"]);
    expect(desiredReactions(activity({ draft: true, reviews: [review("a", "commented", "1")] }), github)).toEqual([]);
    expect(desiredReactions(activity({ draft: true, state: "closed" }), github)).toEqual(["gh-git-pull-request-closed"]);
  });

  it("uses standard emoji names without custom emojis", () => {
    expect(desiredReactions(activity({ state: "merged", reviews: [review("a", "approved", "1")] }), EMOJI_ICONS)).toEqual([
      "white_check_mark",
      "purple_circle",
    ]);
    expect(desiredReactions(activity({ state: "closed", reviews: [review("a", "commented", "1")] }), EMOJI_ICONS)).toEqual([
      "eyes",
      "red_circle",
    ]);
    expect(desiredReactions(activity({ reviews: [review("a", "changes_requested", "1")] }), EMOJI_ICONS)).toEqual(["pencil2"]);
  });
});

describe("PrFollowUp", () => {
  const CHANNEL = "acme/desktop-prs";
  const LINK = `https://github.com/${REPO}/pull/42`;
  const MONDAY = Date.parse("2026-12-14T09:00:00Z");
  let chat: FakeChat;
  let github: FakeGitHub;
  let store: Store;
  let now: Date;
  let prs: PrFollowUp;
  const config = testConfig({ pullRequests: { channels: ["desktop-prs"], remindAfterDays: 2 } });

  beforeEach(() => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    chat = new FakeChat();
    chat.users.set("u-rob", "Rob.Dev");
    github = new FakeGitHub();
    store = new Store(":memory:");
    now = new Date(MONDAY);
    prs = new PrFollowUp(config, store, chat, github, { now: () => now });
  });

  const setPr = (extra: Partial<PrActivity> = {}) => github.activity.set(`${REPO}#42`, activity({ author: "rob-dev", ...extra }));
  const days = (n: number) => new Date(MONDAY + n * 86_400_000);

  it("reminds reviewers of a PR nobody reviewed, then waits again", async () => {
    const post = chat.say(CHANNEL, "u-rob", `Review please ${LINK} @jane.doe @rob.dev`, MONDAY);
    chat.say(CHANNEL, "u-rob", "a reply", MONDAY, { rootId: post.id });
    chat.say(CHANNEL, "u-rob", "joined", MONDAY, { type: "system_join_channel" });
    chat.say(CHANNEL, "bot", `bot ${LINK}`, MONDAY);
    chat.say(CHANNEL, "u-rob", "no link here", MONDAY);
    setPr({ requestedReviewers: ["alice-dev", "stranger"] });

    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toEqual([]);

    now = days(2); // Wednesday: two business days later
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toEqual(["🆙 @jane.doe @alice.dev cette PR attend une review"]);

    now = days(3);
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toHaveLength(1);
    now = days(4);
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toHaveLength(2);
  });

  it("only refreshes reactions when told not to remind", async () => {
    const post = chat.say(CHANNEL, "u-rob", LINK, MONDAY - 10 * 86_400_000);
    setPr({ reviews: [review("alice-dev", "commented", "2026-12-01T00:00:00Z")] });
    await prs.sweep({ remind: false });
    expect(chat.reactionsOf(post.id)).toEqual(["eyes"]);
    expect(chat.replies(post.id)).toEqual([]);
  });

  it("pings the author after a review, by team name or as the announcer", async () => {
    const post = chat.say(CHANNEL, "u-rob", LINK, MONDAY);
    setPr({ author: "unknown-gh", reviews: [review("alice-dev", "approved", "2026-12-14T09:00:00Z")] });
    now = days(2);
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toEqual(["🆙 @rob.dev cette PR est approuvée, elle peut être mergée"]);
    expect(chat.reactionsOf(post.id)).toEqual(["white_check_mark"]);
  });

  it("asks reviewers again once the author acted, without pinging the author", async () => {
    const post = chat.say(CHANNEL, "u-rob", `${LINK} @alice.dev`, MONDAY);
    setPr({ reviews: [review("alice-dev", "changes_requested", "2026-12-14T10:00:00Z")], authorActiveAt: "2026-12-14T11:00:00Z" });
    now = days(3);
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toEqual(["🆙 @alice.dev de nouvelles modifications attendent une review"]);
  });

  it("posts 🆙 alone when nobody is known", async () => {
    const post = chat.say(CHANNEL, "u-rob", LINK, MONDAY);
    setPr();
    now = days(2);
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toEqual(["🆙 cette PR attend une review"]);
  });

  it("marks finished PRs and stops following them", async () => {
    const post = chat.say(CHANNEL, "u-rob", LINK, MONDAY);
    setPr({ reviews: [review("alice-dev", "approved", "2026-12-14T10:00:00Z")] });
    await prs.sweep({ remind: true });
    setPr({ state: "merged", reviews: [review("alice-dev", "approved", "2026-12-14T10:00:00Z")] });
    await prs.sweep({ remind: true });
    expect(chat.reactionsOf(post.id)).toEqual(["white_check_mark", "purple_circle"]);
    expect(store.prPost(post.id)!.done).toBe(true);
    now = days(10);
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toEqual([]);
  });

  it("stays silent while the PR is a draft, and counts from when it is ready", async () => {
    const post = chat.say(CHANNEL, "u-rob", `${LINK} @jane.doe`, MONDAY);
    setPr({ reviews: [review("alice-dev", "commented", "2026-12-14T10:00:00Z")] });
    await prs.sweep({ remind: false });
    expect(chat.reactionsOf(post.id)).toEqual(["eyes"]);
    setPr({ draft: true, reviews: [review("alice-dev", "commented", "2026-12-14T10:00:00Z")] });
    now = days(10);
    await prs.sweep({ remind: true });
    expect(chat.reactionsOf(post.id)).toEqual([]);
    expect(chat.replies(post.id)).toEqual([]);
    setPr({ readyAt: days(10).toISOString() });
    now = days(11);
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toEqual([]);
    now = days(14); // two business days after a Thursday
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toEqual(["🆙 @jane.doe cette PR attend une review"]);
  });

  it("swaps outdated reactions", async () => {
    const post = chat.say(CHANNEL, "u-rob", LINK, MONDAY);
    setPr({ reviews: [review("alice-dev", "changes_requested", "1")] });
    await prs.sweep({ remind: false });
    setPr({ reviews: [review("alice-dev", "changes_requested", "1"), review("alice-dev", "approved", "2")] });
    await prs.sweep({ remind: false });
    expect(chat.reactionsOf(post.id)).toEqual(["white_check_mark"]);
  });

  it("follows edits and deletions of announcements", async () => {
    const post = chat.say(CHANNEL, "u-rob", LINK, MONDAY);
    setPr();
    await prs.sweep({ remind: false });
    const entry = chat.channelLog.find((p) => p.id === post.id)!;
    Object.assign(entry, { message: `${LINK} @jane.doe`, updateAt: MONDAY + 1000 });
    await prs.sweep({ remind: false });
    expect(store.prPost(post.id)!.mentions).toEqual(["jane.doe"]);
    Object.assign(entry, { message: "oops, wrong channel", updateAt: MONDAY + 2000 });
    await prs.sweep({ remind: false });
    expect(store.prPost(post.id)).toBeNull();
    Object.assign(entry, { message: LINK, updateAt: MONDAY + 3000 });
    await prs.sweep({ remind: false });
    Object.assign(entry, { deleteAt: MONDAY + 4000 });
    await prs.sweep({ remind: false });
    expect(store.prPost(post.id)).toBeNull();
    // A deleted post that was never followed is just skipped.
    chat.say(CHANNEL, "u-rob", "never followed", MONDAY, { deleteAt: MONDAY + 5000 });
    await prs.sweep({ remind: false });
  });

  it("stops following PRs that GitHub no longer knows, or whose announcement is gone", async () => {
    const a = chat.say(CHANNEL, "u-rob", `https://github.com/${REPO}/pull/404`, MONDAY);
    const b = chat.say(CHANNEL, "u-rob", LINK, MONDAY);
    setPr();
    chat.deleted.add(b.id);
    setPr({ reviews: [review("alice-dev", "approved", "1")] });
    await prs.sweep({ remind: false });
    expect(store.prPost(a.id)!.done).toBe(true);
    expect(store.prPost(b.id)).toBeNull();
  });

  it("keeps going when a channel or a PR fails", async () => {
    const post = chat.say(CHANNEL, "u-rob", LINK, MONDAY);
    setPr({ reviews: [review("alice-dev", "approved", "1")] });
    chat.reactionError = new Error("403 not a member");
    await prs.sweep({ remind: false });
    expect(store.prPost(post.id)!.reactions).toEqual([]);
    chat.channelPosts = async () => {
      throw new Error("403");
    };
    await prs.sweep({ remind: false });
  });

  it("does nothing without configured channels", async () => {
    await new PrFollowUp(testConfig(), store, chat, github).sweep({ remind: true });
    expect(store.chatCursor(CHANNEL)).toBeNull();
  });

  it("refreshes a PR's announcements on its webhooks", async () => {
    const post = chat.say(CHANNEL, "u-rob", LINK, MONDAY);
    setPr();
    await prs.sweep({ remind: false });
    setPr({ reviews: [review("alice-dev", "approved", "1")] });
    const notifier = new Notifier(config, store, chat, github, { prs, historyDelayMs: 0 });
    const payload = (action: string) => ({
      action,
      repository: { full_name: REPO },
      sender: { login: "alice-dev" },
      pull_request: { number: 42, title: "t", body: null, html_url: LINK, state: "open", merged: false, user: { login: "rob-dev" }, created_at: "x" },
    });
    await notifier.handleEvent("pull_request_review", payload("submitted"));
    expect(chat.reactionsOf(post.id)).toEqual(["white_check_mark"]);
    setPr({ state: "closed" });
    await notifier.handleEvent("pull_request", payload("closed"));
    expect(chat.reactionsOf(post.id)).toEqual(["red_circle"]);
    // An announcement in a channel no longer configured is left alone.
    store.upsertPrPost({ postId: "elsewhere", channelId: "acme/old", repo: REPO, number: 7, poster: "x", mentions: [], announcedAt: "1" });
    await prs.refresh(REPO, 7);
    expect(chat.reactionsOf("elsewhere")).toEqual([]);
    await new Notifier(config, store, chat, github).handleEvent("pull_request_review", payload("submitted"));
  });
});
