import type { Gone, HistoryEvent, IssueSnapshot, IssueStatus, LinkedPr } from "./domain.ts";
import { messages, type Locale, type Messages, type OpenStatus } from "./i18n.ts";
import { EMOJI_ICONS, type Icons } from "./icons.ts";

export interface RenderOptions {
  /** GitHub login (lowercased) → kChat username. */
  team: Map<string, string>;
  excerptLength: number;
  locale: Locale;
  /** Status icons; standard emojis by default. */
  icons?: Icons;
  /** Timezone for dates shown in replayed history. */
  timezone?: string;
}

export interface RootState {
  /** `owner/name` of the issue. */
  repo: string;
  /** Name the repository in the title, for channels shared by several repositories. */
  showRepo: boolean;
  issue: IssueSnapshot;
  prs: LinkedPr[];
  duplicateOf: number | null;
  gone: Gone | null;
}

/**
 * Breaks `@name` in text coming from GitHub so kChat never turns it into a mention
 * (`@channel`, or a GitHub login that matches a kChat username). A word joiner keeps it readable.
 */
export function neutralizeMentions(text: string): string {
  return text.replace(/@(?=[\w.-])/g, "@\u2060");
}

/**
 * Puts URLs from GitHub text in code spans: still readable and copyable, but kChat
 * neither previews them nor inlines images.
 */
export function defuseUrls(text: string): string {
  // Code is left alone: kChat never links or previews inside it.
  return text
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/)
    .map((part, i) => (i % 2 ? part : defuseProse(part)))
    .join("");
}

function defuseProse(text: string): string {
  const code = (url: string) => `\`${url}\``;
  return text
    .replace(/!\[[^\]]*\]\((\S+?)\)/g, (_m, url: string) => `🖼️ ${code(url)}`)
    .replace(/\[([^\]]+)\]\((\S+?)\)/g, (_m, label: string, url: string) => `${label} (${code(url)})`)
    .replace(/<(https?:\/\/[^\s>]+)>/g, "$1")
    .replace(/(?<![`\w])https?:\/\/[^\s<>`"')\]]+/g, (url) => {
      const trailing = /[.,;:!?]+$/.exec(url)?.[0] ?? "";
      return code(url.slice(0, url.length - trailing.length)) + trailing;
    });
}

/** Inline text from GitHub (titles, labels, milestones…): no mentions, no links. */
export function plain(text: string): string {
  // Neutralise last, so no later transformation can rebuild a mention.
  return neutralizeMentions(defuseUrls(text));
}

/** A code span that survives backticks in its content. */
function codeSpan(text: string): string {
  return text.includes("`") ? `\`\` ${text} \`\`` : `\`${text}\``;
}

const shortName = (repo: string) => repo.slice(repo.indexOf("/") + 1);

/** `#12` for a PR of the issue's repository, `name#12` for one of another repository. */
function prRef(pr: LinkedPr, issueRepo: string): string {
  return pr.repo.toLowerCase() === issueRepo.toLowerCase() ? `#${pr.number}` : `${shortName(pr.repo)}#${pr.number}`;
}

/**
 * The icon of a GitHub status. In progress and In review share the `started` category: only the
 * name tells them apart. Unknown categories get the plain open icon.
 */
function openStatus(status: IssueStatus): OpenStatus | null {
  switch (status.category) {
    case "backlog":
      return "backlog";
    case "planned":
      return "todo";
    case "started":
      return /review/i.test(status.name) ? "inReview" : "inProgress";
    default:
      return null;
  }
}

const TYPE_EMOJI: Record<string, string> = { bug: "🐛", feature: "✨", task: "📋" };

export class Renderer {
  private readonly t: Messages;

  constructor(private readonly opts: RenderOptions) {
    this.t = messages(opts.locale, opts.icons ?? EMOJI_ICONS);
  }

  /** `@kchat` for a mapped user, a bold GitHub profile link otherwise. */
  mention(login: string): string {
    const kchat = this.opts.team.get(login.toLowerCase());
    return kchat ? `@${kchat}` : this.user(login);
  }

  /**
   * Never notifies anyone. No profile link: kChat previews the last link of a post,
   * so replies carry no links at all.
   */
  user(login: string): string {
    return `**${login}**`;
  }

  root({ repo, showRepo, issue, prs, duplicateOf, gone }: RootState): string {
    const emoji = TYPE_EMOJI[issue.type?.toLowerCase() ?? ""] ?? "📝";
    const ref = `${showRepo ? shortName(repo) : ""}#${issue.number}`;
    const title = `[${ref}](${issue.url}) · ${plain(issue.title)}`;
    // A heading so each thread stands out in the channel.
    const header = `#### ${emoji} ${gone ? `~~${title}~~` : title}`;

    const { field, colon } = this.t;
    const status: string[] = [`${field.status}${colon}${this.status(issue, duplicateOf, gone)}`];
    if (issue.type) status.push(`${field.type}${colon}${plain(issue.type)}`);
    if (issue.labels.length) status.push(`${field.labels}${colon}${issue.labels.map((l) => codeSpan(neutralizeMentions(l))).join(", ")}`);
    if (issue.milestone) status.push(`${field.milestone}${colon}${plain(issue.milestone)}`);

    const assignees = issue.assignees.map((a) => this.mention(a)).join(", ") || "—";
    const people = [
      `${issue.assignees.length > 1 ? field.assignees : field.assignee}${colon}${assignees}`,
      `${field.author}${colon}${this.user(issue.author)}`,
    ];

    const lines = [header, status.join(" · "), people.join(" · ")];
    if (prs.length) {
      const list = [...prs]
        .sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number)
        .map((pr) => `[${prRef(pr, repo)}](${pr.url}) (${this.t.prState[pr.state]})`);
      lines.push(`${field.linkedPrs}${colon}${list.join(", ")}`);
    }
    return lines.join("\n");
  }

  private status(issue: IssueSnapshot, duplicateOf: number | null, gone: Gone | null): string {
    const s = this.t.status;
    if (gone === "transferred") return s.transferred;
    if (gone === "deleted") return s.deleted;
    if (issue.state === "open")
      // Closed issues need no status: Done, Not planned and Duplicate are their close reasons.
      return issue.status ? s.openAs(openStatus(issue.status), plain(issue.status.name.toLowerCase())) : s.open;
    switch (issue.stateReason) {
      case "not_planned":
        return s.notPlanned;
      case "duplicate":
        return duplicateOf ? s.duplicateOf(duplicateOf) : s.duplicate;
      default:
        return s.completed;
    }
  }

  excerpt(body: string | null | undefined): string {
    const text = (body ?? "")
      .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
      .replace(/\r\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (!text) return `> ${this.t.emptyComment}`;
    const max = this.opts.excerptLength;
    let cut = text;
    if (text.length > max) {
      let slice = text.slice(0, max);
      // Never split an emoji (surrogate pair) in half.
      if (/[\uD800-\uDBFF]$/.test(slice)) slice = slice.slice(0, -1);
      const space = slice.lastIndexOf(" ");
      cut = `${(space > max * 0.6 ? slice.slice(0, space) : slice).trimEnd()}…`;
    }
    // Neutralise last: stripping HTML comments or links could otherwise rebuild a mention
    // (`@<!-- -->channel`).
    return neutralizeMentions(defuseUrls(cut))
      .split("\n")
      .map((l) => (l ? `> ${l}` : ">"))
      .join("\n");
  }

  commented(author: string, body: string | null | undefined): string {
    return `${this.t.commented(this.user(author))}\n${this.excerpt(body)}`;
  }

  /**
   * The only reply that mentions anyone: even a self-assignment pings, because being mentioned
   * makes the assignee follow the thread, and later replies then reach them without a cc.
   */
  assigned(assignee: string, actor: string): string {
    const who = this.mention(assignee);
    return assignee.toLowerCase() === actor.toLowerCase() ? this.t.selfAssigned(who) : this.t.assigned(who, this.user(actor));
  }

  unassigned(assignee: string, actor: string): string {
    return assignee.toLowerCase() === actor.toLowerCase()
      ? this.t.selfUnassigned(this.user(assignee))
      : this.t.unassigned(this.user(assignee), this.user(actor));
  }

  closed(issue: IssueSnapshot, actor: string, duplicateOf: number | null): string {
    const by = this.user(actor);
    switch (issue.stateReason) {
      case "not_planned":
        return this.t.closedNotPlanned(by);
      case "duplicate":
        return duplicateOf ? this.t.closedDuplicateOf(duplicateOf, by) : this.t.closedDuplicate(by);
      default:
        return this.t.closedCompleted(by);
    }
  }

  reopened(actor: string): string {
    return this.t.reopened(this.user(actor));
  }

  renamed(from: string, to: string, actor: string): string {
    return this.t.renamed(plain(from), plain(to), this.user(actor));
  }

  labeled(label: string, added: boolean, actor: string): string {
    const tag = codeSpan(neutralizeMentions(label));
    return added ? this.t.labelAdded(tag, this.user(actor)) : this.t.labelRemoved(tag, this.user(actor));
  }

  typed(type: string | null, actor: string): string {
    return type ? this.t.typeSet(plain(type), this.user(actor)) : this.t.typeRemoved(this.user(actor));
  }

  milestoned(milestone: string | null, actor: string): string {
    return milestone ? this.t.milestoneSet(plain(milestone), this.user(actor)) : this.t.milestoneRemoved(this.user(actor));
  }

  transferred(to: string | null, actor: string): string {
    return this.t.transferred(to ? plain(to) : null, this.user(actor));
  }

  deleted(actor: string): string {
    return this.t.deleted(this.user(actor));
  }

  prLinked(pr: LinkedPr, issueRepo: string, author: string): string {
    return this.t.prLinked(prRef(pr, issueRepo), plain(pr.title), this.user(author));
  }

  prMerged(pr: LinkedPr, issueRepo: string, actor: string): string {
    return this.t.prMerged(prRef(pr, issueRepo), this.user(actor));
  }

  prClosed(pr: LinkedPr, issueRepo: string, actor: string): string {
    return this.t.prClosed(prRef(pr, issueRepo), this.user(actor));
  }

  /**
   * A past event replayed into a new thread, prefixed with its original date.
   * Use a renderer without team mapping so history never mentions anyone.
   */
  historyEntry(e: HistoryEvent, issue: IssueSnapshot, repo: string): string {
    const date = new Intl.DateTimeFormat(this.t.dateLocale, {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: this.opts.timezone ?? "Europe/Zurich",
    }).format(new Date(e.at));
    return `🕰️ _${date}_\n${this.historyBody(e, issue, repo)}`;
  }

  private historyBody(e: HistoryEvent, issue: IssueSnapshot, repo: string): string {
    switch (e.kind) {
      case "commented":
        return this.commented(e.actor, e.body);
      case "assigned":
        return this.assigned(e.assignee, e.actor);
      case "unassigned":
        return this.unassigned(e.assignee, e.actor);
      case "labeled":
      case "unlabeled":
        return this.labeled(e.label, e.kind === "labeled", e.actor);
      case "renamed":
        return this.renamed(e.from, e.to, e.actor);
      case "typed":
        return this.typed(e.type, e.actor);
      case "milestoned":
        return this.milestoned(e.milestone, e.actor);
      case "closed":
        return this.closed({ ...issue, stateReason: e.stateReason }, e.actor, null);
      case "reopened":
        return this.reopened(e.actor);
      case "pr_linked":
        return this.prLinked(e.pr, repo, e.actor);
    }
  }
}
