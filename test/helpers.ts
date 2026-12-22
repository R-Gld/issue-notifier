import { readFileSync } from "node:fs";
import { buildConfig, type Config } from "../src/config.ts";
import type { GhIssue, HistoryEvent, IssueSnapshot, LinkedPr } from "../src/domain.ts";
import type { GitHubApi, IssueLookup, OpenPr, PrActivity } from "../src/github.ts";
import { HttpError } from "../src/http.ts";
import { PostMissingError, type Chat, type ChatPost, type Presence } from "../src/kchat.ts";

export const REPO = "acme/widgets";
export const OTHER_REPO = "acme/gadgets";

export function fixture<T = GhIssue>(name: string): T {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")) as T;
}

export function testConfig(overrides: Record<string, unknown> = {}): Config {
  return buildConfig(
    {
      // Existing assertions are written against the French messages.
      locale: "fr",
      kchat: { url: "https://chat.example.com", team: "acme" },
      repos: [{ repo: REPO, channel: "github-issues" }],
      team: { "rob-dev": "rob.dev", "alice-dev": "alice.dev" },
      ...overrides,
    },
    { KCHAT_TOKEN: "t", GITHUB_WEBHOOK_SECRET: "s" },
  );
}

export const user = (login: string, type = "User") => ({ login, type });

interface Post {
  id: string;
  channelId: string;
  message: string;
  rootId?: string;
}

/** In-memory kChat channel. */
export class FakeChat implements Chat {
  posts: Post[] = [];
  deleted = new Set<string>();
  /** When set, the createPost call at this 0-based index fails once. */
  failAt: number | null = null;
  private seq = 0;
  private calls = 0;

  async resolveChannel(team: string, channel: string): Promise<string> {
    return `${team}/${channel}`;
  }

  async createPost(channelId: string, message: string, rootId?: string): Promise<string> {
    if (this.calls++ === this.failAt) throw new Error("kChat unavailable");
    const root = this.posts.find((p) => p.id === rootId);
    if (rootId && (this.deleted.has(rootId) || root?.channelId !== channelId)) throw new PostMissingError(rootId);
    const id = `post${++this.seq}`;
    this.posts.push({ id, channelId, message, rootId });
    return id;
  }

  async editPost(postId: string, message: string): Promise<void> {
    const post = this.posts.find((p) => p.id === postId);
    if (!post || this.deleted.has(postId)) throw new PostMissingError(postId);
    post.message = message;
  }

  async deletePost(postId: string): Promise<void> {
    this.deleted.add(postId);
  }

  async postChannel(postId: string): Promise<string | null> {
    const post = this.posts.find((p) => p.id === postId);
    return post && !this.deleted.has(postId) ? post.channelId : null;
  }

  async post(postId: string): Promise<ChatPost | null> {
    const found = this.channelLog.find((p) => p.id === postId);
    if (!found) return null;
    const { channelId: _c, ...post } = found;
    return post;
  }

  /** Custom emojis present on the server. */
  emojis = new Set<string>();

  /** Refuse to create emojis, like a bot without the permission. */
  denyEmojis = false;

  async emojiExists(name: string): Promise<boolean> {
    return this.emojis.has(name);
  }

  async createEmoji(name: string, _png: Uint8Array<ArrayBuffer>): Promise<void> {
    if (this.denyEmojis) throw new HttpError(403, "forbidden", "/emoji");
    this.emojis.add(name);
  }

  /** Users by id; the bot is `bot`. */
  users = new Map<string, string>([["bot", "notifier-bot"]]);
  /** Posts people wrote in channels, as `channelPosts` serves them. */
  channelLog: Array<ChatPost & { channelId: string }> = [];
  /** Reactions by post id. */
  reactions = new Map<string, Set<string>>();
  /** Fail reactions with this error, like a bot that is not a member of the channel. */
  reactionError: Error | null = null;

  async me(): Promise<string> {
    return "bot";
  }

  async username(userId: string): Promise<string> {
    return this.users.get(userId) ?? userId;
  }

  async channelPosts(channelId: string, since: number): Promise<ChatPost[]> {
    return this.channelLog
      // Like kChat, `since` is inclusive.
      .filter((p) => p.channelId === channelId && Math.max(p.updateAt, p.deleteAt) >= since)
      .map(({ channelId: _c, ...p }) => p);
  }

  /** A post written by someone in a channel. */
  say(channelId: string, userId: string, message: string, at: number, extra: Partial<ChatPost> = {}): ChatPost {
    const post = { id: `msg${this.channelLog.length + 1}`, userId, rootId: "", message, type: "", createAt: at, updateAt: at, deleteAt: 0, ...extra };
    this.channelLog.push({ ...post, channelId });
    this.posts.push({ id: post.id, channelId, message });
    return post;
  }

  async addReaction(postId: string, emoji: string): Promise<void> {
    if (this.reactionError) throw this.reactionError;
    if (this.deleted.has(postId)) throw new PostMissingError(postId);
    if (!this.reactions.has(postId)) this.reactions.set(postId, new Set());
    this.reactions.get(postId)!.add(emoji);
  }

  async directChannel(userId: string): Promise<string> {
    return `dm/${userId}`;
  }

  async userExists(username: string): Promise<boolean> {
    return [...this.users.values()].includes(username);
  }

  /** Users on a scheduled absence. */
  absent = new Set<string>();
  async presence(userId: string): Promise<Presence | null> {
    const username = this.users.get(userId);
    return username ? { username, absent: this.absent.has(userId) } : null;
  }

  async userId(username: string): Promise<string | null> {
    return [...this.users].find(([, name]) => name === username)?.[0] ?? null;
  }

  async removeReaction(postId: string, emoji: string): Promise<void> {
    this.reactions.get(postId)?.delete(emoji);
  }

  reactionsOf(postId: string): string[] {
    return [...(this.reactions.get(postId) ?? [])];
  }

  /** Live root posts, optionally of one channel (`team/channel`). */
  roots(channelId?: string): Post[] {
    return this.posts.filter((p) => !p.rootId && !this.deleted.has(p.id) && (!channelId || p.channelId === channelId));
  }

  replies(rootId: string): string[] {
    return this.posts.filter((p) => p.rootId === rootId).map((p) => p.message);
  }
}

/** Fake GitHub data of one repository. */
class FakeRepo {
  issues = new Map<number, IssueLookup>();
  prs = new Map<number, LinkedPr[]>();
  duplicates = new Map<number, number>();
  histories = new Map<number, HistoryEvent[]>();
}

/** In-memory GitHub. The `issues`, `prs`… shortcuts address REPO; `repo(name)` any other. */
export class FakeGitHub implements GitHubApi {
  private readonly repos = new Map<string, FakeRepo>();

  repo(name: string): FakeRepo {
    const key = name.toLowerCase();
    if (!this.repos.has(key)) this.repos.set(key, new FakeRepo());
    return this.repos.get(key)!;
  }

  get issues() {
    return this.repo(REPO).issues;
  }
  get prs() {
    return this.repo(REPO).prs;
  }
  get duplicates() {
    return this.repo(REPO).duplicates;
  }
  get histories() {
    return this.repo(REPO).histories;
  }

  addIssue(issue: IssueSnapshot, repo = REPO): this {
    this.repo(repo).issues.set(issue.number, { kind: "issue", issue });
    return this;
  }

  async getIssue(repo: string, number: number): Promise<IssueLookup> {
    return this.repo(repo).issues.get(number) ?? { kind: "deleted" };
  }

  /** Repositories as GitHub knows them, by the name asked for; unlisted ones exist under that name. */
  repositories = new Map<string, { id: number; fullName: string } | null>();
  private readonly ids = new Map<string, number>();

  async repository(repo: string): Promise<{ id: number; fullName: string } | null> {
    const key = repo.toLowerCase();
    if (this.repositories.has(key)) return this.repositories.get(key)!;
    if (!this.ids.has(key)) this.ids.set(key, 1000 + this.ids.size);
    return { id: this.ids.get(key)!, fullName: repo };
  }

  async listOpenIssues(repo: string): Promise<IssueSnapshot[]> {
    return [...this.repo(repo).issues.values()].flatMap((l) => (l.kind === "issue" && l.issue.state === "open" ? [l.issue] : []));
  }

  /** People of pull requests, by `repo#number`, or the error asking fails with; unlisted ones were opened by pr-author and closed by rob-dev. */
  prPeople = new Map<string, { author: string; closedBy: string | null } | Error>();

  async pullRequestPeople(repo: string, number: number): Promise<{ author: string; closedBy: string | null }> {
    const people = this.prPeople.get(`${repo.toLowerCase()}#${number}`) ?? { author: "pr-author", closedBy: "rob-dev" };
    if (people instanceof Error) throw people;
    return people;
  }

  async listUpdatedIssues(repo: string, since: string): Promise<IssueSnapshot[]> {
    return [...this.repo(repo).issues.values()].flatMap((l) =>
      l.kind === "issue" && (l.issue.updatedAt ?? "") >= since ? [l.issue] : [],
    );
  }

  async linkedPrs(repo: string, number: number): Promise<LinkedPr[]> {
    return this.repo(repo).prs.get(number) ?? [];
  }

  async history(repo: string, number: number): Promise<HistoryEvent[]> {
    return this.repo(repo).histories.get(number) ?? [];
  }

  async duplicateOf(repo: string, number: number): Promise<number | null> {
    return this.repo(repo).duplicates.get(number) ?? null;
  }

  /** Pull request activity by `repo#number`; unlisted ones are not found. */
  activity = new Map<string, PrActivity>();

  /** Open pull requests by repository (lower case). */
  openPrs = new Map<string, OpenPr[]>();

  async openPullRequests(repo: string): Promise<OpenPr[]> {
    return this.openPrs.get(repo.toLowerCase()) ?? [];
  }

  async pullRequestActivity(repo: string, number: number): Promise<PrActivity | null> {
    return this.activity.get(`${repo.toLowerCase()}#${number}`) ?? null;
  }
}
