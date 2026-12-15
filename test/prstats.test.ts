import { describe, expect, it } from "vitest";
import { messages } from "../src/i18n.ts";
import { EMOJI_ICONS } from "../src/icons.ts";
import {
  businessDuration,
  isFirstBusinessDay,
  monthOf,
  percentile,
  personStats,
  renderPersonStats,
  renderTeamStats,
  statsTable,
  teamStats,
  zonedDate,
  zonedMidnight,
  type PrFacts,
} from "../src/prstats.ts";

const TZ = "Europe/Zurich";
const fr = messages("fr", EMOJI_ICONS).prStats;
const en = messages("en", EMOJI_ICONS).prStats;

describe("dates in a timezone", () => {
  it("tells the local day, and its midnight, across DST changes", () => {
    expect(zonedDate(new Date("2026-11-30T23:30:00Z"), TZ)).toEqual({ year: 2026, month: 12, day: 1 });
    expect(zonedMidnight(2026, 12, 1, TZ).toISOString()).toBe("2026-11-30T23:00:00.000Z");
    expect(zonedMidnight(2026, 7, 1, TZ).toISOString()).toBe("2026-06-30T22:00:00.000Z");
    // The day DST starts, and one that overflows into the next year.
    expect(zonedMidnight(2026, 3, 29, TZ).toISOString()).toBe("2026-03-28T23:00:00.000Z");
    expect(zonedMidnight(2026, 13, 1, TZ).toISOString()).toBe("2026-12-31T23:00:00.000Z");
    expect(zonedMidnight(2026, 1, 1, "UTC").toISOString()).toBe("2026-01-01T00:00:00.000Z");
  });

  it("gives a month's bounds, shifted by whole months", () => {
    const now = new Date("2026-12-15T10:00:00Z");
    expect(monthOf(now, TZ)).toEqual({ from: new Date("2026-11-30T23:00:00Z"), to: new Date("2026-12-31T23:00:00Z") });
    expect(monthOf(now, TZ, -1)).toEqual({ from: new Date("2026-10-31T23:00:00Z"), to: new Date("2026-11-30T23:00:00Z") });
    expect(monthOf(new Date("2027-01-05T10:00:00Z"), TZ, -2).from).toEqual(new Date("2026-10-31T23:00:00Z"));
  });

  it("finds the first business day of a month", () => {
    const first = (iso: string) => isFirstBusinessDay(new Date(iso), TZ);
    expect(first("2026-12-01T09:00:00Z")).toBe(true); // Tuesday 1st
    expect(first("2026-12-02T09:00:00Z")).toBe(false);
    expect(first("2026-11-02T09:00:00Z")).toBe(true); // Sunday 1st, Monday 2nd
    expect(first("2026-11-01T09:00:00Z")).toBe(false);
    expect(first("2026-08-03T09:00:00Z")).toBe(true); // Saturday 1st
    expect(first("2026-08-02T09:00:00Z")).toBe(false);
    expect(first("2026-08-04T09:00:00Z")).toBe(false);
    // Late on the 31st in UTC is already the 1st in Zurich.
    expect(first("2026-11-30T23:30:00Z")).toBe(true);
  });

  it("measures business time, weekends excluded", () => {
    const d = (from: string, to: string) => businessDuration(from, to, TZ);
    expect(d("2026-12-14T08:00:00Z", "2026-12-14T20:00:00Z")).toBe(0.5);
    // Friday noon to Monday noon: one day.
    expect(d("2026-12-11T11:00:00Z", "2026-12-14T11:00:00Z")).toBe(1);
    // Within a weekend, or backwards: nothing.
    expect(d("2026-12-12T08:00:00Z", "2026-12-13T20:00:00Z")).toBe(0);
    expect(d("2026-12-14T08:00:00Z", "2026-12-14T07:00:00Z")).toBe(0);
    // Two full weeks.
    expect(d("2026-11-30T23:00:00Z", "2026-12-14T23:00:00Z")).toBe(10);
    // Across the DST change (Sunday 29 March): Friday to Monday, same local time.
    expect(d("2026-03-27T11:00:00Z", "2026-03-30T10:00:00Z")).toBe(1);
  });

  it("interpolates percentiles", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([3], 0.9)).toBe(3);
    expect(percentile([4, 1, 3, 2], 0.5)).toBe(2.5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBeCloseTo(9.1);
  });
});

describe("statistics", () => {
  const nov = monthOf(new Date("2026-11-15T12:00:00Z"), TZ);
  const fact = (extra: Partial<PrFacts>): PrFacts => ({
    author: "rob.dev",
    start: "2026-11-02T08:00:00Z", // Monday
    firstReview: null,
    merged: null,
    closed: null,
    reviews: [],
    ...extra,
  });
  const facts = [
    fact({ firstReview: "2026-11-02T20:00:00Z", merged: "2026-11-03T08:00:00Z", reviews: [{ user: "jane.doe", at: "2026-11-02T20:00:00Z" }] }),
    fact({ author: "jane.doe", firstReview: "2026-11-04T08:00:00Z", merged: "2026-11-06T08:00:00Z", reviews: [{ user: "rob.dev", at: "2026-11-04T08:00:00Z" }, { user: "rob.dev", at: "2026-11-05T08:00:00Z" }] }),
    fact({ closed: "2026-11-10T08:00:00Z" }),
    // Before the month: only its review in November counts.
    fact({ start: "2026-10-26T08:00:00Z", firstReview: "2026-10-27T08:00:00Z", merged: "2026-10-28T08:00:00Z", reviews: [{ user: "jane.doe", at: "2026-11-02T09:00:00Z" }] }),
    // Never reviewed, merged in December.
    fact({ merged: "2026-12-01T08:00:00Z" }),
  ];

  it("sums up a month for the team", () => {
    expect(teamStats(facts, nov, TZ, 4)).toEqual({
      merged: 2,
      closed: 1,
      reviews: 4,
      firstReview: { count: 2, median: 1.25, p90: expect.closeTo(1.85) },
      underOneDay: 0.5,
      merge: { count: 2, median: 2.5, p90: expect.closeTo(3.7) },
      reminders: 4,
    });
    expect(teamStats([], nov, TZ, 0)).toEqual({
      merged: 0,
      closed: 0,
      reviews: 0,
      firstReview: { count: 0, median: null, p90: null },
      underOneDay: null,
      merge: { count: 0, median: null, p90: null },
      reminders: 0,
    });
  });

  it("sums up a month for one person", () => {
    expect(personStats(facts, "jane.doe", nov, TZ)).toEqual({
      merged: 1,
      firstReview: { count: 1, median: 2, p90: 2 },
      merge: { count: 1, median: 4, p90: 4 },
      reviews: 2,
      share: 0.5,
    });
    expect(personStats(facts, "nobody", nov, TZ)).toMatchObject({ merged: 0, reviews: 0, share: 0 });
    expect(personStats([], "nobody", nov, TZ).share).toBeNull();
  });
});

describe("rendering", () => {
  it("draws a table, the first column compared to the second as shown", () => {
    const table = statsTable(["Nov", "Oct"], [
      { label: "A", values: [3, 2], format: String },
      { label: "B", values: [1, 2], format: String },
      { label: "C", values: [1.04, 0.96], format: (n) => n.toFixed(1) },
      { label: "D", values: [null, 2], format: String },
      { label: "E", values: [2, null], format: String },
    ]);
    expect(table).toBe("| | Nov | Oct |\n|---|---|---|\n| A | 3 ↑ | 2 |\n| B | 1 ↓ | 2 |\n| C | 1.0 = | 1.0 |\n| D | — | 2 |\n| E | 2 | — |");
    expect(statsTable(["Nov"], [{ label: "A", values: [3], format: String }])).toBe("| | Nov |\n|---|---|\n| A | 3 |");
  });

  const stats = (extra = {}) => ({
    merged: 3,
    closed: 0,
    reviews: 5,
    firstReview: { count: 2, median: 0.25, p90: 1.5 },
    underOneDay: 0.5,
    merge: { count: 3, median: 1, p90: 2 },
    reminders: 1,
    ...extra,
  });
  const idle = stats({ merged: 0, reviews: 0, firstReview: { count: 0, median: null, p90: null }, underOneDay: null, merge: { count: 0, median: null, p90: null } });

  it("writes the monthly report, against the month before when it had activity", () => {
    expect(renderTeamStats(fr, "novembre", stats(), { month: "octobre", stats: stats({ merged: 2, reminders: 3 }) })).toBe(
      [
        "#### 📊 Les pull requests en novembre",
        "| | novembre | octobre |",
        "|---|---|---|",
        "| PR mergées | 3 ↑ | 2 |",
        "| Fermées sans merge | 0 = | 0 |",
        "| Reviews faites | 5 = | 5 |",
        "| Première review (médiane) | 0,3 j = | 0,3 j |",
        "| Première review (cas lents) | 1,5 j = | 1,5 j |",
        "| Reviewées en moins d'un jour | 50 % = | 50 % |",
        "| Jusqu'au merge (médiane) | 1,0 j = | 1,0 j |",
        "| Jusqu'au merge (cas lents) | 2,0 j = | 2,0 j |",
        "| 🆙 postés | 1 ↓ | 3 |",
        "_Jours ouvrés, depuis l'annonce. Cas lents : une PR sur dix attend plus longtemps._",
      ].join("\n"),
    );
    expect(renderTeamStats(en, "November", stats(), { month: "October", stats: idle })).toMatch(/^#### 📊 Pull requests in November\n\| \| November \|\n\|---\|---\|\n\| Merged \| 3 \|\n[^]*\| First review \(median\) \| 0\.3 d \|/);
    expect(renderTeamStats(en, "November", stats(), null)).toContain("| | November |\n");
    expect(renderTeamStats(fr, "novembre", idle, null)).toBe("#### 📊 Les pull requests en novembre\n_Aucune PR annoncée sur cette période._");
  });

  it("writes one's own statistics", () => {
    const person = (extra = {}) => ({ merged: 2, firstReview: { count: 2, median: 0.5, p90: 1 }, merge: { count: 2, median: 1, p90: 2 }, reviews: 4, share: 0.25, ...extra });
    expect(renderPersonStats(fr, "novembre", person(), person({ merged: 5, share: null }))).toBe(
      [
        "#### 📊 Tes stats PR",
        "| | Ce mois-ci | novembre |",
        "|---|---|---|",
        "| Tes PR mergées | 2 ↓ | 5 |",
        "| Première review reçue (médiane) | 0,5 j = | 0,5 j |",
        "| Première review reçue (cas lents) | 1,0 j = | 1,0 j |",
        "| Jusqu'au merge (médiane) | 1,0 j = | 1,0 j |",
        "| Jusqu'au merge (cas lents) | 2,0 j = | 2,0 j |",
        "| Tes reviews | 4 = | 4 |",
        "| Ta part des reviews de l'équipe | 25 % | — |",
        "_Jours ouvrés, depuis l'annonce. Cas lents : une PR sur dix attend plus longtemps._",
      ].join("\n"),
    );
    const none = person({ merged: 0, reviews: 0, firstReview: { count: 0, median: null, p90: null } });
    expect(renderPersonStats(en, "November", none, none)).toBe("#### 📊 Your pull request stats\n_No announced pull request in that period._");
    expect(renderPersonStats(en, "November", none, person())).toContain("| Your PRs merged | 0 ↓ | 2 |");
  });
});
