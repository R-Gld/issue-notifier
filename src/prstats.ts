import type { Messages } from "./i18n.ts";

/**
 * Pull request statistics over a period: pure functions over what GitHub says of the announced PRs.
 * Durations are in business days: days of 24 hours, weekends excluded, in the given timezone.
 */

/** What the statistics need of one announced PR. */
export interface PrFacts {
  /** kChat username of the author, or else of whoever announced it. */
  author: string;
  /** When it was up for review: announced, or ready for review later. */
  start: string;
  /** First review by someone else, if any. */
  firstReview: string | null;
  merged: string | null;
  /** Closed without merge. */
  closed: string | null;
  /** Reviews by others: kChat username when known, GitHub login otherwise. */
  reviews: Array<{ user: string; at: string }>;
}

/** A period [from, to). */
export interface Period {
  from: Date;
  to: Date;
}

export interface Durations {
  count: number;
  median: number | null;
  /** The 90th percentile: one PR out of ten waits longer. */
  p90: number | null;
}

export interface TeamStats {
  merged: number;
  closed: number;
  reviews: number;
  firstReview: Durations;
  /** Share of first reviews within one business day; null without any. */
  underOneDay: number | null;
  merge: Durations;
  reminders: number;
}

export interface PersonStats {
  merged: number;
  firstReview: Durations;
  merge: Durations;
  reviews: number;
  /** Share of the team's reviews; null when the team made none. */
  share: number | null;
}

const DAY_MS = 86_400_000;

/** Year, month (1–12) and day of an instant in a timezone. */
export function zonedDate(t: Date, timezone: string): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: timezone, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(t);
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  return { year: get("year"), month: get("month"), day: get("day") };
}

/** Midnight of a day in a timezone; months and days may overflow, as with Date.UTC. */
export function zonedMidnight(year: number, month: number, day: number, timezone: string): Date {
  const utc = Date.UTC(year, month - 1, day);
  const offset = (t: number) => {
    const p = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    }).formatToParts(t);
    const get = (type: string) => Number(p.find((x) => x.type === type)!.value);
    return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) - t;
  };
  // The offset of midnight itself, which a DST change the same day could make differ.
  return new Date(utc - offset(utc - offset(utc)));
}

/** The calendar month holding `t`, in a timezone; `shift` moves it by whole months. */
export function monthOf(t: Date, timezone: string, shift = 0): Period {
  const { year, month } = zonedDate(t, timezone);
  return { from: zonedMidnight(year, month + shift, 1, timezone), to: zonedMidnight(year, month + shift + 1, 1, timezone) };
}

/** Whether `t` falls on the first weekday of its month, in a timezone. */
export function isFirstBusinessDay(t: Date, timezone: string): boolean {
  const { year, month, day } = zonedDate(t, timezone);
  const weekday = (d: number) => new Date(Date.UTC(year, month - 1, d)).getUTCDay();
  const business = (d: number) => weekday(d) !== 0 && weekday(d) !== 6;
  if (!business(day)) return false;
  for (let d = 1; d < day; d++) if (business(d)) return false;
  return true;
}

/** Time between two instants, weekends excluded, in days of 24 hours; 0 if `to` is not later. */
export function businessDuration(from: string, to: string, timezone: string): number {
  const a = Date.parse(from);
  const b = Date.parse(to);
  if (b <= a) return 0;
  let { year, month, day } = zonedDate(new Date(a), timezone);
  let total = 0;
  for (let start = zonedMidnight(year, month, day, timezone).getTime(); start < b; ) {
    const end = zonedMidnight(year, month, day + 1, timezone).getTime();
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    if (weekday !== 0 && weekday !== 6) total += Math.max(0, Math.min(b, end) - Math.max(a, start));
    ({ year, month, day } = zonedDate(new Date(end), timezone));
    start = end;
  }
  return total / DAY_MS;
}

/** Linear interpolation between the closest ranks; null for no values. */
export function percentile(values: number[], q: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((x, y) => x - y);
  const k = (sorted.length - 1) * q;
  const low = Math.floor(k);
  const high = Math.min(low + 1, sorted.length - 1);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (k - low);
}

const within = (at: string | null, p: Period): at is string => at !== null && Date.parse(at) >= p.from.getTime() && Date.parse(at) < p.to.getTime();

function durations(values: number[]): Durations {
  return { count: values.length, median: percentile(values, 0.5), p90: percentile(values, 0.9) };
}

/** First reviews given in the period, and merges done in it, from their start. */
function delays(facts: PrFacts[], period: Period, timezone: string) {
  const firstReview = facts.filter((f) => within(f.firstReview, period)).map((f) => businessDuration(f.start, f.firstReview!, timezone));
  const merge = facts.filter((f) => within(f.merged, period)).map((f) => businessDuration(f.start, f.merged!, timezone));
  return { firstReview, merge };
}

export function teamStats(facts: PrFacts[], period: Period, timezone: string, reminders: number): TeamStats {
  const { firstReview, merge } = delays(facts, period, timezone);
  return {
    merged: facts.filter((f) => within(f.merged, period)).length,
    closed: facts.filter((f) => within(f.closed, period)).length,
    reviews: facts.reduce((n, f) => n + f.reviews.filter((r) => within(r.at, period)).length, 0),
    firstReview: durations(firstReview),
    underOneDay: firstReview.length ? firstReview.filter((d) => d < 1).length / firstReview.length : null,
    merge: durations(merge),
    reminders,
  };
}

export function personStats(facts: PrFacts[], user: string, period: Period, timezone: string): PersonStats {
  const theirs = facts.filter((f) => f.author === user);
  const { firstReview, merge } = delays(theirs, period, timezone);
  const all = facts.flatMap((f) => f.reviews.filter((r) => within(r.at, period)));
  const mine = all.filter((r) => r.user === user).length;
  return {
    merged: theirs.filter((f) => within(f.merged, period)).length,
    firstReview: durations(firstReview),
    merge: durations(merge),
    reviews: mine,
    share: all.length ? mine / all.length : null,
  };
}

/** Whether anything happened in the period worth comparing to. */
export function hasActivity(s: TeamStats): boolean {
  return s.merged + s.closed + s.reviews > 0;
}

interface StatsRow {
  label: string;
  values: Array<number | null>;
  format: (n: number) => string;
}

/**
 * A markdown table of statistics, a column per period; the first one gets ↑, ↓ or = against the
 * second, compared as shown.
 */
export function statsTable(columns: string[], rows: StatsRow[]): string {
  const cell = (row: StatsRow, i: number) => {
    const v = row.values[i];
    if (v === null || v === undefined) return "—";
    const shown = row.format(v);
    const prev = row.values[1];
    if (i > 0 || columns.length < 2 || prev === null || prev === undefined) return shown;
    const before = row.format(prev);
    return `${shown} ${shown === before ? "=" : v > prev ? "↑" : "↓"}`;
  };
  return [
    `| | ${columns.join(" | ")} |`,
    `|---|${columns.map(() => "---|").join("")}`,
    ...rows.map((r) => `| ${r.label} | ${columns.map((_, i) => cell(r, i)).join(" | ")} |`),
  ].join("\n");
}

/** The monthly report of a channel: the month, against the one before when it had activity. */
export function renderTeamStats(t: Messages["prStats"], month: string, cur: TeamStats, prev: { month: string; stats: TeamStats } | null): string {
  if (!hasActivity(cur)) return `${t.title(month)}\n${t.nothing}`;
  const all = prev && hasActivity(prev.stats) ? [cur, prev.stats] : [cur];
  const count = (n: number) => String(n);
  const row = (label: string, pick: (s: TeamStats) => number | null, format: (n: number) => string): StatsRow => ({ label, values: all.map(pick), format });
  const table = statsTable(all.length > 1 ? [month, prev!.month] : [month], [
    row(t.team.merged, (s) => s.merged, count),
    row(t.team.closed, (s) => s.closed, count),
    row(t.team.reviews, (s) => s.reviews, count),
    row(t.team.firstReview, (s) => s.firstReview.median, t.days),
    row(t.team.firstReviewSlow, (s) => s.firstReview.p90, t.days),
    row(t.team.underOneDay, (s) => s.underOneDay, t.percent),
    row(t.team.merge, (s) => s.merge.median, t.days),
    row(t.team.mergeSlow, (s) => s.merge.p90, t.days),
    row(t.team.reminders, (s) => s.reminders, count),
  ]);
  return `${t.title(month)}\n${table}\n${t.note}`;
}

/** One's own statistics: this month so far, against the previous one. */
export function renderPersonStats(t: Messages["prStats"], prevMonth: string, cur: PersonStats, prev: PersonStats): string {
  const all = [cur, prev];
  if (all.every((s) => s.merged + s.reviews + s.firstReview.count === 0)) return `${t.personalTitle}\n${t.nothing}`;
  const count = (n: number) => String(n);
  const row = (label: string, pick: (s: PersonStats) => number | null, format: (n: number) => string): StatsRow => ({ label, values: all.map(pick), format });
  const table = statsTable([t.thisMonth, prevMonth], [
    row(t.person.merged, (s) => s.merged, count),
    row(t.person.firstReview, (s) => s.firstReview.median, t.days),
    row(t.person.firstReviewSlow, (s) => s.firstReview.p90, t.days),
    row(t.person.merge, (s) => s.merge.median, t.days),
    row(t.person.mergeSlow, (s) => s.merge.p90, t.days),
    row(t.person.reviews, (s) => s.reviews, count),
    row(t.person.share, (s) => s.share, t.percent),
  ]);
  return `${t.personalTitle}\n${table}\n${t.note}`;
}
