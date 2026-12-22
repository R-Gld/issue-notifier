import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toSnapshot, type GhIssue } from "../src/domain.ts";
import { resolveIcons } from "../src/icons.ts";
import { PostMissingError } from "../src/kchat.ts";
import { MAX_PR_REFS, Notifier } from "../src/notifier.ts";
import { Store } from "../src/store.ts";
import { FakeChat, FakeGitHub, fixture, OTHER_REPO, REPO, testConfig, user } from "./helpers.ts";

const repository = { full_name: REPO };
const issue1201 = fixture("issue-1201");
const issue1202 = fixture("issue-1202");
const pr1210 = fixture<{ number: number; title: string; body: string; html_url: string; user: { login: string } }>("pr-1210");

let chat: FakeChat;
let github: FakeGitHub;
let store: Store;
let notifier: Notifier;

function setup(config = testConfig()) {
  chat = new FakeChat();
  github = new FakeGitHub().addIssue(toSnapshot(issue1201)).addIssue(toSnapshot({ ...issue1202, state: "open", state_reason: null }));
  store = new Store(":memory:");
  notifier = new Notifier(config, store, chat, github, { historyDelayMs: 0 });
}

const issues = (action: string, issue: GhIssue, extra: Record<string, unknown> = {}) =>
  notifier.handleEvent("issues", { action, issue, sender: user("rob-dev"), repository, ...extra });

const comment = (issue: GhIssue, login: string, body: string) =>
  notifier.handleEvent("issue_comment", {
    action: "created",
    issue,
    comment: { body, html_url: `${issue.html_url}#c`, user: user(login) },
    sender: user(login),
    repository,
  });

const pullRequest = (action: string, extra: Record<string, unknown> = {}) =>
  notifier.handleEvent("pull_request", {
    action,
    pull_request: { ...pr1210, state: action === "closed" ? "closed" : "open", merged: false, ...extra },
    sender: user("rob-dev"),
    repository,
  });

beforeEach(() => setup());
afterEach(() => vi.restoreAllMocks());

describe("issue events", () => {
  it("creates a thread on open without replying", async () => {
    await issues("opened", issue1201);
    expect(chat.roots()).toHaveLength(1);
    expect(chat.roots()[0]!.message).toContain("#1201");
    expect(chat.posts).toHaveLength(1);
  });

  it("creates the thread lazily, then replies in it", async () => {
    await comment(issue1201, "outside-user", "Any news?");
    const [root] = chat.roots();
    expect(chat.replies(root!.id)).toEqual([expect.stringContaining("Any news?")]);
  });

  it("keeps the root in sync and only replies for enabled events", async () => {
    await issues("opened", issue1201);
    const root = chat.roots()[0]!;
    await issues("labeled", { ...issue1201, labels: [{ name: "bug" }, { name: "linux" }] }, { label: { name: "linux" } });
    expect(root.message).toContain("`linux`");
    expect(chat.replies(root.id)).toEqual([]);

    await issues("assigned", { ...issue1201, assignees: [{ login: "alice-dev" }, { login: "rob-dev" }] }, { assignee: user("rob-dev") });
    expect(root.message).toContain("Assignees : @alice.dev, @rob.dev");
    expect(chat.replies(root.id)).toEqual(["👤 @rob.dev s'est assigné l'issue"]);
  });

  it("honours events disabled in the config", async () => {
    setup(testConfig({ events: { commented: false, renamed: true } }));
    await comment(issue1201, "outside-user", "hello");
    await issues("edited", { ...issue1201, title: "New title" }, { changes: { title: { from: issue1201.title } } });
    const root = chat.roots()[0]!;
    expect(root.message).toContain("New title");
    expect(chat.replies(root.id)).toEqual([expect.stringContaining("✏️ Titre modifié")]);
  });

  it("ignores bots and comments on pull requests", async () => {
    await notifier.handleEvent("issues", { action: "opened", issue: issue1201, sender: user("github-actions[bot]", "Bot"), repository });
    await comment({ ...issue1201, pull_request: {} }, "outside-user", "hi");
    await comment(issue1201, "dependabot[bot]", "hi");
    expect(chat.posts).toEqual([]);
  });

  it("resolves the canonical issue when closed as duplicate", async () => {
    github.duplicates.set(1201, 1202);
    await issues("closed", { ...issue1201, state: "closed", state_reason: "duplicate" });
    const root = chat.roots()[0]!;
    expect(root.message).toContain("🔁 Doublon de #1202");
    expect(chat.replies(root.id)).toEqual([expect.stringMatching(/^🔁 Fermée comme doublon de #1202/)]);

    // Later triage changes keep the duplicate target.
    await issues("labeled", { ...issue1201, state: "closed", state_reason: "duplicate", labels: [] }, { label: { name: "x" } });
    expect(root.message).toContain("🔁 Doublon de #1202");
  });

  it("strikes the thread when the issue is transferred", async () => {
    await issues("opened", issue1201);
    await issues("transferred", issue1201, { changes: { new_repository: { full_name: "acme/other" } } });
    expect(chat.roots()[0]!.message).toMatch(/~~\[#1201\][\s\S]*➡️ Transférée/);
  });

  it("does not open a thread for an issue that leaves before it ever had one", async () => {
    await issues("transferred", issue1201, { changes: { new_repository: { full_name: "acme/other" } } });
    await issues("deleted", issue1201);
    expect(chat.posts).toEqual([]);
  });

  it("recreates the thread when its root post was deleted", async () => {
    await issues("opened", issue1201);
    chat.deleted.add(chat.roots()[0]!.id);
    await comment(issue1201, "outside-user", "still there?");
    const roots = chat.roots();
    expect(roots).toHaveLength(1);
    expect(chat.replies(roots[0]!.id)).toHaveLength(1);
  });

  it("serialises concurrent events so an issue gets a single thread", async () => {
    await Promise.all([
      notifier.enqueue("a", () => issues("opened", issue1201)),
      notifier.enqueue("b", () => comment(issue1201, "outside-user", "hi")),
    ]);
    expect(chat.roots()).toHaveLength(1);
  });
});

describe("pull request events", () => {
  it("links a PR once, then reports its merge", async () => {
    await pullRequest("opened");
    await pullRequest("edited");
    const root = chat.roots()[0]!;
    expect(root.message).toContain("#1202");
    expect(root.message).toContain("PRs liées : [#1210](https://github.com/acme/widgets/pull/1210) (🟢 ouverte)");
    expect(chat.replies(root.id)).toEqual([expect.stringMatching(/^🔀 PR liée : #1210 fix\(gui\)/)]);

    // The ref may be gone from the body by merge time: the stored link still counts.
    await pullRequest("closed", { merged: true, body: "" });
    expect(root.message).toContain("(🟣 mergée)");
    expect(chat.replies(root.id)).toHaveLength(2);
    expect(chat.replies(root.id)[1]).toMatch(/^🟣 PR #1210 mergée par/);
  });

  it("reports a PR closed without merge", async () => {
    await pullRequest("opened");
    await pullRequest("closed");
    expect(chat.replies(chat.roots()[0]!.id)[1]).toMatch(/^🔴 PR .* fermée sans merge/);
  });

  it("skips references that are pull requests or unknown", async () => {
    github.issues.set(1205, { kind: "pull_request" });
    await pullRequest("opened", { body: "Follow-up of #1205, see #9999" });
    expect(chat.posts).toEqual([]);
  });
});

describe("reconcile", () => {
  it("bootstraps threads for open issues, oldest first, and is idempotent", async () => {
    github.prs.set(1202, [{ repo: REPO, number: 1210, title: "fix", url: "u", state: "open" }]);
    await notifier.reconcile();
    expect(chat.roots().map((p) => p.message.split("\n")[0])).toEqual([
      expect.stringContaining("#1201"),
      expect.stringContaining("#1202"),
    ]);
    expect(chat.roots()[1]!.message).toContain("PRs liées");

    const snapshot = JSON.stringify(chat.posts);
    await notifier.reconcile();
    expect(JSON.stringify(chat.posts)).toBe(snapshot);
  });

  it("refreshes threads of issues closed or deleted while away, without replying", async () => {
    await notifier.reconcile();
    github.addIssue(toSnapshot(issue1202));
    github.issues.delete(1201);
    await notifier.reconcile();
    const [r1201, r1202] = chat.roots();
    expect(r1201!.message).toContain("🗑️ Supprimée");
    expect(r1202!.message).toContain("✅ Fermée (completed)");
    expect(chat.posts.filter((p) => p.rootId)).toEqual([]);
  });

  it("redraws the roots of closed and gone threads after a rendering change, without asking GitHub", async () => {
    await notifier.reconcile();
    github.addIssue(toSnapshot(issue1202));
    github.issues.delete(1201);
    await notifier.reconcile();

    // Restart with GitHub's icons: neither issue is open any more.
    const icons = await resolveIcons("github", chat, () => new Uint8Array(1));
    notifier = new Notifier(testConfig(), store, chat, github, { icons, historyDelayMs: 0 });
    const lookups = vi.spyOn(github, "getIssue");
    const edits = vi.spyOn(chat, "editPost");
    await notifier.reconcile();
    const [r1201, r1202] = chat.roots();
    expect(r1201!.message).toContain(":gh-trash: Supprimée");
    expect(r1202!.message).toContain(":gh-issue-closed: Fermée (completed)");
    expect(lookups).not.toHaveBeenCalled();
    expect(edits).toHaveBeenCalledTimes(2);
    expect(chat.posts.filter((p) => p.rootId)).toEqual([]);

    edits.mockClear();
    await notifier.reconcile();
    expect(edits).not.toHaveBeenCalled();
  });

  it("skips roots it cannot redraw and keeps going", async () => {
    await notifier.reconcile();
    github.addIssue(toSnapshot(issue1202));
    github.issues.delete(1201);
    await notifier.reconcile();
    const [r1201, r1202] = chat.roots();
    const icons = await resolveIcons("github", chat, () => new Uint8Array(1));
    notifier = new Notifier(testConfig(), store, chat, github, { icons, historyDelayMs: 0 });
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const edit = chat.editPost.bind(chat);
    vi.spyOn(chat, "editPost").mockImplementation(async (id, message) => {
      if (id === r1201!.id) throw new PostMissingError(id);
      if (id === r1202!.id) throw new Error("kChat unavailable");
      return edit(id, message);
    });
    await notifier.reconcile();
    expect(r1201!.message).toContain("🗑️");
    expect(r1202!.message).toContain("✅");
    expect(chat.posts.filter((p) => p.rootId)).toEqual([]);
  });

  it("leaves closed threads of another channel for their next event", async () => {
    await notifier.reconcile();
    github.addIssue(toSnapshot(issue1202));
    await notifier.reconcile();
    const moved = testConfig({ repos: [{ repo: REPO, channel: "elsewhere" }] });
    notifier = new Notifier(moved, store, chat, github, { icons: await resolveIcons("github", chat, () => new Uint8Array(1)), historyDelayMs: 0 });
    const edits = vi.spyOn(chat, "editPost");
    await notifier.reconcile();
    expect(edits).not.toHaveBeenCalledWith(chat.roots("acme/github-issues").find((p) => p.message.includes("#1202"))!.id, expect.anything());
  });
});

describe("history replay", () => {
  const history = [
    { at: "2026-10-17T06:50:00Z", actor: "rob-dev", kind: "assigned" as const, assignee: "alice-dev" },
    { at: "2026-10-17T07:00:00Z", actor: "outside-user", kind: "commented" as const, body: "Here are my logs", url: "u1" },
    { at: "2026-10-18T09:15:00Z", actor: "alice-dev", kind: "commented" as const, body: "Thanks, looking", url: "u2" },
  ];

  it("replays past events in order with their date and without mentions", async () => {
    github.histories.set(1201, history);
    await notifier.reconcile();
    const root = chat.roots().find((p) => p.message.includes("#1201"))!;
    const replies = chat.replies(root.id);
    expect(replies).toHaveLength(3);
    expect(replies[0]).toMatch(/^🕰️ _17\.10\.2026,? 08:50_\n👤 Assignée à \*\*alice-dev\*\*/);
    expect(replies[1]).toContain("Here are my logs");
    expect(replies.join("\n")).not.toContain("@");

    await notifier.reconcile();
    expect(chat.replies(root.id)).toHaveLength(3);
  });

  it("resumes where it stopped after a failure", async () => {
    github.histories.set(1201, history);
    chat.failAt = 2; // root, one history post, then a failure
    await notifier.reconcile();
    const root = chat.roots().find((p) => p.message.includes("#1201"))!;
    expect(chat.replies(root.id)).toHaveLength(1);

    await notifier.reconcile();
    expect(chat.replies(root.id).map((m) => m.split("\n")[1])).toEqual([
      expect.stringContaining("Assignée"),
      expect.stringContaining("outside-user"),
      expect.stringContaining("alice-dev"),
    ]);
  });

  it("only replays what precedes the event that created the thread", async () => {
    github.histories.set(1201, [...history, { at: "2026-10-20T10:00:00Z", actor: "outside-user", kind: "commented", body: "Any news?", url: "u3" }]);
    await notifier.handleEvent("issue_comment", {
      action: "created",
      issue: issue1201,
      comment: { body: "Any news?", html_url: "u3", user: user("outside-user"), created_at: "2026-10-20T10:00:00Z" },
      sender: user("outside-user"),
      repository,
    });
    const replies = chat.replies(chat.roots()[0]!.id);
    expect(replies).toHaveLength(4);
    expect(replies.filter((m) => m.includes("Any news?"))).toHaveLength(1);
  });
});

describe("several repositories", () => {
  const gadget = (n: number, extra: Partial<GhIssue> = {}): GhIssue => ({
    ...issue1201,
    number: n,
    title: `Gadget ${n}`,
    html_url: `https://github.com/${OTHER_REPO}/issues/${n}`,
    ...extra,
  });
  const gadgets = { full_name: OTHER_REPO };

  function setupRepos(repos: Array<Record<string, unknown>>) {
    setup(testConfig({ repos }));
    github.addIssue(toSnapshot(gadget(1201)), OTHER_REPO);
  }

  it("names the repository in titles of a shared channel", async () => {
    setupRepos([
      { repo: REPO, channel: "issues" },
      { repo: OTHER_REPO, channel: "issues" },
    ]);
    await issues("opened", issue1201);
    await notifier.handleEvent("issues", { action: "opened", issue: gadget(1201), sender: user("rob-dev"), repository: gadgets });
    const titles = chat.roots("acme/issues").map((p) => p.message.split("\n")[0]);
    expect(titles).toEqual([expect.stringContaining("[widgets#1201]"), expect.stringContaining("[gadgets#1201]")]);
  });

  it("routes each repository to its own channel and keeps same-numbered issues apart", async () => {
    setupRepos([
      { repo: REPO, channel: "widgets" },
      { repo: OTHER_REPO, channel: "gadgets" },
    ]);
    await notifier.reconcile();
    expect(chat.roots("acme/widgets").map((p) => p.message.split("\n")[0])).toEqual([
      expect.stringContaining("[#1201]"),
      expect.stringContaining("[#1202]"),
    ]);
    expect(chat.roots("acme/gadgets")).toEqual([expect.objectContaining({ message: expect.stringContaining("Gadget 1201") })]);

    await comment(issue1201, "outside-user", "widgets comment");
    const [widgetsRoot] = chat.roots("acme/widgets");
    expect(chat.replies(widgetsRoot!.id)).toEqual([expect.stringContaining("widgets comment")]);
    expect(chat.replies(chat.roots("acme/gadgets")[0]!.id)).toEqual([]);
  });

  it("ignores events of repositories that are not configured", async () => {
    await notifier.handleEvent("issues", { action: "opened", issue: issue1201, sender: user("rob-dev"), repository: { full_name: "acme/unknown" } });
    expect(chat.posts).toEqual([]);
  });

  it("links a PR of another configured repository and follows its merge", async () => {
    setupRepos([
      { repo: REPO, channel: "widgets" },
      { repo: OTHER_REPO, channel: "gadgets" },
    ]);
    const pr = { ...pr1210, number: 77, html_url: `https://github.com/${OTHER_REPO}/pull/77`, body: `Fixes ${REPO}#1202 and #1201` };
    const send = (action: string, extra: Record<string, unknown> = {}) =>
      notifier.handleEvent("pull_request", {
        action,
        pull_request: { ...pr, state: action === "closed" ? "closed" : "open", merged: false, ...extra },
        sender: user("rob-dev"),
        repository: gadgets,
      });

    await send("opened");
    const [widgetsRoot] = chat.roots("acme/widgets");
    expect(widgetsRoot!.message).toContain("PRs liées : [gadgets#77](https://github.com/acme/gadgets/pull/77) (🟢 ouverte)");
    expect(chat.replies(widgetsRoot!.id)).toEqual([expect.stringMatching(/^🔀 PR liée : gadgets#77 /)]);
    // The bare #1201 refers to the PR's own repository.
    const [gadgetsRoot] = chat.roots("acme/gadgets");
    expect(gadgetsRoot!.message).toContain("[#77](https://github.com/acme/gadgets/pull/77)");

    await send("closed", { merged: true, body: "" });
    expect(widgetsRoot!.message).toContain("(🟣 mergée)");
    expect(chat.replies(widgetsRoot!.id)[1]).toMatch(/^🟣 PR gadgets#77 mergée par/);
    expect(chat.replies(gadgetsRoot!.id)[1]).toMatch(/^🟣 PR #77 mergée par/);
  });

  it("opens a thread in the destination channel when an issue moves to another configured repository", async () => {
    setupRepos([
      { repo: REPO, channel: "widgets" },
      { repo: OTHER_REPO, channel: "gadgets" },
    ]);
    await issues("opened", issue1201);
    await issues("transferred", issue1201, {
      changes: { new_repository: { full_name: OTHER_REPO }, new_issue: gadget(31, { title: "Moved here" }) },
    });
    expect(chat.roots("acme/widgets")[0]!.message).toContain("➡️ Transférée");
    expect(chat.roots("acme/gadgets")).toEqual([expect.objectContaining({ message: expect.stringContaining("Moved here") })]);
  });

  it("recreates threads in the new channel when a repository changes channel", async () => {
    github.histories.set(1201, [{ at: "2026-10-17T07:00:00Z", actor: "outside-user", kind: "commented", body: "logs", url: "u1" }]);
    await issues("opened", issue1201);
    expect(chat.roots("acme/github-issues")).toHaveLength(1);

    const config = testConfig({ repos: [{ repo: REPO, channel: "new-home" }] });
    notifier = new Notifier(config, store, chat, github, { historyDelayMs: 0 });
    await notifier.reconcile();
    const [moved] = chat.roots("acme/new-home");
    expect(moved!.message).toContain("#1201");
    expect(chat.replies(moved!.id)).toEqual([expect.stringContaining("logs")]);
  });

  it("applies per-repository reply settings", async () => {
    setupRepos([
      { repo: REPO, channel: "widgets" },
      { repo: OTHER_REPO, channel: "gadgets", events: { commented: false } },
    ]);
    await notifier.handleEvent("issue_comment", {
      action: "created",
      issue: gadget(1201),
      comment: { body: "muted", html_url: "c", user: user("outside-user"), created_at: "2026-10-22T00:00:00Z" },
      sender: user("outside-user"),
      repository: gadgets,
    });
    await comment(issue1201, "outside-user", "shown");
    expect(chat.replies(chat.roots("acme/gadgets")[0]!.id)).toEqual([]);
    expect(chat.replies(chat.roots("acme/widgets")[0]!.id)).toEqual([expect.stringContaining("shown")]);
  });
});

describe("issue event coverage", () => {
  const enabled = testConfig({
    events: { renamed: true, labeled: true, unlabeled: true, typed: true, milestoned: true, transferred: true, deleted: true },
  });

  it("replies to every enabled triage event with the right wording", async () => {
    setup(enabled);
    await issues("opened", issue1201);
    await issues("unassigned", { ...issue1201, assignees: [] }, { assignee: user("alice-dev") });
    await issues("assigned", issue1201, { assignee: user("alice-dev") });
    await issues("unlabeled", { ...issue1201, labels: [] }, { label: { name: "bug" } });
    await issues("typed", { ...issue1201, type: { name: "Feature" } });
    await issues("untyped", { ...issue1201, type: null });
    await issues("milestoned", { ...issue1201, milestone: { title: "v2.0" } });
    await issues("demilestoned", { ...issue1201, milestone: null });
    await issues("closed", { ...issue1201, state: "closed", state_reason: "not_planned" });
    await issues("reopened", { ...issue1201, state: "open", state_reason: "reopened" });
    await issues("deleted", issue1201);
    const root = chat.roots()[0]!;
    expect(chat.replies(root.id)).toEqual([
      "👤 **alice-dev** retiré de l'issue par **rob-dev**",
      "👤 Assignée à @alice.dev par **rob-dev**",
      "🏷️ Label `bug` retiré par **rob-dev**",
      "🏷️ Type défini sur **Feature** par **rob-dev**",
      "🏷️ Type retiré par **rob-dev**",
      "🎯 Milestone **v2.0** par **rob-dev**",
      "🎯 Milestone retirée par **rob-dev**",
      "🚫 Fermée (not planned) par **rob-dev**",
      "🔓 Rouverte par **rob-dev**",
      "🗑️ Supprimée par **rob-dev**",
    ]);
    expect(root.message).toMatch(/~~\[#1201\][\s\S]*🗑️ Supprimée/);
  });

  it("only updates the root for triage events disabled by default", async () => {
    await issues("opened", issue1201);
    await issues("typed", { ...issue1201, type: { name: "Bug" } });
    await issues("milestoned", { ...issue1201, type: { name: "Bug" }, milestone: { title: "v2.0" } });
    await issues("edited", { ...issue1201, type: { name: "Bug" }, milestone: { title: "v2.0" }, title: "Renamed" }, {
      changes: { title: { from: issue1201.title } },
    });
    const root = chat.roots()[0]!;
    expect(root.message).toContain("Renamed");
    expect(root.message).toContain("Type : Bug");
    expect(root.message).toContain("Milestone : v2.0");
    expect(chat.replies(root.id)).toEqual([]);
  });

  it("does not reply when only the body was edited", async () => {
    setup(enabled);
    await issues("opened", issue1201);
    await issues("edited", issue1201, { changes: { body: { from: "old" } } });
    expect(chat.posts).toHaveLength(1);
  });

  it("refreshes the root without replying when the assignee is missing from the payload", async () => {
    await issues("opened", issue1201);
    await issues("assigned", { ...issue1201, assignees: [{ login: "rob-dev" }] });
    expect(chat.roots()[0]!.message).toContain("Assignee : @rob.dev");
    expect(chat.replies(chat.roots()[0]!.id)).toEqual([]);
  });

  it("keeps an existing thread in sync on other actions, without creating one", async () => {
    await issues("locked", issue1201);
    expect(chat.posts).toEqual([]);
    await issues("opened", issue1201);
    await issues("pinned", { ...issue1201, title: "Pinned title" });
    expect(chat.roots()[0]!.message).toContain("Pinned title");
    expect(chat.posts).toHaveLength(1);
  });

  it("follows GitHub status changes in the root, without replying", async () => {
    await issues("opened", { ...issue1201, status: { id: 2, name: "Backlog", category: "backlog" } });
    expect(chat.roots()[0]!.message).toContain("Statut : 🟢 Ouverte (backlog)");
    await issues("status_changed", { ...issue1201, status: { id: 4, name: "In progress", category: "started" } }, {
      status: { id: 4, name: "In progress", category: "started" },
      changes: { status: { from: { id: 2, name: "Backlog", category: "backlog" } } },
    });
    expect(chat.roots()[0]!.message).toContain("Statut : 🚧 Ouverte (in progress)");
    expect(chat.replies(chat.roots()[0]!.id)).toEqual([]);
  });

  it("ignores comment edits and deletions, and unknown event types", async () => {
    for (const action of ["edited", "deleted"])
      await notifier.handleEvent("issue_comment", {
        action,
        issue: issue1201,
        comment: { body: "x", html_url: "c", user: user("outside-user"), created_at: "2026-10-22T00:00:00Z" },
        sender: user("outside-user"),
        repository,
      });
    await notifier.handleEvent("star", { action: "created", repository });
    expect(chat.posts).toEqual([]);
  });

  it("closes as duplicate without a target when the lookup fails", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    github.duplicateOf = async () => {
      throw new Error("graphql down");
    };
    await issues("closed", { ...issue1201, state: "closed", state_reason: "duplicate" });
    expect(chat.roots()[0]!.message).toContain("🔁 Fermée (doublon)");
    expect(chat.replies(chat.roots()[0]!.id)).toEqual([expect.stringMatching(/^🔁 Fermée comme doublon par/)]);
  });

  it("recreates the thread when the root post vanished before an edit", async () => {
    github.histories.set(1201, [{ at: "2026-10-17T07:00:00Z", actor: "outside-user", kind: "commented", body: "logs", url: "u1" }]);
    await issues("opened", issue1201);
    chat.deleted.add(chat.roots()[0]!.id);
    const labeled = { ...issue1201, labels: [{ name: "bug" }, { name: "linux" }], updated_at: "2026-10-22T09:00:00Z" };
    await issues("labeled", labeled, { label: { name: "linux" } });
    const [fresh] = chat.roots();
    expect(fresh!.message).toContain("`linux`");
    expect(chat.replies(fresh!.id)).toEqual([expect.stringContaining("logs")]);
  });

  it("propagates chat failures so the event can be retried", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    chat.failAt = 0;
    expect(await notifier.enqueue("e", () => issues("opened", issue1201))).toBe(false);
    expect(await notifier.enqueue("e", () => issues("opened", issue1201))).toBe(true);
    expect(chat.roots()).toHaveLength(1);
  });

  it("lets other chat errors on edits and replies fail the event instead of recreating threads", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    await issues("opened", issue1201);
    chat.editPost = async () => {
      throw new Error("kChat 500");
    };
    const labeled = { ...issue1201, labels: [{ name: "linux" }] };
    expect(await notifier.enqueue("e", () => issues("labeled", labeled, { label: { name: "linux" } }))).toBe(false);
    const create = chat.createPost.bind(chat);
    chat.createPost = async (c, m, root) => {
      if (root) throw new Error("kChat 500");
      return create(c, m, root);
    };
    expect(await notifier.enqueue("e", () => comment(issue1201, "outside-user", "hi"))).toBe(false);
    expect(chat.roots()).toHaveLength(1);
  });

  it("keeps processing the queue after a failed task", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const order: string[] = [];
    const results = await Promise.all([
      notifier.enqueue("a", async () => {
        order.push("a");
        throw new Error("boom");
      }),
      notifier.enqueue("b", async () => {
        order.push("b");
      }),
    ]);
    expect(results).toEqual([false, true]);
    expect(order).toEqual(["a", "b"]);
  });
});

describe("pull request event coverage", () => {
  it("ignores bots, unsupported actions and PRs without references", async () => {
    await notifier.handleEvent("pull_request", {
      action: "opened",
      pull_request: { ...pr1210, state: "open", merged: false },
      sender: user("renovate[bot]", "Bot"),
      repository,
    });
    await pullRequest("synchronize");
    await pullRequest("labeled");
    await pullRequest("opened", { title: "chore: bump deps", body: null });
    expect(chat.posts).toEqual([]);
  });

  it("links on reopened and ready_for_review too, but only once", async () => {
    await pullRequest("ready_for_review");
    await pullRequest("reopened");
    expect(chat.replies(chat.roots()[0]!.id)).toEqual([expect.stringMatching(/^🔀 PR liée/)]);
  });

  it("does not repeat a merge already known, and reports a merge it never saw opened", async () => {
    await pullRequest("closed", { merged: true });
    await pullRequest("closed", { merged: true });
    const replies = chat.replies(chat.roots()[0]!.id);
    expect(replies).toEqual([expect.stringMatching(/^🟣 PR #1210 mergée/)]);
  });

  it("links a later reference added by editing the PR", async () => {
    await pullRequest("opened", { body: "WIP" });
    expect(chat.posts).toEqual([]);
    await pullRequest("edited", { body: "Fixes #1201" });
    expect(chat.roots()[0]!.message).toContain("#1201");
  });

  it("never turns a PR title into a link or a mention", async () => {
    await pullRequest("opened", { title: "Fix crash, see https://example.com/x and @channel" });
    const [reply] = chat.replies(chat.roots()[0]!.id);
    expect(reply).not.toMatch(/(?<!`)https?:\/\//);
    expect(reply).toContain("`https://example.com/x`");
    expect(reply).not.toMatch(/@channel/);
  });
});

describe("reconcile coverage", () => {
  it("keeps going when one repository or one issue fails", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    setup(testConfig({ repos: [{ repo: "acme/broken", channel: "x" }, { repo: REPO, channel: "github-issues" }] }));
    const list = github.listOpenIssues.bind(github);
    github.listOpenIssues = async (repo) => {
      if (repo === "acme/broken") throw new Error("403");
      return list(repo);
    };
    github.linkedPrs = async (_repo, n) => {
      if (n === 1201) throw new Error("timeline down");
      return [];
    };
    await notifier.reconcile();
    expect(chat.roots().map((p) => p.message)).toEqual([expect.stringContaining("#1202")]);
  });

  it("marks threads of transferred issues and removes those of numbers that are PRs", async () => {
    await notifier.reconcile();
    github.issues.set(1201, { kind: "transferred" });
    github.issues.set(1202, { kind: "pull_request" });
    await notifier.reconcile();
    const roots = chat.roots();
    expect(roots).toHaveLength(1);
    expect(roots[0]!.message).toContain("➡️ Transférée");
  });

  it("resolves a duplicate target once and remembers it", async () => {
    let lookups = 0;
    github.duplicateOf = async () => (++lookups, 1150);
    github.addIssue(toSnapshot({ ...issue1201, state: "closed", state_reason: "duplicate" }));
    await notifier.handleEvent("issues", { action: "labeled", issue: { ...issue1201, state: "closed", state_reason: "duplicate" }, label: { name: "x" }, sender: user("rob-dev"), repository });
    store.saveThread({ ...store.getThread({ repo: REPO, number: 1201 })!, state: "open" });
    await notifier.reconcile();
    await notifier.reconcile();
    expect(chat.roots()[0]!.message).toContain("🔁 Doublon de #1150");
    expect(lookups).toBe(1);
  });
});

describe("security regressions", () => {
  it("does not let a comment rebuild a mention, live or replayed", async () => {
    const body = "@<!--x-->channel @<!--x-->all @<!--x-->alice-dev";
    github.histories.set(1201, [{ at: "2026-10-17T07:00:00Z", actor: "outside-user", kind: "commented", body, url: "u" }]);
    await notifier.handleEvent("issue_comment", {
      action: "created",
      issue: issue1201,
      comment: { body, html_url: "c", user: user("outside-user"), created_at: "2026-10-20T10:00:00Z" },
      sender: user("outside-user"),
      repository,
    });
    const replies = chat.replies(chat.roots()[0]!.id);
    expect(replies).toHaveLength(2);
    for (const r of replies) expect(r).not.toMatch(/@(?=[\w.-])/);
  });

  it("keeps the newest issue state when deliveries arrive out of order", async () => {
    setup(testConfig({ events: { labeled: true } }));
    const at = (s: number) => `2026-10-22T10:00:0${s}Z`;
    await issues("opened", { ...issue1201, labels: [], updated_at: at(0) });
    await issues("labeled", { ...issue1201, labels: [{ name: "a" }, { name: "b" }], updated_at: at(2) }, { label: { name: "b" } });
    await issues("labeled", { ...issue1201, labels: [{ name: "a" }], updated_at: at(1) }, { label: { name: "a" } });
    const root = chat.roots()[0]!;
    expect(root.message).toContain("Labels : `a`, `b`");
    // Both events are still reported.
    expect(chat.replies(root.id)).toHaveLength(2);
    // A newer payload still wins.
    await issues("unlabeled", { ...issue1201, labels: [], updated_at: at(3) }, { label: { name: "a" } });
    expect(root.message).not.toContain("Labels");
  });

  it("follows a bounded number of issue references per PR", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    for (let n = 1; n <= 50; n++) github.addIssue(toSnapshot({ ...issue1201, number: n, html_url: `https://github.com/${REPO}/issues/${n}` }));
    const body = Array.from({ length: 50 }, (_, i) => `#${i + 1}`).join(" ");
    await pullRequest("opened", { body });
    expect(chat.roots()).toHaveLength(MAX_PR_REFS);
  });

  it("follows the issues a PR closes first, past the limit, and says which numbers it ignored", async () => {
    const warn = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    for (let n = 1; n <= 20; n++) github.addIssue(toSnapshot({ ...issue1201, number: n, html_url: `https://github.com/${REPO}/issues/${n}` }));
    // A release PR citing the PRs it ships, then the issues it closes.
    const body = `${Array.from({ length: 15 }, (_, i) => `#${i + 1}`).join(" ")}\n\nFixes #19, closes #20`;
    await pullRequest("opened", { body });
    const linked = store.issuesLinkedTo({ repo: REPO, number: 1210 }).map((r) => r.number).sort((a, b) => a - b);
    expect(linked).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 19, 20]);
    const line = warn.mock.calls.map(([l]) => JSON.parse(String(l))).find((l) => l.msg.startsWith("too many issue or PR numbers"));
    expect(line).toMatchObject({ numbers: 17, closing: 2, followed: MAX_PR_REFS, ignored: `${REPO}#9 ${REPO}#10 ${REPO}#11 ${REPO}#12 ${REPO}#13 ${REPO}#14 ${REPO}#15` });
  });
});

describe("languages", () => {
  it("writes each thread in its repository's language, including PR replies across repositories", async () => {
    setup(testConfig({ repos: [{ repo: REPO, channel: "widgets", locale: "en" }, { repo: OTHER_REPO, channel: "gadgets" }] }));
    github.addIssue(toSnapshot({ ...issue1201, html_url: `https://github.com/${OTHER_REPO}/issues/1201` }), OTHER_REPO);
    await notifier.handleEvent("pull_request", {
      action: "opened",
      pull_request: { ...pr1210, number: 5, html_url: `https://github.com/${OTHER_REPO}/pull/5`, body: `Fixes ${REPO}#1201 and #1201`, state: "open", merged: false },
      sender: user("rob-dev"),
      repository: { full_name: OTHER_REPO },
    });
    const [en] = chat.roots("acme/widgets");
    const [fr] = chat.roots("acme/gadgets");
    expect(en!.message).toContain("Status: 🟢 Open");
    expect(chat.replies(en!.id)).toEqual([expect.stringMatching(/^🔀 Linked PR: gadgets#5 /)]);
    expect(fr!.message).toContain("Statut : 🟢 Ouverte");
    expect(chat.replies(fr!.id)).toEqual([expect.stringMatching(/^🔀 PR liée : #5 /)]);
  });
});

describe("security regressions, second audit", () => {
  const snapshot1201 = () => toSnapshot(issue1201);

  it("checks the real channel of migrated threads before updating them", async () => {
    // A migrated thread: root posted in the old channel, channel unknown in the database.
    const old = await chat.createPost("acme/old-channel", "old root");
    store.saveThread({
      repo: REPO, issueNumber: 1201, channelId: null, postId: old, state: "open", duplicateOf: null, gone: null,
      rootMessage: "old root", snapshot: snapshot1201(), historyCursor: 0, historyDone: true,
    });
    await issues("edited", { ...issue1201, title: "Secret new title", updated_at: "2026-10-22T10:00:00Z" });
    expect(chat.posts.find((p) => p.id === old)!.message).toBe("old root");
    const [fresh] = chat.roots("acme/github-issues");
    expect(fresh!.message).toContain("Secret new title");
    expect(store.getThread({ repo: REPO, number: 1201 })).toMatchObject({ postId: fresh!.id, channelId: "acme/github-issues" });
  });

  it("keeps migrated threads that are in the right channel", async () => {
    const root = await chat.createPost("acme/github-issues", "old root");
    store.saveThread({
      repo: REPO, issueNumber: 1201, channelId: null, postId: root, state: "open", duplicateOf: null, gone: null,
      rootMessage: "old root", snapshot: snapshot1201(), historyCursor: 0, historyDone: true,
    });
    await issues("edited", { ...issue1201, title: "New title", updated_at: "2026-10-22T10:00:00Z" });
    expect(chat.roots()).toHaveLength(1);
    expect(chat.roots()[0]!.message).toContain("New title");
    expect(store.getThread({ repo: REPO, number: 1201 })!.channelId).toBe("acme/github-issues");
  });

  it("caps the issues a PR is linked to across edits, reconcile and closing", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    for (let n = 1; n <= 30; n++) github.addIssue(toSnapshot({ ...issue1201, number: n, html_url: `https://github.com/${REPO}/issues/${n}` }));
    // Ten references, then ten more by editing, then the PR shows up in the timeline of ten others.
    await pullRequest("opened", { body: Array.from({ length: 10 }, (_, i) => `#${i + 1}`).join(" ") });
    await pullRequest("edited", { body: Array.from({ length: 10 }, (_, i) => `#${i + 11}`).join(" ") });
    for (let n = 21; n <= 30; n++) github.prs.set(n, [{ repo: REPO, number: 1210, title: "fix", url: "u", state: "open" }]);
    await notifier.reconcile();
    expect(store.issuesLinkedTo({ repo: REPO, number: 1210 })).toHaveLength(MAX_PR_REFS);

    let reads = 0;
    const getIssue = github.getIssue.bind(github);
    github.getIssue = async (repo, n) => (reads++, getIssue(repo, n));
    await pullRequest("closed", { merged: true, body: "" });
    expect(reads).toBe(MAX_PR_REFS);
    expect(chat.posts.filter((p) => p.message.startsWith("🟣 PR #1210 mergée"))).toHaveLength(MAX_PR_REFS);
  });

  it("never replays history into the thread of an issue that left", async () => {
    // A thread whose history replay never finished.
    github.histories.set(1201, [{ at: "2026-10-17T07:00:00Z", actor: "x", kind: "commented", body: "private destination comment", url: "u" }]);
    const root = await chat.createPost("acme/github-issues", "root");
    store.saveThread({
      repo: REPO, issueNumber: 1201, channelId: "acme/github-issues", postId: root, state: "open", duplicateOf: null, gone: null,
      rootMessage: "root", snapshot: snapshot1201(), historyCursor: 0, historyDone: false,
    });
    github.issues.set(1201, { kind: "transferred" });
    await notifier.reconcile();
    await issues("transferred", issue1201, { changes: { new_repository: { full_name: "acme/private" } } });
    expect(chat.posts.map((p) => p.message).join("\n")).not.toContain("private destination comment");
    expect(chat.roots()[0]!.message).toContain("➡️ Transférée");
  });
});

describe("repository renames", () => {
  const NEW = "acme/widgets-next";
  const event = (repository: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    notifier.handleEvent("issues", { action: "labeled", issue: issue1201, label: { name: "bug" }, sender: user("rob-dev"), repository, ...extra });

  beforeEach(() => vi.spyOn(process.stderr, "write").mockReturnValue(true));

  it("follows a rename made while the service was down, without marking issues transferred", async () => {
    store.upsertLinkedPr({ repo: REPO, number: 1201 }, { repo: REPO, number: 1210, title: "fix", url: "u", state: "open" });
    await notifier.reconcile();
    const roots = chat.roots().length;

    github.repositories.set(REPO, { id: 42, fullName: NEW });
    github.addIssue(toSnapshot({ ...issue1201, html_url: `https://github.com/${NEW}/issues/1201` }), NEW);
    github.addIssue(toSnapshot({ ...issue1202, state: "open", state_reason: null }), NEW);
    await notifier.resolveRepos();
    expect(notifier.repoOf({ full_name: NEW })?.repo).toBe(NEW);
    expect(store.getThread({ repo: NEW, number: 1201 })).not.toBeNull();
    expect(store.getThread({ repo: REPO, number: 1201 })).toBeNull();
    expect(store.linkedPrs({ repo: NEW, number: 1201 }).map((p) => p.repo.toLowerCase())).toEqual([NEW]);

    await notifier.reconcile();
    expect(chat.roots()).toHaveLength(roots);
    expect(chat.roots().map((p) => p.message).join("\n")).not.toMatch(/Transférée|Supprimée/);
  });

  it("follows a rename announced by a webhook, once the repository's id is known", async () => {
    await event({ id: 42, full_name: REPO });
    const root = chat.roots()[0]!;
    await event({ id: 42, full_name: NEW });
    expect(chat.roots()).toEqual([root]);
    expect(notifier.repoOf({ full_name: NEW })?.githubId).toBe(42);
    expect(notifier.repoOf({ full_name: REPO })).toBeUndefined();
  });

  it("ignores an unknown repository, by name and by id", async () => {
    await event({ id: 42, full_name: REPO });
    expect(notifier.repoOf({ id: 7, full_name: "acme/other" })).toBeUndefined();
    expect(notifier.repoOf({ full_name: "acme/other" })).toBeUndefined();
    expect(notifier.repoOf(undefined)).toBeUndefined();
  });

  it("keeps matching by name when GitHub cannot tell", async () => {
    github.repositories.set(REPO, null);
    await notifier.resolveRepos();
    vi.spyOn(github, "repository").mockRejectedValue(new Error("GitHub down"));
    await notifier.resolveRepos();
    expect(notifier.repoOf({ full_name: REPO })?.repo).toBe(REPO);
  });
});

describe("catch-up without webhooks", () => {
  const soon = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
  /** Issue 1201 as GitHub shows it after some activity at `at`. */
  const touch = (at: string, extra: Partial<GhIssue> = {}) => github.addIssue(toSnapshot({ ...issue1201, updated_at: at, ...extra }));
  const root1201 = () => chat.roots().find((p) => p.message.includes("#1201"))!;

  beforeEach(() => vi.spyOn(process.stderr, "write").mockReturnValue(true));

  it("posts what happened since the previous run, once, as dated replies", async () => {
    await notifier.reconcile(); // first run: threads and history, then the mark
    expect(chat.posts.filter((p) => p.rootId)).toEqual([]);

    const at = soon(1);
    github.histories.set(1201, [
      { at, actor: "outside-user", kind: "commented", body: "Still broken", url: "https://github.com/acme/widgets/issues/1201#c9" },
      { at, actor: "rob-dev", kind: "assigned", assignee: "alice-dev" },
      { at, actor: "rob-dev", kind: "labeled", label: "linux" }, // labeled replies are off
    ]);
    touch(at, { assignees: [{ login: "alice-dev" }] } as Partial<GhIssue>);
    await notifier.reconcile();
    const replies = chat.replies(root1201().id);
    expect(replies).toHaveLength(2);
    expect(replies[0]).toMatch(/^🕰️ .*\n💬 \*\*outside-user\*\* a commenté :\n> Still broken/);
    expect(replies[1]).toContain("@alice.dev"); // live mention, as a webhook would
    expect(root1201().message).toContain("@alice.dev");

    await notifier.reconcile();
    expect(chat.replies(root1201().id)).toHaveLength(2);
  });

  it("does not post again what a webhook already posted", async () => {
    await notifier.reconcile();
    const at = soon(1);
    await notifier.handleEvent("issue_comment", {
      action: "created",
      issue: { ...issue1201, updated_at: at },
      comment: { body: "Live", html_url: "https://github.com/acme/widgets/issues/1201#c10", user: user("outside-user"), created_at: at },
      sender: user("outside-user"),
      repository,
    });
    await issues("closed", { ...issue1201, state: "closed", state_reason: "completed", updated_at: soon(2) });
    github.histories.set(1201, [
      { at, actor: "outside-user", kind: "commented", body: "Live", url: "https://github.com/acme/widgets/issues/1201#c10" },
      // The timeline dates the closing a few seconds after the webhook did.
      { at: soon(2.05), actor: "rob-dev", kind: "closed", stateReason: "completed" },
    ]);
    touch(soon(2), { state: "closed", state_reason: "completed" } as Partial<GhIssue>);
    await notifier.reconcile();
    expect(chat.replies(root1201().id)).toHaveLength(2);
  });

  it("reports linked PRs from their state, with who opened, merged or closed them", async () => {
    await notifier.reconcile();
    const pr = { repo: REPO, number: 1210, title: "fix", url: "https://github.com/acme/widgets/pull/1210" };
    github.prs.set(1201, [{ ...pr, state: "open" }]);
    touch(soon(1));
    await notifier.reconcile();
    expect(chat.replies(root1201().id)).toEqual([expect.stringMatching(/PR liée : #1210 fix par \*\*pr-author\*\*/)]);

    github.prs.set(1201, [{ ...pr, state: "merged" }]);
    github.prPeople.set(`${REPO}#1210`, { author: "pr-author", closedBy: "alice-dev" });
    touch(soon(2));
    await notifier.reconcile();
    expect(chat.replies(root1201().id)[1]).toMatch(/PR #1210 mergée par \*\*alice-dev\*\*/);

    github.prs.set(1201, [{ ...pr, state: "closed" }]);
    github.prPeople.set(`${REPO}#1210`, { author: "pr-author", closedBy: null });
    touch(soon(3));
    await notifier.reconcile();
    expect(chat.replies(root1201().id)[2]).toMatch(/PR #1210 fermée sans merge par \*\*pr-author\*\*/);

    github.prs.set(1201, [{ ...pr, state: "open" }]); // reopened: the webhook says nothing either
    touch(soon(4));
    await notifier.reconcile();
    expect(chat.replies(root1201().id)).toHaveLength(3);
  });

  it("opens a thread for a closed issue that got activity, like its webhook would", async () => {
    await notifier.reconcile();
    github.addIssue(toSnapshot({ ...issue1201, number: 1300, state: "closed", state_reason: "completed", updated_at: soon(1) }));
    await notifier.reconcile();
    expect(chat.roots().some((p) => p.message.includes("#1300"))).toBe(true);
  });

  it("only rescans the linked PRs of untouched issues once in a while", async () => {
    await notifier.reconcile();
    const scans = vi.spyOn(github, "linkedPrs");
    await notifier.reconcile();
    expect(scans).not.toHaveBeenCalled();

    touch(soon(1));
    await notifier.reconcile();
    expect(scans.mock.calls.map((c) => c[1])).toEqual([1201]);
  });

  it("keeps the mark when a repository fails, to catch up next time", async () => {
    await notifier.reconcile();
    const mark = store.repoSyncedAt(REPO);
    vi.spyOn(github, "listOpenIssues").mockRejectedValueOnce(new Error("GitHub down"));
    await notifier.reconcile();
    expect(store.repoSyncedAt(REPO)).toBe(mark);
  });
});

describe("pull requests sent as issues", () => {
  const prAsIssue = { ...issue1201, number: 1210, pull_request: { url: "x" } };

  it("ignores issues events about pull requests", async () => {
    await issues("milestoned", prAsIssue, { milestone: { title: "v1" } });
    await issues("opened", prAsIssue);
    expect(chat.posts).toEqual([]);
  });

  it("removes threads created for pull requests, from webhooks and from the reconcile", async () => {
    // Threads as older versions created them.
    const fake = (number: number) => {
      store.saveThread({ repo: REPO, issueNumber: number, channelId: "acme/github-issues", postId: `pr${number}`, state: "open", duplicateOf: null, gone: null, rootMessage: "x", snapshot: { ...toSnapshot(issue1201), number }, historyCursor: 0, historyDone: true });
      store.recordPosted({ repo: REPO, number }, "f", "2026-12-11T15:00:00Z");
    };
    fake(1210);
    fake(1211);
    chat.posts.push({ id: "pr1210", channelId: "acme/github-issues", message: "x" }, { id: "pr1211", channelId: "acme/github-issues", message: "x" });
    vi.spyOn(process.stderr, "write").mockReturnValue(true);

    await issues("demilestoned", prAsIssue);
    expect(store.getThread({ repo: REPO, number: 1210 })).toBeNull();
    expect(chat.deleted.has("pr1210")).toBe(true);

    vi.spyOn(github, "getIssue").mockImplementation(async (_r, n) => (n === 1211 ? { kind: "pull_request" } : { kind: "deleted" }));
    await notifier.reconcile();
    expect(store.getThread({ repo: REPO, number: 1211 })).toBeNull();
    expect(chat.deleted.has("pr1211")).toBe(true);
    expect(store.wasPosted({ repo: REPO, number: 1211 }, "f", "2026-12-11T15:00:00Z", 0)).toBe(false);
  });
});

describe("issue statuses without webhooks", () => {
  it("refreshes the status of open issues at each reconcile, without replying", async () => {
    await notifier.reconcile();
    github.addIssue(toSnapshot({ ...issue1201, status: { id: 8, name: "In review", category: "started" } }));
    await notifier.reconcile();
    const root = chat.roots().find((p) => p.message.includes("#1201"))!;
    expect(root.message).toContain("Statut : 👀 Ouverte (in review)");
    expect(chat.replies(root.id)).toEqual([]);
  });
});

describe("posted events store", () => {
  it("matches an event within the window, forgets old ones and follows renames", () => {
    const s = new Store(":memory:");
    const ref = { repo: REPO, number: 1 };
    s.recordPosted(ref, "closed|rob-dev", "2026-11-01T10:00:00Z");
    expect(s.wasPosted(ref, "closed|rob-dev", "2026-11-01T10:05:00Z", 600_000)).toBe(true);
    expect(s.wasPosted(ref, "closed|rob-dev", "2026-11-01T10:20:00Z", 600_000)).toBe(false);
    expect(s.wasPosted(ref, "reopened|rob-dev", "2026-11-01T10:00:00Z", 600_000)).toBe(false);

    s.setRepoSyncedAt(REPO, "2026-11-01T11:00:00Z");
    s.renameRepo(REPO, "acme/next");
    expect(s.repoSyncedAt("acme/next")).toBe("2026-11-01T11:00:00Z");
    expect(s.wasPosted({ repo: "acme/next", number: 1 }, "closed|rob-dev", "2026-11-01T10:00:00Z", 0)).toBe(true);

    s.prunePosted("2026-11-02T00:00:00Z");
    expect(s.wasPosted({ repo: "acme/next", number: 1 }, "closed|rob-dev", "2026-11-01T10:00:00Z", 0)).toBe(false);
  });
});

describe("edge behaviours", () => {
  beforeEach(() => vi.spyOn(process.stderr, "write").mockReturnValue(true));
  const root1201 = () => chat.roots().find((p) => p.message.includes("#1201"))!;
  const soon = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

  it("keeps a repository's name and threads when GitHub only spells it differently", async () => {
    await issues("opened", issue1201);
    github.repositories.set(REPO, { id: 42, fullName: "Acme/Widgets" });
    await notifier.resolveRepos();
    expect(notifier.repoOf({ full_name: "Acme/Widgets" })).toMatchObject({ repo: REPO, githubId: 42 });
    expect(store.getThread({ repo: REPO, number: 1201 })).not.toBeNull();
  });

  it("updates the root post of a labeling without a label, posting nothing", async () => {
    await issues("opened", issue1201);
    await issues("labeled", { ...issue1201, labels: [{ name: "linux" }] });
    expect(root1201().message).toContain("`linux`");
    expect(chat.replies(root1201().id)).toEqual([]);
  });

  it("says an issue was transferred even when GitHub does not say where", async () => {
    setup(testConfig({ events: { transferred: true } }));
    await issues("opened", issue1201);
    await issues("transferred", issue1201);
    expect(chat.replies(root1201().id)).toEqual([expect.stringMatching(/Transférée/)]);
    expect(chat.replies(root1201().id)[0]).not.toContain("acme/");
  });

  it("handles payloads without an update time", async () => {
    const undated = { ...issue1201, updated_at: undefined } as unknown as GhIssue;
    await issues("opened", undated);
    await issues("reopened", undated);
    expect(chat.replies(root1201().id)).toEqual([expect.stringMatching(/Rouverte/)]);
  });

  it("recreates a missing root post of an issue gone, without replaying its history", async () => {
    setup(testConfig({ events: { transferred: true } }));
    github.histories.set(1201, [{ at: "2020-01-01T00:00:00Z", actor: "outside-user", kind: "commented", body: "logs", url: "u1" }]);
    await issues("opened", issue1201);
    const transferred = () => issues("transferred", issue1201, { changes: { new_repository: { full_name: "acme/other" } } });
    await transferred();
    // GitHub delivers it again after the root post was deleted: the root is up to date, the reply fails.
    const first = root1201().id;
    // Replayed once, under the first root: the history is there to replay.
    expect(chat.replies(first)[0]).toContain("logs");
    chat.deleted.add(first);
    await transferred();
    const fresh = chat.roots().find((p) => !chat.deleted.has(p.id))!;
    expect(fresh.message).toContain("Transférée");
    expect(chat.replies(fresh.id)).toEqual([expect.stringMatching(/Transférée/)]);
  });

  it("catches up on new events only: neither older ones nor linked PRs from the timeline", async () => {
    await notifier.reconcile();
    const at = soon(1);
    github.histories.set(1201, [
      { at: "2020-01-01T00:00:00Z", actor: "outside-user", kind: "commented", body: "Old", url: "u0" },
      { at, actor: "rob-dev", kind: "pr_linked", pr: { repo: REPO, number: 1210, title: "fix", url: "u", state: "open" } },
      { at, actor: "outside-user", kind: "commented", body: "New", url: "u1" },
    ]);
    github.addIssue(toSnapshot({ ...issue1201, updated_at: at }));
    await notifier.reconcile();
    expect(chat.replies(root1201().id)).toEqual([expect.stringContaining("> New")]);
  });

  it("does not catch up on an issue GitHub gives no update time", async () => {
    await notifier.reconcile();
    github.histories.set(1201, [{ at: soon(1), actor: "outside-user", kind: "commented", body: "New", url: "u1" }]);
    github.addIssue(toSnapshot({ ...issue1201, updated_at: null } as unknown as GhIssue));
    await notifier.reconcile();
    expect(chat.replies(root1201().id)).toEqual([]);
  });

  it("leaves alone an issue removed whose thread went away meanwhile", async () => {
    await notifier.reconcile();
    const before = chat.roots().map((p) => p.message);
    github.repo(REPO).issues.delete(1202);
    vi.spyOn(github, "getIssue").mockImplementation(async () => {
      store.deleteThread({ repo: REPO, number: 1202 });
      return { kind: "deleted" };
    });
    await notifier.reconcile();
    expect(chat.roots().map((p) => p.message)).toEqual(before);
  });

  it("paces history replies and root refreshes, 150 ms apart by default", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      notifier = new Notifier(testConfig(), store, chat, github);
      github.histories.set(1201, [{ at: "2026-10-17T07:00:00Z", actor: "outside-user", kind: "commented", body: "logs", url: "u1" }]);
      const run = notifier.reconcile();
      await vi.advanceTimersByTimeAsync(149);
      expect(chat.replies(root1201().id)).toHaveLength(1);
      await vi.runAllTimersAsync();
      await run;
      // A closed issue's root changes without GitHub: refreshed, paced too.
      const done = { ...issue1202, state: "closed", state_reason: "completed" } as GhIssue;
      github.addIssue(toSnapshot(done));
      const closing = issues("closed", done);
      await vi.runAllTimersAsync();
      await closing;
      const closed = store.threads(REPO).find((t) => t.state === "closed")!;
      store.upsertLinkedPr({ repo: REPO, number: closed.issueNumber }, { repo: REPO, number: 1210, title: "Renamed", url: "u", state: "merged" });
      let refreshed = false;
      const refresh = notifier.reconcile().then(() => (refreshed = true));
      await vi.advanceTimersByTimeAsync(149);
      expect(refreshed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await refresh;
      expect(chat.roots().find((p) => p.id === closed.postId)!.message).toContain("PRs liées : [#1210](u) (🟣 mergée)");
    } finally {
      vi.useRealTimers();
    }
  });
});
