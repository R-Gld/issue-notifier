import { isBot, toSnapshot, type GhIssue, type HistoryEvent, type IssueSnapshot, type LinkedPr, type PrState } from "./domain.ts";
import { fetchJson, HttpError, type HttpCache } from "./http.ts";
import { log } from "./log.ts";

export type IssueLookup =
  | { kind: "issue"; issue: IssueSnapshot }
  | { kind: "pull_request" }
  | { kind: "transferred" }
  | { kind: "deleted" };

/** A review verdict, as GitHub's timeline names it. */
export type ReviewState = "approved" | "changes_requested" | "commented" | "dismissed";

/** What the follow-up of an announced pull request needs to know about it. */
export interface PrActivity {
  title: string;
  /** Link to the PR on GitHub, with the repository's own casing. */
  url: string;
  state: PrState;
  draft: boolean;
  /** GitHub login of the author. */
  author: string;
  /** Logins whose review is requested and still pending. */
  requestedReviewers: string[];
  /** Reviews by people other than the author, oldest first, bots excluded. */
  reviews: Array<{ user: string; state: ReviewState; at: string }>;
  /** Reviews asked again of someone who had already reviewed, oldest first: who, by whom, when. */
  rerequests: Array<{ reviewer: string; by: string; at: string }>;
  /** The author's last new commit, comment, reply or review request; null if none. Rebases do not count. */
  authorActiveAt: string | null;
  /** When the PR last left draft; null if it never was one. */
  readyAt: string | null;
  /** Who turned auto-merge on last, and when, while it is still on; null otherwise. */
  autoMerge: { by: string; at: string } | null;
  /** Who merged or closed the PR, and when; null while it is open (or unknown). */
  closed: { by: string; at: string } | null;
  /**
   * Whether an open PR ready for review conflicts with its base branch; null while GitHub is still
   * working it out (it does so in the background after a push, or after the base branch moved).
   */
  conflict: boolean | null;
  /** Whether a check or a status of an open PR ready for review failed on its last commit. */
  ciFailed: boolean;
}

/** Check run conclusions that mean the CI failed. Cancelled runs were mostly superseded by a newer push. */
export const FAILED_CHECKS: ReadonlySet<string> = new Set(["failure", "timed_out"]);

/** An open pull request, as the pulls list gives it. */
export interface OpenPr {
  number: number;
  title: string;
  url: string;
  draft: boolean;
  /** GitHub login. */
  author: string;
  createdAt: string;
}

export interface GitHubApi {
  /** Id and current name of a repository, following renames; null if it is missing or hidden. */
  repository(repo: string): Promise<{ id: number; fullName: string } | null>;
  getIssue(repo: string, number: number): Promise<IssueLookup>;
  listOpenIssues(repo: string): Promise<IssueSnapshot[]>;
  /** Issues of any state updated at or after `since` (pull requests excluded). */
  listUpdatedIssues(repo: string, since: string): Promise<IssueSnapshot[]>;
  /** PRs of the configured repositories that reference the issue, from its timeline. */
  linkedPrs(repo: string, number: number): Promise<LinkedPr[]>;
  /** Comments and events of the issue, oldest first, bots excluded. */
  history(repo: string, number: number): Promise<HistoryEvent[]>;
  /** Who opened a pull request, and who closed or merged it, for replies built without a webhook. */
  pullRequestPeople(repo: string, number: number): Promise<{ author: string; closedBy: string | null }>;
  /** Canonical issue of an issue closed as duplicate, if GitHub knows it. */
  duplicateOf(repo: string, number: number): Promise<number | null>;
  /** State, reviews and author activity of a pull request; null if it is not one, or is gone. */
  pullRequestActivity(repo: string, number: number): Promise<PrActivity | null>;
  /** Open pull requests of a repository, bots' excluded. */
  openPullRequests(repo: string): Promise<OpenPr[]>;
}

interface GhActor {
  login: string;
  type?: string;
}

interface GhTimelineEvent {
  event: string;
  created_at?: string;
  actor?: GhActor | null;
  /** `commented` events carry the comment fields directly. */
  user?: GhActor | null;
  body?: string | null;
  html_url?: string;
  assignee?: GhActor | null;
  label?: { name: string };
  rename?: { from: string; to: string };
  issue_type?: { name: string } | null;
  milestone?: { title: string } | null;
  state_reason?: string | null;
  /** `review_requested` events: whose review is asked (a team request has none). */
  requested_reviewer?: GhActor | null;
  /** `reviewed` events: the verdict and when it was submitted. */
  state?: string;
  submitted_at?: string;
  /** `committed` events carry no created_at: the author's date survives rebases, the committer's does not. */
  author?: { date?: string };
  parents?: unknown[];
  source?: {
    issue?: GhIssue & {
      repository?: { full_name: string };
      pull_request?: { merged_at: string | null };
    };
  };
}

export class GitHub implements GitHubApi {
  private readonly base = "https://api.github.com";

  /** Requests sent since the last `logUsage`, and how many of them were answered "unchanged". */
  private usage = { requests: 0, unchanged: 0 };
  private readonly cache: HttpCache | undefined;
  /** Whether reading a PR's CI was already refused, to say it once. */
  private ciDenied = false;

  /**
   * PRs are only linked when they belong to one of `repos`, read on each use: a rename updates it.
   * With `cache`, REST reads are conditional: unchanged answers do not count on the rate limit.
   */
  constructor(
    private readonly repos: () => readonly string[],
    private readonly token?: string,
    cache?: Omit<HttpCache, "reused">,
  ) {
    this.cache = cache && { get: (u) => cache.get(u), set: (u, e, b) => cache.set(u, e, b), reused: () => this.usage.unchanged++ };
  }

  /** Logs the requests sent since the previous call, unchanged answers (free) apart. */
  logUsage(): void {
    log.info("GitHub REST requests in the last hour", { ...this.usage, counted: this.usage.requests - this.usage.unchanged });
    this.usage = { requests: 0, unchanged: 0 };
  }

  private headers(): Record<string, string> {
    return {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "issue-notifier",
      ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
    };
  }

  private get<T>(path: string, init: RequestInit = {}): Promise<T> {
    this.usage.requests++;
    // Reads `since` a moving date are never asked twice: not worth keeping.
    const cache = path.includes("since=") ? undefined : this.cache;
    return fetchJson<T>(`${this.base}${path}`, { ...init, headers: this.headers() }, 3, cache);
  }

  async repository(repo: string): Promise<{ id: number; fullName: string } | null> {
    try {
      // GitHub redirects a renamed repository to its new name.
      const r = await this.get<{ id: number; full_name: string }>(`/repos/${repo}`);
      return { id: r.id, fullName: r.full_name };
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return null;
      throw err;
    }
  }

  async getIssue(repo: string, number: number): Promise<IssueLookup> {
    try {
      const issue = await this.get<GhIssue & { repository_url: string }>(`/repos/${repo}/issues/${number}`);
      if (issue.pull_request) return { kind: "pull_request" };
      // A transferred issue redirects to its new repository.
      if (!issue.repository_url.toLowerCase().endsWith(`/repos/${repo.toLowerCase()}`)) return { kind: "transferred" };
      return { kind: "issue", issue: toSnapshot(issue) };
    } catch (err) {
      if (err instanceof HttpError && (err.status === 404 || err.status === 410)) return { kind: "deleted" };
      throw err;
    }
  }

  async openPullRequests(repo: string): Promise<OpenPr[]> {
    const out: OpenPr[] = [];
    for (let page = 1; ; page++) {
      const batch = await this.get<Array<{ number: number; title: string; html_url: string; draft?: boolean; user: GhActor; created_at: string }>>(
        `/repos/${repo}/pulls?state=open&per_page=100&page=${page}`,
      );
      for (const pr of batch)
        if (!isBot(pr.user))
          out.push({ number: pr.number, title: pr.title, url: pr.html_url, draft: !!pr.draft, author: pr.user.login, createdAt: pr.created_at });
      if (batch.length < 100) return out;
    }
  }

  async listOpenIssues(repo: string): Promise<IssueSnapshot[]> {
    const out: IssueSnapshot[] = [];
    for (let page = 1; ; page++) {
      const batch = await this.get<GhIssue[]>(`/repos/${repo}/issues?state=open&per_page=100&page=${page}`);
      out.push(...batch.filter((i) => !i.pull_request).map(toSnapshot));
      if (batch.length < 100) return out;
    }
  }

  async pullRequestPeople(repo: string, number: number): Promise<{ author: string; closedBy: string | null }> {
    // The issues API also serves pull requests, with `closed_by` set for merges too.
    const pr = await this.get<{ user: GhActor; closed_by?: GhActor | null }>(`/repos/${repo}/issues/${number}`);
    return { author: pr.user.login, closedBy: pr.closed_by?.login ?? null };
  }

  async listUpdatedIssues(repo: string, since: string): Promise<IssueSnapshot[]> {
    const out: IssueSnapshot[] = [];
    for (let page = 1; ; page++) {
      const batch = await this.get<GhIssue[]>(
        `/repos/${repo}/issues?state=all&since=${encodeURIComponent(since)}&sort=updated&direction=asc&per_page=100&page=${page}`,
      );
      out.push(...batch.filter((i) => !i.pull_request).map(toSnapshot));
      if (batch.length < 100) return out;
    }
  }

  private async timeline(repo: string, number: number): Promise<GhTimelineEvent[]> {
    const out: GhTimelineEvent[] = [];
    for (let page = 1; ; page++) {
      // A transferred issue redirects to its new repository, possibly private: never follow it,
      // or that repository's comments would be posted in this repository's channel.
      const events = await this.get<GhTimelineEvent[]>(`/repos/${repo}/issues/${number}/timeline?per_page=100&page=${page}`, {
        redirect: "manual",
      });
      out.push(...events);
      if (events.length < 100) return out;
    }
  }

  /** A PR of a configured repository referencing the issue, if the event is one. */
  private linkedPr(e: GhTimelineEvent): LinkedPr | null {
    const src = e.source?.issue;
    if (e.event !== "cross-referenced" || !src?.pull_request) return null;
    const name = src.repository?.full_name.toLowerCase();
    const repo = this.repos().find((r) => r.toLowerCase() === name);
    if (!repo) return null;
    return {
      repo,
      number: src.number,
      title: src.title,
      url: src.html_url,
      state: src.pull_request.merged_at ? "merged" : src.state === "closed" ? "closed" : "open",
    };
  }

  async linkedPrs(repo: string, number: number): Promise<LinkedPr[]> {
    const prs = new Map<string, LinkedPr>();
    for (const e of await this.timeline(repo, number)) {
      const pr = this.linkedPr(e);
      if (pr) prs.set(`${pr.repo}#${pr.number}`, pr);
    }
    return [...prs.values()];
  }

  async history(repo: string, number: number): Promise<HistoryEvent[]> {
    const out: HistoryEvent[] = [];
    for (const e of await this.timeline(repo, number)) {
      const who = e.event === "commented" ? e.user : e.actor;
      if (!e.created_at || !who || isBot(who)) continue;
      const base = { at: e.created_at, actor: who.login };
      switch (e.event) {
        case "commented":
          out.push({ ...base, kind: "commented", body: e.body ?? null, url: e.html_url ?? "" });
          break;
        case "assigned":
        case "unassigned":
          if (e.assignee) out.push({ ...base, kind: e.event, assignee: e.assignee.login });
          break;
        case "labeled":
        case "unlabeled":
          if (e.label) out.push({ ...base, kind: e.event, label: e.label.name });
          break;
        case "renamed":
          if (e.rename) out.push({ ...base, kind: "renamed", from: e.rename.from, to: e.rename.to });
          break;
        case "issue_type_added":
        case "issue_type_changed":
          out.push({ ...base, kind: "typed", type: e.issue_type?.name ?? null });
          break;
        case "issue_type_removed":
          out.push({ ...base, kind: "typed", type: null });
          break;
        case "milestoned":
          out.push({ ...base, kind: "milestoned", milestone: e.milestone?.title ?? null });
          break;
        case "demilestoned":
          out.push({ ...base, kind: "milestoned", milestone: null });
          break;
        case "closed":
          out.push({ ...base, kind: "closed", stateReason: e.state_reason ?? null });
          break;
        case "reopened":
          out.push({ ...base, kind: "reopened" });
          break;
        case "cross-referenced": {
          const pr = this.linkedPr(e);
          if (pr) out.push({ ...base, kind: "pr_linked", pr });
          break;
        }
      }
    }
    return out.sort((a, b) => a.at.localeCompare(b.at));
  }

  async pullRequestActivity(repo: string, number: number): Promise<PrActivity | null> {
    let pr: {
      title: string;
      html_url: string;
      state: string;
      merged_at: string | null;
      draft?: boolean;
      user: GhActor;
      requested_reviewers?: GhActor[];
      mergeable?: boolean | null;
      head: { sha: string };
    };
    try {
      pr = await this.get(`/repos/${repo}/pulls/${number}`);
    } catch (err) {
      if (err instanceof HttpError && (err.status === 404 || err.status === 410)) return null;
      throw err;
    }
    const author = pr.user.login.toLowerCase();
    const reviews: PrActivity["reviews"] = [];
    let authorActiveAt: string | null = null;
    let readyAt: string | null = null;
    let merged: { by: string; at: string } | null = null;
    let closed: { by: string; at: string } | null = null;
    let autoMerge: { by: string; at: string } | null = null;
    const requests: PrActivity["rerequests"] = [];
    const authorActive = (at: string | undefined) => {
      if (at && (!authorActiveAt || at > authorActiveAt)) authorActiveAt = at;
    };
    for (const e of await this.timeline(repo, number)) {
      const who = e.event === "commented" || e.event === "reviewed" ? e.user : e.actor;
      if (isBot(who)) continue;
      const byAuthor = who?.login.toLowerCase() === author;
      switch (e.event) {
        // New work only: a rebase rewrites commits (and force-pushes them) but keeps their author
        // date; merging the base branch in only catches up with it. Neither counts.
        case "committed":
          if ((e.parents?.length ?? 1) <= 1) authorActive(e.author?.date);
          break;
        case "ready_for_review":
          if (e.created_at && (!readyAt || e.created_at > readyAt)) readyAt = e.created_at;
          authorActive(e.created_at);
          break;
        case "review_requested":
          if (who && e.created_at && e.requested_reviewer)
            requests.push({ reviewer: e.requested_reviewer.login, by: who.login, at: e.created_at });
          if (byAuthor) authorActive(e.created_at);
          break;
        case "commented":
          if (byAuthor) authorActive(e.created_at);
          break;
        // One event per merge method.
        case "auto_merge_enabled":
        case "auto_squash_enabled":
        case "auto_rebase_enabled":
          if (who && e.created_at) autoMerge = { by: who.login, at: e.created_at };
          break;
        case "auto_merge_disabled":
          autoMerge = null;
          break;
        case "merged":
        case "closed":
          if (who && e.created_at) {
            const end = { by: who.login, at: e.created_at };
            if (e.event === "merged") merged = end;
            else closed = end;
          }
          break;
        case "reviewed":
          // The author's replies to review threads come as reviews of their own PR.
          if (byAuthor) authorActive(e.submitted_at);
          else if (who && e.submitted_at && e.state)
            reviews.push({ user: who.login, state: e.state.toLowerCase() as ReviewState, at: e.submitted_at });
          break;
      }
    }
    const state: PrState = pr.merged_at ? "merged" : pr.state === "closed" ? "closed" : "open";
    // Only an open PR waiting for reviews shows them: no request spent on the others.
    const ready = state === "open" && !pr.draft;
    return {
      title: pr.title,
      url: pr.html_url,
      state,
      draft: !!pr.draft,
      author: pr.user.login,
      requestedReviewers: (pr.requested_reviewers ?? []).filter((u) => !isBot(u)).map((u) => u.login),
      reviews: reviews.sort((a, b) => a.at.localeCompare(b.at)),
      // GitHub asks the first reviewers too: only those who had reviewed already are asked again.
      rerequests: requests
        .filter((q) => reviews.some((r) => r.user.toLowerCase() === q.reviewer.toLowerCase() && r.at < q.at))
        .sort((a, b) => a.at.localeCompare(b.at)),
      authorActiveAt,
      readyAt,
      autoMerge,
      // A reopened PR's earlier closing no longer counts; once closed again, a later event replaces it.
      closed: state === "merged" ? merged : state === "closed" ? closed : null,
      conflict: !ready ? false : pr.mergeable == null ? null : !pr.mergeable,
      ciFailed: ready && (await this.ciFailed(repo, pr.head.sha)),
    };
  }

  /**
   * Whether a check run (GitHub Actions, apps) or a commit status (other CIs) failed on a commit,
   * each check by its last run. A token that may not read them counts as nothing failed.
   */
  private async ciFailed(repo: string, sha: string): Promise<boolean> {
    try {
      const checks = await this.get<{ check_runs: Array<{ conclusion: string | null }> }>(`/repos/${repo}/commits/${sha}/check-runs?per_page=100`);
      if (checks.check_runs.some((c) => c.conclusion && FAILED_CHECKS.has(c.conclusion))) return true;
      const status = await this.get<{ state: string }>(`/repos/${repo}/commits/${sha}/status`);
      // The combined state: "failure" as soon as one status failed or errored.
      return status.state === "failure";
    } catch (err) {
      if (!(err instanceof HttpError && (err.status === 403 || err.status === 404))) throw err;
      if (!this.ciDenied) log.warn("cannot read the CI of pull requests: the token needs read access to checks and commit statuses", { repo, err });
      this.ciDenied = true;
      return false;
    }
  }

  async duplicateOf(repo: string, number: number): Promise<number | null> {
    // REST does not expose the canonical issue; GraphQL does, but requires a token.
    if (!this.token) return null;
    const [owner, name] = repo.split("/");
    const res = await fetchJson<{
      data?: { repository?: { issue?: { timelineItems: { nodes: Array<{ canonical?: { number: number } | null }> } } } };
    }>(`${this.base}/graphql`, {
      method: "POST",
      headers: { ...this.headers(), "Content-Type": "application/json" },
      body: JSON.stringify({
        query: `query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){issue(number:$n){
          timelineItems(itemTypes:[MARKED_AS_DUPLICATE_EVENT],last:1){nodes{...on MarkedAsDuplicateEvent{
            canonical{...on Issue{number} ...on PullRequest{number}}}}}}}}`,
        variables: { owner, name, n: number },
      }),
    });
    return res.data?.repository?.issue?.timelineItems.nodes[0]?.canonical?.number ?? null;
  }
}
