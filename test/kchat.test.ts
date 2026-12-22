import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../src/http.ts";
import { KChat, PostMissingError } from "../src/kchat.ts";
import { mockFetch, on } from "./fetch-mock.ts";

const URL_ = "https://chat.example.com";
let kchat: KChat;

beforeEach(() => {
  kchat = new KChat({ url: URL_, token: "tok" });
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("KChat", () => {
  it("resolves channels by team and name once, with the bot token", async () => {
    const { calls } = mockFetch(
      on("GET", "/teams/name/my%20team/channels/name/a", { body: { id: "c1" } }),
      on("GET", "/teams/name/acme/channels/name/b", { body: { id: "c2" } }),
    );
    expect(await kchat.resolveChannel("my team", "a")).toBe("c1");
    expect(await kchat.resolveChannel("My Team", "A")).toBe("c1");
    expect(await kchat.resolveChannel("acme", "b")).toBe("c2");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe(`${URL_}/api/v4/teams/name/my%20team/channels/name/a`);
    expect(calls[0]!.headers.authorization).toBe("Bearer tok");
  });

  it("creates root posts and replies", async () => {
    const { calls } = mockFetch(on("POST", "/api/v4/posts", { status: 201, body: { id: "p9" } }));
    expect(await kchat.createPost("c1", "hello")).toBe("p9");
    expect(await kchat.createPost("c1", "reply", "p1")).toBe("p9");
    expect(calls.map((c) => c.body)).toEqual([
      { channel_id: "c1", message: "hello", root_id: "" },
      { channel_id: "c1", message: "reply", root_id: "p1" },
    ]);
  });

  it.each([400, 404])("reports a missing root when a reply gets HTTP %i", async (status) => {
    mockFetch(on("POST", "/posts", { status }));
    await expect(kchat.createPost("c1", "reply", "gone")).rejects.toBeInstanceOf(PostMissingError);
  });

  it("does not mistake a failed root post for a missing one", async () => {
    mockFetch(on("POST", "/posts", { status: 400, body: "bad" }));
    const err = await kchat.createPost("c1", "root").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).not.toBeInstanceOf(PostMissingError);
  });

  it("does not mistake an auth failure on a reply for a missing root", async () => {
    mockFetch(on("POST", "/posts", { status: 401 }));
    const err = await kchat.createPost("c1", "reply", "p1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).not.toBeInstanceOf(PostMissingError);
  });

  it("patches posts and reports deleted ones", async () => {
    const { calls } = mockFetch(
      on("PUT", "/posts/p1/patch", { body: {} }),
      on("PUT", "/posts/gone/patch", { status: 404 }),
      on("PUT", "/posts/forbidden/patch", { status: 403 }),
      on("PUT", "/posts/bad/patch", { status: 400 }),
    );
    await kchat.editPost("p1", "new");
    expect(calls[0]).toMatchObject({ method: "PUT", body: { message: "new" } });
    await expect(kchat.editPost("gone", "x")).rejects.toBeInstanceOf(PostMissingError);
    await expect(kchat.editPost("forbidden", "x")).rejects.toBeInstanceOf(PostMissingError);
    await expect(kchat.editPost("bad", "x")).rejects.not.toBeInstanceOf(PostMissingError);
  });

  it("deletes posts, ignoring those already gone", async () => {
    const { calls } = mockFetch(
      on("DELETE", "/posts/p1", { body: {} }),
      on("DELETE", "/posts/gone", { status: 404 }),
      on("DELETE", "/posts/bad", { status: 403 }),
    );
    await kchat.deletePost("p1");
    expect(calls[0]).toMatchObject({ method: "DELETE", url: `${URL_}/api/v4/posts/p1` });
    await kchat.deletePost("gone");
    await expect(kchat.deletePost("bad")).rejects.toBeInstanceOf(HttpError);
  });

  it("reads the channel of a post, or null when it is gone", async () => {
    mockFetch(
      on("GET", "/posts/p1", { body: { id: "p1", channel_id: "c7" } }),
      on("GET", "/posts/gone", { status: 404 }),
      on("GET", "/posts/hidden", { status: 403 }),
      on("GET", "/posts/err", { status: 401 }),
    );
    expect(await kchat.postChannel("p1")).toBe("c7");
    expect(await kchat.postChannel("gone")).toBeNull();
    expect(await kchat.postChannel("hidden")).toBeNull();
    await expect(kchat.postChannel("err")).rejects.toBeInstanceOf(HttpError);
  });

  it("reads a post as it is now, or null when it is gone", async () => {
    mockFetch(
      on("GET", "/posts/p1", { body: { id: "p1", user_id: "u1", root_id: "", message: "hi", type: "", create_at: 1, update_at: 2, delete_at: 0 } }),
      on("GET", "/posts/gone", { status: 404 }),
      on("GET", "/posts/hidden", { status: 403 }),
      on("GET", "/posts/err", { status: 401 }),
    );
    expect(await kchat.post("p1")).toEqual({ id: "p1", userId: "u1", rootId: "", message: "hi", type: "", createAt: 1, updateAt: 2, deleteAt: 0 });
    expect(await kchat.post("gone")).toBeNull();
    expect(await kchat.post("hidden")).toBeNull();
    await expect(kchat.post("err")).rejects.toBeInstanceOf(HttpError);
  });
});

describe("KChat custom emojis", () => {
  it("tells whether an emoji exists, treating disabled custom emojis as missing", async () => {
    mockFetch(
      on("GET", "/emoji/name/gh-ok", { body: { id: "e1" } }),
      on("GET", "/emoji/name/gh-missing", { status: 404 }),
      on("GET", "/emoji/name/gh-disabled", { status: 501 }),
      on("GET", "/emoji/name/gh-denied", { status: 401 }),
    );
    expect(await kchat.emojiExists("gh-ok")).toBe(true);
    expect(await kchat.emojiExists("gh-missing")).toBe(false);
    expect(await kchat.emojiExists("gh-disabled")).toBe(false);
    await expect(kchat.emojiExists("gh-denied")).rejects.toBeInstanceOf(HttpError);
  });

  it("creates an emoji as multipart, in the bot's name", async () => {
    const { fetch } = mockFetch(on("GET", "/users/me", { body: { id: "u1" } }), on("POST", "/api/v4/emoji", { status: 201, body: { id: "e1" } }));
    await kchat.createEmoji("gh-trash", new Uint8Array([1, 2, 3]));
    const init = fetch.mock.calls[1]![1]!;
    expect(new Headers(init.headers).get("content-type")).toBeNull();
    const form = init.body as FormData;
    expect(JSON.parse(form.get("emoji") as string)).toEqual({ name: "gh-trash", creator_id: "u1" });
    expect((form.get("image") as File).size).toBe(3);
  });

  describe("pull request announcements", () => {
    it("knows its own id and usernames, asking once each", async () => {
      const { calls } = mockFetch(on("GET", "/users/me", { body: { id: "bot1" } }), on("GET", "/users/u2", { body: { username: "jane.doe" } }));
      expect(await kchat.me()).toBe("bot1");
      expect(await kchat.me()).toBe("bot1");
      expect(await kchat.username("u2")).toBe("jane.doe");
      expect(await kchat.username("u2")).toBe("jane.doe");
      expect(calls).toHaveLength(2);
    });

    it("reads a channel's posts since a time", async () => {
      const { calls } = mockFetch(
        on("GET", "/channels/c1/posts?since=1000", {
          body: {
            order: ["p1", "p2"],
            posts: {
              p1: { id: "p1", user_id: "u1", root_id: "", message: "hi", type: "", create_at: 1, update_at: 2, delete_at: 0 },
              p2: { id: "p2", user_id: "u1", create_at: 3, update_at: 3 },
            },
          },
        }),
        on("GET", "/channels/c2/posts", { body: { order: [] } }),
      );
      expect(await kchat.channelPosts("c1", 1000)).toEqual([
        { id: "p1", userId: "u1", rootId: "", message: "hi", type: "", createAt: 1, updateAt: 2, deleteAt: 0 },
        { id: "p2", userId: "u1", rootId: "", message: "", type: "", createAt: 3, updateAt: 3, deleteAt: 0 },
      ]);
      expect(await kchat.channelPosts("c2", 0)).toEqual([]);
      expect(calls[0]!.url).toBe(`${URL_}/api/v4/channels/c1/posts?since=1000`);
    });

    it("reads on past the 100 posts kChat serves at once, from the last change", async () => {
      // Like kChat: the first 100 posts changed since then, by change; `since` inclusive.
      const all = Array.from({ length: 250 }, (_, i) => ({ id: `p${i}`, user_id: "u", create_at: i, update_at: 1000 + i, delete_at: i === 120 ? 5000 : 0 }));
      const { calls } = mockFetch(
        on("GET", "/channels/c1/posts", (c) => {
          const since = Number(new URL(c.url).searchParams.get("since"));
          const page = all
            .filter((p) => Math.max(p.update_at, p.delete_at) >= since)
            .sort((a, b) => Math.max(a.update_at, a.delete_at) - Math.max(b.update_at, b.delete_at))
            .slice(0, 100);
          return { body: { order: page.map((p) => p.id), posts: Object.fromEntries(page.map((p) => [p.id, p])) } };
        }),
      );
      const posts = await kchat.channelPosts("c1", 0);
      expect(posts.map((p) => p.id).sort()).toEqual(all.map((p) => p.id).sort());
      expect(calls.map((c) => new URL(c.url).searchParams.get("since"))).toEqual(["0", "1099", "1199"]);
      // A page full of posts changed at the same time ends the read rather than loop.
      mockFetch(on("GET", "/channels/c2/posts", { body: { order: [], posts: Object.fromEntries(all.slice(0, 100).map((p) => [p.id, { ...p, update_at: 7 }])) } }));
      expect(await kchat.channelPosts("c2", 7)).toHaveLength(100);
    });

    it("adds and removes the bot's reactions", async () => {
      const { calls } = mockFetch(
        on("GET", "/users/me", { body: { id: "bot1" } }),
        on("POST", "/reactions", { body: {} }),
        on("DELETE", "/users/bot1/posts/p1/reactions/gh-pr-approved", { body: {} }),
        on("DELETE", "/reactions/gone", { status: 404 }),
      );
      await kchat.addReaction("p1", "gh-pr-approved");
      await kchat.removeReaction("p1", "gh-pr-approved");
      await kchat.removeReaction("p1", "gone");
      expect(calls[1]!.body).toEqual({ user_id: "bot1", post_id: "p1", emoji_name: "gh-pr-approved" });
    });

    it("takes a 403 on removal for an absent reaction only when the reaction is indeed gone", async () => {
      mockFetch(
        on("GET", "/users/me", { body: { id: "bot1" } }),
        on("DELETE", "/reactions/", { status: 403 }),
        on("GET", "/posts/gone/reactions", { body: null }),
        on("GET", "/posts/other/reactions", { body: [{ user_id: "someone", emoji_name: "eyes" }, { user_id: "bot1", emoji_name: "x" }] }),
        on("GET", "/posts/kept/reactions", { body: [{ user_id: "bot1", emoji_name: "eyes" }] }),
        on("GET", "/posts/broken/reactions", { status: 401 }),
      );
      await kchat.removeReaction("gone", "eyes");
      await kchat.removeReaction("other", "eyes");
      await expect(kchat.removeReaction("kept", "eyes")).rejects.toBeInstanceOf(HttpError);
      await expect(kchat.removeReaction("broken", "eyes")).rejects.toMatchObject({ status: 403 });
    }, 10_000);

    it("reports a deleted post on reaction, and passes other errors", async () => {
      mockFetch(
        on("GET", "/users/me", { body: { id: "bot1" } }),
        on("POST", "/reactions", (c) => ({ status: (c.body as { post_id: string }).post_id === "gone" ? 404 : 403 })),
        on("DELETE", "/reactions/", { status: 401 }),
      );
      await expect(kchat.addReaction("gone", "x")).rejects.toBeInstanceOf(PostMissingError);
      await expect(kchat.addReaction("p1", "x")).rejects.toBeInstanceOf(HttpError);
      await expect(kchat.removeReaction("p1", "x")).rejects.toBeInstanceOf(HttpError);
    });

    it("tells whether a username exists", async () => {
      mockFetch(
        on("GET", "/users/username/jane.doe", { body: { id: "u1" } }),
        on("GET", "/users/username/nobody", { status: 404 }),
        on("GET", "/users/username/", { status: 403 }),
      );
      expect(await kchat.userExists("jane.doe")).toBe(true);
      expect(await kchat.userExists("nobody")).toBe(false);
      await expect(kchat.userExists("x")).rejects.toBeInstanceOf(HttpError);
      expect(await kchat.userId("jane.doe")).toBe("u1");
      expect(await kchat.userId("nobody")).toBeNull();
    });

    it("tells a user's name, and whether they are away: scheduled absence or out of office", async () => {
      vi.useFakeTimers({ now: Date.parse("2026-12-22T10:00:00Z"), toFake: ["Date"] });
      const holidays = { text: "En congé pour Noël", emoji: "palm_tree", duration: "date_and_time", expires_at: "2027-01-04T00:00:00Z", scheduled_absence: true };
      const users: Record<string, object> = {
        // As kChat serves it, then as Mattermost does (JSON), past and endless absences.
        u1: { username: "romain", props: { customStatus: holidays } },
        u2: { username: "jane", props: { customStatus: JSON.stringify(holidays) } },
        u3: { username: "past", props: { customStatus: { ...holidays, expires_at: "2026-12-21T00:00:00Z" } } },
        u4: { username: "endless", props: { customStatus: { scheduled_absence: true, duration: "dont_clear" } } },
        // A custom status that is no absence, garbage, none at all, out of office, deactivated.
        u5: { username: "lunch", props: { customStatus: { text: "lunch", expires_at: "2027-01-04T00:00:00Z" } } },
        u6: { username: "garbage", props: { customStatus: "{not json" } },
        u7: { username: "plain", props: { customStatus: "\"busy\"" } },
        u8: { username: "ooo" },
        u9: { username: "left", delete_at: 123 },
      };
      const { calls } = mockFetch(
        on("GET", /\/users\/u\d\/status$/, (c) => ({ body: { status: c.url.includes("/u8/") ? "ooo" : "online" } })),
        on("GET", /\/users\/u\d$/, (c) => ({ body: users[c.url.split("/").at(-1)!] })),
        on("GET", "/users/u404", { status: 404 }),
        on("GET", "/users/u500", { status: 500 }),
      );
      const absent = async (id: string) => (await kchat.presence(id))?.absent;
      expect(await kchat.presence("u1")).toEqual({ username: "romain", absent: true });
      expect([await absent("u2"), await absent("u3"), await absent("u4")]).toEqual([true, false, true]);
      expect([await absent("u5"), await absent("u6"), await absent("u7"), await absent("u8")]).toEqual([false, false, false, true]);
      expect(await kchat.presence("u9")).toBeNull();
      expect(await kchat.presence("u404")).toBeNull();
      await expect(kchat.presence("u500")).rejects.toBeInstanceOf(HttpError);
      expect(calls.filter((c) => c.url.endsWith("/u9/status"))).toEqual([]);
      vi.useRealTimers();
    });

    it("opens the direct channel with a user", async () => {
      const { calls } = mockFetch(on("GET", "/users/me", { body: { id: "bot1" } }), on("POST", "/channels/direct", { status: 201, body: { id: "dm1" } }));
      expect(await kchat.directChannel("u2")).toBe("dm1");
      expect(calls[1]!.body).toEqual(["bot1", "u2"]);
    });
  });
});
