import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrActivity } from "../src/github.ts";
import type { ChatPost } from "../src/kchat.ts";
import { EMOJI_ICONS, GITHUB_EMOJIS, type Icons } from "../src/icons.ts";
import { RateLimitError } from "../src/http.ts";
import { Notifier } from "../src/notifier.ts";
import { HttpError } from "../src/http.ts";
import { addBusinessDays, businessDaysBetween, desiredReactions, mapLimit, parseAnnouncement, PrFollowUp, prLinks, turn, verdict } from "../src/prs.ts";
import { Store } from "../src/store.ts";
import { FakeChat, FakeGitHub, REPO, testConfig } from "./helpers.ts";

const TZ = "Europe/Zurich";
const review = (user: string, state: PrActivity["reviews"][number]["state"], at: string) => ({ user, state, at });
const activity = (extra: Partial<PrActivity> = {}): PrActivity => ({
  title: "A change",
  url: "https://github.com/acme/widgets/pull/42",
  state: "open",
  draft: false,
  author: "pr-author",
  requestedReviewers: [],
  reviews: [],
  rerequests: [],
  authorActiveAt: null,
  readyAt: null,
  autoMerge: null,
  closed: null,
  conflict: false,
  ciFailed: false,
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

  it("reads PR links in any form people paste them", () => {
    for (const message of [
      "https://github.com/Infomaniak/desktop-kDrive/pull/2870/files",
      "https://github.com/Infomaniak/desktop-kDrive/pull/2870#discussion_r123",
      "[ma PR](https://github.com/Infomaniak/desktop-kDrive/pull/2870)",
      "<https://github.com/Infomaniak/desktop-kDrive/pull/2870>",
      "**Review:** https://github.com/infomaniak/DESKTOP-KDRIVE/pull/2870/commits/abc",
    ])
      expect(parseAnnouncement(message), message).toMatchObject({ repo: "infomaniak/desktop-kdrive", number: 2870 });
    expect(parseAnnouncement("https://github.com/a/b.c-d_e/pull/1")).toMatchObject({ repo: "a/b.c-d_e", number: 1 });
  });

  it("cleans mentions of punctuation, duplicates and broadcasts", () => {
    const parsed = parseAnnouncement(
      "https://github.com/a/b/pull/1 (@jane.doe), @Rob.Dev: @rob.dev. @jane.doe! @all @channel @here @ x@y.z @-nope",
    );
    expect(parsed!.mentions).toEqual(["jane.doe", "rob.dev"]);
  });

  it("lists every PR linked, once each, in order", () => {
    expect(prLinks("[a](https://github.com/Acme/W/pull/2) https://github.com/acme/w/pull/1 https://github.com/acme/w/pull/2/files https://github.com/acme/x/pull/2")).toEqual([
      { repo: "acme/w", number: 2 },
      { repo: "acme/w", number: 1 },
      { repo: "acme/x", number: 2 },
    ]);
    expect(prLinks("nothing")).toEqual([]);
  });

  it("ignores messages without a PR link", () => {
    expect(parseAnnouncement("see https://github.com/acme/widgets/issues/3 @jane")).toBeNull();
    expect(parseAnnouncement("https://github.com/acme/widgets/pulls")).toBeNull();
    expect(parseAnnouncement("https://gitlab.com/acme/widgets/pull/3")).toBeNull();
    expect(parseAnnouncement("")).toBeNull();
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
    expect(verdict([review("a", "changes_requested", "1"), review("a", "commented", "2")])).toBe("changes_requested");
    expect(verdict([review("a", "dismissed", "1"), review("a", "approved", "2")])).toBe("approved");
    expect(verdict([review("a", "approved", "1"), review("b", "commented", "2"), review("c", "approved", "3")])).toBe("approved");
    // A dismissed change request no longer blocks the others' approvals.
    expect(verdict([review("a", "changes_requested", "1"), review("b", "approved", "2"), review("a", "dismissed", "3")])).toBe("approved");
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

  it("keeps waiting on the author when their activity is not newer than the review", () => {
    const at = "2026-12-02T00:00:00Z";
    expect(turn(activity({ reviews: [review("a", "commented", at)], authorActiveAt: at }), announced)).toMatchObject({ on: "author", wait: "changes" });
  });

  it("asks the author to address comments when reviewers only commented, or one requested changes after an approval", () => {
    expect(turn(activity({ reviews: [review("a", "commented", "2026-12-02T00:00:00Z")] }), announced)).toMatchObject({ wait: "changes" });
    const reviews = [review("a", "approved", "2026-12-02T00:00:00Z"), review("b", "changes_requested", "2026-12-03T00:00:00Z")];
    expect(turn(activity({ reviews }), announced)).toEqual({ wait: "changes", on: "author", since: "2026-12-03T00:00:00Z" });
  });

  it("waits on nobody once closed, draft or not", () => {
    expect(turn(activity({ state: "closed", draft: true }), announced)).toBeNull();
    expect(turn(activity({ state: "closed" }), announced)).toBeNull();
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
    expect(addBusinessDays("2026-12-14T09:00:00Z", 10, TZ).toISOString()).toBe("2026-12-28T09:00:00.000Z");
  });

  it("decides what a weekend is in the configured timezone", () => {
    // Friday 23:30 UTC is already Saturday in Zurich: Saturday and Sunday are skipped, the day
    // landing on Monday 00:30 counts. In UTC it would only count on Monday 23:30.
    expect(addBusinessDays("2026-12-11T23:30:00Z", 1, TZ).toISOString()).toBe("2026-12-13T23:30:00.000Z");
    expect(addBusinessDays("2026-12-11T23:30:00Z", 1, "UTC").toISOString()).toBe("2026-12-14T23:30:00.000Z");
  });
});

describe("businessDaysBetween", () => {
  it("counts business days by date, whatever the time", () => {
    const from = "2026-12-11T11:25:00Z"; // Friday, 12:25 in Zurich
    expect(businessDaysBetween(from, new Date("2026-12-11T22:59:59Z"), TZ)).toBe(0);
    expect(businessDaysBetween(from, new Date("2026-12-12T12:00:00Z"), TZ)).toBe(0); // Saturday
    expect(businessDaysBetween(from, new Date("2026-12-13T22:59:59Z"), TZ)).toBe(0); // Sunday, 23:59
    expect(businessDaysBetween(from, new Date("2026-12-13T23:00:00Z"), TZ)).toBe(1); // Monday, 0:00
    // Tuesday morning: Monday and Tuesday, before the time it started.
    expect(businessDaysBetween(from, new Date("2026-12-15T08:00:00Z"), TZ)).toBe(2);
    expect(businessDaysBetween(from, new Date("2026-12-18T10:00:00Z"), TZ)).toBe(5);
    expect(businessDaysBetween(from, new Date("2030-01-01T00:00:00Z"), TZ)).toBe(365);
    expect(businessDaysBetween(from, new Date("2026-12-10T12:00:00Z"), TZ)).toBe(0); // before
  });

  it("goes by the local date, across a time change", () => {
    // Friday 23:30 UTC is Saturday 0:30 in Zurich: Monday is the first business day after it.
    expect(businessDaysBetween("2026-12-11T23:30:00Z", new Date("2026-12-14T06:00:00Z"), TZ)).toBe(1);
    // From before to after the switch to summer time (29 March 2026).
    expect(businessDaysBetween("2026-03-27T22:30:00Z", new Date("2026-03-30T22:30:00Z"), TZ)).toBe(2);
  });
});

describe("desiredReactions", () => {
  const github = Object.fromEntries(Object.entries(GITHUB_EMOJIS).map(([k, v]) => [k, `:${v}:`])) as unknown as Icons;

  it("shows the review verdict, then the outcome", () => {
    expect(desiredReactions(activity(), github)).toEqual([]);
    expect(desiredReactions(activity({ reviews: [review("a", "commented", "1")] }), github)).toEqual(["reviewed"]);
    expect(desiredReactions(activity({ reviews: [review("a", "changes_requested", "1")] }), github)).toEqual(["gh-pr-changes-requested"]);
    expect(desiredReactions(activity({ state: "merged", reviews: [review("a", "approved", "1")] }), github)).toEqual([
      "gh-pr-approved",
      "gh-git-merge",
    ]);
    expect(desiredReactions(activity({ state: "closed" }), github)).toEqual(["gh-git-pull-request-closed"]);
    expect(desiredReactions(activity({ draft: true, reviews: [review("a", "commented", "1")] }), github)).toEqual([]);
    expect(desiredReactions(activity({ draft: true, state: "closed" }), github)).toEqual(["gh-git-pull-request-closed"]);
  });

  it("adds a conflict, then a failed CI, after the verdict; none on drafts", () => {
    const failing = { conflict: true, ciFailed: true };
    expect(desiredReactions(activity({ ...failing, reviews: [review("a", "approved", "1")] }), github)).toEqual(["gh-pr-approved", "gh-conflict", "gh-ci-failed"]);
    expect(desiredReactions(activity({ ciFailed: true }), EMOJI_ICONS)).toEqual(["x"]);
    expect(desiredReactions(activity({ conflict: true }), EMOJI_ICONS)).toEqual(["warning"]);
    expect(desiredReactions(activity({ ...failing, draft: true }), github)).toEqual([]);
    // Unknown yet: kept if shown, not added otherwise.
    expect(desiredReactions(activity({ conflict: null }), github, ["gh-conflict"])).toEqual(["gh-conflict"]);
    expect(desiredReactions(activity({ conflict: null }), github, ["gh-pr-approved"])).toEqual([]);
    expect(desiredReactions(activity({ conflict: false }), github, ["gh-conflict"])).toEqual([]);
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
    const ignored = [
      chat.say(CHANNEL, "u-rob", `a reply ${LINK}`, MONDAY, { rootId: post.id }),
      chat.say(CHANNEL, "u-rob", `joined ${LINK}`, MONDAY, { type: "system_join_channel" }),
      chat.say(CHANNEL, "bot", `bot ${LINK}`, MONDAY),
      chat.say(CHANNEL, "u-rob", "no link here", MONDAY),
    ];
    setPr({ requestedReviewers: ["alice-dev", "stranger"] });

    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toEqual([]);
    expect(store.activePrPosts(CHANNEL).map((p) => p.postId)).toEqual([post.id]);
    for (const p of ignored) expect(store.prPost(p.id)).toBeNull();

    now = days(2); // Wednesday: two business days later
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toEqual(["🆙 @jane.doe @alice.dev cette PR attend une review"]);

    now = days(3);
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toHaveLength(1);
    now = days(4);
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toHaveLength(2);
    // Each counted for the monthly report.
    expect(store.prReminderCount(CHANNEL, days(0).toISOString(), days(5).toISOString())).toBe(2);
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

  it("tells the author what is left when an approved PR is not mergeable", async () => {
    const post = chat.say(CHANNEL, "u-rob", LINK, MONDAY);
    setPr({ reviews: [review("alice-dev", "approved", "2026-12-14T09:00:00Z")], conflict: true });
    now = days(2);
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toEqual(["🆙 @rob.dev cette PR est approuvée, il reste ses conflits ou sa CI à corriger"]);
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
    // Only the approval, given after the announcement: no reminder.
    expect(chat.replies(post.id)).toEqual(["✅ Approuvée par **alice-dev**"]);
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
    store.upsertPrPost({ postId: "elsewhere", channelId: "acme/old", repo: REPO, number: 7, poster: "x", mentions: [], announcedAt: "1", eventsAt: "1" });
    await prs.refresh(REPO, 7);
    expect(chat.reactionsOf("elsewhere")).toEqual([]);
    await new Notifier(config, store, chat, github).handleEvent("pull_request_review", payload("submitted"));
  });

  it("shows a conflict and a failed CI while they last, refreshed when a CI run completes", async () => {
    const post = chat.say(CHANNEL, "u-rob", LINK, MONDAY);
    setPr({ conflict: true, ciFailed: true });
    await prs.sweep({ remind: false });
    expect(chat.reactionsOf(post.id)).toEqual(["warning", "x"]);
    // GitHub still working out the conflict after a push: the reaction stays until it knows.
    setPr({ conflict: null, ciFailed: true });
    await prs.sweep({ remind: false });
    expect(chat.reactionsOf(post.id)).toEqual(["warning", "x"]);
    const notifier = new Notifier(config, store, chat, github, { prs, historyDelayMs: 0 });
    const suite = (action: string, numbers: number[]) => ({
      action,
      repository: { full_name: REPO },
      check_suite: { pull_requests: numbers.map((number) => ({ number })) },
    });
    setPr({ conflict: false, ciFailed: false });
    await notifier.handleEvent("check_suite", suite("requested", [42]));
    expect(chat.reactionsOf(post.id)).toEqual(["warning", "x"]);
    await notifier.handleEvent("check_suite", { action: "completed", repository: { full_name: REPO }, check_suite: {} });
    expect(chat.reactionsOf(post.id)).toEqual(["warning", "x"]);
    await notifier.handleEvent("check_suite", suite("completed", [7, 42]));
    expect(chat.reactionsOf(post.id)).toEqual([]);
    // A job failing shows right away; other jobs done wait for their suite.
    const run = (action: string, conclusion: string | null, numbers = [42]) => ({
      action,
      repository: { full_name: REPO },
      check_run: { conclusion, pull_requests: numbers.map((number) => ({ number })) },
    });
    setPr({ ciFailed: true });
    for (const ignored of [run("created", null), run("rerequested", "failure"), run("completed", "success"), run("completed", "cancelled"), run("completed", null)]) {
      await notifier.handleEvent("check_run", ignored);
      expect(chat.reactionsOf(post.id)).toEqual([]);
    }
    await notifier.handleEvent("check_run", { action: "completed", repository: { full_name: REPO }, check_run: { conclusion: "failure" } });
    expect(chat.reactionsOf(post.id)).toEqual([]);
    await notifier.handleEvent("check_run", run("completed", "timed_out"));
    expect(chat.reactionsOf(post.id)).toEqual(["x"]);
    setPr({});
    await notifier.handleEvent("check_suite", suite("completed", [42]));
    setPr({ ciFailed: true });
    await notifier.handleEvent("check_run", run("completed", "failure"));
    expect(chat.reactionsOf(post.id)).toEqual(["x"]);
    // Unknown while nothing was shown: nothing shown.
    setPr({ conflict: null });
    await prs.sweep({ remind: false });
    expect(chat.reactionsOf(post.id)).toEqual([]);
  });
});

describe("PrFollowUp, edge cases", () => {
  const CHANNEL = "acme/desktop-prs";
  const PR = (n: number) => `https://github.com/${REPO}/pull/${n}`;
  const FRIDAY = Date.parse("2026-12-11T09:00:00Z");
  const MONDAY = Date.parse("2026-12-14T09:00:00Z");
  const DAY = 86_400_000;
  let chat: FakeChat;
  let github: FakeGitHub;
  let store: Store;
  let now: Date;

  const setup = (pullRequests: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    new PrFollowUp(
      testConfig({ pullRequests: { channels: ["desktop-prs"], remindAfterDays: 2, ...pullRequests }, ...extra }),
      store,
      chat,
      github,
      { now: () => now },
    );
  const setPr = (n: number, extra: Partial<PrActivity> = {}) => github.activity.set(`${REPO}#${n}`, activity({ author: "rob-dev", ...extra }));
  const at = (t: number) => new Date(t).toISOString();

  beforeEach(() => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    chat = new FakeChat();
    chat.users.set("u-rob", "rob.dev");
    chat.users.set("u-jane", "Jane.Doe");
    github = new FakeGitHub();
    store = new Store(":memory:");
    now = new Date(MONDAY);
  });

  it("only reads announcements within the lookback on its first scan", async () => {
    const old = chat.say(CHANNEL, "u-rob", PR(1), MONDAY - 31 * DAY);
    const recent = chat.say(CHANNEL, "u-rob", PR(2), MONDAY - 29 * DAY);
    await setup().sweep({ remind: false });
    expect(store.prPost(old.id)).toBeNull();
    expect(store.prPost(recent.id)).not.toBeNull();
  });

  it("rereads the last post (kChat's since is inclusive) without reminding twice", async () => {
    const prs = setup();
    const post = chat.say(CHANNEL, "u-rob", `${PR(1)} @jane.doe`, MONDAY);
    setPr(1);
    now = new Date(MONDAY + 2 * DAY);
    await prs.sweep({ remind: true });
    await prs.sweep({ remind: true });
    now = new Date(MONDAY + 3 * DAY);
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toHaveLength(1);
    expect(store.prPost(post.id)!.remindedAt).toBe(at(MONDAY + 2 * DAY));
  });

  it("reminds exactly when due, never a moment before", async () => {
    const prs = setup();
    const post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
    setPr(1);
    now = new Date(MONDAY + 2 * DAY - 1);
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toEqual([]);
    now = new Date(MONDAY + 2 * DAY);
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toHaveLength(1);
  });

  it("does not count the weekend", async () => {
    const prs = setup();
    const post = chat.say(CHANNEL, "u-rob", PR(1), FRIDAY);
    setPr(1);
    now = new Date(MONDAY); // one business day later
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toEqual([]);
    now = new Date(MONDAY + DAY);
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toHaveLength(1);
  });

  it("restarts the clock when the turn changes after a reminder", async () => {
    const prs = setup();
    const post = chat.say(CHANNEL, "u-jane", `${PR(1)} @rob.dev`, MONDAY);
    setPr(1, { author: "unknown" });
    now = new Date(MONDAY + 2 * DAY);
    await prs.sweep({ remind: true }); // Wednesday: reviewers pinged
    setPr(1, { author: "unknown", reviews: [review("rob-dev", "changes_requested", at(MONDAY + 3 * DAY))] });
    now = new Date(MONDAY + 4 * DAY);
    await prs.sweep({ remind: true }); // Friday: the author has had one day only
    expect(chat.replies(post.id)).toHaveLength(1);
    now = new Date(MONDAY + 7 * DAY); // next Monday: two business days after Thursday's review
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toEqual([
      "🆙 @rob.dev cette PR attend une review",
      "🆙 @jane.doe des commentaires de review attendent d'être traités",
    ]);
  });

  it("never pings the author as a reviewer, and pings their own name rather than the announcer's", async () => {
    const prs = setup();
    // Jane announces Rob's PR and tags him so he follows the thread.
    const post = chat.say(CHANNEL, "u-jane", `${PR(1)} @rob.dev @alice.dev`, MONDAY);
    setPr(1);
    now = new Date(MONDAY + 2 * DAY);
    await prs.sweep({ remind: true });
    setPr(1, { reviews: [review("alice-dev", "commented", at(MONDAY + 2 * DAY + 1000))] });
    now = new Date(MONDAY + 4 * DAY + 2000);
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toEqual([
      "🆙 @alice.dev cette PR attend une review",
      "🆙 @rob.dev des commentaires de review attendent d'être traités",
    ]);
  });

  it("pings each person once, whatever the case or the source", async () => {
    const prs = setup();
    const post = chat.say(CHANNEL, "u-jane", `${PR(1)} @Alice.Dev @alice.dev`, MONDAY);
    setPr(1, { requestedReviewers: ["Alice-Dev", "alice-dev"] });
    now = new Date(MONDAY + 2 * DAY);
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toEqual(["🆙 @alice.dev cette PR attend une review"]);
  });

  it("asks again those who reviewed, once the author pushed", async () => {
    const prs = setup();
    const post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
    setPr(1, { reviews: [review("alice-dev", "changes_requested", at(MONDAY))], authorActiveAt: at(MONDAY + 1000) });
    now = new Date(MONDAY + 2 * DAY + 1000);
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toEqual(["🆙 @alice.dev de nouvelles modifications attendent une review"]);
  });

  it("writes reminders in the channel's language", async () => {
    const prs = setup({ channels: [{ channel: "desktop-prs", locale: "en" }] });
    const post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
    setPr(1, { reviews: [review("alice-dev", "approved", at(MONDAY))] });
    now = new Date(MONDAY + 2 * DAY);
    await prs.sweep({ remind: true });
    expect(chat.replies(post.id)).toEqual(["🆙 @rob.dev this PR is approved and ready to merge"]);
  });

  it("follows every announcement of a PR, in every channel", async () => {
    const prs = setup({ channels: ["desktop-prs", "other-prs"] });
    const a = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
    const b = chat.say(CHANNEL, "u-rob", `rappel ${PR(1)}`, MONDAY + 1000);
    const c = chat.say("acme/other-prs", "u-rob", PR(1), MONDAY);
    setPr(1, { reviews: [review("alice-dev", "approved", "1")] });
    await prs.sweep({ remind: false });
    for (const post of [a, b, c]) expect(chat.reactionsOf(post.id)).toEqual(["white_check_mark"]);
    setPr(1, { state: "merged", reviews: [review("alice-dev", "approved", "1")] });
    await prs.refresh(REPO, 1);
    for (const post of [a, b, c]) expect(chat.reactionsOf(post.id)).toEqual(["white_check_mark", "purple_circle"]);
  });

  it("shows a PR closed after a change request as such", async () => {
    const prs = setup();
    const post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
    setPr(1, { state: "closed", reviews: [review("alice-dev", "changes_requested", "1")] });
    await prs.sweep({ remind: true });
    expect(chat.reactionsOf(post.id)).toEqual(["pencil2", "red_circle"]);
    expect(store.prPost(post.id)!.done).toBe(true);
  });

  it("remembers reactions put before a failure, and removes them later", async () => {
    const prs = setup();
    const post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
    setPr(1, { state: "merged", reviews: [review("alice-dev", "approved", "1")] });
    const add = chat.addReaction.bind(chat);
    chat.addReaction = async (postId, emoji) => {
      if (emoji === "purple_circle") throw new Error("kChat unavailable");
      return add(postId, emoji);
    };
    await prs.sweep({ remind: false });
    expect(store.prPost(post.id)).toMatchObject({ reactions: ["white_check_mark"], done: false });
    chat.addReaction = add;
    setPr(1, { state: "closed" });
    await prs.sweep({ remind: false });
    expect(chat.reactionsOf(post.id)).toEqual(["red_circle"]);
    expect(store.prPost(post.id)).toMatchObject({ reactions: ["red_circle"], done: true });
  });

  it("stops following an announcement deleted just before its reminder", async () => {
    const prs = setup();
    const post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
    setPr(1);
    await prs.sweep({ remind: false });
    chat.deleted.add(post.id);
    now = new Date(MONDAY + 2 * DAY);
    await prs.sweep({ remind: true });
    expect(store.prPost(post.id)).toBeNull();
  });

  it("keeps following other PRs when GitHub fails on one", async () => {
    const prs = setup();
    const a = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
    const b = chat.say(CHANNEL, "u-rob", PR(2), MONDAY + 1000);
    setPr(2, { reviews: [review("alice-dev", "approved", "1")] });
    const get = github.pullRequestActivity.bind(github);
    github.pullRequestActivity = async (repo, n) => {
      if (n === 1) throw new Error("rate limited");
      return get(repo, n);
    };
    await prs.sweep({ remind: false });
    expect(store.prPost(a.id)!.done).toBe(false);
    expect(chat.reactionsOf(b.id)).toEqual(["white_check_mark"]);
  });

  it("keeps going with other channels when one cannot be read", async () => {
    const prs = setup({ channels: ["secret-prs", "desktop-prs"] });
    const post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
    setPr(1, { reviews: [review("alice-dev", "approved", "1")] });
    const resolve = chat.resolveChannel.bind(chat);
    chat.resolveChannel = async (team, channel) => {
      if (channel === "secret-prs") throw new Error("403 not a member");
      return resolve(team, channel);
    };
    await prs.sweep({ remind: false });
    expect(chat.reactionsOf(post.id)).toEqual(["white_check_mark"]);
    // A webhook refresh skips the unreadable channel too, without failing.
    setPr(1, { state: "merged", reviews: [review("alice-dev", "approved", "1")] });
    await prs.refresh(REPO, 1);
    expect(chat.reactionsOf(post.id)).toEqual(["white_check_mark", "purple_circle"]);
  });

  it("resumes each scan where the previous one stopped", async () => {
    const prs = setup();
    await prs.sweep({ remind: false });
    expect(store.chatCursor(CHANNEL)).toBe(MONDAY - 30 * DAY);
    chat.say(CHANNEL, "u-rob", PR(1), MONDAY - 5000, { updateAt: MONDAY - 1000 });
    chat.say(CHANNEL, "u-rob", "deleted", MONDAY - 4000, { updateAt: MONDAY - 3000, deleteAt: MONDAY - 500 });
    const seen: number[] = [];
    const read = chat.channelPosts.bind(chat);
    chat.channelPosts = async (id, since) => {
      seen.push(since);
      return read(id, since);
    };
    await prs.sweep({ remind: false });
    await prs.sweep({ remind: false });
    expect(seen).toEqual([MONDAY - 30 * DAY, MONDAY - 500]);
  });

  it("reads an announcement again when the scan failed on it", async () => {
    const prs = setup();
    const post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
    const username = chat.username.bind(chat);
    chat.username = async () => {
      throw new Error("kChat unavailable");
    };
    await prs.sweep({ remind: false });
    expect(store.prPost(post.id)).toBeNull();
    expect(store.chatCursor(CHANNEL)).toBeNull();
    chat.username = username;
    await prs.sweep({ remind: false });
    expect(store.prPost(post.id)).not.toBeNull();
  });

  it("starts over when an announcement is edited to point to another PR", async () => {
    const prs = setup();
    const post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
    setPr(1);
    setPr(2);
    now = new Date(MONDAY + 2 * DAY);
    await prs.sweep({ remind: true });
    Object.assign(chat.channelLog.find((p) => p.id === post.id)!, { message: PR(2), updateAt: now.getTime() });
    await prs.sweep({ remind: true });
    expect(store.prPost(post.id)).toMatchObject({ number: 2 });
    expect(chat.replies(post.id)).toHaveLength(2);
  });

  it("reacts on a webhook about a PR announced since the last run", async () => {
    const prs = setup();
    await prs.sweep({ remind: false });
    const post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY + 1000);
    setPr(1, { reviews: [review("alice-dev", "approved", at(MONDAY + 2000))] });
    await prs.refresh(REPO, 1);
    expect(chat.reactionsOf(post.id)).toEqual(["white_check_mark"]);
  });

  it("never posts reminders on a webhook, even when one is due", async () => {
    const prs = setup();
    const post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
    setPr(1);
    await prs.sweep({ remind: false });
    now = new Date(MONDAY + 10 * DAY);
    await prs.refresh(REPO, 1);
    await prs.refresh(REPO, 999);
    expect(chat.replies(post.id)).toEqual([]);
  });

  describe("custom emojis gone since startup", () => {
    const octicons = Object.fromEntries(Object.entries(GITHUB_EMOJIS).map(([k, v]) => [k, `:${v}:`])) as unknown as Icons;
    const image = () => new Uint8Array([1, 2, 3]);
    let post: ReturnType<FakeChat["say"]>;
    let reactions: Array<[string, string]>;
    let attempts: number;

    beforeEach(() => {
      post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
      setPr(1, { reviews: [review("alice-dev", "commented", "1")] });
      reactions = [];
      attempts = 0;
      // Like kChat: reacting with an unknown custom emoji fails.
      chat.addReaction = async (postId, emoji) => {
        attempts++;
        if (!chat.emojis.has(emoji)) throw new Error(`400 unknown emoji ${emoji}`);
        reactions.push([postId, emoji]);
      };
    });

    const prs = () => new PrFollowUp(testConfig({ pullRequests: { channels: ["desktop-prs"] } }), store, chat, github, { icons: octicons, now: () => now, image });

    it("creates the emoji again, then reacts", async () => {
      await prs().sweep({ remind: false });
      expect(chat.emojis.has("reviewed")).toBe(true);
      expect(reactions).toEqual([[post.id, "reviewed"]]);
      expect(attempts).toBe(2);
      expect(store.prPost(post.id)!.reactions).toEqual(["reviewed"]);
    });

    it("gives up for this run when the emoji cannot be created", async () => {
      chat.denyEmojis = true;
      await prs().sweep({ remind: false });
      expect(reactions).toEqual([]);
      expect(attempts).toBe(1);
      expect(store.prPost(post.id)!.reactions).toEqual([]);
    });

    it("does not create anything when the emoji exists: the failure is elsewhere", async () => {
      chat.emojis.add("reviewed");
      const create = vi.spyOn(chat, "createEmoji");
      chat.addReaction = async () => {
        attempts++;
        throw new Error("403 not a member");
      };
      await prs().sweep({ remind: false });
      expect(create).not.toHaveBeenCalled();
      expect(attempts).toBe(1);
      // Nor when kChat cannot tell whether it exists.
      chat.emojiExists = async () => {
        throw new Error("kChat unavailable");
      };
      await prs().sweep({ remind: false });
      expect(create).not.toHaveBeenCalled();
      expect(attempts).toBe(2);
    });

    it("never tries to create a standard emoji", async () => {
      const exists = vi.spyOn(chat, "emojiExists");
      await new PrFollowUp(testConfig({ pullRequests: { channels: ["desktop-prs"] } }), store, chat, github0(), { now: () => now }).sweep({ remind: false });
      expect(exists).not.toHaveBeenCalled();
      expect(attempts).toBe(1);
    });

    const github0 = () => {
      const gh = new FakeGitHub();
      gh.activity.set(`${REPO}#1`, activity({ reviews: [review("alice-dev", "commented", "1")] }));
      return gh;
    };
  });

  describe("thread events", () => {
    const approved = (user: string, t: number) => review(user, "approved", at(t));
    let prs: PrFollowUp;

    beforeEach(async () => {
      prs = setup();
      await prs.sweep({ remind: false }); // first scan done: what follows is news
    });

    it("posts each approval once, then the merge, without mentioning anyone", async () => {
      const post = chat.say(CHANNEL, "u-rob", `${PR(1)} @alice.dev`, MONDAY);
      setPr(1, { reviews: [approved("alice-dev", MONDAY + 1000)] });
      await prs.sweep({ remind: false });
      await prs.refresh(REPO, 1); // the webhook of the same review
      await prs.sweep({ remind: false });
      setPr(1, {
        state: "merged",
        reviews: [approved("alice-dev", MONDAY + 1000), review("ClementKunz", "commented", at(MONDAY + 2000)), approved("ClementKunz", MONDAY + 3000)],
        closed: { by: "rob-dev", at: at(MONDAY + 4000) },
      });
      await prs.refresh(REPO, 1);
      await prs.sweep({ remind: false });
      expect(chat.replies(post.id)).toEqual(["✅ Approuvée par **alice-dev**", "✅ Approuvée par **ClementKunz**", "🟣 Mergée par **rob-dev**"]);
    });

    it("mentions a reviewer asked for their review again, once, in the thread", async () => {
      prs = setup({}, { team: { "rob-dev": "rob.dev", "alice-dev": "Alice.Dev" } });
      const post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
      const changes = review("alice-dev", "changes_requested", at(MONDAY + 1000));
      setPr(1, { reviews: [changes] });
      await prs.sweep({ remind: false });
      // Asked again of alice (in the team) and of bob (not in it: named, not mentioned).
      const rerequests = [
        { reviewer: "alice-dev", by: "rob-dev", at: at(MONDAY + 2000) },
        { reviewer: "bob", by: "rob-dev", at: at(MONDAY + 3000) },
      ];
      setPr(1, { reviews: [changes, review("bob", "commented", at(MONDAY + 1500))], rerequests });
      await prs.refresh(REPO, 1); // the webhook
      await prs.sweep({ remind: false });
      setPr(1, { reviews: [changes, review("bob", "commented", at(MONDAY + 1500)), approved("alice-dev", MONDAY + 4000)], rerequests });
      await prs.sweep({ remind: false });
      expect(chat.replies(post.id)).toEqual([
        "🔁 @alice.dev, **rob-dev** te redemande une review",
        "🔁 **bob**, **rob-dev** te redemande une review",
        "✅ Approuvée par **alice-dev**",
      ]);
    });

    it("reports a PR closed without merge, and nothing for comments or change requests", async () => {
      const post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
      setPr(1, {
        state: "closed",
        reviews: [review("alice-dev", "changes_requested", at(MONDAY + 1000)), review("bob", "commented", at(MONDAY + 2000))],
        closed: { by: "rob-dev", at: at(MONDAY + 3000) },
      });
      await prs.sweep({ remind: false });
      expect(chat.replies(post.id)).toEqual(["🔴 Fermée sans merge par **rob-dev**"]);
    });

    it("posts auto-merge being turned on, once, between the approval and the merge", async () => {
      const post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
      setPr(1, { reviews: [approved("alice-dev", MONDAY + 1000)], autoMerge: { by: "rob-dev", at: at(MONDAY + 2000) } });
      await prs.refresh(REPO, 1); // the webhook: the announcement is read then
      await prs.refresh(REPO, 1);
      setPr(1, { state: "merged", reviews: [approved("alice-dev", MONDAY + 1000)], autoMerge: { by: "rob-dev", at: at(MONDAY + 2000) }, closed: { by: "rob-dev", at: at(MONDAY + 3000) } });
      await prs.sweep({ remind: false });
      expect(chat.replies(post.id)).toEqual(["✅ Approuvée par **alice-dev**", "⏩ Auto-merge activé par **rob-dev**", "🟣 Mergée par **rob-dev**"]);
    });

    it("posts events in the order they happened", async () => {
      const post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
      setPr(1, { state: "closed", reviews: [approved("alice-dev", MONDAY + 3000)], closed: { by: "rob-dev", at: at(MONDAY + 2000) } });
      await prs.sweep({ remind: false });
      expect(chat.replies(post.id)).toEqual(["🔴 Fermée sans merge par **rob-dev**", "✅ Approuvée par **alice-dev**"]);
    });

    it("skips what happened before the announcement", async () => {
      const post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
      setPr(1, { reviews: [approved("alice-dev", MONDAY - 1000), approved("bob", MONDAY)] });
      await prs.sweep({ remind: false });
      expect(chat.replies(post.id)).toEqual([]);
    });

    it("posts nothing of the past for announcements found by the first scan", async () => {
      const fresh = new Store(":memory:");
      const post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY - 5 * DAY);
      setPr(1, { state: "merged", reviews: [approved("alice-dev", MONDAY - 4 * DAY)], closed: { by: "rob-dev", at: at(MONDAY - DAY) } });
      await new PrFollowUp(testConfig({ pullRequests: { channels: ["desktop-prs"] } }), fresh, chat, github, { now: () => now }).sweep({ remind: false });
      expect(chat.replies(post.id)).toEqual([]);
      expect(chat.reactionsOf(post.id)).toEqual(["white_check_mark", "purple_circle"]);
    });

    it("starts from their next sync for announcements recorded before thread events existed", async () => {
      const post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
      setPr(1, { reviews: [approved("alice-dev", MONDAY + 1000)] });
      await prs.sweep({ remind: false });
      store.updatePrPost(post.id, { eventsAt: null });
      chat.posts = chat.posts.filter((p) => p.rootId !== post.id);
      now = new Date(MONDAY + 2000);
      setPr(1, { reviews: [approved("alice-dev", MONDAY + 1000)] });
      await prs.sweep({ remind: false });
      expect(chat.replies(post.id)).toEqual([]);
      expect(store.prPost(post.id)!.eventsAt).toBe(at(MONDAY + 2000));
      setPr(1, { reviews: [approved("alice-dev", MONDAY + 1000), approved("bob", MONDAY + 3000)] });
      await prs.sweep({ remind: false });
      expect(chat.replies(post.id)).toEqual(["✅ Approuvée par **bob**"]);
    });

    it("starts over from now when the announcement is edited to point to another PR", async () => {
      const post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
      setPr(1);
      setPr(2, { reviews: [approved("alice-dev", MONDAY + 1000)] });
      await prs.sweep({ remind: false });
      now = new Date(MONDAY + 5000);
      Object.assign(chat.channelLog.find((p) => p.id === post.id)!, { message: PR(2), updateAt: MONDAY + 5000 });
      await prs.sweep({ remind: false });
      expect(chat.replies(post.id)).toEqual([]);
      // A plain edit of the same PR keeps its progress.
      Object.assign(chat.channelLog.find((p) => p.id === post.id)!, { message: `${PR(2)} !`, updateAt: MONDAY + 6000 });
      setPr(2, { reviews: [approved("alice-dev", MONDAY + 1000), approved("bob", MONDAY + 7000)] });
      await prs.sweep({ remind: false });
      expect(chat.replies(post.id)).toEqual(["✅ Approuvée par **bob**"]);
    });

    it("never posts an event twice after a failure midway", async () => {
      const post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
      setPr(1, { reviews: [approved("alice-dev", MONDAY + 1000), approved("bob", MONDAY + 2000)] });
      const create = chat.createPost.bind(chat);
      let calls = 0;
      chat.createPost = async (...args) => {
        if (calls++ === 1) throw new Error("kChat unavailable");
        return create(...args);
      };
      await prs.sweep({ remind: false });
      chat.createPost = create;
      await prs.sweep({ remind: false });
      expect(chat.replies(post.id)).toEqual(["✅ Approuvée par **alice-dev**", "✅ Approuvée par **bob**"]);
    });

    it("writes in the channel's language, with the GitHub icons", async () => {
      const octicons = Object.fromEntries(Object.entries(GITHUB_EMOJIS).map(([k, v]) => [k, `:${v}:`])) as unknown as Icons;
      const en = new PrFollowUp(testConfig({ pullRequests: { channels: [{ channel: "desktop-prs", locale: "en" }] } }), store, chat, github, {
        icons: octicons,
        now: () => now,
      });
      const post = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
      chat.emojis = new Set(Object.values(GITHUB_EMOJIS));
      setPr(1, { state: "closed", reviews: [approved("alice-dev", MONDAY + 1000)], closed: { by: "rob-dev", at: at(MONDAY + 2000) } });
      await en.sweep({ remind: false });
      expect(chat.replies(post.id)).toEqual([":gh-pr-approved: Approved by **alice-dev**", ":gh-git-pull-request-closed: Closed without merge by **rob-dev**"]);
      setPr(1, { state: "merged", closed: { by: "rob-dev", at: at(MONDAY + 3000) } });
      store.updatePrPost(post.id, { done: false });
      await en.sweep({ remind: false });
      expect(chat.replies(post.id).at(-1)).toBe(":gh-git-merge: Merged by **rob-dev**");
    });
  });

  describe("status command", () => {
    let prs: PrFollowUp;
    /** The status without its layout and decorations (icons, thread links), tested on their own below. */
    const plainStatus = async (p: PrFollowUp, user: string) =>
      (await p.status(user))
        .replace(/ · 💬 \[(le|the) thread\]\([^)]*\)/g, "")
        .replace(/ · 👥( @[\w.-]+)+/g, "")
        .replace(/\n {2}- /g, " · ")
        .replace(/^- 🟢 /gm, "- ");
    const announce = (n: number, who: string, at: number, mentions = "") => chat.say(CHANNEL, who, `${PR(n)} ${mentions}`, at);
    const setAs = (n: number, extra: Partial<PrActivity>) =>
      github.activity.set(`${REPO}#${n}`, activity({ title: `PR ${n}`, url: `https://github.com/Acme/Widgets/pull/${n}`, ...extra }));

    beforeEach(() => {
      prs = setup();
      now = new Date(MONDAY + 3 * DAY); // Thursday
    });

    it("says so cleanly when there is nothing", async () => {
      expect(await plainStatus(prs, "jane.doe")).toBe("#### 🔍 Tes pull requests\nRien à reviewer, et aucune PR ouverte à ton nom. 🎉");
    });

    it("lists the PRs waiting for my review, then mine, the longest waiting first", async () => {
      announce(1, "u-rob", MONDAY, "@jane.doe"); // Rob's, asks Jane
      announce(2, "u-rob", MONDAY + DAY, "@jane.doe"); // Rob's, reviewed by Jane: Rob's turn
      announce(3, "u-jane", MONDAY - DAY, "@rob.dev"); // Jane's, approved
      announce(4, "u-jane", MONDAY, "@rob.dev"); // Jane's, draft
      announce(5, "u-rob", MONDAY, "@alice.dev"); // Rob's, asks Alice only
      announce(6, "u-jane", MONDAY + 2 * DAY, "@rob.dev"); // Jane's, changes requested
      announce(7, "u-rob", MONDAY + 2 * DAY); // Rob's, Jane asked on GitHub... not in team
      announce(8, "u-rob", MONDAY - 2 * DAY, "@jane.doe"); // Rob's, merged
      setAs(1, { author: "rob-dev" });
      setAs(2, { author: "rob-dev", reviews: [review("jane-gh", "commented", at(MONDAY + DAY + 1000))] });
      setAs(3, { author: "jane-gh", reviews: [review("rob-dev", "approved", at(MONDAY + 2 * DAY))] });
      setAs(4, { author: "jane-gh", draft: true });
      setAs(5, { author: "rob-dev" });
      setAs(6, { author: "jane-gh", reviews: [review("rob-dev", "changes_requested", at(MONDAY + 3 * DAY))] });
      setAs(7, { author: "rob-dev", requestedReviewers: ["jane-gh"] });
      setAs(8, { author: "rob-dev", state: "merged" });
      await prs.sweep({ remind: false });
      expect(await plainStatus(prs, "Jane.Doe")).toBe(
        [
          "#### 🔍 Tes pull requests",
          "**À reviewer** (1)\n- [Widgets#1](https://github.com/Acme/Widgets/pull/1) PR 1 · 👀 en attente de review depuis 3 jours ouvrés",
          [
            "**Les tiennes** (3)",
            "- [Widgets#4](https://github.com/Acme/Widgets/pull/4) PR 4 · 📝 draft",
            "- [Widgets#3](https://github.com/Acme/Widgets/pull/3) PR 3 · ✅ approuvée, prête à être mergée depuis 1 jour ouvré",
            "- [Widgets#6](https://github.com/Acme/Widgets/pull/6) PR 6 · ✏️ commentaires de review à traiter depuis aujourd'hui",
          ].join("\n"),
        ].join("\n\n"),
      );
    });

    it("shows conflicts and failed CI next to where a PR stands, and approved ones as not ready", async () => {
      announce(1, "u-jane", MONDAY, "@rob.dev");
      announce(2, "u-jane", MONDAY, "@rob.dev");
      announce(3, "u-jane", MONDAY, "@rob.dev");
      const approved = [review("rob-dev", "approved", at(MONDAY + DAY))];
      setAs(1, { author: "jane-gh", reviews: approved, conflict: true, ciFailed: true });
      setAs(2, { author: "jane-gh", reviews: approved, ciFailed: true });
      setAs(3, { author: "jane-gh", conflict: true });
      await prs.sweep({ remind: false });
      const status = await plainStatus(prs, "jane.doe");
      expect(status).toContain("PR 1 · ✅ approuvée, à corriger avant le merge depuis 2 jours ouvrés · ⚠️ en conflit · ❌ CI en échec");
      expect(status).toContain("PR 2 · ✅ approuvée, à corriger avant le merge depuis 2 jours ouvrés · ❌ CI en échec");
      expect(status).toContain("PR 3 · 👀 en attente de review depuis 3 jours ouvrés · ⚠️ en conflit");
    });

    it("finds reviewers through the team, and my PRs through the team before the announcer", async () => {
      const team = { team: { "rob-dev": "rob.dev", "alice-dev": "alice.dev", "jane-gh": "jane.doe" } };
      prs = setup({}, team);
      announce(1, "u-rob", MONDAY); // no mention: Jane is asked on GitHub
      announce(2, "u-rob", MONDAY); // announced by Rob, written by Jane
      setAs(1, { author: "rob-dev", requestedReviewers: ["Jane-GH"] });
      setAs(2, { author: "jane-gh", reviews: [review("alice-dev", "commented", at(MONDAY)), review("rob-dev", "approved", at(MONDAY))], authorActiveAt: at(MONDAY + DAY) });
      await prs.sweep({ remind: false });
      const status = await plainStatus(prs, "jane.doe");
      expect(status).toContain("**À reviewer** (1)\n- [Widgets#1]");
      expect(status).toContain("**Les tiennes** (1)\n- [Widgets#2](https://github.com/Acme/Widgets/pull/2) PR 2 · 🔁 nouvelles modifications en attente de review depuis 2 jours ouvrés");
      // Rob, who announced it, sees it as one he reviews again, not as his.
      expect(await plainStatus(prs, "rob.dev")).toBe(
        "#### 🔍 Tes pull requests\n\n**À reviewer** (1)\n- [Widgets#2](https://github.com/Acme/Widgets/pull/2) PR 2 · 🔁 nouvelles modifications en attente de review depuis 2 jours ouvrés\n\n**Les tiennes** (1)\n- [Widgets#1](https://github.com/Acme/Widgets/pull/1) PR 1 · 👀 en attente de review depuis 3 jours ouvrés",
      );
    });

    it("leaves out PRs merged since the last sync, and drafts I am asked to review", async () => {
      announce(1, "u-rob", MONDAY, "@jane.doe");
      announce(2, "u-rob", MONDAY, "@jane.doe");
      setAs(1, { author: "rob-dev" });
      setAs(2, { author: "rob-dev", draft: true });
      await prs.sweep({ remind: false });
      setAs(1, { author: "rob-dev", state: "merged" });
      expect(await plainStatus(prs, "jane.doe")).toBe("#### 🔍 Tes pull requests\nRien à reviewer, et aucune PR ouverte à ton nom. 🎉");
      // Rob's own list keeps his draft only.
      expect(await plainStatus(prs, "rob.dev")).toContain("**Les tiennes** (1)\n- [Widgets#2](https://github.com/Acme/Widgets/pull/2) PR 2 · 📝 draft");
    });

    it("shows an empty section when only the other one has PRs", async () => {
      announce(1, "u-rob", MONDAY, "@jane.doe");
      setAs(1, { author: "rob-dev" });
      await prs.sweep({ remind: false });
      expect(await plainStatus(prs, "rob.dev")).toContain("**À reviewer** (0)\n_Aucune PR n'attend ta review._\n\n**Les tiennes** (1)");
      expect(await plainStatus(prs, "jane.doe")).toContain("**Les tiennes** (0)\n_Tu n'as aucune PR ouverte._");
    });

    it("lists a PR announced twice once, and skips those GitHub no longer knows", async () => {
      announce(1, "u-rob", MONDAY, "@jane.doe");
      announce(1, "u-rob", MONDAY + 1000, "@jane.doe rappel");
      announce(2, "u-rob", MONDAY, "@jane.doe");
      setAs(1, { author: "rob-dev" });
      await prs.sweep({ remind: false });
      setAs(2, { author: "rob-dev" });
      github.activity.delete(`${REPO}#2`);
      store.updatePrPost(store.activePrPosts(CHANNEL).find((p) => p.number === 2)?.postId ?? "", { done: false });
      expect(await plainStatus(prs, "jane.doe")).toContain("**À reviewer** (1)\n- [Widgets#1]");
    });

    it("writes in the language of the first PR channel, and links unusual URLs as they are", async () => {
      prs = setup({ channels: [{ channel: "desktop-prs", locale: "en" }] });
      announce(1, "u-rob", MONDAY, "@jane.doe");
      setAs(1, { author: "rob-dev", url: "https://example.com/x" });
      await prs.sweep({ remind: false });
      expect(await plainStatus(prs, "jane.doe")).toBe(
        "#### 🔍 Your pull requests\n\n**To review** (1)\n- [https://example.com/x](https://example.com/x) PR 1 · 👀 waiting for a review for 3 business days\n\n**Yours** (0)\n_You have no open pull request._",
      );
      expect(prs.statusCommand("u-jane", "jane.doe", "", "/pr")).toBe("📬 Your pull request status is in your direct messages.");
      expect(new PrFollowUp(testConfig(), store, chat, github).statusCommand("u-jane", "jane.doe", "?", "/pr")).toBe(
        "Usage: `/pr` for your pull requests, `/pr @someone` for theirs, `/pr team` for the whole team's, `/pr stats` for your stats, `/pr recap on` or `off` for your morning recap.",
      );
      expect(await plainStatus(new PrFollowUp(testConfig(), store, chat, github), "x")).toContain("Nothing to review");
    });

    it("neutralises mentions and links in PR titles", async () => {
      announce(1, "u-rob", MONDAY, "@jane.doe");
      setAs(1, { author: "rob-dev", title: "Ping @channel see https://evil.example" });
      await prs.sweep({ remind: false });
      const status = await plainStatus(prs, "jane.doe");
      expect(status).toContain("Ping @\u2060channel see `https://evil.example`");
    });

    it("links each PR on GitHub and its announcement's thread in kChat, with the configured emojis", async () => {
      const post = announce(1, "u-rob", MONDAY, "@jane.doe");
      announce(1, "u-rob", MONDAY + 1000, "@jane.doe rappel");
      setAs(1, { author: "rob-dev" });
      await prs.sweep({ remind: false });
      const line = (pr: string, thread: string) =>
        `- ${pr} [Widgets#1](https://github.com/Acme/Widgets/pull/1) PR 1\n  - 👀 en attente de review depuis 3 jours ouvrés · 👥 @jane.doe · ${thread} [le thread](https://chat.example.com/acme/pl/${post.id})`;
      expect(await prs.status("jane.doe")).toContain(`**À reviewer** (1)\n${line("🟢", "💬")}\n`);
      const custom = setup({ statusIcons: { pr: ":github_better:", thread: ":kchat-logo:" } });
      expect(await custom.status("jane.doe")).toContain(`**À reviewer** (1)\n${line(":github_better:", ":kchat-logo:")}\n`);
      const octicons = Object.fromEntries(Object.entries(GITHUB_EMOJIS).map(([k, v]) => [k, `:${v}:`])) as unknown as Icons;
      const github_ = new PrFollowUp(testConfig({ pullRequests: { channels: ["desktop-prs"] } }), store, chat, github, { icons: octicons, now: () => now });
      expect(await github_.status("jane.doe")).toContain(line(":gh-git-pull-request:", "💬"));
    });

    it("includes PRs announced since the last run", async () => {
      await prs.sweep({ remind: false });
      announce(1, "u-rob", MONDAY + 3 * DAY, "@jane.doe");
      setAs(1, { author: "rob-dev" });
      expect(await plainStatus(prs, "jane.doe")).toContain("**À reviewer** (1)\n- [Widgets#1]");
      // A channel that cannot be read keeps what is known.
      chat.channelPosts = async () => {
        throw new Error("403");
      };
      expect(await plainStatus(prs, "jane.doe")).toContain("**À reviewer** (1)\n- [Widgets#1]");
    });

    it("names who is to review on the reviewers' turn only", async () => {
      prs = setup({}, { team: { "rob-dev": "rob.dev", "alice-dev": "alice.dev", "jane-gh": "jane.doe" } });
      announce(1, "u-rob", MONDAY, "@jane.doe");
      announce(2, "u-rob", MONDAY);
      announce(3, "u-rob", MONDAY);
      announce(4, "u-rob", MONDAY, "@alice.dev");
      // Asked in the announcement and on GitHub, and having reviewed already; not the author, nor the unknown.
      setAs(1, { author: "rob-dev", requestedReviewers: ["Alice-Dev", "stranger", "rob-dev"], reviews: [review("jane-gh", "commented", at(MONDAY))], authorActiveAt: at(MONDAY + DAY) });
      setAs(2, { author: "rob-dev", reviews: [review("alice-dev", "changes_requested", at(MONDAY))] });
      setAs(3, { author: "rob-dev" }); // nobody asked
      setAs(4, { author: "rob-dev", draft: true });
      await prs.sweep({ remind: false });
      const status = await prs.status("rob.dev");
      expect(status).toContain("- 🔁 nouvelles modifications en attente de review depuis 2 jours ouvrés · 👥 @jane.doe @alice.dev · 💬");
      expect(status).toContain("- ✏️ commentaires de review à traiter depuis 3 jours ouvrés · 💬");
      expect(status).toContain("- 👀 en attente de review depuis 3 jours ouvrés · 💬");
      expect(status.match(/👥/g)).toHaveLength(1);
      // Alice sees PR 1 to review, with the others asked.
      expect(await prs.status("alice.dev")).toContain("**À reviewer** (1)\n- 🟢 [Widgets#1]");
    });

    it("shows someone else's PRs, in the third person", async () => {
      announce(1, "u-rob", MONDAY, "@jane.doe");
      announce(2, "u-jane", MONDAY);
      setAs(1, { author: "rob-dev" });
      setAs(2, { author: "jane-gh" });
      await prs.sweep({ remind: false });
      expect(await plainStatus(prs, "rob.dev")).toContain("**Les tiennes** (1)");
      const status = (await prs.status("Jane.Doe", "them")).replace(/ · 💬 .*$/gm, "");
      expect(status).toBe(
        "#### 🔍 Les pull requests de @jane.doe\n\n**À reviewer** (1)\n- 🟢 [Widgets#1](https://github.com/Acme/Widgets/pull/1) PR 1\n  - 👀 en attente de review depuis 3 jours ouvrés · 👥 @jane.doe\n\n**Les siennes** (1)\n- 🟢 [Widgets#2](https://github.com/Acme/Widgets/pull/2) PR 2\n  - 👀 en attente de review depuis 3 jours ouvrés",
      );
      expect(await prs.status("alice.dev", "them")).toBe("#### 🔍 Les pull requests de @alice.dev\nRien à reviewer pour @alice.dev, et aucune PR ouverte à son nom. 🎉");
      expect(await prs.status("rob.dev", "them")).toContain("**À reviewer** (0)\n_Aucune PR n'attend sa review._\n\n**Les siennes** (1)");
      expect(await prs.status("jane.doe", "them")).not.toContain("_Aucune PR ouverte à son nom._");
      setAs(2, { author: "jane-gh", state: "merged" });
      expect(await prs.status("jane.doe", "them")).toContain("**Les siennes** (0)\n_Aucune PR ouverte à son nom._");
    });

    it("shows the whole team's PRs, by whom they wait on", async () => {
      expect(await prs.teamStatus()).toBe("#### 🔍 Les pull requests de l'équipe\nAucune PR annoncée n'est ouverte. 🎉");
      announce(1, "u-rob", MONDAY, "@jane.doe");
      announce(2, "u-rob", MONDAY);
      announce(3, "u-jane", MONDAY + DAY);
      announce(4, "u-rob", MONDAY);
      setAs(1, { author: "rob-dev" });
      setAs(2, { author: "rob-dev", reviews: [review("alice-dev", "approved", at(MONDAY))] });
      setAs(3, { author: "someone-unknown", draft: true });
      setAs(4, { author: "rob-dev", state: "closed" });
      await prs.sweep({ remind: false });
      const status = (await prs.teamStatus()).replace(/ · 💬 .*$/gm, "");
      expect(status).toBe(
        [
          "#### 🔍 Les pull requests de l'équipe",
          "**En attente des reviewers** (1)\n- 🟢 [Widgets#1](https://github.com/Acme/Widgets/pull/1) PR 1\n  - 👀 en attente de review depuis 3 jours ouvrés · 👥 @jane.doe",
          "**En attente de leur auteur** (1)\n- 🟢 [Widgets#2](https://github.com/Acme/Widgets/pull/2) PR 2\n  - ✅ approuvée, prête à être mergée depuis 3 jours ouvrés · 👤 @rob.dev",
          // Its author is not in the team: whoever announced it.
          "**Drafts** (1)\n- 🟢 [Widgets#3](https://github.com/Acme/Widgets/pull/3) PR 3\n  - 📝 draft · 👤 @jane.doe",
        ].join("\n\n"),
      );
      // No draft: no drafts section; an empty group says so.
      setAs(3, { author: "rob-dev" });
      setAs(1, { author: "rob-dev", state: "merged" });
      expect(await prs.teamStatus()).toMatch(/^#### 🔍 Les pull requests de l'équipe\n\n\*\*En attente des reviewers\*\* \(1\)\n- 🟢 \[Widgets#3\][^]*\*\*En attente de leur auteur\*\* \(1\)\n[^]*Widgets#2[^]*· 💬 \[le thread\]\([^)]*\)$/);
      setAs(2, { author: "rob-dev", state: "merged" });
      expect(await prs.teamStatus()).toContain("**En attente de leur auteur** (0)\n_Aucune._");
    });

    it("reads its arguments: none, @someone, team; anything else gets the usage", async () => {
      chat.users.set("u-jane", "jane.doe");
      chat.users.set("u-rob", "rob.dev");
      announce(1, "u-rob", MONDAY, "@jane.doe");
      setAs(1, { author: "rob-dev" });
      await prs.sweep({ remind: false });
      const dm = async (text: string) => {
        const count = chat.posts.length;
        const answer = prs.statusCommand("u-jane", "jane.doe", text, "/desktop-pr-status");
        if (answer.startsWith("📬")) await vi.waitFor(() => expect(chat.posts.length).toBe(count + 1));
        else expect(chat.posts).toHaveLength(count);
        return { answer, message: chat.posts.length > count ? chat.posts.at(-1)!.message : null };
      };
      for (const text of ["", "  ", "@jane.doe", "Jane.Doe"]) expect((await dm(text)).message).toMatch(/^#### 🔍 Tes pull requests\n\n\*\*À reviewer\*\* \(1\)/);
      for (const text of ["@rob.dev", " rob.dev "]) expect((await dm(text)).message).toMatch(/^#### 🔍 Les pull requests de @rob\.dev\n\n\*\*À reviewer\*\* \(0\)[^]*\*\*Les siennes\*\* \(1\)/);
      for (const text of ["équipe", "Team", "equipe", "all", "tous", "TOUS"]) expect((await dm(text)).message).toMatch(/^#### 🔍 Les pull requests de l'équipe/);
      expect(await dm("@nobody")).toEqual({ answer: "📬 L'état de tes PR t'attend en message privé.", message: "⚠️ Personne ne s'appelle @nobody sur kChat." });
      const usage = "Utilisation : `/desktop-pr-status` pour tes PR, `/desktop-pr-status @quelqu'un` pour les siennes, `/desktop-pr-status équipe` pour celles de toute l'équipe, `/desktop-pr-status stats` pour tes stats, `/desktop-pr-status recap on` ou `off` pour ton récap du matin.";
      for (const text of ["aide", "help", "@team", "two words", "@", "<script>", "@jane.doe @rob.dev", "recap maybe", "récap on off"]) expect(await dm(text)).toEqual({ answer: usage, message: null });
    });

    describe("morning recap", () => {
      const FOOTER = "_☀️ Récap du matin · `/prs recap off` pour l'arrêter_";
      const dms = () => chat.posts.filter((p) => p.channelId.startsWith("dm/")).map((p) => ({ to: p.channelId.slice(3), message: p.message }));
      let out: ReturnType<typeof vi.spyOn>;
      /** What the recaps logged, user by user (sorted: info and errors go to two streams). */
      const logged = () =>
        [...vi.mocked(process.stderr.write).mock.calls, ...out.mock.calls]
          .map(([l]) => JSON.parse(String(l)) as { msg: string; user?: string })
          .filter((l) => l.msg.startsWith("morning recap") && !l.msg.startsWith("morning recap turned"));
      const recapLog = () => logged().map((l) => `${l.msg} ${l.user}`).sort();
      const subscribe = (...ids: string[]) => {
        for (const id of ids) prs.statusCommand(id, chat.users.get(id)!, "recap on", "/prs");
      };

      beforeEach(() => {
        out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
        prs = setup({}, { team: { "rob-dev": "rob.dev", "alice-dev": "alice.dev", "jane-gh": "jane.doe" } });
        for (const [id, name] of [["u-jane", "jane.doe"], ["u-rob", "rob.dev"], ["u-alice", "alice.dev"]]) chat.users.set(id!, name!);
      });

      it("is turned on and off with the status command, which tells whether it is on", () => {
        expect(prs.statusCommand("u-jane", "jane.doe", "recap", "/prs")).toBe(
          "🌙 Ton récap du matin est désactivé. `/prs recap on` pour recevoir tes PR en message privé chaque matin de jour ouvré.",
        );
        expect(prs.statusCommand("u-jane", "jane.doe", " Récap  ON ", "/pr")).toBe(
          "☀️ Tu recevras tes PR en message privé chaque matin de jour ouvré, quand l'une t'attend, sauf pendant tes absences (congés dans ton statut kChat). `/pr recap off` pour l'arrêter.",
        );
        // Again, from another command: the one to tell in the recap.
        expect(prs.statusCommand("u-jane", "jane.doe", "recap oui", "/prs")).toContain("☀️ Tu recevras");
        expect(store.recapSubscribers()).toEqual([{ userId: "u-jane", username: "jane.doe", command: "/prs", sentOn: null }]);
        expect(prs.statusCommand("u-jane", "jane.doe", "recap", "/prs")).toBe("☀️ Ton récap du matin est activé. `/prs recap off` pour l'arrêter.");
        for (const off of ["recap off", "recap non"]) expect(prs.statusCommand("u-jane", "jane.doe", off, "/prs")).toBe("🌙 Plus de récap du matin. `/prs recap on` pour le recevoir à nouveau.");
        expect(store.recapSubscribers()).toEqual([]);
        expect(chat.posts).toEqual([]);
      });

      it("sends each subscriber their status once a day, when a PR waits on them, except while away", async () => {
        announce(1, "u-rob", MONDAY, "@jane.doe");
        setAs(1, { author: "rob-dev" });
        await prs.sweep({ remind: false });
        chat.absent.add("u-alice");
        subscribe("u-jane", "u-rob", "u-alice");
        await prs.morningRecap();
        // Jane is to review; Rob's PR waits on Jane, not on him; Alice is on holidays.
        expect(dms()).toEqual([{ to: "u-jane", message: expect.stringMatching(/^#### 🔍 Tes pull requests\n\n\*\*À reviewer\*\* \(1\)[^]*\n\n_☀️ Récap du matin/) }]);
        expect(dms()[0]!.message.endsWith(`\n\n${FOOTER}`)).toBe(true);
        expect(recapLog()).toEqual([
          "morning recap sent jane.doe",
          "morning recap skipped, nothing waits on the user rob.dev",
          "morning recap skipped, user absent alice.dev",
        ]);
        // Once a day, whatever the time it runs again.
        now = new Date(now.getTime() + 8 * 3_600_000);
        await prs.morningRecap();
        expect(dms()).toHaveLength(1);
        expect(store.recapSubscribers().map((s) => s.sentOn)).toEqual(["2026-12-17", "2026-12-17", "2026-12-17"]);

        // The next day, Jane asked for changes: Rob's turn. Alice is back, with a PR she has not announced.
        now = new Date(MONDAY + 4 * DAY);
        setAs(1, { author: "rob-dev", reviews: [review("jane-gh", "changes_requested", at(MONDAY + 3 * DAY))] });
        chat.absent.delete("u-alice");
        github.openPrs.set("acme/widgets", [{ number: 9, title: "PR 9", url: `${PR(9)}`, draft: false, author: "alice-dev", createdAt: at(MONDAY + DAY) }]);
        await prs.morningRecap();
        expect(dms().slice(1).map((d) => d.to)).toEqual(["u-alice", "u-rob"]);
        expect(dms()[1]!.message).toContain("**Pas encore annoncées** (1)");
        expect(dms()[2]!.message).toContain("**Les tiennes** (1)");
      });

      it("unsubscribes those gone from kChat, and goes on past failures, to try again on the next run", async () => {
        announce(1, "u-rob", MONDAY, "@jane.doe @alice.dev");
        setAs(1, { author: "rob-dev" });
        await prs.sweep({ remind: false });
        chat.users.set("u-gone", "gone.user");
        subscribe("u-jane", "u-alice", "u-gone");
        chat.users.delete("u-gone");
        const presence = vi.spyOn(chat, "presence");
        presence.mockRejectedValueOnce(new Error("kChat down")); // alice, first by name
        const dm = vi.spyOn(chat, "directChannel").mockRejectedValueOnce(new Error("kChat down")); // jane
        await prs.morningRecap();
        expect(dms()).toEqual([]);
        expect(store.recapSubscribers().map((s) => [s.userId, s.sentOn])).toEqual([
          ["u-alice", null],
          ["u-jane", null],
        ]);
        expect(recapLog()).toEqual([
          "morning recap failed alice.dev",
          "morning recap failed jane.doe",
          "morning recap subscriber gone from kChat, unsubscribed gone.user",
        ]);
        // GitHub or kChat failing on the PRs themselves: nobody is marked either.
        const channel = vi.spyOn(chat, "resolveChannel").mockRejectedValue(new Error("kChat down"));
        await prs.morningRecap();
        expect(dms()).toEqual([]);
        expect(logged().filter((l) => !("user" in l))).toEqual([expect.objectContaining({ msg: "morning recap failed", err: expect.anything() })]);
        channel.mockRestore();
        dm.mockRestore();
        presence.mockRestore();
        await prs.morningRecap();
        expect(dms().map((d) => d.to)).toEqual(["u-alice", "u-jane"]);
      });

      it("asks kChat and GitHub nothing without subscribers, nor when all were handled today", async () => {
        const presence = vi.spyOn(chat, "presence");
        const channel = vi.spyOn(chat, "resolveChannel");
        await prs.morningRecap();
        expect([presence.mock.calls.length, channel.mock.calls.length]).toEqual([0, 0]);
        subscribe("u-rob");
        await prs.morningRecap();
        expect(presence).toHaveBeenCalledTimes(1);
        const asked = channel.mock.calls.length;
        expect(asked).toBeGreaterThan(0);
        await prs.morningRecap();
        expect([presence.mock.calls.length, channel.mock.calls.length]).toEqual([1, asked]);
      });
    });

    it("asks GitHub about several PRs at once", async () => {
      for (let n = 1; n <= 20; n++) {
        announce(n, "u-rob", MONDAY, "@jane.doe");
        setAs(n, { author: "rob-dev" });
      }
      await prs.sweep({ remind: false });
      let running = 0;
      let peak = 0;
      const read = github.pullRequestActivity.bind(github);
      github.pullRequestActivity = async (repo, n) => {
        peak = Math.max(peak, ++running);
        await new Promise((r) => setTimeout(r, 5));
        running--;
        return read(repo, n);
      };
      expect(await prs.status("jane.doe")).toContain("**À reviewer** (20)");
      expect(peak).toBe(8);
    });

    describe("PRs opened but not announced", () => {
      const open = (n: number, author: string, at: number, draft = false) => ({
        number: n,
        title: `PR ${n}`,
        url: `https://github.com/Acme/Widgets/pull/${n}`,
        draft,
        author,
        createdAt: new Date(at).toISOString(),
      });

      beforeEach(async () => {
        prs = setup({}, { team: { "rob-dev": "rob.dev", "alice-dev": "alice.dev" } });
        announce(1, "u-rob", MONDAY, "@jane.doe");
        setAs(1, { author: "rob-dev" });
        announce(6, "u-rob", MONDAY);
        setAs(6, { author: "rob-dev", state: "merged" });
        await prs.sweep({ remind: false });
        github.openPrs.set("acme/widgets", [
          open(1, "rob-dev", MONDAY), // announced
          open(6, "rob-dev", MONDAY), // announced, merged then reopened
          open(3, "Rob-Dev", MONDAY + 2 * DAY, true),
          open(2, "rob-dev", MONDAY + DAY),
          open(4, "alice-dev", MONDAY + DAY),
          open(7, "stranger", MONDAY + DAY),
          open(5, "rob-dev", MONDAY - DAY), // before the first announcement known
        ]);
      });

      it("lists one's own, drafts included, after the announced ones", async () => {
        expect(await plainStatus(prs, "rob.dev")).toBe(
          [
            "#### 🔍 Tes pull requests",
            "**À reviewer** (0)\n_Aucune PR n'attend ta review._",
            "**Les tiennes** (1)\n- [Widgets#1](https://github.com/Acme/Widgets/pull/1) PR 1 · 👀 en attente de review depuis 3 jours ouvrés",
            "**Pas encore annoncées** (2)\n- [Widgets#2](https://github.com/Acme/Widgets/pull/2) PR 2 · 📣 ouverte, pas annoncée depuis 2 jours ouvrés\n- [Widgets#3](https://github.com/Acme/Widgets/pull/3) PR 3 · 📝 draft depuis 1 jour ouvré",
          ].join("\n\n"),
        );
        // Someone with nothing but an unannounced PR gets the sections, not "all clear".
        expect(await plainStatus(prs, "alice.dev")).toContain("**Les tiennes** (0)\n_Tu n'as aucune PR ouverte._\n\n**Pas encore annoncées** (1)\n- [Widgets#4]");
        expect(await prs.status("alice.dev", "them")).toContain("**Pas encore annoncées** (1)");
        // Nothing of the sort: no section.
        expect(await plainStatus(prs, "jane.doe")).not.toContain("Pas encore annoncées");
      });

      it("lists them all in the team view, by who opened them", async () => {
        const status = (await prs.teamStatus()).replace(/ · 💬 .*$/gm, "");
        expect(status).toContain(
          [
            "**Pas encore annoncées** (4)",
            "- 🟢 [Widgets#2](https://github.com/Acme/Widgets/pull/2) PR 2\n  - 📣 ouverte, pas annoncée depuis 2 jours ouvrés · 👤 @rob.dev",
            "- 🟢 [Widgets#4](https://github.com/Acme/Widgets/pull/4) PR 4\n  - 📣 ouverte, pas annoncée depuis 2 jours ouvrés · 👤 @alice.dev",
            // Not in the team: shown, not mentioned.
            "- 🟢 [Widgets#7](https://github.com/Acme/Widgets/pull/7) PR 7\n  - 📣 ouverte, pas annoncée depuis 2 jours ouvrés · 👤 stranger",
            "- 🟢 [Widgets#3](https://github.com/Acme/Widgets/pull/3) PR 3\n  - 📝 draft depuis 1 jour ouvré · 👤 @rob.dev",
          ].join("\n"),
        );
        // Only unannounced PRs: the team view shows them rather than "all clear".
        setAs(1, { author: "rob-dev", state: "merged" });
        expect(await prs.teamStatus()).toMatch(/^#### 🔍 Les pull requests de l'équipe\n\n\*\*En attente des reviewers\*\* \(0\)\n_Aucune\._[^]*\*\*Pas encore annoncées\*\* \(4\)/);
      });

      it("knows nothing of a channel that never had an announcement", async () => {
        const fresh = new PrFollowUp(testConfig({ pullRequests: { channels: ["empty"] } }), store, chat, github, { now: () => now });
        expect(await fresh.teamStatus()).toBe("#### 🔍 Les pull requests de l'équipe\nAucune PR annoncée n'est ouverte. 🎉");
      });
    });

    it("says when GitHub's rate limit is reached, and until when", async () => {
      announce(1, "u-rob", MONDAY, "@jane.doe");
      setAs(1, { author: "rob-dev" });
      await prs.sweep({ remind: false });
      let resetAt: Date | null = new Date("2026-12-17T17:10:29Z");
      github.pullRequestActivity = async () => {
        throw new RateLimitError(403, "API rate limit exceeded", "https://api.github.com/x", resetAt);
      };
      await prs.sendStatus("u-jane", "jane.doe");
      expect(chat.posts.at(-1)).toMatchObject({ channelId: "dm/u-jane", message: "⏳ GitHub limite pour l'instant les requêtes du bot (rate limit) : réessaie après 18:10." });
      resetAt = null;
      await prs.sendStatus("u-jane", "jane.doe");
      expect(chat.posts.at(-1)!.message).toBe("⏳ GitHub limite pour l'instant les requêtes du bot (rate limit) : réessaie plus tard.");
    });

    it("sends the status as a direct message", async () => {
      await prs.sendStatus("u-jane", "jane.doe");
      expect(chat.posts.at(-1)).toMatchObject({ channelId: "dm/u-jane", message: expect.stringContaining("Rien à reviewer") });
    });

    it("tells the user when the status cannot be built, and never throws", async () => {
      announce(1, "u-rob", MONDAY, "@jane.doe");
      setAs(1, { author: "rob-dev" });
      await prs.sweep({ remind: false });
      github.pullRequestActivity = async () => {
        throw new Error("rate limited");
      };
      await prs.sendStatus("u-jane", "jane.doe");
      expect(chat.posts.at(-1)).toMatchObject({ channelId: "dm/u-jane", message: "⚠️ Impossible de lire l'état des PR, réessaie dans un instant." });
      chat.directChannel = async () => {
        throw new Error("kChat unavailable");
      };
      const count = chat.posts.length;
      await prs.sendStatus("u-jane", "jane.doe");
      expect(chat.posts).toHaveLength(count);
      chat.directChannel = async (id) => `dm/${id}`;
      chat.createPost = async () => {
        throw new Error("kChat unavailable");
      };
      await prs.sendStatus("u-jane", "jane.doe");
    });
  });

  describe("a channel's repositories", () => {
    const OTHER = "https://github.com/acme/elsewhere/pull/9";
    const scoped = () => setup({ channels: [{ channel: "desktop-prs", repos: [REPO, "acme/gadgets"] }] });

    it("follows the announcements of the channel's repositories only, statistics included", async () => {
      const prs = scoped();
      const mine = chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
      const other = chat.say(CHANNEL, "u-rob", `${OTHER} @jane.doe`, MONDAY);
      setPr(1, { reviews: [review("alice-dev", "approved", at(MONDAY + 1000))] });
      github.activity.set("acme/elsewhere#9", activity({ author: "rob-dev", state: "merged", closed: { by: "rob-dev", at: at(MONDAY + 2000) } }));
      await prs.sweep({ remind: false });
      expect(store.prPost(other.id)).toBeNull();
      expect(chat.reactionsOf(other.id)).toEqual([]);
      expect(chat.reactionsOf(mine.id)).toEqual(["white_check_mark"]);
      // Its merged PR elsewhere does not count.
      expect(await prs.personalStats("rob.dev")).toContain("| Tes PR mergées | 0 = | 0 |");
    });

    it("stops following what it recorded before its repositories were set", async () => {
      // Recorded by a version that followed any PR the token could read.
      store.upsertPrPost({ postId: "old", channelId: CHANNEL, repo: "acme/elsewhere", number: 9, poster: "rob.dev", mentions: [], announcedAt: at(MONDAY), eventsAt: at(MONDAY) });
      github.activity.set("acme/elsewhere#9", activity({ author: "rob-dev" }));
      await setup().sweep({ remind: false });
      expect(store.activePrPosts(CHANNEL)).toEqual([]);
      expect(chat.reactionsOf("old")).toEqual([]);
    });

    it("by default, follows only the configured repositories' PRs", async () => {
      // Someone links a PR of a repository the token reads but they may not: nothing is told about it.
      const other = chat.say(CHANNEL, "u-rob", OTHER, MONDAY);
      github.activity.set("acme/elsewhere#9", activity({ author: "rob-dev", reviews: [review("alice-dev", "approved", at(MONDAY))] }));
      await setup().sweep({ remind: false });
      expect(store.prPost(other.id)).toBeNull();
      expect(chat.reactionsOf(other.id)).toEqual([]);
    });

    it("looks for unannounced PRs in its repositories, even never announced ones", async () => {
      const prs = scoped();
      chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
      setPr(1, {});
      await prs.sweep({ remind: false });
      const open = (n: number, repo: string) => ({ number: n, title: `PR ${n}`, url: `https://github.com/${repo}/pull/${n}`, draft: false, author: "rob-dev", createdAt: at(MONDAY + DAY) });
      github.openPrs.set("acme/gadgets", [open(5, "acme/gadgets")]);
      github.openPrs.set("acme/elsewhere", [open(9, "acme/elsewhere")]);
      now = new Date(MONDAY + 2 * DAY);
      const status = await prs.status("rob.dev");
      expect(status).toContain("**Pas encore annoncées** (1)\n- 🟢 [gadgets#5](https://github.com/acme/gadgets/pull/5) PR 5");
      expect(status).not.toContain("elsewhere");
    });
  });

  describe("without any PR channel", () => {
    const bare = () => new PrFollowUp(testConfig(), store, chat, github, { now: () => now });

    it("follows nothing, refreshes nothing, and answers in English", async () => {
      store.upsertPrPost({ postId: "p1", channelId: CHANNEL, repo: REPO, number: 1, poster: "rob.dev", mentions: [], announcedAt: at(MONDAY), eventsAt: at(MONDAY) });
      setPr(1, { reviews: [review("alice-dev", "approved", at(MONDAY))] });
      await bare().refresh(REPO, 1);
      expect(chat.reactionsOf("p1")).toEqual([]);
      expect(await bare().personalStats("rob.dev")).toContain("No announced pull request in that period");
    });

    it("tells in English when the status cannot be sent", async () => {
      chat.failAt = 0;
      bare().statusCommand("u-rob", "rob.dev", "", "/pr");
      await vi.waitFor(() => expect(chat.posts.at(-1)?.message).toBe("⚠️ Could not read the pull requests' status, try again in a moment."));
    });
  });

  describe("PR channels sharing a repository", () => {
    it("looks for unannounced PRs from the oldest announcement of any channel, skipping channels without any", async () => {
      chat.say(CHANNEL, "u-rob", PR(1), MONDAY + DAY);
      chat.say("acme/mobile-prs", "u-rob", PR(2), MONDAY);
      setPr(1, {});
      setPr(2, {});
      const prs = setup({
        channels: [
          { channel: "desktop-prs", repos: [REPO] },
          { channel: "mobile-prs", repos: [REPO] },
          { channel: "quiet-prs", repos: ["acme/silent"] },
        ],
      });
      await prs.sweep({ remind: false });
      github.openPrs.set(REPO, [{ number: 5, title: "Early", url: PR(5), draft: false, author: "rob-dev", createdAt: at(MONDAY + 1000) }]);
      github.openPrs.set("acme/silent", [{ number: 6, title: "Silent", url: "https://github.com/acme/silent/pull/6", draft: false, author: "rob-dev", createdAt: at(MONDAY + 1000) }]);
      now = new Date(MONDAY + 2 * DAY);
      const status = await prs.status("rob.dev");
      expect(status).toContain("[widgets#5]");
      expect(status).not.toContain("silent");
    });
  });

  describe("statistics of uncommon PRs", () => {
    it("counts neither merges without a date nor closings, and names reviewers outside the team by login", async () => {
      const prs = setup({}, { team: { "rob-dev": "rob.dev" } });
      chat.say(CHANNEL, "u-rob", PR(1), MONDAY);
      chat.say(CHANNEL, "u-rob", PR(2), MONDAY);
      setPr(1, { state: "merged", reviews: [review("Outside-Dev", "approved", at(MONDAY + 1000))] });
      setPr(2, { state: "closed", closed: { by: "rob-dev", at: at(MONDAY + 2000) } });
      chat.say(CHANNEL, "u-rob", PR(3), MONDAY);
      setPr(3, { state: "closed" });
      now = new Date(MONDAY + DAY);
      expect(await prs.personalStats("rob.dev")).toContain("| Tes PR mergées | 0 = | 0 |");
      expect(await prs.personalStats("outside-dev")).toMatch(/\| Tes reviews \| 1 /);
    });
  });

  describe("announcements linking several PRs", () => {
    const team = { team: { "rob-dev": "rob.dev", "alice-dev": "alice.dev" } };
    const message = `:wave: @alice.dev\nFollows up on your PR [feat](${PR(1)})\n:arrow_right: [refactor](${PR(2)})`;
    beforeEach(() => {
      github.prPeople.set(`${REPO}#1`, { author: "alice-dev", closedBy: null });
      github.prPeople.set(`${REPO}#2`, { author: "Rob-Dev", closedBy: null });
      setPr(1, { author: "alice-dev", state: "merged", closed: { by: "alice-dev", at: at(MONDAY - DAY) } });
      setPr(2, {});
    });

    it("follows the poster's own PR, wherever it comes", async () => {
      const prs = setup({}, team);
      const post = chat.say(CHANNEL, "u-rob", message, MONDAY);
      await prs.sweep({ remind: false });
      expect(store.prPost(post.id)).toMatchObject({ repo: REPO, number: 2, mentions: ["alice.dev"] });
      expect(await prs.status("rob.dev")).toContain("💬 [le thread](https://chat.example.com/acme/pl/msg1)");
      // Statistics read the same PR: rob's, merged since.
      setPr(2, { state: "merged", closed: { by: "rob-dev", at: at(MONDAY + 1000) } });
      now = new Date(MONDAY + DAY);
      expect(await prs.personalStats("rob.dev")).toContain("| Tes PR mergées | 1 ");
    });

    it("falls back on the first link when none is the poster's, skipping PRs GitHub does not know", async () => {
      github.prPeople.set(`${REPO}#1`, new HttpError(404, "Not Found", "/repos/acme/widgets/issues/1"));
      const post = chat.say(CHANNEL, "u-jane", message, MONDAY);
      await setup({}, team).sweep({ remind: false });
      expect(store.prPost(post.id)).toMatchObject({ number: 1 });
    });

    it("reads the post again later when GitHub cannot tell yet", async () => {
      github.prPeople.set(`${REPO}#1`, new HttpError(500, "boom", "/repos/acme/widgets/issues/1"));
      const post = chat.say(CHANNEL, "u-rob", message, MONDAY);
      const prs = setup({}, team);
      await prs.sweep({ remind: false });
      expect(store.prPost(post.id)).toBeNull();
      github.prPeople.set(`${REPO}#1`, { author: "alice-dev", closedBy: null });
      await prs.sweep({ remind: false });
      expect(store.prPost(post.id)).toMatchObject({ number: 2 });
    });

    it("only weighs the channel's repositories, without asking GitHub about a single one", async () => {
      github.prPeople.set(`${REPO}#1`, new HttpError(500, "never asked", ""));
      const post = chat.say(CHANNEL, "u-jane", `see https://github.com/acme/elsewhere/pull/9 then ${PR(1)}`, MONDAY);
      await setup({ channels: [{ channel: "desktop-prs", repos: [REPO] }] }, team).sweep({ remind: false });
      expect(store.prPost(post.id)).toMatchObject({ number: 1 });
    });

    it("follows the right PR once the announcement is edited", async () => {
      const prs = setup({}, team);
      github.prPeople.set(`${REPO}#2`, { author: "alice-dev", closedBy: null });
      const post = chat.say(CHANNEL, "u-rob", message, MONDAY);
      await prs.sweep({ remind: false });
      expect(store.prPost(post.id)).toMatchObject({ number: 1, done: true });
      github.prPeople.set(`${REPO}#2`, { author: "rob-dev", closedBy: null });
      Object.assign(chat.channelLog.find((p) => p.id === post.id)!, { message: `${message} `, updateAt: MONDAY + 1000 });
      await prs.sweep({ remind: false });
      expect(store.prPost(post.id)).toMatchObject({ number: 2, done: false });
    });

    describe("read again at startup", () => {
      // Recorded by an older version that took the first link: PR 1, still open.
      const recordOnFirstLink = async () => {
        setPr(1, { reviews: [review("alice-dev", "approved", at(MONDAY + DAY))] });
        github.prPeople.set(`${REPO}#2`, { author: "alice-dev", closedBy: null });
        const prs = setup({}, team);
        const post = chat.say(CHANNEL, "u-rob", message, MONDAY);
        // A later post moves the scan past the announcement: only an edit would make it read it again.
        chat.say(CHANNEL, "u-jane", "thanks", MONDAY + 10);
        await prs.sweep({ remind: false });
        expect(store.prPost(post.id)).toMatchObject({ number: 1 });
        github.prPeople.set(`${REPO}#2`, { author: "rob-dev", closedBy: null });
        return { prs, post };
      };
      const replies = (post: ChatPost) => chat.posts.filter((p) => p.rootId === post.id).map((p) => p.message);

      it("follows the PR the current rule reads, from now on", async () => {
        const { prs, post } = await recordOnFirstLink();
        await prs.sweep({ remind: false });
        expect(store.prPost(post.id)).toMatchObject({ number: 1 });
        const before = replies(post);
        now = new Date(MONDAY + 2 * DAY);
        await prs.sweep({ remind: false, reread: true });
        expect(store.prPost(post.id)).toMatchObject({ number: 2, eventsAt: at(MONDAY + 2 * DAY) });
        // Nothing of what happened to PR 2 before is posted, only what happens to it from now on.
        setPr(2, { reviews: [review("alice-dev", "approved", at(MONDAY)), review("jane-gh", "approved", at(MONDAY + 3 * DAY))] });
        now = new Date(MONDAY + 4 * DAY);
        await prs.sweep({ remind: false });
        expect(replies(post)).toEqual([...before, "✅ Approuvée par **jane-gh**"]);
      });

      it("changes nothing to an announcement read the same", async () => {
        github.prPeople.set(`${REPO}#2`, { author: "rob-dev", closedBy: null });
        setPr(2, { reviews: [review("alice-dev", "approved", at(MONDAY + DAY))] });
        const prs = setup({}, team);
        const post = chat.say(CHANNEL, "u-rob", message, MONDAY);
        await prs.sweep({ remind: false });
        const before = store.prPost(post.id);
        await prs.sweep({ remind: false, reread: true });
        expect(store.prPost(post.id)).toEqual(before);
        expect(replies(post)).toEqual(["✅ Approuvée par **alice-dev**"]);
      });

      it("leaves a post gone to the sync, and keeps the others going when one cannot be read", async () => {
        const { prs, post } = await recordOnFirstLink();
        // Read oldest first: the readable one comes after those that are not.
        const gone = chat.say(CHANNEL, "u-jane", PR(5), MONDAY + 11);
        const deleted = chat.say(CHANNEL, "u-jane", PR(4), MONDAY + 12);
        const other = chat.say(CHANNEL, "u-jane", PR(3), MONDAY + 13);
        chat.say(CHANNEL, "u-jane", "thanks", MONDAY + 20);
        for (const n of [3, 4, 5]) setPr(n, {});
        await prs.sweep({ remind: false });
        github.prPeople.set(`${REPO}#1`, new HttpError(500, "boom", ""));
        chat.channelLog.find((p) => p.id === deleted.id)!.deleteAt = MONDAY;
        chat.channelLog.splice(chat.channelLog.findIndex((p) => p.id === gone.id), 1);
        chat.channelLog.find((p) => p.id === other.id)!.message = PR(6);
        await prs.sweep({ remind: false, reread: true });
        expect(store.prPost(post.id)).toMatchObject({ number: 1 });
        expect(store.prPost(other.id)).toMatchObject({ number: 6 });
        expect(store.prPost(deleted.id)).toMatchObject({ number: 4 });
        expect(store.prPost(gone.id)).toMatchObject({ number: 5 });
      });
    });
  });

  describe("statistics", () => {
    // Tuesday 1 December, the first business day of the month, 10:00 in Zurich.
    const DEC_1 = Date.parse("2026-12-01T09:00:00Z");
    const NOV_2 = Date.parse("2026-11-02T08:00:00Z"); // a Monday
    const OCT_5 = Date.parse("2026-10-05T08:00:00Z"); // a Monday
    const announce = (n: number, who: string, t: number) => chat.say(CHANNEL, who, PR(n), t);
    const approved = (user: string, t: number) => review(user, "approved", at(t));
    const reportsIn = (channel: string) => chat.posts.filter((p) => p.channelId === channel && p.message.startsWith("#### 📊"));

    beforeEach(() => {
      now = new Date(DEC_1);
      // October: one PR, reviewed after a day, merged after two.
      announce(1, "u-rob", OCT_5);
      setPr(1, { state: "merged", reviews: [approved("alice-dev", OCT_5 + DAY)], closed: { by: "rob-dev", at: at(OCT_5 + 2 * DAY) } });
      // November: two merged, one closed, one still open.
      announce(2, "u-rob", NOV_2);
      setPr(2, { state: "merged", reviews: [review("alice-dev", "commented", at(NOV_2 + DAY / 4)), approved("alice-dev", NOV_2 + DAY / 2)], closed: { by: "rob-dev", at: at(NOV_2 + DAY) } });
      announce(3, "u-jane", NOV_2);
      setPr(3, { author: "jane-gh", state: "merged", reviews: [approved("rob-dev", NOV_2 + 2 * DAY)], closed: { by: "jane-gh", at: at(NOV_2 + 3 * DAY) } });
      announce(4, "u-rob", NOV_2);
      setPr(4, { state: "closed", closed: { by: "rob-dev", at: at(NOV_2 + DAY) } });
      announce(5, "u-rob", NOV_2 + 7 * DAY);
      setPr(5, {});
      // Announced as a draft, ready (and reviewed) later.
      announce(6, "u-rob", NOV_2);
      setPr(6, { state: "merged", readyAt: at(NOV_2 + 2 * DAY), reviews: [approved("alice-dev", NOV_2 + 2 * DAY + DAY / 2)], closed: { by: "rob-dev", at: at(NOV_2 + 3 * DAY) } });
      // Gone from GitHub: left out.
      announce(7, "u-rob", NOV_2);
      // A 🆙 in November, one in October.
      store.addPrReminder("x", CHANNEL, at(NOV_2 + DAY));
      store.addPrReminder("y", CHANNEL, at(OCT_5 + DAY));
      store.addPrReminder("z", "other/channel", at(NOV_2 + DAY));
    });

    it("posts last month's report once, on the first business day from 9:00", async () => {
      const prs = setup({ lookbackDays: 90 }, { team: { "rob-dev": "rob.dev", "alice-dev": "alice.dev", "jane-gh": "jane.doe" } });
      await prs.sweep({ remind: false });
      now = new Date(DEC_1 - 2 * 3_600_000); // 8:00
      await prs.monthlyReport();
      expect(reportsIn(CHANNEL)).toEqual([]);
      now = new Date(DEC_1);
      await prs.monthlyReport();
      await prs.monthlyReport(); // a restart, or the next run
      expect(reportsIn(CHANNEL).map((p) => p.message)).toEqual([
        [
          "#### 📊 Les pull requests en novembre",
          "| | novembre | octobre |",
          "|---|---|---|",
          "| PR mergées | 3 ↑ | 1 |",
          "| Fermées sans merge | 1 ↑ | 0 |",
          "| Reviews faites | 4 ↑ | 1 |",
          "| Première review (médiane) | 0,5 j ↓ | 1,0 j |",
          "| Première review (cas lents) | 1,7 j ↑ | 1,0 j |",
          "| Reviewées en moins d'un jour | 67 % ↑ | 0 % |",
          "| Jusqu'au merge (médiane) | 1,0 j ↓ | 2,0 j |",
          "| Jusqu'au merge (cas lents) | 2,6 j ↑ | 2,0 j |",
          "| 🆙 postés | 1 = | 1 |",
          "_Jours ouvrés, depuis l'annonce. Cas lents : une PR sur dix attend plus longtemps._",
        ].join("\n"),
      ]);
      // The next day, or another day of the month: nothing.
      chat.posts.length = 0;
      store.unmarkPrReport(CHANNEL, "2026-11");
      for (const t of [DEC_1 + DAY, Date.parse("2026-12-14T09:00:00Z")]) {
        now = new Date(t);
        await prs.monthlyReport();
      }
      expect(reportsIn(CHANNEL)).toEqual([]);
    });

    it("can be turned off, and tries again after a failure", async () => {
      await setup({ monthlyReport: false }).monthlyReport();
      expect(reportsIn(CHANNEL)).toEqual([]);
      const prs = setup();
      await prs.sweep({ remind: false });
      const create = chat.createPost.bind(chat);
      chat.createPost = async () => {
        throw new Error("kChat unavailable");
      };
      await prs.monthlyReport();
      chat.createPost = create;
      await prs.monthlyReport();
      expect(reportsIn(CHANNEL)).toHaveLength(1);
      // A channel that cannot be resolved is skipped, and logged.
      chat.resolveChannel = async () => {
        throw new Error("no such channel");
      };
      store.unmarkPrReport(CHANNEL, "2026-11");
      await prs.monthlyReport();
      expect(reportsIn(CHANNEL)).toHaveLength(1);
    });

    it("reads the announcements from the channel's history, even those never followed", async () => {
      // No sweep: the follow-up knows nothing, as for months before it started.
      const prs = setup({ channels: [{ channel: "desktop-prs", locale: "en" }] });
      // Left out: replies, system and bot posts, deleted posts, posts before the window, a second announcement.
      chat.say(CHANNEL, "u-rob", PR(9), NOV_2, { rootId: "x" });
      chat.say(CHANNEL, "u-rob", PR(9), NOV_2, { type: "system_join_channel" });
      chat.say(CHANNEL, "bot", PR(9), NOV_2);
      chat.say(CHANNEL, "u-rob", PR(9), NOV_2, { deleteAt: NOV_2 + 1 });
      chat.say(CHANNEL, "u-rob", PR(9), Date.parse("2026-08-01T08:00:00Z"), { updateAt: NOV_2 });
      chat.say(CHANNEL, "u-rob", "no PR here", NOV_2);
      chat.say(CHANNEL, "u-rob", PR(2), NOV_2 + DAY);
      setPr(9, { state: "merged", closed: { by: "rob-dev", at: at(NOV_2 + DAY) } });
      let asked = 0;
      const read = github.pullRequestActivity.bind(github);
      github.pullRequestActivity = async (repo, n) => {
        asked++;
        return read(repo, n);
      };
      await prs.monthlyReport();
      const [report] = reportsIn(CHANNEL).map((p) => p.message);
      expect(report).toMatch(/^#### 📊 Pull requests in November\n\| \| November \| October \|/);
      expect(report).toContain("| Merged | 3 ↑ | 1 |");
      // PRs 1 to 7, once each; the merged and closed ones are not asked again.
      expect(asked).toBe(7);
      await prs.personalStats("rob.dev");
      expect(asked).toBe(7 + 2); // PR 5, still open, and PR 7, unknown
    });

    it("says when nothing happened", async () => {
      chat.channelLog.length = 0;
      await setup({ channels: [{ channel: "desktop-prs", locale: "en" }] }).monthlyReport();
      expect(reportsIn(CHANNEL).map((p) => p.message)).toEqual(["#### 📊 Pull requests in November\n_No announced pull request in that period._"]);
    });

    it("gives one's own statistics, this month against the last, on `stats`", async () => {
      const prs = setup({ lookbackDays: 90 }, { team: { "rob-dev": "rob.dev", "alice-dev": "alice.dev", "jane-gh": "jane.doe" } });
      await prs.sweep({ remind: false });
      now = new Date("2026-11-20T10:00:00Z");
      const mine = await prs.personalStats("Rob.Dev");
      expect(mine).toContain("| Tes PR mergées | 2 ↑ | 1 |");
      expect(mine).toContain("| Tes reviews | 1 ↑ | 0 |");
      expect(mine).toContain("| Ta part des reviews de l'équipe | 25 % ↑ | 0 % |");
      expect(mine).toMatch(/^#### 📊 Tes stats PR\n\| \| Ce mois-ci \| octobre \|/);
      chat.users.set("u-rob", "rob.dev");
      expect(prs.statusCommand("u-rob", "rob.dev", " Stats ", "/pr")).toBe("📬 L'état de tes PR t'attend en message privé.");
      await vi.waitFor(() => expect(chat.posts.at(-1)).toMatchObject({ channelId: "dm/u-rob", message: mine }));
    });
  });
});

describe("mapLimit", () => {
  it("keeps the items' order, at most `limit` at a time", async () => {
    let running = 0;
    let peak = 0;
    const slow = async (n: number) => {
      peak = Math.max(peak, ++running);
      await new Promise((r) => setTimeout(r, 10 - n));
      running--;
      return n * 2;
    };
    expect(await mapLimit([1, 2, 3, 4, 5], 2, slow)).toEqual([2, 4, 6, 8, 10]);
    expect(peak).toBe(2);
    expect(await mapLimit([], 3, slow)).toEqual([]);
    await expect(mapLimit([1, 2], 2, async (n) => (n === 2 ? Promise.reject(new Error("boom")) : n))).rejects.toThrow("boom");
  });
});
