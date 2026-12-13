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
});
