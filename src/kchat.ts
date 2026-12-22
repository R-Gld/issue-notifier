import { fetchJson, HttpError } from "./http.ts";

/** The root post a reply or edit targets no longer exists. */
export class PostMissingError extends Error {}

/** A post read from a channel. Times are epoch milliseconds; `deleteAt` is 0 for live posts. */
export interface ChatPost {
  id: string;
  userId: string;
  /** Empty for a root post. */
  rootId: string;
  message: string;
  /** Non-empty for system messages (joins, header changes…). */
  type: string;
  createAt: number;
  updateAt: number;
  deleteAt: number;
}

/** Posts kChat serves at most per `since` request, and how many of those a read chains at most. */
const SINCE_PAGE = 100;
const SINCE_MAX_PAGES = 50;

export interface Presence {
  username: string;
  /** On a scheduled absence (holidays…) or out of office. */
  absent: boolean;
}

/**
 * Whether a kChat custom status is a scheduled absence still running at `now`: kChat sets one when
 * someone plans their holidays, until its end. Older Mattermost-style ones come as JSON.
 */
export function scheduledAbsence(custom: unknown, now: number): boolean {
  let status = custom;
  if (typeof status === "string") {
    try {
      status = JSON.parse(status);
    } catch {
      return false;
    }
  }
  if (!status || typeof status !== "object") return false;
  const { scheduled_absence: scheduled, expires_at: expires } = status as { scheduled_absence?: unknown; expires_at?: unknown };
  if (scheduled !== true) return false;
  const until = typeof expires === "string" ? Date.parse(expires) : NaN;
  return Number.isNaN(until) || until > now;
}

export interface Chat {
  /** Channel id from team and channel names. */
  resolveChannel(team: string, channel: string): Promise<string>;
  createPost(channelId: string, message: string, rootId?: string): Promise<string>;
  /** Throws PostMissingError when the post was deleted. */
  editPost(postId: string, message: string): Promise<void>;
  /** Deletes a post, with its replies when it is a root. A post already gone is not an error. */
  deletePost(postId: string): Promise<void>;
  /** Channel holding a post, or null if the post is gone. */
  postChannel(postId: string): Promise<string | null>;
  /** A post as it reads now, or null if it is gone. */
  post(postId: string): Promise<ChatPost | null>;
  /** Whether a custom emoji of that name exists. */
  emojiExists(name: string): Promise<boolean>;
  /** Creates a custom emoji from a PNG image. */
  createEmoji(name: string, png: Uint8Array<ArrayBuffer>): Promise<void>;
  /** The bot's own user id. */
  me(): Promise<string>;
  /** Username of a user id. */
  username(userId: string): Promise<string>;
  /** Posts of a channel created, edited or deleted since `since` (epoch ms), replies included. */
  channelPosts(channelId: string, since: number): Promise<ChatPost[]>;
  /** Reacts to a post as the bot. Throws PostMissingError when the post was deleted. */
  addReaction(postId: string, emoji: string): Promise<void>;
  /** Removes one of the bot's reactions; one already gone is not an error. */
  removeReaction(postId: string, emoji: string): Promise<void>;
  /** The direct message channel between the bot and a user, created if needed. */
  directChannel(userId: string): Promise<string>;
  /** Whether a user of that username exists. */
  userExists(username: string): Promise<boolean>;
  /** Id of the user of that username, or null if there is none. */
  userId(username: string): Promise<string | null>;
  /** A user's current username, and whether they are away for a while; null if gone or deactivated. */
  presence(userId: string): Promise<Presence | null>;
}

interface MmPost {
  id: string;
  user_id: string;
  root_id: string;
  message: string;
  type: string;
  create_at: number;
  update_at: number;
  delete_at: number;
}

function toChatPost(p: MmPost): ChatPost {
  return {
    id: p.id,
    userId: p.user_id,
    rootId: p.root_id ?? "",
    message: p.message ?? "",
    type: p.type ?? "",
    createAt: p.create_at,
    updateAt: p.update_at,
    deleteAt: p.delete_at ?? 0,
  };
}

/** Minimal kChat (Mattermost API v4) client acting as the bot account. */
export class KChat implements Chat {
  private readonly channels = new Map<string, string>();
  private readonly usernames = new Map<string, string>();
  private myId?: string;

  constructor(private readonly opts: { url: string; token: string }) {}

  private request<T>(method: string, path: string, body?: unknown): Promise<T> {
    return fetchJson<T>(`${this.opts.url}/api/v4${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.opts.token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async resolveChannel(team: string, channel: string): Promise<string> {
    const key = `${team}/${channel}`.toLowerCase();
    let id = this.channels.get(key);
    if (!id) {
      const c = await this.request<{ id: string }>(
        "GET",
        `/teams/name/${encodeURIComponent(team)}/channels/name/${encodeURIComponent(channel)}`,
      );
      id = c.id;
      this.channels.set(key, id);
    }
    return id;
  }

  async createPost(channel_id: string, message: string, rootId?: string): Promise<string> {
    try {
      const post = await this.request<{ id: string }>("POST", "/posts", { channel_id, message, root_id: rootId ?? "" });
      return post.id;
    } catch (err) {
      // Mattermost answers 400/404 when root_id points to a deleted post.
      if (rootId && err instanceof HttpError && (err.status === 400 || err.status === 404)) throw new PostMissingError(rootId);
      throw err;
    }
  }

  async postChannel(postId: string): Promise<string | null> {
    try {
      return (await this.request<{ channel_id: string }>("GET", `/posts/${postId}`)).channel_id;
    } catch (err) {
      if (err instanceof HttpError && (err.status === 404 || err.status === 403)) return null;
      throw err;
    }
  }

  async post(postId: string): Promise<ChatPost | null> {
    try {
      return toChatPost(await this.request<MmPost>("GET", `/posts/${postId}`));
    } catch (err) {
      if (err instanceof HttpError && (err.status === 404 || err.status === 403)) return null;
      throw err;
    }
  }

  async deletePost(postId: string): Promise<void> {
    try {
      await this.request("DELETE", `/posts/${postId}`);
    } catch (err) {
      // 403 is not swallowed: the post is still there, the next attempt may be allowed.
      if (err instanceof HttpError && err.status === 404) return;
      throw err;
    }
  }

  async editPost(postId: string, message: string): Promise<void> {
    try {
      await this.request("PUT", `/posts/${postId}/patch`, { message });
    } catch (err) {
      if (err instanceof HttpError && (err.status === 404 || err.status === 403)) throw new PostMissingError(postId);
      throw err;
    }
  }

  async emojiExists(name: string): Promise<boolean> {
    try {
      await this.request("GET", `/emoji/name/${encodeURIComponent(name)}`);
      return true;
    } catch (err) {
      // 501: custom emojis are disabled on the server.
      if (err instanceof HttpError && (err.status === 404 || err.status === 501)) return false;
      throw err;
    }
  }

  async me(): Promise<string> {
    this.myId ??= (await this.request<{ id: string }>("GET", "/users/me")).id;
    return this.myId;
  }

  async username(userId: string): Promise<string> {
    let name = this.usernames.get(userId);
    if (!name) {
      name = (await this.request<{ username: string }>("GET", `/users/${encodeURIComponent(userId)}`)).username;
      this.usernames.set(userId, name);
    }
    return name;
  }

  async channelPosts(channelId: string, since: number): Promise<ChatPost[]> {
    // kChat serves the first 100 posts changed since then, by change: read on from the last one.
    const posts = new Map<string, ChatPost>();
    for (let from = since, pages = 0; pages < SINCE_MAX_PAGES; pages++) {
      const page = await this.postsSince(channelId, from);
      for (const p of page) posts.set(p.id, p);
      const last = Math.max(from, ...page.map((p) => Math.max(p.updateAt, p.deleteAt)));
      if (page.length < SINCE_PAGE || last === from) break;
      from = last;
    }
    return [...posts.values()];
  }

  private async postsSince(channelId: string, since: number): Promise<ChatPost[]> {
    const res = await this.request<{ order: string[]; posts: Record<string, MmPost> }>(
      "GET",
      `/channels/${encodeURIComponent(channelId)}/posts?since=${since}`,
    );
    return Object.values(res.posts ?? {}).map(toChatPost);
  }

  async addReaction(postId: string, emoji: string): Promise<void> {
    try {
      await this.request("POST", "/reactions", { user_id: await this.me(), post_id: postId, emoji_name: emoji });
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) throw new PostMissingError(postId);
      throw err;
    }
  }

  async directChannel(userId: string): Promise<string> {
    return (await this.request<{ id: string }>("POST", "/channels/direct", [await this.me(), userId])).id;
  }

  async userExists(username: string): Promise<boolean> {
    return (await this.userId(username)) !== null;
  }

  async presence(userId: string): Promise<Presence | null> {
    let user: { username: string; delete_at?: number; props?: { customStatus?: unknown } };
    try {
      user = await this.request("GET", `/users/${encodeURIComponent(userId)}`);
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return null;
      throw err;
    }
    if (user.delete_at) return null;
    const { status } = await this.request<{ status: string }>("GET", `/users/${encodeURIComponent(userId)}/status`);
    return { username: user.username, absent: status === "ooo" || scheduledAbsence(user.props?.customStatus, Date.now()) };
  }

  async userId(username: string): Promise<string | null> {
    try {
      return (await this.request<{ id: string }>("GET", `/users/username/${encodeURIComponent(username)}`)).id;
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return null;
      throw err;
    }
  }

  async removeReaction(postId: string, emoji: string): Promise<void> {
    const me = await this.me();
    try {
      await this.request("DELETE", `/users/${me}/posts/${postId}/reactions/${encodeURIComponent(emoji)}`);
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return;
      // kChat answers 403, not 404, when the reaction is already gone: only a reaction still there
      // means the removal was really refused.
      if (err instanceof HttpError && err.status === 403) {
        // A post without reactions lists `null`; a failed lookup proves nothing.
        const left = await this.request<Array<{ user_id: string; emoji_name: string }> | null>("GET", `/posts/${postId}/reactions`).then(
          (r) => r ?? [],
          () => null,
        );
        if (left && !left.some((r) => r.user_id === me && r.emoji_name === emoji)) return;
      }
      throw err;
    }
  }

  /** Created in the bot's name, which needs the permission to create emojis. */
  async createEmoji(name: string, png: Uint8Array<ArrayBuffer>): Promise<void> {
    const form = new FormData();
    form.append("emoji", JSON.stringify({ name, creator_id: await this.me() }));
    form.append("image", new Blob([png], { type: "image/png" }), `${name}.png`);
    // No Content-Type: fetch sets the multipart boundary.
    await fetchJson(`${this.opts.url}/api/v4/emoji`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.opts.token}` },
      body: form,
    });
  }
}
