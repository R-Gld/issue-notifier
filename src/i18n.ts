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
  /** A new version running, after `from` (null: the first one told about). */
  deployed: (from: string | null, to: string) => string;
  releaseNotes: string;
  /** When a problem alerted about happened, once. */
  alertOnce: (at: string) => string;
  /** When a problem alerted about happened, several times. */
  alertRepeated: (count: number, from: string, to: string) => string;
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
  /** `reviewer`: a kChat mention, or a rendered GitHub user when they are not in the team. */
  prRereviewRequested: (reviewer: string, by: string) => string;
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
    /** Approved, but conflicting or with a failed CI. */
    blocked: string;
    /** Next to the state: the PR conflicts with its base branch. */
    conflict: string;
    /** Next to the state: a check failed on its last commit. */
    ciFailed: string;
    /** Ephemeral answer in the channel where the command was typed. */
    sent: string;
    failed: string;
    /** GitHub's rate limit: when it ends, as a local time, if known. */
    rateLimited: (resetAt: string | null) => string;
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
    /** Open PRs never announced. */
    unannounced: { title: (count: number) => string; ready: string };
    unknownUser: (user: string) => string;
    /** Ephemeral answer to an argument the command does not take. */
    usage: (command: string) => string;
    /** The morning recap: ephemeral answers to `/command recap…`, and the line ending each recap. */
    recap: {
      on: (command: string) => string;
      off: (command: string) => string;
      isOn: (command: string) => string;
      isOff: (command: string) => string;
      footer: (command: string) => string;
    };
  };
  /** The 🆙 posted under a PR announcement that waits, with the people it waits on; `blocked`: approved, not mergeable. */
  prReminder: (wait: PrWait, mentions: string, blocked: boolean) => string;
  /** Pull request statistics: the monthly report of a channel, and one's own. */
  prStats: {
    title: (month: string) => string;
    personalTitle: string;
    /** Column of the month in progress. */
    thisMonth: string;
    team: Record<"merged" | "closed" | "reviews" | "firstReview" | "firstReviewSlow" | "underOneDay" | "merge" | "mergeSlow" | "reminders", string>;
    person: Record<"merged" | "firstReview" | "firstReviewSlow" | "merge" | "mergeSlow" | "reviews" | "share", string>;
    days: (days: number) => string;
    percent: (share: number) => string;
    /** How to read the durations, under the table. */
    note: string;
    nothing: string;
  };
}

const en = (i: Icons): Messages => ({
  prStats: {
    title: (m) => `#### 📊 Pull requests in ${m}`,
    personalTitle: "#### 📊 Your pull request stats",
    thisMonth: "This month",
    team: {
      merged: "Merged",
      closed: "Closed without merge",
      reviews: "Reviews",
      firstReview: "First review (median)",
      firstReviewSlow: "First review (slow cases)",
      underOneDay: "Reviewed within a day",
      merge: "Until merged (median)",
      mergeSlow: "Until merged (slow cases)",
      reminders: "🆙 posted",
    },
    person: {
      merged: "Your PRs merged",
      firstReview: "First review received (median)",
      firstReviewSlow: "First review received (slow cases)",
      merge: "Until merged (median)",
      mergeSlow: "Until merged (slow cases)",
      reviews: "Your reviews",
      share: "Your share of the team's reviews",
    },
    days: (d) => `${d.toFixed(1)} d`,
    percent: (s) => `${Math.round(s * 100)} %`,
    note: "_Business days, from the announcement. Slow cases: one PR out of ten waits longer._",
    nothing: "_No announced pull request in that period._",
  },
  dateLocale: "en-GB",
  alertOnce: (at) => `At ${at}`,
  deployed: (from, to) => (from ? `updated from ${from} to **${to}**` : `**${to}** deployed`),
  releaseNotes: "release notes",
  alertRepeated: (count, from, to) => `${count} times, from ${from} to ${to}`,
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
    blocked: "✅ approved, to fix before merging",
    conflict: "conflicts",
    ciFailed: "CI failed",
    sent: "📬 Your pull request status is in your direct messages.",
    failed: "⚠️ Could not read the pull requests' status, try again in a moment.",
    rateLimited: (at) => `⏳ GitHub is limiting the bot's requests for now (rate limit): try again ${at ? `after ${at}` : "later"}.`,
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
    unannounced: { title: (n) => `**Not announced yet** (${n})`, ready: "📣 open, not announced" },
    unknownUser: (u) => `⚠️ There is no @${u} on kChat.`,
    usage: (c) =>
      `Usage: \`${c}\` for your pull requests, \`${c} @someone\` for theirs, \`${c} team\` for the whole team's, \`${c} stats\` for your stats, \`${c} recap on\` or \`off\` for your morning recap.`,
    recap: {
      on: (c) => `☀️ You will get your pull requests by direct message on business-day mornings, when one waits on you, except while you are away (holidays in your kChat status). \`${c} recap off\` to stop.`,
      off: (c) => `🌙 No more morning recap. \`${c} recap on\` to get it again.`,
      isOn: (c) => `☀️ Your morning recap is on. \`${c} recap off\` to stop it.`,
      isOff: (c) => `🌙 Your morning recap is off. \`${c} recap on\` to get your pull requests by direct message on business-day mornings.`,
      footer: (c) => `_☀️ Morning recap · \`${c} recap off\` to stop it_`,
    },
  },
  prAutoMergeBy: (by) => `${i.prAutoMerge} Auto-merge enabled by ${by}`,
  prRereviewRequested: (reviewer, by) => `🔁 ${reviewer}, ${by} asks for your review again`,
  prMergedBy: (by) => `${i.prMerged} Merged by ${by}`,
  prClosedBy: (by) => `${i.prClosed} Closed without merge by ${by}`,
  prReminder: (wait, mentions, blocked) =>
    `🆙 ${mentions ? `${mentions} ` : ""}${
      {
        review: "this PR is waiting for a review",
        rereview: "new changes are waiting for a review",
        changes: "review comments are waiting to be addressed",
        merge: blocked ? "this PR is approved, its conflicts or its CI are left to fix" : "this PR is approved and ready to merge",
      }[wait]
    }`,
});

const fr = (i: Icons): Messages => ({
  prStats: {
    title: (m) => `#### 📊 Les pull requests en ${m}`,
    personalTitle: "#### 📊 Tes stats PR",
    thisMonth: "Ce mois-ci",
    team: {
      merged: "PR mergées",
      closed: "Fermées sans merge",
      reviews: "Reviews faites",
      firstReview: "Première review (médiane)",
      firstReviewSlow: "Première review (cas lents)",
      underOneDay: "Reviewées en moins d'un jour",
      merge: "Jusqu'au merge (médiane)",
      mergeSlow: "Jusqu'au merge (cas lents)",
      reminders: "🆙 postés",
    },
    person: {
      merged: "Tes PR mergées",
      firstReview: "Première review reçue (médiane)",
      firstReviewSlow: "Première review reçue (cas lents)",
      merge: "Jusqu'au merge (médiane)",
      mergeSlow: "Jusqu'au merge (cas lents)",
      reviews: "Tes reviews",
      share: "Ta part des reviews de l'équipe",
    },
    days: (d) => `${d.toFixed(1).replace(".", ",")} j`,
    percent: (s) => `${Math.round(s * 100)} %`,
    note: "_Jours ouvrés, depuis l'annonce. Cas lents : une PR sur dix attend plus longtemps._",
    nothing: "_Aucune PR annoncée sur cette période._",
  },
  dateLocale: "fr-CH",
  alertOnce: (at) => `Le ${at}`,
  deployed: (from, to) => (from ? `mis à jour de ${from} vers **${to}**` : `**${to}** déployé`),
  releaseNotes: "notes de version",
  alertRepeated: (count, from, to) => `${count} fois, du ${from} au ${to}`,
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
    blocked: "✅ approuvée, à corriger avant le merge",
    conflict: "en conflit",
    ciFailed: "CI en échec",
    sent: "📬 L'état de tes PR t'attend en message privé.",
    failed: "⚠️ Impossible de lire l'état des PR, réessaie dans un instant.",
    rateLimited: (at) => `⏳ GitHub limite pour l'instant les requêtes du bot (rate limit) : réessaie ${at ? `après ${at}` : "plus tard"}.`,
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
    unannounced: { title: (n) => `**Pas encore annoncées** (${n})`, ready: "📣 ouverte, pas annoncée" },
    unknownUser: (u) => `⚠️ Personne ne s'appelle @${u} sur kChat.`,
    usage: (c) =>
      `Utilisation : \`${c}\` pour tes PR, \`${c} @quelqu'un\` pour les siennes, \`${c} équipe\` pour celles de toute l'équipe, \`${c} stats\` pour tes stats, \`${c} recap on\` ou \`off\` pour ton récap du matin.`,
    recap: {
      on: (c) => `☀️ Tu recevras tes PR en message privé chaque matin de jour ouvré, quand l'une t'attend, sauf pendant tes absences (congés dans ton statut kChat). \`${c} recap off\` pour l'arrêter.`,
      off: (c) => `🌙 Plus de récap du matin. \`${c} recap on\` pour le recevoir à nouveau.`,
      isOn: (c) => `☀️ Ton récap du matin est activé. \`${c} recap off\` pour l'arrêter.`,
      isOff: (c) => `🌙 Ton récap du matin est désactivé. \`${c} recap on\` pour recevoir tes PR en message privé chaque matin de jour ouvré.`,
      footer: (c) => `_☀️ Récap du matin · \`${c} recap off\` pour l'arrêter_`,
    },
  },
  prAutoMergeBy: (by) => `${i.prAutoMerge} Auto-merge activé par ${by}`,
  prRereviewRequested: (reviewer, by) => `🔁 ${reviewer}, ${by} te redemande une review`,
  prMergedBy: (by) => `${i.prMerged} Mergée par ${by}`,
  prClosedBy: (by) => `${i.prClosed} Fermée sans merge par ${by}`,
  prReminder: (wait, mentions, blocked) =>
    `🆙 ${mentions ? `${mentions} ` : ""}${
      {
        review: "cette PR attend une review",
        rereview: "de nouvelles modifications attendent une review",
        changes: "des commentaires de review attendent d'être traités",
        merge: blocked ? "cette PR est approuvée, il reste ses conflits ou sa CI à corriger" : "cette PR est approuvée, elle peut être mergée",
      }[wait]
    }`,
});

const DICTIONARIES: Record<Locale, (icons: Icons) => Messages> = { en, fr };

/** The messages of a language, drawn with the given status icons. */
export function messages(locale: Locale, icons: Icons): Messages {
  return DICTIONARIES[locale](icons);
}
