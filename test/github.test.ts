import { afterEach, describe, expect, it, vi } from "vitest";
import { GitHub, type PrActivity } from "../src/github.ts";
import { HttpError } from "../src/http.ts";
import { mockFetch, on } from "./fetch-mock.ts";
import { fixture, OTHER_REPO, REPO } from "./helpers.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const API = "https://api.github.com";
const issue1201 = fixture("issue-1201");
const actor = (login: string, type = "User") => ({ login, type });
const xref = (repo: string, number: number, state: string, merged_at: string | null, extra: Record<string, unknown> = {}) => ({
  event: "cross-referenced",
  created_at: "2026-10-18T10:00:00Z",
  actor: actor("rob-dev"),
  source: {
    issue: {
      number,
      title: `PR ${number}`,
      html_url: `https://github.com/${repo}/pull/${number}`,
      state,
      user: actor("rob-dev"),
      repository: { full_name: repo },
      pull_request: { merged_at },
      ...extra,
    },
  },
});
const page = (n: number, make: (i: number) => object) => Array.from({ length: n }, (_, i) => make(i));

describe("GitHub client", () => {
  const gh = new GitHub(() => [REPO, OTHER_REPO], "ghp_x");

  it("authenticates when a token is set, and only then", async () => {
    const { calls } = mockFetch(on("GET", "/issues/1201", { body: { ...issue1201, repository_url: `${API}/repos/${REPO}` } }));
    await gh.getIssue(REPO, 1201);
    await new GitHub(() => [REPO]).getIssue(REPO, 1201);
    expect(calls[0]!.headers).toMatchObject({ authorization: "Bearer ghp_x", accept: "application/vnd.github+json" });
    expect(calls[1]!.headers.authorization).toBeUndefined();
  });

  describe("getIssue", () => {
    it("returns the issue snapshot", async () => {
      mockFetch(on("GET", `/repos/${REPO}/issues/1201`, { body: { ...issue1201, repository_url: `${API}/repos/${REPO}` } }));
      expect(await gh.getIssue(REPO, 1201)).toEqual({
        kind: "issue",
        issue: expect.objectContaining({ number: 1201, state: "open", assignees: ["alice-dev"], labels: ["bug"] }),
      });
    });

    it("tells pull requests apart", async () => {
      mockFetch(on("GET", "/issues/7", { body: { ...issue1201, number: 7, pull_request: {}, repository_url: `${API}/repos/${REPO}` } }));
      expect(await gh.getIssue(REPO, 7)).toEqual({ kind: "pull_request" });
    });

    it("detects transfers through the redirect to another repository, whatever the case", async () => {
      mockFetch(
        on("GET", "/issues/1", { body: { ...issue1201, repository_url: `${API}/repos/acme/elsewhere` } }),
        on("GET", "/issues/2", { body: { ...issue1201, repository_url: `${API}/repos/ACME/Widgets` } }),
      );
      expect(await gh.getIssue(REPO, 1)).toEqual({ kind: "transferred" });
      expect((await gh.getIssue(REPO, 2)).kind).toBe("issue");
    });

    it.each([404, 410])("treats HTTP %i as deleted", async (status) => {
      mockFetch(on("GET", "/issues/", { status }));
      expect(await gh.getIssue(REPO, 1)).toEqual({ kind: "deleted" });
    });

    it("does not treat an auth or rate-limit error as a deletion", async () => {
      mockFetch(on("GET", "/issues/", { status: 403, body: "rate limit" }));
      await expect(gh.getIssue(REPO, 1)).rejects.toMatchObject({ status: 403 });
    });
  });

  it("lists every open issue across pages, without pull requests", async () => {
    const { calls } = mockFetch(
      on("GET", /&page=1$/, { body: page(100, (i) => ({ ...issue1201, number: i + 1, pull_request: i % 2 ? {} : undefined })) }),
      on("GET", /&page=2$/, { body: page(3, (i) => ({ ...issue1201, number: 101 + i })) }),
    );
    const open = await gh.listOpenIssues(OTHER_REPO);
    expect(open).toHaveLength(53);
    expect(open.at(-1)!.number).toBe(103);
    expect(calls.map((c) => c.url)).toEqual([
      `${API}/repos/${OTHER_REPO}/issues?state=open&per_page=100&page=1`,
      `${API}/repos/${OTHER_REPO}/issues?state=open&per_page=100&page=2`,
    ]);
  });

  describe("linkedPrs", () => {
    it("keeps PRs of configured repositories, with their state, across timeline pages", async () => {
      mockFetch(
        on("GET", "/timeline?per_page=100&page=1", {
          body: [
            xref(REPO, 10, "open", null),
            xref(OTHER_REPO.toUpperCase(), 11, "closed", "2026-10-19T00:00:00Z"),
            xref(REPO, 12, "closed", null),
            xref("someone/fork", 13, "open", null),
            ...page(96, () => ({ event: "subscribed", created_at: "2026-10-18T00:00:00Z", actor: actor("x") })),
          ],
        }),
        on("GET", "/timeline?per_page=100&page=2", {
          body: [
            // An issue (not a PR) mentioning this one, and the same PR referenced twice.
            xref(REPO, 14, "open", null, { pull_request: undefined }),
            xref(REPO, 10, "open", null),
          ],
        }),
      );
      expect(await gh.linkedPrs(REPO, 1201)).toEqual([
        { repo: REPO, number: 10, title: "PR 10", url: `https://github.com/${REPO}/pull/10`, state: "open" },
        { repo: OTHER_REPO, number: 11, title: "PR 11", url: `https://github.com/${OTHER_REPO.toUpperCase()}/pull/11`, state: "merged" },
        { repo: REPO, number: 12, title: "PR 12", url: `https://github.com/${REPO}/pull/12`, state: "closed" },
      ]);
    });

    it("keeps same-numbered PRs of different repositories apart", async () => {
      mockFetch(on("GET", "/timeline", { body: [xref(REPO, 10, "open", null), xref(OTHER_REPO, 10, "open", null)] }));
      expect((await gh.linkedPrs(REPO, 1)).map((p) => p.repo)).toEqual([REPO, OTHER_REPO]);
    });
  });

  describe("history", () => {
    it("normalises every supported timeline event, oldest first", async () => {
      const at = (m: number) => `2026-10-18T10:${String(m).padStart(2, "0")}:00Z`;
      mockFetch(
        on("GET", "/timeline", {
          body: [
            { event: "reopened", created_at: at(20), actor: actor("rob-dev") },
            { event: "commented", created_at: at(1), user: actor("outside-user"), body: "hi", html_url: "c1" },
            { event: "commented", created_at: at(2), user: actor("ghost-body"), body: null },
            { event: "assigned", created_at: at(3), actor: actor("rob-dev"), assignee: actor("alice-dev") },
            { event: "unassigned", created_at: at(4), actor: actor("rob-dev"), assignee: actor("alice-dev") },
            { event: "labeled", created_at: at(5), actor: actor("rob-dev"), label: { name: "bug" } },
            { event: "unlabeled", created_at: at(6), actor: actor("rob-dev"), label: { name: "bug" } },
            { event: "renamed", created_at: at(7), actor: actor("rob-dev"), rename: { from: "a", to: "b" } },
            { event: "issue_type_added", created_at: at(8), actor: actor("rob-dev"), issue_type: { name: "Bug" } },
            { event: "issue_type_changed", created_at: at(9), actor: actor("rob-dev"), issue_type: { name: "Feature" } },
            { event: "issue_type_removed", created_at: at(10), actor: actor("rob-dev"), issue_type: { name: "Feature" } },
            { event: "milestoned", created_at: at(11), actor: actor("rob-dev"), milestone: { title: "v2" } },
            { event: "demilestoned", created_at: at(12), actor: actor("rob-dev"), milestone: { title: "v2" } },
            { event: "closed", created_at: at(13), actor: actor("rob-dev"), state_reason: "not_planned" },
            { ...xref(REPO, 10, "open", null), created_at: at(14) },
          ],
        }),
      );
      const h = await gh.history(REPO, 1201);
      expect(h.map((e) => e.at)).toEqual([...h.map((e) => e.at)].sort());
      expect(h.map(({ at: _at, ...e }) => e)).toEqual([
        { actor: "outside-user", kind: "commented", body: "hi", url: "c1" },
        { actor: "ghost-body", kind: "commented", body: null, url: "" },
        { actor: "rob-dev", kind: "assigned", assignee: "alice-dev" },
        { actor: "rob-dev", kind: "unassigned", assignee: "alice-dev" },
        { actor: "rob-dev", kind: "labeled", label: "bug" },
        { actor: "rob-dev", kind: "unlabeled", label: "bug" },
        { actor: "rob-dev", kind: "renamed", from: "a", to: "b" },
        { actor: "rob-dev", kind: "typed", type: "Bug" },
        { actor: "rob-dev", kind: "typed", type: "Feature" },
        { actor: "rob-dev", kind: "typed", type: null },
        { actor: "rob-dev", kind: "milestoned", milestone: "v2" },
        { actor: "rob-dev", kind: "milestoned", milestone: null },
        { actor: "rob-dev", kind: "closed", stateReason: "not_planned" },
        { actor: "rob-dev", kind: "pr_linked", pr: expect.objectContaining({ repo: REPO, number: 10 }) },
        { actor: "rob-dev", kind: "reopened" },
      ]);
    });

    it("reads events missing their details as unset", async () => {
      const at = "2026-10-18T10:00:00Z";
      mockFetch(
        on("GET", "/timeline", {
          body: [
            { event: "issue_type_added", created_at: at, actor: actor("rob-dev") },
            { event: "milestoned", created_at: at, actor: actor("rob-dev") },
            { event: "closed", created_at: at, actor: actor("rob-dev") },
          ],
        }),
      );
      expect((await gh.history(REPO, 1)).map(({ at: _at, ...e }) => e)).toEqual([
        { actor: "rob-dev", kind: "typed", type: null },
        { actor: "rob-dev", kind: "milestoned", milestone: null },
        { actor: "rob-dev", kind: "closed", stateReason: null },
      ]);
    });

    it("skips bots, ghosts, undated, incomplete and unsupported events", async () => {
      mockFetch(
        on("GET", "/timeline", {
          body: [
            { event: "commented", created_at: "2026-10-18T10:00:00Z", user: actor("dependabot[bot]"), body: "x" },
            { event: "commented", created_at: "2026-10-18T10:00:00Z", user: actor("ci", "Bot"), body: "x" },
            { event: "labeled", created_at: "2026-10-18T10:00:00Z", actor: null, label: { name: "x" } },
            { event: "labeled", actor: actor("rob-dev"), label: { name: "x" } },
            { event: "labeled", created_at: "2026-10-18T10:00:00Z", actor: actor("rob-dev") },
            { event: "assigned", created_at: "2026-10-18T10:00:00Z", actor: actor("rob-dev"), assignee: null },
            { event: "renamed", created_at: "2026-10-18T10:00:00Z", actor: actor("rob-dev") },
            { event: "subscribed", created_at: "2026-10-18T10:00:00Z", actor: actor("rob-dev") },
            { event: "committed", sha: "abc" },
            xref("someone/fork", 13, "open", null),
          ],
        }),
      );
      expect(await gh.history(REPO, 1)).toEqual([]);
    });
  });

  it("never follows the redirect of a transferred issue's timeline", async () => {
    const { calls } = mockFetch(on("GET", "/timeline", { status: 301, body: { url: `${API}/repositories/1/issues/9/timeline` } }));
    await expect(gh.history(REPO, 9)).rejects.toMatchObject({ status: 301 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.redirect).toBe("manual");
    await expect(gh.linkedPrs(REPO, 9)).rejects.toMatchObject({ status: 301 });
  });

  describe("duplicateOf", () => {
    it("needs a token and makes no request without one", async () => {
      const { calls } = mockFetch();
      expect(await new GitHub(() => [REPO]).duplicateOf(REPO, 1)).toBeNull();
      expect(calls).toEqual([]);
    });

    it("reads the canonical issue through GraphQL", async () => {
      const { calls } = mockFetch(
        on("POST", "/graphql", {
          body: { data: { repository: { issue: { timelineItems: { nodes: [{ canonical: { number: 42 } }] } } } } },
        }),
      );
      expect(await gh.duplicateOf(OTHER_REPO, 7)).toBe(42);
      expect(calls[0]!.body).toMatchObject({ variables: { owner: "acme", name: "gadgets", n: 7 } });
    });

    it("returns null when GitHub knows no canonical issue", async () => {
      mockFetch(
        on("POST", "/graphql", { body: { data: { repository: { issue: { timelineItems: { nodes: [] } } } } } }),
      );
      expect(await gh.duplicateOf(REPO, 7)).toBeNull();
      mockFetch(on("POST", "/graphql", { body: { errors: [{ message: "nope" }] } }));
      expect(await gh.duplicateOf(REPO, 7)).toBeNull();
    });
  });
});

describe("GitHub repository lookup", () => {
  it("returns the id and the current name, following renames", async () => {
    mockFetch(
      on("GET", `/repos/${REPO}`, { body: { id: 42, full_name: "acme/widgets-next" } }),
      on("GET", "/repos/acme/gone", { status: 404 }),
      on("GET", "/repos/acme/secret", { status: 403 }),
    );
    const gh = new GitHub(() => [REPO]);
    expect(await gh.repository(REPO)).toEqual({ id: 42, fullName: "acme/widgets-next" });
    expect(await gh.repository("acme/gone")).toBeNull();
    await expect(gh.repository("acme/secret")).rejects.toThrow();
  });
});

describe("GitHub polling helpers", () => {
  it("asks only whether kept responses changed, except reads since a moving date, and logs what counted", async () => {
    const kept = new Map<string, { etag: string; body: string }>();
    const gh = new GitHub(() => [REPO], "ghp_x", { get: (u) => kept.get(u) ?? null, set: (u, etag, body) => kept.set(u, { etag, body }) });
    const { calls } = mockFetch(
      on("GET", "/issues/1201", (call) =>
        call.headers["if-none-match"] === '"i1"' ? { status: 304 } : { body: issue1201, headers: { ETag: '"i1"' } },
      ),
      on("GET", "since=", { body: [], headers: { ETag: '"s"' } }),
    );
    await gh.getIssue(REPO, 1201);
    expect(await gh.getIssue(REPO, 1201)).toMatchObject({ kind: "issue", issue: { number: 1201 } });
    expect(calls[1]!.headers["if-none-match"]).toBe('"i1"');
    await gh.listUpdatedIssues(REPO, "2026-11-01T10:00:00Z");
    await gh.listUpdatedIssues(REPO, "2026-11-01T10:00:00Z");
    expect(calls.slice(2).map((c) => c.headers["if-none-match"])).toEqual([undefined, undefined]);
    expect([...kept.keys()]).toEqual([`${API}/repos/${REPO}/issues/1201`]);

    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    gh.logUsage();
    gh.logUsage();
    const logged = out.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);
    expect(logged).toEqual([
      expect.objectContaining({ msg: "GitHub REST requests in the last hour", requests: 4, unchanged: 1, counted: 3 }),
      expect.objectContaining({ requests: 0, unchanged: 0, counted: 0 }),
    ]);
  });

  it("lists issues of any state updated since a time, without pull requests", async () => {
    const page = Array.from({ length: 100 }, (_, i) => ({ ...issue1201, number: i + 1 }));
    const { calls } = mockFetch(
      on("GET", "&page=1", { body: [...page.slice(0, 99), { ...issue1201, number: 100, pull_request: {} }] }),
      on("GET", "&page=2", { body: [{ ...issue1201, number: 101, state: "closed" }] }),
    );
    const issues = await new GitHub(() => [REPO]).listUpdatedIssues(REPO, "2026-11-01T10:00:00Z");
    expect(issues.map((i) => i.number)).toEqual([...page.slice(0, 99).map((i) => i.number), 101]);
    expect(calls[0]!.url).toContain("state=all&since=2026-11-01T10%3A00%3A00Z");
  });

  it("tells who opened and who closed a pull request", async () => {
    mockFetch(
      on("GET", "/issues/7", { body: { user: actor("pr-author"), closed_by: actor("alice-dev") } }),
      on("GET", "/issues/8", { body: { user: actor("pr-author") } }),
    );
    const gh = new GitHub(() => [REPO]);
    expect(await gh.pullRequestPeople(REPO, 7)).toEqual({ author: "pr-author", closedBy: "alice-dev" });
    expect(await gh.pullRequestPeople(REPO, 8)).toEqual({ author: "pr-author", closedBy: null });
  });

  describe("pullRequestActivity", () => {
    const gh = new GitHub(() => [REPO]);
    const pr = (extra: Record<string, unknown> = {}) => ({
      title: "Fix it",
      html_url: "https://github.com/Acme/Widgets/pull/5",
      state: "open",
      merged_at: null,
      draft: false,
      user: actor("Pr-Author"),
      requested_reviewers: [actor("alice-dev"), actor("copilot", "Bot")],
      mergeable: true,
      head: { sha: "abc" },
      ...extra,
    });
    /** The routes, then a CI that passed on commit `abc`. */
    const withCi = (...routes: Parameters<typeof mockFetch>) =>
      mockFetch(...routes, on("GET", "/commits/abc/check-runs?per_page=100", { body: { check_runs: [] } }), on("GET", "/commits/abc/status", { body: { state: "success" } }));

    it("sorts reviews out from the author's activity", async () => {
      withCi(
        on("GET", "/pulls/5", { body: pr() }),
        on("GET", "/issues/5/timeline", {
          body: [
            { event: "committed", author: { date: "2026-12-01T09:00:00Z" }, committer: { date: "2026-12-09T09:00:00Z" } },
            { event: "reviewed", user: actor("rob-dev"), state: "CHANGES_REQUESTED", submitted_at: "2026-12-02T09:00:00Z" },
            { event: "reviewed", user: actor("alice-dev"), state: "commented", submitted_at: "2026-12-01T12:00:00Z" },
            { event: "reviewed", user: actor("pr-author"), state: "commented", submitted_at: "2026-12-03T09:00:00Z" },
            { event: "reviewed", user: actor("copilot", "Bot"), state: "commented", submitted_at: "2026-12-04T09:00:00Z" },
            { event: "reviewed", user: actor("rob-dev"), state: "approved" },
            { event: "commented", user: actor("rob-dev"), created_at: "2026-12-05T09:00:00Z" },
            { event: "commented", user: actor("pr-author"), created_at: "2026-12-02T10:00:00Z" },
            { event: "review_requested", actor: actor("pr-author"), created_at: "2026-12-01T08:00:00Z" },
            { event: "head_ref_force_pushed", actor: actor("pr-author"), created_at: "2026-12-02T11:00:00Z" },
            { event: "ready_for_review", actor: actor("pr-author"), created_at: "2026-12-01T07:00:00Z" },
            { event: "ready_for_review", actor: actor("pr-author"), created_at: "2026-12-01T06:00:00Z" },
            { event: "labeled", actor: actor("pr-author"), created_at: "2026-12-09T09:00:00Z" },
          ],
        }),
      );
      expect(await gh.pullRequestActivity(REPO, 5)).toEqual({
        title: "Fix it",
        url: "https://github.com/Acme/Widgets/pull/5",
        state: "open",
        draft: false,
        author: "Pr-Author",
        requestedReviewers: ["alice-dev"],
        reviews: [
          { user: "alice-dev", state: "commented", at: "2026-12-01T12:00:00Z" },
          { user: "rob-dev", state: "changes_requested", at: "2026-12-02T09:00:00Z" },
        ],
        rerequests: [],
        authorActiveAt: "2026-12-03T09:00:00Z",
        readyAt: "2026-12-01T07:00:00Z",
        autoMerge: null,
        closed: null,
        conflict: false,
        ciFailed: false,
      });
    });

    it("lists open pull requests, page after page, bots left out", async () => {
      const pull = (n: number, extra: Record<string, unknown> = {}) => ({
        number: n,
        title: `PR ${n}`,
        html_url: `https://github.com/Acme/Widgets/pull/${n}`,
        user: actor("rob-dev"),
        created_at: "2026-12-01T00:00:00Z",
        ...extra,
      });
      const { calls } = withCi(
        on("GET", "/pulls?state=open&per_page=100&page=1", { body: [pull(1, { draft: true }), pull(2, { user: actor("dependabot[bot]", "Bot") }), ...Array.from({ length: 98 }, (_, i) => pull(10 + i))] }),
        on("GET", "/pulls?state=open&per_page=100&page=2", { body: [pull(3)] }),
      );
      const open = await gh.openPullRequests(REPO);
      expect(open).toHaveLength(100);
      expect(open[0]).toEqual({ number: 1, title: "PR 1", url: "https://github.com/Acme/Widgets/pull/1", draft: true, author: "rob-dev", createdAt: "2026-12-01T00:00:00Z" });
      expect(open.at(-1)).toMatchObject({ number: 3, draft: false });
      expect(calls).toHaveLength(2);
    });

    it("tells who turned auto-merge on, while it stays on", async () => {
      const ev = (event: string, login: string, at: string) => ({ event, actor: actor(login), created_at: at });
      const timelines: Record<string, object[]> = {
        "31": [ev("auto_merge_enabled", "herve-er", "2026-12-14T14:39:44Z")],
        // Real: rebase chosen, turned off, then merge chosen.
        "32": [
          ev("auto_rebase_enabled", "R-Gld", "2026-12-11T12:48:10Z"),
          ev("auto_merge_disabled", "R-Gld", "2026-12-11T12:48:34Z"),
          ev("auto_squash_enabled", "R-Gld", "2026-12-11T12:50:31Z"),
        ],
        "33": [ev("auto_merge_enabled", "herve-er", "2026-12-11T14:58:39Z"), ev("auto_merge_disabled", "herve-er", "2026-12-14T13:02:32Z")],
        "34": [{ event: "auto_merge_enabled", actor: null, created_at: "2026-12-01T00:00:00Z" }, { ...ev("auto_merge_enabled", "copilot", "2026-12-02T00:00:00Z"), actor: actor("copilot", "Bot") }],
      };
      withCi(
        on("GET", /\/pulls\/\d+$/, { body: pr() }),
        on("GET", /\/issues\/(\d+)\/timeline/, (c) => ({ body: timelines[/issues\/(\d+)/.exec(c.url)![1]!] })),
      );
      const auto = async (n: number) => (await gh.pullRequestActivity(REPO, n))!.autoMerge;
      expect(await auto(31)).toEqual({ by: "herve-er", at: "2026-12-14T14:39:44Z" });
      expect(await auto(32)).toEqual({ by: "R-Gld", at: "2026-12-11T12:50:31Z" });
      expect(await auto(33)).toBeNull();
      expect(await auto(34)).toBeNull();
    });

    it("counts each kind of author activity on its own", async () => {
      const timelines: Record<string, object[]> = {
        "11": [{ event: "committed", author: { date: "2026-12-01T00:00:00Z" }, parents: [{}] }, { event: "committed" }],
        // A rebase: commits rewritten and force-pushed, author dates unchanged; then develop merged in.
        "12": [
          { event: "committed", author: { date: "2026-12-01T00:00:00Z" }, committer: { date: "2026-12-05T00:00:00Z" } },
          { event: "head_ref_force_pushed", actor: actor("pr-author"), created_at: "2026-12-05T00:00:01Z" },
          { event: "committed", author: { date: "2026-12-06T00:00:00Z" }, committer: { date: "2026-12-06T00:00:00Z" }, parents: [{}, {}] },
        ],
        "13": [{ event: "review_requested", actor: actor("pr-author"), created_at: "2026-12-03T00:00:00Z" }],
        "14": [{ event: "review_requested", actor: actor("rob-dev"), created_at: "2026-12-03T00:00:00Z" }],
        "15": [{ event: "ready_for_review", actor: actor("pr-author") }],
      };
      withCi(
        on("GET", /\/pulls\/\d+$/, { body: pr() }),
        on("GET", /\/issues\/(\d+)\/timeline/, (c) => ({ body: timelines[/issues\/(\d+)/.exec(c.url)![1]!] })),
      );
      const active = async (n: number) => (await gh.pullRequestActivity(REPO, n))!.authorActiveAt;
      expect(await active(11)).toBe("2026-12-01T00:00:00Z");
      expect(await active(12)).toBe("2026-12-01T00:00:00Z");
      expect(await active(13)).toBe("2026-12-03T00:00:00Z");
      expect(await active(14)).toBeNull();
      expect(await gh.pullRequestActivity(REPO, 15)).toMatchObject({ authorActiveAt: null, readyAt: null });
    });

    it("tells whose review is asked again, by whom and when, not the first requests", async () => {
      const ask = (reviewer: ReturnType<typeof actor> | null, by: string, at: string) => ({ event: "review_requested", actor: actor(by), requested_reviewer: reviewer, created_at: at });
      const reviewed = (login: string, state: string, at: string) => ({ event: "reviewed", user: actor(login), state, submitted_at: at });
      withCi(
        on("GET", "/pulls/5", { body: pr() }),
        on("GET", "/issues/5/timeline", {
          body: [
            // The first requests: nobody had reviewed yet.
            ask(actor("Rob-Dev"), "pr-author", "2026-12-01T08:00:00Z"),
            ask(actor("alice-dev"), "pr-author", "2026-12-01T08:00:00Z"),
            reviewed("rob-dev", "CHANGES_REQUESTED", "2026-12-02T09:00:00Z"),
            // Asked again after reviewing, by the author then by someone else; alice never reviewed.
            ask(actor("Rob-Dev"), "pr-author", "2026-12-03T09:00:00Z"),
            ask(actor("alice-dev"), "pr-author", "2026-12-03T09:00:00Z"),
            ask(actor("rob-dev"), "jane-gh", "2026-12-04T09:00:00Z"),
            // A team (no reviewer), a bot (its reviews never count), and a request with no actor.
            ask(null, "pr-author", "2026-12-05T09:00:00Z"),
            ask(actor("copilot", "Bot"), "pr-author", "2026-12-05T09:00:00Z"),
            { event: "review_requested", actor: null, requested_reviewer: actor("rob-dev"), created_at: "2026-12-05T09:00:00Z" },
          ],
        }),
      );
      expect((await gh.pullRequestActivity(REPO, 5))!.rerequests).toEqual([
        { reviewer: "Rob-Dev", by: "pr-author", at: "2026-12-03T09:00:00Z" },
        { reviewer: "rob-dev", by: "jane-gh", at: "2026-12-04T09:00:00Z" },
      ]);
    });

    it("tells who merged or closed the PR, and when", async () => {
      const end = (event: string, login: string, at: string) => ({ event, actor: actor(login), created_at: at });
      const timelines: Record<string, object[]> = {
        "21": [end("merged", "ClementKunz", "2026-12-14T07:51:26Z"), end("closed", "ClementKunz", "2026-12-14T07:51:26Z")],
        "22": [end("closed", "rob-dev", "2026-12-01T00:00:00Z"), end("reopened", "rob-dev", "2026-12-02T00:00:00Z"), end("closed", "alice-dev", "2026-12-03T00:00:00Z")],
        "23": [end("closed", "rob-dev", "2026-12-01T00:00:00Z"), end("reopened", "rob-dev", "2026-12-02T00:00:00Z")],
        "24": [{ event: "closed", actor: null, created_at: "2026-12-01T00:00:00Z" }],
      };
      const states: Record<string, Record<string, unknown>> = {
        "21": { state: "closed", merged_at: "2026-12-14T07:51:26Z" },
        "22": { state: "closed" },
        "23": { state: "open" },
        "24": { state: "closed" },
      };
      withCi(
        on("GET", /\/pulls\/(\d+)$/, (c) => ({ body: pr(states[/pulls\/(\d+)/.exec(c.url)![1]!]) })),
        on("GET", /\/issues\/(\d+)\/timeline/, (c) => ({ body: timelines[/issues\/(\d+)/.exec(c.url)![1]!] })),
      );
      const closed = async (n: number) => (await gh.pullRequestActivity(REPO, n))!.closed;
      expect(await closed(21)).toEqual({ by: "ClementKunz", at: "2026-12-14T07:51:26Z" });
      expect(await closed(22)).toEqual({ by: "alice-dev", at: "2026-12-03T00:00:00Z" });
      expect(await closed(23)).toBeNull();
      expect(await closed(24)).toBeNull();
    });

    it("tells merged, closed and draft pull requests, and missing ones", async () => {
      withCi(
        on("GET", "/pulls/6", { body: pr({ state: "closed", merged_at: "2026-12-01T00:00:00Z", requested_reviewers: undefined }) }),
        on("GET", "/pulls/7", { body: pr({ state: "closed", draft: undefined }) }),
        on("GET", "/pulls/8", { body: pr({ draft: true }) }),
        on("GET", "/pulls/9", { status: 404 }),
        on("GET", "/pulls/10", { status: 403 }),
        on("GET", "/timeline", { body: [{ event: "ready_for_review", actor: actor("pr-author") }] }),
      );
      expect(await gh.pullRequestActivity(REPO, 6)).toMatchObject({ state: "merged", requestedReviewers: [], authorActiveAt: null });
      expect(await gh.pullRequestActivity(REPO, 7)).toMatchObject({ state: "closed", draft: false });
      expect(await gh.pullRequestActivity(REPO, 8)).toMatchObject({ state: "open", draft: true });
      expect(await gh.pullRequestActivity(REPO, 9)).toBeNull();
      await expect(gh.pullRequestActivity(REPO, 10)).rejects.toThrow();
    });

    describe("conflicts and CI", () => {
      const timeline = on("GET", "/timeline", { body: [] });
      const activity = (n: number) => gh.pullRequestActivity(REPO, n) as Promise<PrActivity>;

      it("tells a conflict from a PR GitHub is still checking", async () => {
        withCi(on("GET", "/pulls/1", { body: pr({ mergeable: false }) }), on("GET", "/pulls/2", { body: pr({ mergeable: null }) }), on("GET", "/pulls/3", { body: pr({ mergeable: undefined }) }), timeline);
        expect(await activity(1)).toMatchObject({ conflict: true });
        expect(await activity(2)).toMatchObject({ conflict: null });
        expect(await activity(3)).toMatchObject({ conflict: null });
      });

      it("fails the CI on a failed or timed out check, or a failed status, each check by its last run", async () => {
        const checks = (...conclusions: Array<string | null>) => ({ body: { check_runs: conclusions.map((conclusion) => ({ conclusion })) } });
        const { calls } = mockFetch(
          on("GET", /\/pulls\/\d+$/, (c) => ({ body: pr({ head: { sha: `sha${/pulls\/(\d+)/.exec(c.url)![1]}` } }) })),
          timeline,
          on("GET", "/commits/sha1/check-runs", checks("success", "failure")),
          on("GET", "/commits/sha2/check-runs", checks(null, "timed_out")),
          on("GET", "/commits/sha3/check-runs", checks("success", "cancelled", "skipped", "neutral", null)),
          on("GET", "/commits/sha3/status", { body: { state: "failure" } }),
          on("GET", "/commits/sha4/check-runs", checks()),
          on("GET", "/commits/sha4/status", { body: { state: "pending" } }),
        );
        expect(await activity(1)).toMatchObject({ ciFailed: true });
        expect(await activity(2)).toMatchObject({ ciFailed: true });
        expect(await activity(3)).toMatchObject({ ciFailed: true });
        expect(await activity(4)).toMatchObject({ ciFailed: false });
        // A failed check is enough: the statuses are not read.
        expect(calls.filter((c) => c.url.includes("/status"))).toHaveLength(2);
      });

      it("reads neither on drafts nor on merged or closed PRs", async () => {
        const { calls } = mockFetch(
          on("GET", "/pulls/1", { body: pr({ draft: true, mergeable: false }) }),
          on("GET", "/pulls/2", { body: pr({ state: "closed", merged_at: "2026-12-01T00:00:00Z", mergeable: null }) }),
          on("GET", "/pulls/3", { body: pr({ state: "closed", mergeable: false }) }),
          timeline,
        );
        for (const n of [1, 2, 3]) expect(await activity(n)).toMatchObject({ conflict: false, ciFailed: false });
        expect(calls.filter((c) => c.url.includes("/commits/"))).toEqual([]);
      });

      it("counts a CI it may not read as passed, and says so once", async () => {
        const warn = vi.spyOn(process.stderr, "write").mockReturnValue(true);
        const fresh = new GitHub(() => [REPO]);
        mockFetch(
          on("GET", "/pulls/1", { body: pr() }),
          on("GET", "/pulls/2", { body: pr({ head: { sha: "def" } }) }),
          on("GET", "/pulls/3", { body: pr({ head: { sha: "boom" } }) }),
          timeline,
          on("GET", "/commits/abc/check-runs", { status: 403 }),
          on("GET", "/commits/def/check-runs", { body: { check_runs: [] } }),
          on("GET", "/commits/def/status", { status: 404 }),
          on("GET", "/commits/boom/check-runs", { status: 401 }),
        );
        expect(await fresh.pullRequestActivity(REPO, 1)).toMatchObject({ ciFailed: false });
        expect(await fresh.pullRequestActivity(REPO, 2)).toMatchObject({ ciFailed: false });
        expect(warn.mock.calls.filter(([line]) => String(line).includes("cannot read the CI"))).toHaveLength(1);
        await expect(fresh.pullRequestActivity(REPO, 3)).rejects.toBeInstanceOf(HttpError);
      });
    });
  });
});
