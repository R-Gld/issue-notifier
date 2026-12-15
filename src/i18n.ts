import type { PrState } from "./domain.ts";
import type { Icons } from "./icons.ts";

/** GitHub statuses of open issues that have their own icon. */
export type OpenStatus = "backlog" | "todo" | "inProgress" | "inReview";

const STATUS_ICON: Record<OpenStatus, keyof Icons> = {
  backlog: "statusBacklog",
  todo: "statusTodo",
  inProgress: "statusInProgress",
  inReview: "statusInReview",
};

const statusIcon = (i: Icons, status: OpenStatus | null) => i[status ? STATUS_ICON[status] : "issueOpened"];

/** Why a pull request is waiting, and on whom. */
export type PrWait = "review" | "rereview" | "changes" | "merge";

export const LOCALES = ["en", "fr"] as const;
export type Locale = (typeof LOCALES)[number];

/**
 * Everything the bot writes in the chat. Arguments are already rendered (bold users, defused
 * GitHub text, PR references), so translations only arrange words around them.
 */
export interface Messages {
  /** BCP 47 locale for dates of replayed history. */
  dateLocale: string;
  /** Separator between a field name and its value. */
  colon: string;
  field: {
    status: string;
    type: string;
    labels: string;
    milestone: string;
    assignee: string;
    assignees: string;
    author: string;
    linkedPrs: string;
  };
  status: {
    open: string;
    /** An open issue with a GitHub status, by its name as GitHub shows it. */
    openAs: (status: OpenStatus | null, name: string) => string;
    completed: string;
    notPlanned: string;
    duplicate: string;
    duplicateOf: (n: number) => string;
    transferred: string;
    deleted: string;
  };
  prState: Record<PrState, string>;
  emptyComment: string;
  commented: (user: string) => string;
  selfAssigned: (user: string) => string;
  assigned: (user: string, by: string) => string;
  selfUnassigned: (user: string) => string;
  unassigned: (user: string, by: string) => string;
  closedCompleted: (by: string) => string;
  closedNotPlanned: (by: string) => string;
  closedDuplicate: (by: string) => string;
  closedDuplicateOf: (n: number, by: string) => string;
  reopened: (by: string) => string;
  renamed: (from: string, to: string, by: string) => string;
  labelAdded: (label: string, by: string) => string;
  labelRemoved: (label: string, by: string) => string;
  typeSet: (type: string, by: string) => string;
  typeRemoved: (by: string) => string;
  milestoneSet: (milestone: string, by: string) => string;
  milestoneRemoved: (by: string) => string;
  transferred: (to: string | null, by: string) => string;
  deleted: (by: string) => string;
  prLinked: (pr: string, title: string, by: string) => string;
  prMerged: (pr: string, by: string) => string;
  prClosed: (pr: string, by: string) => string;
  /** Thread replies under a PR announcement, `by` being a rendered GitHub user. */
  prApprovedBy: (by: string) => string;
  prAutoMergeBy: (by: string) => string;
  prMergedBy: (by: string) => string;
  prClosedBy: (by: string) => string;
  /** Answer to the PR status slash command, sent as a direct message. */
  prStatus: {
    title: string;
    toReview: (count: number) => string;
    mine: (count: number) => string;
    nothingToReview: string;
    noneOfYours: string;
    /** Nothing at all: no section is shown. */
    allClear: string;
    /** Label of the link to the announcement's thread. */
    thread: string;
    /** How long the PR has been waiting, in business days. */
    waiting: (days: number) => string;
    state: Record<PrWait | "draft", string>;
    /** Ephemeral answer in the channel where the command was typed. */
    sent: string;
    failed: string;
    /** Someone else's status (`/command @someone`): their texts. */
    other: {
      title: (user: string) => string;
      mine: (count: number) => string;
      nothingToReview: string;
      noneOfYours: string;
      allClear: (user: string) => string;
    };
    /** The whole team's (`/command team`). */
    team: {
      title: string;
      reviewers: (count: number) => string;
      authors: (count: number) => string;
      drafts: (count: number) => string;
      none: string;
      allClear: string;
    };
    unknownUser: (user: string) => string;
    /** Ephemeral answer to an argument the command does not take. */
    usage: (command: string) => string;
  };
  /** The 🆙 posted under a PR announcement that waits, with the people it waits on. */
  prReminder: (wait: PrWait, mentions: string) => string;
}

const en = (i: Icons): Messages => ({
  dateLocale: "en-GB",
  colon: ": ",
  field: {
    status: "Status",
    type: "Type",
    labels: "Labels",
    milestone: "Milestone",
    assignee: "Assignee",
    assignees: "Assignees",
    author: "Author",
    linkedPrs: "Linked PRs",
  },
  status: {
    open: `${i.issueOpened} Open`,
    openAs: (status, name) => `${statusIcon(i, status)} Open (${name})`,
    completed: `${i.issueCompleted} Closed (completed)`,
    notPlanned: `${i.issueNotPlanned} Closed (not planned)`,
    duplicate: `${i.issueDuplicate} Closed (duplicate)`,
    duplicateOf: (n) => `${i.issueDuplicate} Duplicate of #${n}`,
    transferred: `${i.issueTransferred} Transferred`,
    deleted: `${i.issueDeleted} Deleted`,
  },
  prState: { open: `${i.prOpen} open`, merged: `${i.prMerged} merged`, closed: `${i.prClosed} closed` },
  emptyComment: "_(empty comment)_",
  commented: (user) => `💬 ${user} commented:`,
  selfAssigned: (user) => `👤 ${user} self-assigned the issue`,
  assigned: (user, by) => `👤 Assigned to ${user} by ${by}`,
  selfUnassigned: (user) => `👤 ${user} unassigned themselves`,
  unassigned: (user, by) => `👤 ${user} unassigned by ${by}`,
  closedCompleted: (by) => `${i.issueCompleted} Closed (completed) by ${by}`,
  closedNotPlanned: (by) => `${i.issueNotPlanned} Closed (not planned) by ${by}`,
  closedDuplicate: (by) => `${i.issueDuplicate} Closed as duplicate by ${by}`,
  closedDuplicateOf: (n, by) => `${i.issueDuplicate} Closed as duplicate of #${n} by ${by}`,
  reopened: (by) => `${i.issueReopened} Reopened by ${by}`,
  renamed: (from, to, by) => `✏️ Title changed by ${by}: ~~${from}~~ → **${to}**`,
  labelAdded: (label, by) => `🏷️ Label ${label} added by ${by}`,
  labelRemoved: (label, by) => `🏷️ Label ${label} removed by ${by}`,
  typeSet: (type, by) => `🏷️ Type set to **${type}** by ${by}`,
  typeRemoved: (by) => `🏷️ Type removed by ${by}`,
  milestoneSet: (milestone, by) => `🎯 Milestone **${milestone}** set by ${by}`,
  milestoneRemoved: (by) => `🎯 Milestone removed by ${by}`,
  transferred: (to, by) => `${i.issueTransferred} Transferred${to ? ` to ${to}` : ""} by ${by}`,
  deleted: (by) => `${i.issueDeleted} Deleted by ${by}`,
  prLinked: (pr, title, by) => `${i.prLinked} Linked PR: ${pr} ${title} by ${by}`,
  prMerged: (pr, by) => `${i.prMerged} PR ${pr} merged by ${by}`,
  prClosed: (pr, by) => `${i.prClosed} PR ${pr} closed without merge by ${by}`,
  prApprovedBy: (by) => `${i.reviewApproved} Approved by ${by}`,
  prStatus: {
    title: "#### 🔍 Your pull requests",
    toReview: (n) => `**To review** (${n})`,
    mine: (n) => `**Yours** (${n})`,
    nothingToReview: "_No pull request is waiting for your review._",
    noneOfYours: "_You have no open pull request._",
    allClear: "Nothing to review, and no open pull request of yours. 🎉",
    thread: "the thread",
    waiting: (d) => (d === 0 ? "since today" : `for ${d} business day${d > 1 ? "s" : ""}`),
    state: {
      review: "👀 waiting for a review",
      rereview: "🔁 new changes waiting for a review",
      changes: "✏️ review comments to address",
      merge: "✅ approved, ready to merge",
      draft: "📝 draft",
    },
    sent: "📬 Your pull request status is in your direct messages.",
    failed: "⚠️ Could not read the pull requests' status, try again in a moment.",
    other: {
      title: (u) => `#### 🔍 @${u}'s pull requests`,
      mine: (n) => `**Theirs** (${n})`,
      nothingToReview: "_No pull request is waiting for their review._",
      noneOfYours: "_They have no open pull request._",
      allClear: (u) => `Nothing for @${u} to review, and no open pull request of theirs. 🎉`,
    },
    team: {
      title: "#### 🔍 The team's pull requests",
      reviewers: (n) => `**Waiting on reviewers** (${n})`,
      authors: (n) => `**Waiting on their author** (${n})`,
      drafts: (n) => `**Drafts** (${n})`,
      none: "_None._",
      allClear: "No announced pull request is open. 🎉",
    },
    unknownUser: (u) => `⚠️ There is no @${u} on kChat.`,
    usage: (c) => `Usage: \`${c}\` for your pull requests, \`${c} @someone\` for theirs, \`${c} team\` for the whole team's.`,
  },
  prAutoMergeBy: (by) => `${i.prAutoMerge} Auto-merge enabled by ${by}`,
  prMergedBy: (by) => `${i.prMerged} Merged by ${by}`,
  prClosedBy: (by) => `${i.prClosed} Closed without merge by ${by}`,
  prReminder: (wait, mentions) =>
    `🆙 ${mentions ? `${mentions} ` : ""}${
      {
        review: "this PR is waiting for a review",
        rereview: "new changes are waiting for a review",
        changes: "review comments are waiting to be addressed",
        merge: "this PR is approved and ready to merge",
      }[wait]
    }`,
});

const fr = (i: Icons): Messages => ({
  dateLocale: "fr-CH",
  colon: " : ",
  field: {
    status: "Statut",
    type: "Type",
    labels: "Labels",
    milestone: "Milestone",
    assignee: "Assignee",
    assignees: "Assignees",
    author: "Auteur",
    linkedPrs: "PRs liées",
  },
  status: {
    open: `${i.issueOpened} Ouverte`,
    openAs: (status, name) => `${statusIcon(i, status)} Ouverte (${name})`,
    completed: `${i.issueCompleted} Fermée (completed)`,
    notPlanned: `${i.issueNotPlanned} Fermée (not planned)`,
    duplicate: `${i.issueDuplicate} Fermée (doublon)`,
    duplicateOf: (n) => `${i.issueDuplicate} Doublon de #${n}`,
    transferred: `${i.issueTransferred} Transférée`,
    deleted: `${i.issueDeleted} Supprimée`,
  },
  prState: { open: `${i.prOpen} ouverte`, merged: `${i.prMerged} mergée`, closed: `${i.prClosed} fermée` },
  emptyComment: "_(commentaire vide)_",
  commented: (user) => `💬 ${user} a commenté :`,
  selfAssigned: (user) => `👤 ${user} s'est assigné l'issue`,
  assigned: (user, by) => `👤 Assignée à ${user} par ${by}`,
  selfUnassigned: (user) => `👤 ${user} s'est retiré de l'issue`,
  unassigned: (user, by) => `👤 ${user} retiré de l'issue par ${by}`,
  closedCompleted: (by) => `${i.issueCompleted} Fermée (completed) par ${by}`,
  closedNotPlanned: (by) => `${i.issueNotPlanned} Fermée (not planned) par ${by}`,
  closedDuplicate: (by) => `${i.issueDuplicate} Fermée comme doublon par ${by}`,
  closedDuplicateOf: (n, by) => `${i.issueDuplicate} Fermée comme doublon de #${n} par ${by}`,
  reopened: (by) => `${i.issueReopened} Rouverte par ${by}`,
  renamed: (from, to, by) => `✏️ Titre modifié par ${by} : ~~${from}~~ → **${to}**`,
  labelAdded: (label, by) => `🏷️ Label ${label} ajouté par ${by}`,
  labelRemoved: (label, by) => `🏷️ Label ${label} retiré par ${by}`,
  typeSet: (type, by) => `🏷️ Type défini sur **${type}** par ${by}`,
  typeRemoved: (by) => `🏷️ Type retiré par ${by}`,
  milestoneSet: (milestone, by) => `🎯 Milestone **${milestone}** par ${by}`,
  milestoneRemoved: (by) => `🎯 Milestone retirée par ${by}`,
  transferred: (to, by) => `${i.issueTransferred} Transférée${to ? ` vers ${to}` : ""} par ${by}`,
  deleted: (by) => `${i.issueDeleted} Supprimée par ${by}`,
  prLinked: (pr, title, by) => `${i.prLinked} PR liée : ${pr} ${title} par ${by}`,
  prMerged: (pr, by) => `${i.prMerged} PR ${pr} mergée par ${by}`,
  prClosed: (pr, by) => `${i.prClosed} PR ${pr} fermée sans merge par ${by}`,
  prApprovedBy: (by) => `${i.reviewApproved} Approuvée par ${by}`,
  prStatus: {
    title: "#### 🔍 Tes pull requests",
    toReview: (n) => `**À reviewer** (${n})`,
    mine: (n) => `**Les tiennes** (${n})`,
    nothingToReview: "_Aucune PR n'attend ta review._",
    noneOfYours: "_Tu n'as aucune PR ouverte._",
    allClear: "Rien à reviewer, et aucune PR ouverte à ton nom. 🎉",
    thread: "le thread",
    waiting: (d) => (d === 0 ? "depuis aujourd'hui" : `depuis ${d} jour${d > 1 ? "s" : ""} ouvré${d > 1 ? "s" : ""}`),
    state: {
      review: "👀 en attente de review",
      rereview: "🔁 nouvelles modifications en attente de review",
      changes: "✏️ commentaires de review à traiter",
      merge: "✅ approuvée, prête à être mergée",
      draft: "📝 draft",
    },
    sent: "📬 L'état de tes PR t'attend en message privé.",
    failed: "⚠️ Impossible de lire l'état des PR, réessaie dans un instant.",
    other: {
      title: (u) => `#### 🔍 Les pull requests de @${u}`,
      mine: (n) => `**Les siennes** (${n})`,
      nothingToReview: "_Aucune PR n'attend sa review._",
      noneOfYours: "_Aucune PR ouverte à son nom._",
      allClear: (u) => `Rien à reviewer pour @${u}, et aucune PR ouverte à son nom. 🎉`,
    },
    team: {
      title: "#### 🔍 Les pull requests de l'équipe",
      reviewers: (n) => `**En attente des reviewers** (${n})`,
      authors: (n) => `**En attente de leur auteur** (${n})`,
      drafts: (n) => `**Drafts** (${n})`,
      none: "_Aucune._",
      allClear: "Aucune PR annoncée n'est ouverte. 🎉",
    },
    unknownUser: (u) => `⚠️ Personne ne s'appelle @${u} sur kChat.`,
    usage: (c) => `Utilisation : \`${c}\` pour tes PR, \`${c} @quelqu'un\` pour les siennes, \`${c} équipe\` pour celles de toute l'équipe.`,
  },
  prAutoMergeBy: (by) => `${i.prAutoMerge} Auto-merge activé par ${by}`,
  prMergedBy: (by) => `${i.prMerged} Mergée par ${by}`,
  prClosedBy: (by) => `${i.prClosed} Fermée sans merge par ${by}`,
  prReminder: (wait, mentions) =>
    `🆙 ${mentions ? `${mentions} ` : ""}${
      {
        review: "cette PR attend une review",
        rereview: "de nouvelles modifications attendent une review",
        changes: "des commentaires de review attendent d'être traités",
        merge: "cette PR est approuvée, elle peut être mergée",
      }[wait]
    }`,
});

const DICTIONARIES: Record<Locale, (icons: Icons) => Messages> = { en, fr };

/** The messages of a language, drawn with the given status icons. */
export function messages(locale: Locale, icons: Icons): Messages {
  return DICTIONARIES[locale](icons);
}
