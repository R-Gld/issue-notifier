import { sign } from "@octokit/webhooks-methods";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Notifier } from "../src/notifier.ts";
import { PrFollowUp } from "../src/prs.ts";
import { createApp } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { FakeChat, FakeGitHub, fixture, REPO, testConfig, user } from "./helpers.ts";

const SECRET = "s3cret";
let base: string;
let close: () => void;
let chat: FakeChat;
let notifier: Notifier;
let store: Store;

beforeEach(async () => {
  chat = new FakeChat();
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  store = new Store(":memory:");
  notifier = new Notifier(testConfig(), store, chat, new FakeGitHub(), { historyDelayMs: 0 });
  const server = createApp({ secret: SECRET, notifier, store });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterEach(() => {
  close();
  vi.restoreAllMocks();
});

async function deliver(body: unknown, opts: { secret?: string; delivery?: string; event?: string } = {}) {
  const raw = JSON.stringify(body);
  return fetch(`${base}/webhook`, {
    method: "POST",
    body: raw,
    headers: {
      "x-github-event": opts.event ?? "issues",
      "x-github-delivery": opts.delivery ?? crypto.randomUUID(),
      "x-hub-signature-256": await sign(opts.secret ?? SECRET, raw),
    },
  });
}

const opened = { action: "opened", issue: fixture("issue-1201"), sender: user("outside-user"), repository: { full_name: REPO } };
const settle = () => notifier.enqueue("wait", async () => {});

describe("webhook endpoint", () => {
  it("serves a health check", async () => {
    expect((await fetch(`${base}/health`)).status).toBe(200);
  });

  it("rejects bad signatures", async () => {
    expect((await deliver(opened, { secret: "wrong" })).status).toBe(401);
    await settle();
    expect(chat.posts).toEqual([]);
  });

  it("logs the address the proxy saw, not one the client forged", async () => {
    const warn = vi.mocked(process.stderr.write);
    const ips = () => warn.mock.calls.map(([l]) => JSON.parse(String(l))).filter((l) => l.msg === "invalid webhook signature").map((l) => l.ip);
    const raw = JSON.stringify(opened);
    const headers = { "x-github-event": "issues", "x-hub-signature-256": "sha256=00" };
    await fetch(`${base}/webhook`, { method: "POST", body: raw, headers: { ...headers, "x-forwarded-for": "6.6.6.6, 203.0.113.7" } });
    await fetch(`${base}/webhook`, { method: "POST", body: raw, headers: { ...headers, "x-forwarded-for": " " } });
    await fetch(`${base}/webhook`, { method: "POST", body: raw, headers });
    expect(ips()).toEqual(["203.0.113.7", "127.0.0.1", "127.0.0.1"]);
  });

  it("accepts a signed event and ignores redeliveries", async () => {
    expect((await deliver(opened, { delivery: "d1" })).status).toBe(202);
    expect((await deliver(opened, { delivery: "d1" })).status).toBe(200);
    await settle();
    expect(chat.roots()).toHaveLength(1);
  });

  it("answers pings and ignores other repositories", async () => {
    expect((await deliver({ zen: "hi" }, { event: "ping" })).status).toBe(200);
    expect((await deliver({ ...opened, repository: { full_name: "other/repo" } })).status).toBe(202);
    await settle();
    expect(chat.posts).toEqual([]);
  });

  it("accepts events of a repository renamed since its id was learned", async () => {
    expect((await deliver({ ...opened, repository: { id: 42, full_name: REPO } })).status).toBe(202);
    expect((await deliver({ ...opened, repository: { id: 42, full_name: "acme/renamed" } })).status).toBe(202);
    expect((await deliver({ ...opened, repository: { id: 7, full_name: "acme/unknown" } })).status).toBe(202);
    await settle();
    expect(chat.roots()).toHaveLength(1);
  });

  it("only serves the webhook and health endpoints", async () => {
    expect((await fetch(`${base}/`)).status).toBe(404);
    expect((await fetch(`${base}/webhook`)).status).toBe(404);
    expect((await fetch(`${base}/health?x=1`)).status).toBe(200);
    expect((await fetch(`${base}/webhook/`, { method: "POST" })).status).toBe(404);
  });

  it("rejects missing signatures and signatures of another body", async () => {
    const raw = JSON.stringify(opened);
    const headers = { "x-github-event": "issues", "x-github-delivery": "d" };
    expect((await fetch(`${base}/webhook`, { method: "POST", body: raw, headers })).status).toBe(401);
    const forged = { ...headers, "x-hub-signature-256": await sign(SECRET, "{}") };
    expect((await fetch(`${base}/webhook`, { method: "POST", body: raw, headers: forged })).status).toBe(401);
    expect((await fetch(`${base}/webhook`, { method: "POST", body: raw, headers: { ...headers, "x-hub-signature-256": "garbage" } })).status).toBe(401);
    // An empty signature makes the check itself throw: still a refusal.
    expect((await fetch(`${base}/webhook`, { method: "POST", body: raw, headers: { ...headers, "x-hub-signature-256": "" } })).status).toBe(401);
  });

  it("rejects oversized and malformed payloads", async () => {
    const big = "x".repeat(6 * 1024 * 1024);
    const res = await fetch(`${base}/webhook`, { method: "POST", body: big, headers: { "x-hub-signature-256": "sha256=x" } }).catch(
      () => null,
    );
    // The server may cut the connection before answering 413.
    if (res) expect(res.status).toBe(413);
    // Without a signature the body is not even read.
    const unsigned = await fetch(`${base}/webhook`, { method: "POST", body: big }).catch(() => null);
    if (unsigned) expect(unsigned.status).toBe(401);
    const raw = "not json";
    const headers = { "x-github-event": "issues", "x-github-delivery": "d2", "x-hub-signature-256": await sign(SECRET, raw) };
    expect((await fetch(`${base}/webhook`, { method: "POST", body: raw, headers })).status).toBe(400);
  });

  it("accepts any configured repository whatever its case", async () => {
    expect((await deliver({ ...opened, repository: { full_name: REPO.toUpperCase() } })).status).toBe(202);
    await settle();
    expect(chat.roots()).toHaveLength(1);
  });

  it("processes events without a delivery id, without deduplicating them", async () => {
    const raw = JSON.stringify(opened);
    const headers = { "x-github-event": "issues", "x-hub-signature-256": await sign(SECRET, raw) };
    expect((await fetch(`${base}/webhook`, { method: "POST", body: raw, headers })).status).toBe(202);
    expect((await fetch(`${base}/webhook`, { method: "POST", body: raw, headers })).status).toBe(202);
    // Nor an event name: accepted, and ignored as an unknown event.
    const unnamed = { "x-hub-signature-256": await sign(SECRET, raw) };
    expect((await fetch(`${base}/webhook`, { method: "POST", body: raw, headers: unnamed })).status).toBe(202);
    const noRepo = JSON.stringify({ action: "opened" });
    const h2 = { "x-github-event": "issues", "x-hub-signature-256": await sign(SECRET, noRepo) };
    expect((await fetch(`${base}/webhook`, { method: "POST", body: noRepo, headers: h2 })).status).toBe(202);
    await settle();
    expect(chat.roots()).toHaveLength(1);
  });

  it("lets GitHub redeliver an event whose processing failed", async () => {
    chat.failAt = 0;
    expect((await deliver(opened, { delivery: "d3" })).status).toBe(202);
    await settle();
    expect(chat.roots()).toHaveLength(0);
    expect((await deliver(opened, { delivery: "d3" })).status).toBe(202);
    await settle();
    expect(chat.roots()).toHaveLength(1);
    expect((await deliver(opened, { delivery: "d3" })).status).toBe(200);
  });
});

describe("without a webhook secret", () => {
  it("only serves the health check", async () => {
    const server = createApp({ notifier, store });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      expect((await fetch(`${url}/health`)).status).toBe(200);
      const raw = JSON.stringify(opened);
      const res = await fetch(`${url}/webhook`, { method: "POST", body: raw, headers: { "x-hub-signature-256": await sign("any", raw) } });
      expect(res.status).toBe(404);
    } finally {
      server.close();
    }
  });
});

describe("PR status slash command", () => {
  const TOKEN = "cmd-token";
  let url: string;
  let stop: () => void;
  let prs: PrFollowUp;

  const ask = (fields: Record<string, string>) =>
    fetch(`${url}/kchat/command`, {
      method: "POST",
      body: new URLSearchParams(fields),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });

  beforeEach(async () => {
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    prs = new PrFollowUp(testConfig({ pullRequests: { channels: ["desktop-prs"] } }), store, chat, new FakeGitHub());
    const server = createApp({ secret: SECRET, notifier, store, command: { tokens: ["alias-token", TOKEN], prs } });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    stop = () => server.close();
  });
  afterEach(() => stop());

  it("acknowledges to the user alone, then sends the status as a direct message", async () => {
    const res = await ask({ token: TOKEN, user_id: "u-jane", user_name: "jane.doe", command: "/desktop-pr-status", text: "" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ response_type: "ephemeral", text: "📬 L'état de tes PR t'attend en message privé." });
    await vi.waitFor(() => expect(chat.posts.at(-1)).toMatchObject({ channelId: "dm/u-jane", message: expect.stringContaining("Rien à reviewer") }));
  });

  it("takes a request without text for one without argument", async () => {
    const res = await ask({ token: TOKEN, user_id: "u-jane", user_name: "jane.doe" });
    expect(((await res.json()) as { text: string }).text).toBe("📬 L'état de tes PR t'attend en message privé.");
    await vi.waitFor(() => expect(chat.posts.at(-1)).toMatchObject({ channelId: "dm/u-jane", message: expect.stringContaining("Tes pull requests") }));
  });

  it("passes the command's argument, and answers the usage to one it does not take", async () => {
    const res = await ask({ token: TOKEN, user_id: "u-jane", user_name: "jane.doe", command: "/prs", text: "what now" });
    expect(await res.json()).toEqual({
      response_type: "ephemeral",
      text: "Utilisation : `/prs` pour tes PR, `/prs @quelqu'un` pour les siennes, `/prs équipe` pour celles de toute l'équipe, `/prs stats` pour tes stats, `/prs recap on` ou `off` pour ton récap du matin.",
    });
    const team = await ask({ token: TOKEN, user_id: "u-jane", user_name: "jane.doe", text: "équipe" });
    expect(((await team.json()) as { text: string }).text).toBe("📬 L'état de tes PR t'attend en message privé.");
    await vi.waitFor(() => expect(chat.posts.at(-1)).toMatchObject({ channelId: "dm/u-jane", message: expect.stringContaining("de l'équipe") }));
    // Without the command's name, the usage names the usual one.
    const usage = await ask({ token: TOKEN, user_id: "u-jane", user_name: "jane.doe", text: "?" });
    expect(((await usage.json()) as { text: string }).text).toContain("`/desktop-pr-status équipe`");
  });

  it("accepts the token of every command running it", async () => {
    const res = await ask({ token: "alias-token", user_id: "u-jane", user_name: "jane.doe", command: "/pr-status", text: "" });
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(chat.posts.at(-1)).toMatchObject({ channelId: "dm/u-jane" }));
  });

  it("refuses wrong or missing tokens, and requests without a user", async () => {
    expect((await ask({ token: "nope", user_id: "u", user_name: "x" })).status).toBe(401);
    expect((await ask({ token: "cmd-tokeN", user_id: "u", user_name: "x" })).status).toBe(401);
    expect((await ask({ user_id: "u", user_name: "x" })).status).toBe(401);
    expect((await ask({ token: TOKEN, user_name: "x" })).status).toBe(400);
    expect((await ask({ token: TOKEN, user_id: "u" })).status).toBe(400);
    expect(chat.posts).toEqual([]);
  });

  it("rejects oversized requests", async () => {
    const res = await fetch(`${url}/kchat/command`, { method: "POST", body: "x".repeat(6 * 1024 * 1024) }).catch(() => null);
    if (res) expect(res.status).toBe(413);
  });

  it("is off without a command token", async () => {
    const res = await fetch(`${base}/kchat/command`, { method: "POST", body: new URLSearchParams({ token: TOKEN, user_id: "u", user_name: "x" }) });
    expect(res.status).toBe(404);
  });
});

