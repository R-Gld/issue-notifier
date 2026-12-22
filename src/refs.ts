import type { IssueRef } from "./domain.ts";

/** A GitHub closing keyword right before a reference: `Fixes #1`, `closes: owner/name#2`. */
const CLOSING = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+$/i;

/**
 * Issues referenced in a PR title/body: `#123` and `fixes #123` (in `repo`), `owner/name#123`
 * and full issue URLs (in any of `known` repositories). Code spans and blocks are ignored.
 * Repository names are returned as written in `known`. `closing`: after a closing keyword
 * (`Fixes #123`) at least once.
 */
export function extractIssueRefs(text: string | null | undefined, repo: string, known: readonly string[] = [repo]): Array<IssueRef & { closing: boolean }> {
  if (!text) return [];
  const clean = text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ").replace(/<!--[\s\S]*?-->/g, " ");
  const canonical = new Map([...known, repo].map((r) => [r.toLowerCase(), r]));
  const found = new Map<string, IssueRef & { closing: boolean }>();
  const add = (name: string, n: string, at: number) => {
    const r = canonical.get(name.toLowerCase());
    if (!r) return;
    const key = `${r.toLowerCase()}#${n}`;
    const closing = CLOSING.test(clean.slice(Math.max(0, at - 20), at)) || !!found.get(key)?.closing;
    found.set(key, { repo: r, number: Number(n), closing });
  };
  // Bare #123, not part of a word or of another repo's reference.
  for (const m of clean.matchAll(/(?<![\w/#&-])#(\d+)\b/g)) add(repo, m[1]!, m.index);
  for (const m of clean.matchAll(/(?<![\w./-])([\w.-]+\/[\w.-]+)#(\d+)\b/g)) add(m[1]!, m[2]!, m.index);
  for (const m of clean.matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\b/gi)) add(m[1]!, m[2]!, m.index);
  return [...found.values()].sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number);
}
