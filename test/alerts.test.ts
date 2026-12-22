import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALERT_COOLDOWN_MS, ALERT_RETRY_MS, Alerter } from "../src/alerts.ts";
import { log } from "../src/log.ts";
import { Store } from "../src/store.ts";
import { FakeChat, testConfig } from "./helpers.ts";

const T0 = Date.parse("2026-12-22T03:27:00Z"); // 04:27 in Zurich
const MIN = 60_000;

describe("Alerter", () => {
  let store: Store;
  let chat: FakeChat;
  let now: number;
  let stop: () => void;
  const dms = (user = "u-romain") => chat.posts.filter((p) => p.channelId === `dm/${user}`).map((p) => p.message);
  const alerter = (alerts: Record<string, unknown> | null = { notify: ["@romain.galland"] }, locale = "fr", version?: string) =>
    new Alerter(testConfig({ ...(alerts && { alerts }), locale }), store, chat, { now: () => new Date(now), version });
  const started = (a: Alerter) => {
    stop = a.start();
    return a;
  };

  beforeEach(() => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    store = new Store(":memory:");
    chat = new FakeChat();
    chat.users.set("u-romain", "romain.galland").set("u-jane", "jane.doe");
    now = T0;
    stop = () => {};
  });
  afterEach(() => {
    stop();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("tells the people to notify about each error, in direct messages, with its details", async () => {
    const a = started(alerter({ notify: ["romain.galland", "jane.doe"] }));
    log.error("cannot reach kChat to check the custom emojis", { err: new TypeError("fetch failed") });
    await a.flush();
    const text = ["🚨 **issue-notifier** : cannot reach kChat to check the custom emojis", "Le 22.12 04:27", "```", '{"err":{"name":"TypeError","message":"fetch failed"}}', "```"].join("\n");
    expect(dms()).toEqual([text]);
    expect(dms("u-jane")).toEqual([text]);
  });

  it("only tells about warnings when asked to", async () => {
    const quiet = started(alerter());
    log.warn("request failed, retrying");
    await quiet.flush();
    expect(dms()).toEqual([]);
    stop();
    const loud = started(alerter({ notify: ["romain.galland"], level: "warn" }, "en"));
    log.warn("request failed, retrying");
    await loud.flush();
    expect(dms()).toEqual(["🚨 **issue-notifier**: request failed, retrying\nAt 22/12, 04:27"]);
  });

  it("does nothing without people to notify", async () => {
    const a = alerter(null);
    a.start()();
    log.error("boom");
    a.record("error", "boom");
    await a.flush();
    expect(store.pendingAlerts()).toEqual([]);
    expect(chat.posts).toEqual([]);
  });

  it("tells a problem at most once an hour, then how many times it happened since", async () => {
    const a = started(alerter());
    log.error("reconcile failed for repository", { repo: "acme/widgets" });
    await a.flush();
    for (const m of [10, 20, 30]) {
      now = T0 + m * MIN;
      log.error("reconcile failed for repository", { repo: "acme/gadgets" });
      await a.flush();
    }
    expect(dms()).toHaveLength(1);
    now = T0 + ALERT_COOLDOWN_MS;
    await a.flush();
    expect(dms()[1]).toBe(["🚨 **issue-notifier** : reconcile failed for repository", "3 fois, du 22.12 04:37 au 22.12 04:57", "```", '{"repo":"acme/gadgets"}', "```"].join("\n"));
    // Quiet for an hour after its last alert: forgotten, the next one is told right away.
    now = T0 + 3 * ALERT_COOLDOWN_MS;
    log.error("something else");
    await a.flush();
    expect(store.pendingAlerts()).toEqual([]);
    expect(store["db"].prepare("SELECT msg FROM alerts").all()).toEqual([{ msg: "something else" }]);
    log.error("reconcile failed for repository");
    await a.flush();
    expect(dms().at(-1)).toBe("🚨 **issue-notifier** : reconcile failed for repository\nLe 22.12 07:27");
  });

  it("keeps the alerts kChat cannot take, and sends them once it answers, from the next run too", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const down = vi.spyOn(chat, "createPost").mockRejectedValue(new TypeError("fetch failed"));
    let a = started(alerter());
    log.error("cannot resolve kChat channel", { channel: "github-issues" });
    now = T0 + MIN;
    log.error("cannot resolve kChat channel", { channel: "github-issues" });
    await a.flush();
    // The failure to send is not alerted about itself.
    expect(store.pendingAlerts()).toMatchObject([{ msg: "cannot resolve kChat channel", count: 2 }]);
    // The bot exits, starts again, kChat answers.
    stop();
    down.mockRestore();
    now = T0 + 13 * MIN;
    a = started(alerter());
    await a.flush();
    expect(dms()).toEqual([["🚨 **issue-notifier** : cannot resolve kChat channel", "2 fois, du 22.12 04:27 au 22.12 04:28", "```", '{"channel":"github-issues"}', "```"].join("\n")]);
    // A run that keeps going retries on its own.
    const again = vi.spyOn(chat, "createPost").mockRejectedValue(new TypeError("fetch failed"));
    log.error("pull request sync failed");
    await a.flush();
    expect(dms()).toHaveLength(1);
    again.mockRestore();
    const retried = vi.spyOn(a, "flush");
    vi.advanceTimersByTime(ALERT_RETRY_MS);
    expect(retried).toHaveBeenCalledTimes(1);
    await retried.mock.results[0]!.value;
    expect(dms()).toHaveLength(2);
  });

  it("sends what happened elsewhere while sending in a next round, but nothing of the sending itself", async () => {
    const a = started(alerter());
    const post = chat.createPost.bind(chat);
    // Work going on outside the sending, failing while it is under way.
    let release!: () => void;
    const elsewhere = new Promise<void>((r) => (release = r)).then(() => log.error("history replay failed"));
    let first = true;
    vi.spyOn(chat, "createPost").mockImplementation(async (channel, message) => {
      if (first) {
        first = false;
        release();
        await elsewhere;
        log.error("sending failed somehow");
      }
      return post(channel, message);
    });
    log.error("reconcile failed for issue");
    await a.flush();
    expect(dms().map((m) => m.split("\n")[0])).toEqual(["🚨 **issue-notifier** : reconcile failed for issue", "🚨 **issue-notifier** : history replay failed"]);
    expect(store.pendingAlerts()).toEqual([]);
  });

  it("counts what happens to a problem while it is being sent for the next alert, from then on", async () => {
    const a = started(alerter());
    const post = chat.createPost.bind(chat);
    let release!: () => void;
    const elsewhere = new Promise<void>((r) => (release = r)).then(() => {
      now = T0 + 5 * MIN;
      log.error("reconcile failed for issue");
    });
    let first = true;
    vi.spyOn(chat, "createPost").mockImplementation(async (channel, message) => {
      if (first) {
        first = false;
        release();
        await elsewhere;
      }
      return post(channel, message);
    });
    log.error("reconcile failed for issue");
    await a.flush();
    expect(dms()).toHaveLength(1);
    now = T0 + 5 * MIN + ALERT_COOLDOWN_MS;
    await a.flush();
    expect(dms()[1]).toBe("🚨 **issue-notifier** : reconcile failed for issue\nLe 22.12 04:32");
  });

  it("skips recipients kChat does not know, and sends nothing without any", async () => {
    const a = started(alerter({ notify: ["ghost", "romain.galland"] }));
    log.error("boom");
    await a.flush();
    expect(dms()).toHaveLength(1);
    stop();
    const none = started(alerter({ notify: ["ghost"] }));
    log.error("bang");
    await none.flush();
    expect(store.pendingAlerts()).toMatchObject([{ msg: "bang", count: 1 }]);
  });

  it("cuts long details short", async () => {
    const a = started(alerter());
    log.error("boom", { body: "x".repeat(2000) });
    await a.flush();
    const details = dms()[0]!.split("\n")[3]!;
    expect(details).toHaveLength(801);
    expect(details.endsWith("…")).toBe(true);
  });

  it("dates problems by the clock by default", async () => {
    vi.spyOn(chat, "createPost").mockRejectedValue(new TypeError("fetch failed"));
    const a = new Alerter(testConfig({ alerts: { notify: ["romain.galland"] } }), store, chat);
    const before = Date.now();
    a.record("error", "boom");
    await a.flush();
    expect(store.pendingAlerts()[0]!.firstAt).toBeGreaterThanOrEqual(before);
  });

  describe("deployments", () => {
    const notes = (v: string, label = "notes de version") => `[${label}](https://github.com/R-Gld/issue-notifier/releases/tag/v${v})`;
    const run = async (version: string | undefined, locale = "fr") => {
      stop();
      const a = started(alerter({ notify: ["romain.galland"] }, locale, version));
      await a.flush();
      a.started();
      await a.flush();
      return a;
    };

    it("tells about a new version once the bot has started, once", async () => {
      stop();
      const a = started(alerter({ notify: ["romain.galland"] }, "fr", "1.14.0"));
      await a.flush();
      expect(dms()).toEqual([]); // not started yet: it may still exit
      a.started();
      await a.flush();
      expect(dms()).toEqual([`🚀 **issue-notifier** : **1.14.0** déployé · ${notes("1.14.0")}`]);
      await run("1.14.0"); // a restart
      expect(dms()).toHaveLength(1);
      await run("1.14.1", "en");
      expect(dms()[1]).toBe(`🚀 **issue-notifier**: updated from 1.14.0 to **1.14.1** · ${notes("1.14.1", "release notes")}`);
    });

    it("tells nothing of a local run or a branch build", async () => {
      for (const version of [undefined, "dev", "main", "pr-28"]) await run(version);
      expect(dms()).toEqual([]);
      expect(store.meta("toldVersion")).toBeNull();
    });

    it("tells once kChat answers, and with the alerts due", async () => {
      const down = vi.spyOn(chat, "createPost").mockRejectedValue(new TypeError("fetch failed"));
      const a = await run("1.14.0");
      log.error("cannot resolve kChat channel");
      await a.flush();
      expect(store.meta("toldVersion")).toBeNull();
      down.mockRestore();
      await a.flush();
      expect(dms().map((m) => m.split("\n")[0])).toEqual([`🚀 **issue-notifier** : **1.14.0** déployé · ${notes("1.14.0")}`, "🚨 **issue-notifier** : cannot resolve kChat channel"]);
      expect(store.meta("toldVersion")).toBe("1.14.0");
    });

    it("tells nobody without people to notify", async () => {
      stop();
      const warn = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      const a = alerter(null, "fr", "1.14.0");
      a.started();
      await a.flush();
      expect(chat.posts).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it("stops listening when stopped", async () => {
    const a = started(alerter());
    stop();
    log.error("after stop");
    await a.flush();
    expect(store.pendingAlerts()).toEqual([]);
  });
});
