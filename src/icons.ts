import { readFileSync } from "node:fs";
import { HttpError } from "./http.ts";
import type { Chat } from "./kchat.ts";
import { log } from "./log.ts";

export const ICON_SETS = ["github", "emoji"] as const;
export type IconSetName = (typeof ICON_SETS)[number];

/** Status icons, the ones GitHub draws with an octicon, and the reactions on announced PRs. */
export interface Icons {
  issueOpened: string;
  statusBacklog: string;
  statusTodo: string;
  statusInProgress: string;
  statusInReview: string;
  issueCompleted: string;
  issueNotPlanned: string;
  issueDuplicate: string;
  issueReopened: string;
  issueTransferred: string;
  issueDeleted: string;
  prOpen: string;
  prLinked: string;
  prMerged: string;
  prClosed: string;
  prAutoMerge: string;
  prConflict: string;
  ciFailed: string;
  reviewCommented: string;
  reviewChangesRequested: string;
  reviewApproved: string;
}

export const EMOJI_ICONS: Icons = {
  issueOpened: "🟢",
  statusBacklog: "🟢",
  statusTodo: "📌",
  statusInProgress: "🚧",
  statusInReview: "👀",
  issueCompleted: "✅",
  issueNotPlanned: "🚫",
  issueDuplicate: "🔁",
  issueReopened: "🔓",
  issueTransferred: "➡️",
  issueDeleted: "🗑️",
  prOpen: "🟢",
  prLinked: "🔀",
  prMerged: "🟣",
  prClosed: "🔴",
  prAutoMerge: "⏩",
  prConflict: "⚠️",
  ciFailed: "❌",
  reviewCommented: "👀",
  reviewChangesRequested: "✏️",
  reviewApproved: "✅",
};

/** kChat names of the standard emojis above that can be a reaction. */
const REACTION_NAMES: Record<string, string> = {
  "👀": "eyes",
  "✏️": "pencil2",
  "✅": "white_check_mark",
  "🟣": "purple_circle",
  "🔴": "red_circle",
  "⚠️": "warning",
  "❌": "x",
};

/** The reaction name of an icon: `:name:` for custom emojis, a standard emoji's kChat name otherwise. */
export function reactionName(icon: string): string {
  return /^:[\w-]+:$/.test(icon) ? icon.slice(1, -1) : REACTION_NAMES[icon]!;
}

/**
 * Custom emoji names of the GitHub octicons, created at startup from `assets/emojis/<name>.png`.
 * Several icons may share one emoji.
 */
export const GITHUB_EMOJIS: Record<keyof Icons, string> = {
  issueOpened: "gh-issue-opened",
  statusBacklog: "gh-issue-opened",
  statusTodo: "gh-status-todo",
  statusInProgress: "gh-status-in-progress",
  statusInReview: "gh-status-in-review",
  issueCompleted: "gh-issue-closed",
  issueNotPlanned: "gh-skip",
  issueDuplicate: "gh-duplicate",
  issueReopened: "gh-issue-reopened",
  issueTransferred: "gh-arrow-right",
  issueDeleted: "gh-trash",
  prOpen: "gh-git-pull-request",
  prLinked: "gh-git-pull-request",
  prMerged: "gh-git-merge",
  prClosed: "gh-git-pull-request-closed",
  prAutoMerge: "gh-auto-merge",
  prConflict: "gh-conflict",
  ciFailed: "gh-ci-failed",
  // The team's own emoji, reused when it exists: no duplicate next to the ones people put.
  reviewCommented: "reviewed",
  reviewChangesRequested: "gh-pr-changes-requested",
  reviewApproved: "gh-pr-approved",
};

/** Names of the custom emojis the bot can create. */
export const CUSTOM_EMOJIS: ReadonlySet<string> = new Set(Object.values(GITHUB_EMOJIS));

export const readImage = (name: string): Uint8Array<ArrayBuffer> => readFileSync(new URL(`../assets/emojis/${name}.png`, import.meta.url));

/**
 * The icons to use. With the GitHub set, octicons missing from the chat server are created first.
 * If the server refuses any (no permission, emoji quota reached…), every icon stays a standard
 * emoji: an unknown custom emoji would show as raw `:name:` text, and a mix of both sets reads badly.
 * Throws when the server cannot be reached or fails: the emojis may well be there, and nothing else
 * would work anyway.
 */
export async function resolveIcons(
  set: IconSetName,
  chat: Pick<Chat, "emojiExists" | "createEmoji">,
  image: (name: string) => Uint8Array<ArrayBuffer> = readImage,
): Promise<Icons> {
  if (set === "emoji") return EMOJI_ICONS;
  const missing: string[] = [];
  for (const name of new Set(Object.values(GITHUB_EMOJIS))) {
    if (!(await ensureEmoji(chat, name, image))) missing.push(name);
  }
  if (missing.length) {
    log.error("GitHub icons unavailable, using standard emojis: the next startup tries again", { missing });
    return EMOJI_ICONS;
  }
  return Object.fromEntries(Object.entries(GITHUB_EMOJIS).map(([key, name]) => [key, `:${name}:`])) as unknown as Icons;
}

/** Whether an error says the server could not be reached or failed, rather than refused. */
function unreachable(err: unknown): boolean {
  return !(err instanceof HttpError) || err.status >= 500 || err.status === 429;
}

/**
 * Whether the custom emoji exists, creating it from its shipped image if it does not. False when
 * the server refuses to create it; throws when it cannot be reached or fails.
 */
export async function ensureEmoji(
  chat: Pick<Chat, "emojiExists" | "createEmoji">,
  name: string,
  image: (name: string) => Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  if (await chat.emojiExists(name)) return true;
  try {
    await chat.createEmoji(name, image(name));
    log.info("custom emoji created", { emoji: name });
    return true;
  } catch (err) {
    if (unreachable(err)) throw err;
    // Someone else may have created it meanwhile.
    if (await chat.emojiExists(name)) return true;
    log.warn("cannot create custom emoji: the bot needs the permission to create emojis, within the emoji quota", {
      emoji: name,
      err,
    });
    return false;
  }
}
