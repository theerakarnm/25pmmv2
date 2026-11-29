import { describe, expect, it } from "bun:test";
import { planExpiryChange, type ExistingJob } from "./expiry.ts";
import { expandSchedule, parseScheduleDetail } from "./schedule.ts";

const now = new Date("2026-03-05T00:00:00Z");
const day = (dayOfMonth: number): Date => new Date(`2026-03-${String(dayOfMonth).padStart(2, "0")}T01:00:00Z`);
const iso = (dates: readonly Date[]): string[] => dates.map((date) => date.toISOString());

describe("planExpiryChange", () => {
  it("skips pending jobs from the new expiry onward when the expiry shortens", () => {
    const jobs: ExistingJob[] = [6, 7, 8, 9].map((d) => ({ scheduledAt: day(d), status: "PENDING" }));
    const plan = planExpiryChange({ expansion: [day(6), day(7)], jobs, newExpiry: day(8), now });
    expect(iso(plan.skips)).toEqual(["2026-03-08T01:00:00.000Z", "2026-03-09T01:00:00.000Z"]);
    expect(plan.inserts).toEqual([]);
  });

  it("inserts only the missing future instants when the expiry extends", () => {
    const jobs: ExistingJob[] = [6, 7].map((d) => ({ scheduledAt: day(d), status: "PENDING" }));
    const plan = planExpiryChange({
      expansion: [day(6), day(7), day(8), day(9)],
      jobs,
      newExpiry: day(10),
      now,
    });
    expect(iso(plan.inserts)).toEqual(["2026-03-08T01:00:00.000Z", "2026-03-09T01:00:00.000Z"]);
    expect(plan.skips).toEqual([]);
  });

  it("does not insert an instant that already has a SKIPPED or SENT job", () => {
    const jobs: ExistingJob[] = [
      { scheduledAt: day(8), status: "SKIPPED" },
      { scheduledAt: day(7), status: "SENT" },
    ];
    const plan = planExpiryChange({ expansion: [day(7), day(8), day(9)], jobs, newExpiry: day(10), now });
    expect(iso(plan.inserts)).toEqual(["2026-03-09T01:00:00.000Z"]);
  });

  it("matches jobs by instant, not by Date identity", () => {
    const jobs: ExistingJob[] = [{ scheduledAt: new Date("2026-03-08T01:00:00Z"), status: "PENDING" }];
    const plan = planExpiryChange({ expansion: [new Date("2026-03-08T01:00:00Z")], jobs, newExpiry: day(10), now });
    expect(plan.inserts).toEqual([]);
  });

  it("does not insert the same instant twice", () => {
    const plan = planExpiryChange({ expansion: [day(8), day(8)], jobs: [], newExpiry: day(10), now });
    expect(iso(plan.inserts)).toEqual(["2026-03-08T01:00:00.000Z"]);
  });

  it("does not insert past instants, the instant equal to now, or the new expiry", () => {
    const expansion = [day(4), now, day(6), day(10)];
    const plan = planExpiryChange({ expansion, jobs: [], newExpiry: day(10), now });
    expect(iso(plan.inserts)).toEqual(["2026-03-06T01:00:00.000Z"]);
  });

  it("skips a pending job exactly at the new expiry", () => {
    const jobs: ExistingJob[] = [{ scheduledAt: day(8), status: "PENDING" }];
    const plan = planExpiryChange({ expansion: [], jobs, newExpiry: day(8), now });
    expect(iso(plan.skips)).toEqual(["2026-03-08T01:00:00.000Z"]);
  });

  it("keeps a pending job just before the new expiry", () => {
    const jobs: ExistingJob[] = [{ scheduledAt: new Date("2026-03-08T00:59:59Z"), status: "PENDING" }];
    const plan = planExpiryChange({ expansion: [], jobs, newExpiry: day(8), now });
    expect(plan.skips).toEqual([]);
  });

  it("does not skip jobs that are not pending", () => {
    const jobs: ExistingJob[] = (["QUEUED", "SENT", "FAILED", "SKIPPED"] as const).map((status) => ({
      scheduledAt: day(9),
      status,
    }));
    const plan = planExpiryChange({ expansion: [], jobs, newExpiry: day(8), now });
    expect(plan.skips).toEqual([]);
  });

  it("does not skip pending jobs in the past or exactly at now", () => {
    const jobs: ExistingJob[] = [
      { scheduledAt: day(4), status: "PENDING" },
      { scheduledAt: now, status: "PENDING" },
    ];
    const plan = planExpiryChange({ expansion: [], jobs, newExpiry: day(3), now });
    expect(plan.skips).toEqual([]);
  });

  it("plans nothing when N is already reached and the expiry extends", () => {
    const daily = parseScheduleDetail({
      repeatType: "DAILY",
      sendTime: "08:00",
      dayOfWeek: null,
      dayOfMonth: null,
      repeatUntil: "N_TIMES",
      repeatValue: "3",
    });
    const expansion = expandSchedule(daily, new Date("2026-03-01T00:00:00Z"), new Date("2026-03-31T00:00:00Z"), "Asia/Bangkok");
    const jobs: ExistingJob[] = [
      { scheduledAt: day(1), status: "SENT" },
      { scheduledAt: day(2), status: "SENT" },
      { scheduledAt: day(3), status: "PENDING" },
    ];
    const plan = planExpiryChange({
      expansion,
      jobs,
      newExpiry: new Date("2026-03-31T00:00:00Z"),
      now: new Date("2026-03-02T12:00:00Z"),
    });
    expect(plan).toEqual({ inserts: [], skips: [] });
  });
});
