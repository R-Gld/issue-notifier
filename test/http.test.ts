import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchJson, HttpError, RateLimitError, type HttpCache } from "../src/http.ts";
import { mockFetch, on } from "./fetch-mock.ts";

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Runs a request to completion, fast-forwarding the retry backoff. */
async function settle<T>(p: Promise<T>): Promise<T> {
  const result = p.then(
    (v) => ({ ok: true as const, v }),
    (e: unknown) => ({ ok: false as const, e }),
  );
  await vi.runAllTimersAsync();
  const r = await result;
  if (!r.ok) throw r.e;
  return r.v;
}

/** An in-memory cache, recording what was reused. */
function memoryCache(): HttpCache & { entries: Map<string, { etag: string; body: string }>; reuses: string[] } {
  const entries = new Map<string, { etag: string; body: string }>();
  const reuses: string[] = [];
  return { entries, reuses, get: (u) => entries.get(u) ?? null, set: (u, etag, body) => entries.set(u, { etag, body }), reused: (u) => reuses.push(u) };
}

describe("conditional requests", () => {
  it("keeps a response with its ETag, then asks whether it changed and reuses it when not", async () => {
    const cache = memoryCache();
    const { calls } = mockFetch(
      on("GET", "/a", (call) => (call.headers["if-none-match"] === 'W/"v1"' ? { status: 304 } : { body: { x: 1 }, headers: { ETag: 'W/"v1"' } })),
    );
    expect(await fetchJson("https://h/a", { headers: { Authorization: "Bearer t" } }, 3, cache)).toEqual({ x: 1 });
    expect(calls[0]!.headers["if-none-match"]).toBeUndefined();
    expect(cache.entries.get("https://h/a")).toEqual({ etag: 'W/"v1"', body: '{"x":1}' });
    expect(await fetchJson("https://h/a", { headers: { Authorization: "Bearer t" } }, 3, cache)).toEqual({ x: 1 });
    // The request's own headers are kept along the condition.
    expect(calls[1]!.headers).toMatchObject({ "if-none-match": 'W/"v1"', authorization: "Bearer t" });
    expect(cache.reuses).toEqual(["https://h/a"]);
  });

  it("replaces a response that changed, and keeps none without an ETag", async () => {
    const cache = memoryCache();
    cache.set("https://h/a", '"old"', '{"x":0}');
    mockFetch(on("GET", "/a", { body: { x: 2 }, headers: { ETag: '"new"' } }), on("GET", "/b", { body: { y: 1 } }));
    expect(await fetchJson("https://h/a", {}, 3, cache)).toEqual({ x: 2 });
    expect(cache.entries.get("https://h/a")).toEqual({ etag: '"new"', body: '{"x":2}' });
    expect(await fetchJson("https://h/b", {}, 3, cache)).toEqual({ y: 1 });
    expect(cache.entries.has("https://h/b")).toBe(false);
    expect(cache.reuses).toEqual([]);
  });

  it("keeps nothing of errors, and takes a 304 nothing was kept for as one", async () => {
    const cache = memoryCache();
    mockFetch(on("GET", "/gone", { status: 404, body: "nope", headers: { ETag: '"e"' } }), on("GET", "/odd", { status: 304 }));
    await expect(settle(fetchJson("https://h/gone", {}, 3, cache))).rejects.toMatchObject({ status: 404 });
    await expect(settle(fetchJson("https://h/odd", {}, 3, cache))).rejects.toMatchObject({ status: 304 });
    expect(cache.entries.size).toBe(0);
  });
});

describe("fetchJson", () => {
  it("parses JSON and tolerates empty bodies", async () => {
    mockFetch(on("GET", "/a", { body: { x: 1 } }), on("GET", "/empty", { status: 204 }));
    expect(await fetchJson("https://h/a", {})).toEqual({ x: 1 });
    expect(await fetchJson("https://h/empty", {})).toBeNull();
  });

  it("does not retry client errors", async () => {
    const { calls } = mockFetch(on("GET", "/", { status: 404, body: "nope" }));
    const err = await settle(fetchJson("https://h/x", {})).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status: 404, body: "nope" });
    expect(calls).toHaveLength(1);
  });

  it("tells a rate limit, with when it ends, and does not retry it", async () => {
    vi.setSystemTime(new Date("2026-12-15T17:00:00Z"));
    const { calls } = mockFetch(
      on("GET", "/primary", { status: 403, body: { message: "API rate limit exceeded for user ID 1." }, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1797354629" } }),
      on("GET", "/secondary", { status: 429, body: "slow down", headers: { "retry-after": "60" } }),
      on("GET", "/unknown", { status: 403, body: { message: "You have exceeded a secondary rate limit." } }),
      on("GET", "/forbidden", { status: 403, body: { message: "Resource not accessible" }, headers: { "x-ratelimit-remaining": "12" } }),
    );
    const fail = (path: string) => settle(fetchJson(`https://h${path}`, {})).catch((e: unknown) => e);
    expect(await fail("/primary")).toMatchObject({ status: 403, resetAt: new Date("2026-12-15T17:10:29Z") });
    expect(await fail("/secondary")).toMatchObject({ status: 429, resetAt: new Date("2026-12-15T17:01:00Z") });
    const unknown = await fail("/unknown");
    expect(unknown).toBeInstanceOf(RateLimitError);
    expect(unknown).toMatchObject({ resetAt: null });
    // A refusal without any rate limit sign stays an HTTP error.
    const forbidden = await fail("/forbidden");
    expect(forbidden).toBeInstanceOf(HttpError);
    expect(forbidden).not.toBeInstanceOf(RateLimitError);
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/primary", "/secondary", "/unknown", "/forbidden"]);
  });

  it.each([408, 429, 500, 502, 503, 504])("retries HTTP %i, then succeeds", async (status) => {
    let n = 0;
    const { calls } = mockFetch(on("GET", "/", () => (++n < 3 ? { status } : { body: { ok: true } })));
    expect(await settle(fetchJson("https://h/x", {}))).toEqual({ ok: true });
    expect(calls).toHaveLength(3);
  });

  it("retries network errors and gives up after 3 attempts", async () => {
    const { calls } = mockFetch(on("GET", "/", new TypeError("fetch failed")));
    await expect(settle(fetchJson("https://h/x", {}))).rejects.toThrow("fetch failed");
    expect(calls).toHaveLength(3);
  });

  it("surfaces the last HTTP error once retries are exhausted", async () => {
    mockFetch(on("GET", "/", { status: 503, body: "down" }));
    await expect(settle(fetchJson("https://h/x", {}))).rejects.toMatchObject({ status: 503 });
  });

  it("passes method, headers and body through", async () => {
    const { calls } = mockFetch(on("POST", "/p", { body: {} }));
    await fetchJson("https://h/p", { method: "POST", headers: { "X-A": "1" }, body: JSON.stringify({ a: 1 }) });
    expect(calls[0]).toMatchObject({ method: "POST", headers: { "x-a": "1" }, body: { a: 1 } });
  });
});
