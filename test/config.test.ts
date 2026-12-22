import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildConfig, findRepo, loadConfig } from "../src/config.ts";
import { OTHER_REPO, REPO, testConfig } from "./helpers.ts";

describe("config", () => {
  it("applies defaults, global events and per-repository overrides", () => {
    const config = testConfig({
      events: { labeled: true },
      repos: [
        { repo: REPO, channel: "widgets" },
        { repo: OTHER_REPO, channel: "gadgets", kchatTeam: "hardware", events: { labeled: false, renamed: true } },
      ],
    });
    const [widgets, gadgets] = config.repos;
    expect(widgets).toMatchObject({ kchatTeam: "acme", channel: "widgets", sharedChannel: false });
    expect(widgets!.events).toMatchObject({ commented: true, labeled: true, renamed: false });
    expect(gadgets).toMatchObject({ kchatTeam: "hardware", sharedChannel: false });
    expect(gadgets!.events).toMatchObject({ commented: true, labeled: false, renamed: true });
    expect(findRepo(config, "ACME/Gadgets")).toBe(gadgets);
    expect(findRepo(config, "acme/unknown")).toBeUndefined();
  });

  it("alerts people only when configured, about errors by default", () => {
    expect(testConfig().alerts).toBeNull();
    expect(testConfig().locale).toBe("fr");
    expect(testConfig({ alerts: { notify: ["@romain.galland", "jane"] } }).alerts).toEqual({ notify: ["romain.galland", "jane"], level: "error" });
    expect(testConfig({ alerts: { notify: ["jane"], level: "warn" } }).alerts).toMatchObject({ level: "warn" });
    expect(() => testConfig({ alerts: { notify: [] } })).toThrow();
    expect(() => testConfig({ alerts: { notify: ["jane"], level: "info" } })).toThrow();
  });

  it("follows pull request channels only when configured, with defaults", () => {
    expect(testConfig().pullRequests).toBeNull();
    const config = testConfig({
      pullRequests: {
        channels: ["desktop-prs", { channel: "hw-prs", kchatTeam: "hardware", locale: "en", repos: ["Acme/Firmware", "acme/boards"] }],
        remindAfterDays: 3,
      },
    });
    expect(config.pullRequests).toEqual({
      channels: [
        // By default, the configured repositories: never any PR the token can read.
        { kchatTeam: "acme", channel: "desktop-prs", locale: "fr", repos: ["acme/widgets"] },
        { kchatTeam: "hardware", channel: "hw-prs", locale: "en", repos: ["acme/firmware", "acme/boards"] },
      ],
      remindAfterDays: 3,
      cron: "0 9-17 * * 1-5",
      lookbackDays: 30,
      statusIcons: {},
      monthlyReport: true,
      recapCron: "0 9 * * 1-5",
    });
    expect(() => testConfig({ pullRequests: { channels: [] } })).toThrow();
    expect(() => testConfig({ pullRequests: { channels: ["x"], remindAfterDays: 0.5 } })).toThrow();
    expect(() => testConfig({ pullRequests: { channels: [{ channel: "x", repos: [] }] } })).toThrow();
    expect(() => testConfig({ pullRequests: { channels: [{ channel: "x", repos: ["no-owner"] }] } })).toThrow();
  });

  it("enables the slash command with its tokens only, one per command", () => {
    const env = { KCHAT_TOKEN: "t" };
    const file = { kchat: { url: "https://chat.example.com", team: "acme" }, repos: [{ repo: REPO, channel: "c" }] };
    expect(buildConfig(file, env).kchat.commandTokens).toEqual([]);
    expect(buildConfig(file, { ...env, KCHAT_COMMAND_TOKEN: "" }).kchat.commandTokens).toEqual([]);
    expect(buildConfig(file, { ...env, KCHAT_COMMAND_TOKEN: "abc" }).kchat.commandTokens).toEqual(["abc"]);
    expect(buildConfig(file, { ...env, KCHAT_COMMAND_TOKEN: " abc , def ,," }).kchat.commandTokens).toEqual(["abc", "def"]);
  });

  it("uses GitHub's icons unless told otherwise", () => {
    expect(testConfig().icons).toBe("github");
    expect(testConfig({ icons: "emoji" }).icons).toBe("emoji");
    expect(() => testConfig({ icons: "octicons" })).toThrow();
  });

  it("flags channels shared by several repositories", () => {
    const config = testConfig({
      repos: [
        { repo: REPO, channel: "issues" },
        { repo: OTHER_REPO, channel: "Issues" },
        { repo: "acme/gizmos", channel: "issues", kchatTeam: "other" },
      ],
    });
    expect(config.repos.map((r) => r.sharedChannel)).toEqual([true, true, false]);
  });

  it("runs without webhooks when no secret is set", () => {
    const file = { kchat: { url: "https://chat.example.com", team: "acme" }, repos: [{ repo: REPO, channel: "c" }] };
    expect(buildConfig(file, { KCHAT_TOKEN: "t" }).github.webhookSecret).toBeUndefined();
    expect(buildConfig(file, { KCHAT_TOKEN: "t", GITHUB_WEBHOOK_SECRET: "" }).github.webhookSecret).toBeUndefined();
  });

  it("rejects an empty or duplicated repository list", () => {
    expect(() => testConfig({ repos: [] })).toThrow();
    expect(() => testConfig({ repos: [{ repo: REPO, channel: "a" }, { repo: REPO.toUpperCase(), channel: "b" }] })).toThrow(
      /only be listed once/,
    );
  });

  it("normalises the team mapping and the chat URL", () => {
    const config = testConfig({ team: { "Rob-Dev": "@rob.dev", "alice-dev": "alice.dev" }, kchat: { url: "https://chat.example.com//", team: "acme" } });
    expect([...config.team]).toEqual([
      ["rob-dev", "rob.dev"],
      ["alice-dev", "alice.dev"],
    ]);
    expect(config.kchat.url).toBe("https://chat.example.com");
  });

  it("accepts an empty team and events section", () => {
    const config = testConfig({ team: null, events: null });
    expect(config.team.size).toBe(0);
    expect(config.repos[0]!.events.commented).toBe(true);
  });

  it("rejects invalid repositories, events and a missing chat token", () => {
    expect(() => testConfig({ repos: [{ repo: "not-a-repo", channel: "a" }] })).toThrow(/owner\/name/);
    expect(() => testConfig({ repos: [{ repo: REPO, channel: "" }] })).toThrow();
    expect(() => testConfig({ events: { typo: true } })).toThrow();
    const file = { kchat: { url: "https://c.example", team: "t" }, repos: [{ repo: REPO, channel: "c" }] };
    expect(() => buildConfig(file, { GITHUB_WEBHOOK_SECRET: "s" })).toThrow(/KCHAT_TOKEN/);
    expect(buildConfig(file, { KCHAT_TOKEN: "t", GITHUB_WEBHOOK_SECRET: "s", GITHUB_TOKEN: "" }).github.token).toBeUndefined();
  });

  it("loads the YAML file named by CONFIG_PATH, and the shipped example is valid", () => {
    const dir = mkdtempSync(join(tmpdir(), "issue-notifier-"));
    try {
      const path = join(dir, "c.yml");
      writeFileSync(path, "kchat:\n  url: https://c.example\n  team: t\nrepos:\n  - repo: a/b\n    channel: c\nteam:\n");
      const env = { KCHAT_TOKEN: "t", GITHUB_WEBHOOK_SECRET: "s", PORT: "8080" };
      const config = loadConfig({ ...env, CONFIG_PATH: path });
      expect(config.repos[0]).toMatchObject({ repo: "a/b", kchatTeam: "t" });
      expect(config.port).toBe(8080);
      expect(config.reconcile).toEqual({ cron: "0 6 * * *", timezone: "Europe/Zurich" });
      expect(() => loadConfig({ ...env, CONFIG_PATH: new URL("../config.example.yml", import.meta.url).pathname })).not.toThrow();
      // Without CONFIG_PATH: config.yml in the working directory, absent from the repository.
      expect(() => loadConfig(env)).toThrow(/config\.yml/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defaults to English and lets repositories pick their language", () => {
    const file = { kchat: { url: "https://c.example", team: "t" }, repos: [{ repo: REPO, channel: "a" }, { repo: OTHER_REPO, channel: "b", locale: "fr" }] };
    const env = { KCHAT_TOKEN: "t", GITHUB_WEBHOOK_SECRET: "s" };
    expect(buildConfig(file, env).repos.map((r) => r.locale)).toEqual(["en", "fr"]);
    expect(buildConfig({ ...file, locale: "fr" }, env).repos.map((r) => r.locale)).toEqual(["fr", "fr"]);
    expect(() => buildConfig({ ...file, locale: "de" }, env)).toThrow();
  });
});
