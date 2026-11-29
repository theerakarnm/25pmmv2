import { describe, expect, it } from "bun:test";
import {
  expandSchedule,
  InvalidScheduleError,
  parseScheduleDetail,
  type StoredScheduleDetail,
  type Timezone,
} from "./schedule.ts";

const baseDetail: StoredScheduleDetail = {
  repeatType: "DAILY",
  sendTime: "08:00",
  dayOfWeek: null,
  dayOfMonth: null,
  repeatUntil: "PROTOCOL_EXPIRY",
  repeatValue: null,
};

function expand(
  overrides: Partial<StoredScheduleDetail>,
  apply: string,
  expiry: string,
  timezone: Timezone = "Asia/Bangkok",
): string[] {
  const rule = parseScheduleDetail({ ...baseDetail, ...overrides });
  return expandSchedule(rule, new Date(apply), new Date(expiry), timezone).map((instant) => instant.toISOString());
}

describe("daily schedules", () => {
  it("sends every day at the clinic send time until the expiry", () => {
    expect(expand({}, "2026-03-01T00:00:00Z", "2026-03-04T00:00:00Z")).toEqual([
      "2026-03-01T01:00:00.000Z",
      "2026-03-02T01:00:00.000Z",
      "2026-03-03T01:00:00.000Z",
    ]);
  });

  it("skips today when the apply instant is after today's send time", () => {
    expect(expand({}, "2026-03-01T03:00:00Z", "2026-03-04T00:00:00Z")).toEqual([
      "2026-03-02T01:00:00.000Z",
      "2026-03-03T01:00:00.000Z",
    ]);
  });

  it("keeps a hit exactly at the apply instant", () => {
    expect(expand({}, "2026-03-01T01:00:00Z", "2026-03-02T00:00:00Z")).toEqual(["2026-03-01T01:00:00.000Z"]);
  });

  it("excludes a hit exactly at the expiry", () => {
    expect(expand({}, "2026-03-01T00:00:00Z", "2026-03-03T01:00:00Z")).toEqual([
      "2026-03-01T01:00:00.000Z",
      "2026-03-02T01:00:00.000Z",
    ]);
  });

  it("supports any minute such as 08:07", () => {
    expect(expand({ sendTime: "08:07" }, "2026-03-01T00:00:00Z", "2026-03-03T00:00:00Z")).toEqual([
      "2026-03-01T01:07:00.000Z",
      "2026-03-02T01:07:00.000Z",
    ]);
  });

  it("lands on the previous UTC day when the clinic send time is midnight", () => {
    expect(expand({ sendTime: "00:00" }, "2026-03-01T00:00:00Z", "2026-03-03T00:00:00Z")).toEqual([
      "2026-03-01T17:00:00.000Z",
      "2026-03-02T17:00:00.000Z",
    ]);
  });

  it("uses the clinic calendar day when it differs from the UTC day of the apply instant", () => {
    expect(expand({}, "2026-03-01T18:00:00Z", "2026-03-04T00:00:00Z")).toEqual([
      "2026-03-02T01:00:00.000Z",
      "2026-03-03T01:00:00.000Z",
    ]);
  });
});

describe("time zones", () => {
  it("converts 08:00 in Singapore to 00:00 UTC and keeps a hit equal to apply", () => {
    expect(expand({}, "2026-03-01T00:00:00Z", "2026-03-03T00:00:00Z", "Asia/Singapore")).toEqual([
      "2026-03-01T00:00:00.000Z",
      "2026-03-02T00:00:00.000Z",
    ]);
  });

  it("converts 08:00 in Tokyo to 23:00 UTC on the previous day", () => {
    expect(expand({}, "2026-03-01T00:00:00Z", "2026-03-03T12:00:00Z", "Asia/Tokyo")).toEqual([
      "2026-03-01T23:00:00.000Z",
      "2026-03-02T23:00:00.000Z",
    ]);
  });
});

describe("weekly schedules", () => {
  it("sends on the chosen weekday", () => {
    const monday = { repeatType: "WEEKLY", sendTime: "09:30", dayOfWeek: 1 } as const;
    expect(expand(monday, "2026-03-01T00:00:00Z", "2026-03-23T00:00:00Z")).toEqual([
      "2026-03-02T02:30:00.000Z",
      "2026-03-09T02:30:00.000Z",
      "2026-03-16T02:30:00.000Z",
    ]);
  });

  it("treats 0 as Sunday and includes the apply day when it matches", () => {
    const sunday = { repeatType: "WEEKLY", sendTime: "09:30", dayOfWeek: 0 } as const;
    expect(expand(sunday, "2026-03-01T00:00:00Z", "2026-03-16T00:00:00Z")).toEqual([
      "2026-03-01T02:30:00.000Z",
      "2026-03-08T02:30:00.000Z",
      "2026-03-15T02:30:00.000Z",
    ]);
  });
});

describe("monthly schedules", () => {
  it("uses the last day of short months for day 31 without skipping or duplicating a month", () => {
    const day31 = { repeatType: "MONTHLY", dayOfMonth: 31 } as const;
    expect(expand(day31, "2026-01-01T00:00:00Z", "2026-06-01T00:00:00Z")).toEqual([
      "2026-01-31T01:00:00.000Z",
      "2026-02-28T01:00:00.000Z",
      "2026-03-31T01:00:00.000Z",
      "2026-04-30T01:00:00.000Z",
      "2026-05-31T01:00:00.000Z",
    ]);
  });

  it("uses the 28th in February 2026 and the original day in the next month", () => {
    const day30 = { repeatType: "MONTHLY", dayOfMonth: 30 } as const;
    expect(expand(day30, "2026-02-01T00:00:00Z", "2026-04-01T00:00:00Z")).toEqual([
      "2026-02-28T01:00:00.000Z",
      "2026-03-30T01:00:00.000Z",
    ]);
  });

  it("uses the 29th in leap February 2028", () => {
    const day31 = { repeatType: "MONTHLY", dayOfMonth: 31 } as const;
    expect(expand(day31, "2028-02-01T00:00:00Z", "2028-04-01T00:00:00Z")).toEqual([
      "2028-02-29T01:00:00.000Z",
      "2028-03-31T01:00:00.000Z",
    ]);
  });

  it("sends once per month for an ordinary day", () => {
    const day15 = { repeatType: "MONTHLY", dayOfMonth: 15 } as const;
    expect(expand(day15, "2026-03-20T00:00:00Z", "2026-06-20T00:00:00Z")).toEqual([
      "2026-04-15T01:00:00.000Z",
      "2026-05-15T01:00:00.000Z",
      "2026-06-15T01:00:00.000Z",
    ]);
  });
});

describe("one-time schedules", () => {
  it("sends on the given clinic-local date", () => {
    const once = { repeatType: "ONCE", repeatValue: "2026-03-10" } as const;
    expect(expand(once, "2026-03-01T00:00:00Z", "2026-03-31T00:00:00Z")).toEqual(["2026-03-10T01:00:00.000Z"]);
  });

  it("sends nothing when the given date is outside the window", () => {
    const once = { repeatType: "ONCE", repeatValue: "2026-04-10" } as const;
    expect(expand(once, "2026-03-01T00:00:00Z", "2026-03-31T00:00:00Z")).toEqual([]);
  });

  it("sends on the apply day when no date is given", () => {
    expect(expand({ repeatType: "ONCE" }, "2026-03-01T00:00:00Z", "2026-03-31T00:00:00Z")).toEqual([
      "2026-03-01T01:00:00.000Z",
    ]);
  });

  it("uses the clinic-local apply day when no date is given", () => {
    expect(expand({ repeatType: "ONCE" }, "2026-03-01T18:00:00Z", "2026-03-31T00:00:00Z")).toEqual([
      "2026-03-02T01:00:00.000Z",
    ]);
  });

  it("sends nothing when the apply instant is after today's send time", () => {
    expect(expand({ repeatType: "ONCE" }, "2026-03-01T03:00:00Z", "2026-03-31T00:00:00Z")).toEqual([]);
  });

  it("ignores repeat-until completely", () => {
    const once = { repeatType: "ONCE", repeatUntil: "N_TIMES", repeatValue: "2026-03-10" } as const;
    expect(expand(once, "2026-03-01T00:00:00Z", "2026-03-31T00:00:00Z")).toEqual(["2026-03-10T01:00:00.000Z"]);
    const custom = { repeatType: "ONCE", repeatUntil: "CUSTOM_DATE", repeatValue: "2026-03-10" } as const;
    expect(expand(custom, "2026-03-01T00:00:00Z", "2026-03-31T00:00:00Z")).toEqual(["2026-03-10T01:00:00.000Z"]);
  });
});

describe("repeat-until limits", () => {
  it("keeps only the first N hits counted from the apply instant", () => {
    const threeTimes = { repeatUntil: "N_TIMES", repeatValue: "3" } as const;
    expect(expand(threeTimes, "2026-03-01T03:00:00Z", "2026-03-31T00:00:00Z")).toEqual([
      "2026-03-02T01:00:00.000Z",
      "2026-03-03T01:00:00.000Z",
      "2026-03-04T01:00:00.000Z",
    ]);
  });

  it("returns fewer than N hits when the expiry comes first", () => {
    const threeTimes = { repeatUntil: "N_TIMES", repeatValue: "3" } as const;
    expect(expand(threeTimes, "2026-03-01T00:00:00Z", "2026-03-03T00:00:00Z")).toEqual([
      "2026-03-01T01:00:00.000Z",
      "2026-03-02T01:00:00.000Z",
    ]);
  });

  it("drops hits after a custom date that is earlier than the expiry and keeps a hit equal to it", () => {
    const custom = { repeatUntil: "CUSTOM_DATE", repeatValue: "2026-03-03T01:00:00Z" } as const;
    expect(expand(custom, "2026-03-01T00:00:00Z", "2026-03-10T00:00:00Z")).toEqual([
      "2026-03-01T01:00:00.000Z",
      "2026-03-02T01:00:00.000Z",
      "2026-03-03T01:00:00.000Z",
    ]);
  });

  it("reads a custom date given with a UTC offset as the same instant", () => {
    const custom = { repeatUntil: "CUSTOM_DATE", repeatValue: "2026-03-03T08:00:00+07:00" } as const;
    expect(expand(custom, "2026-03-01T00:00:00Z", "2026-03-10T00:00:00Z")).toEqual([
      "2026-03-01T01:00:00.000Z",
      "2026-03-02T01:00:00.000Z",
      "2026-03-03T01:00:00.000Z",
    ]);
  });

  it("stops at the expiry when the custom date is later", () => {
    const custom = { repeatUntil: "CUSTOM_DATE", repeatValue: "2026-12-31T00:00:00Z" } as const;
    expect(expand(custom, "2026-03-01T00:00:00Z", "2026-03-03T00:00:00Z")).toEqual([
      "2026-03-01T01:00:00.000Z",
      "2026-03-02T01:00:00.000Z",
    ]);
  });

  it("ignores repeat-value for protocol expiry", () => {
    const expiry = { repeatUntil: "PROTOCOL_EXPIRY", repeatValue: "garbage" } as const;
    expect(expand(expiry, "2026-03-01T00:00:00Z", "2026-03-03T00:00:00Z")).toHaveLength(2);
  });
});

describe("process time zone independence", () => {
  it("gives the same instants when the process TZ is America/New_York", () => {
    const script = `
      import { expandSchedule, parseScheduleDetail } from ${JSON.stringify(import.meta.dir + "/schedule.ts")};
      const rule = parseScheduleDetail({ repeatType: "MONTHLY", sendTime: "08:07", dayOfWeek: null, dayOfMonth: 31, repeatUntil: "PROTOCOL_EXPIRY", repeatValue: null });
      const hits = expandSchedule(rule, new Date("2026-01-31T18:00:00Z"), new Date("2026-04-01T00:00:00Z"), "Asia/Bangkok");
      console.log(JSON.stringify(hits.map((hit) => hit.toISOString())));
    `;
    const result = Bun.spawnSync([process.execPath, "-e", script], { env: { ...process.env, TZ: "America/New_York" } });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual([
      "2026-02-28T01:07:00.000Z",
      "2026-03-31T01:07:00.000Z",
    ]);
  });
});

describe("parseScheduleDetail", () => {
  const rejected: readonly (readonly [string, Partial<StoredScheduleDetail>, string])[] = [
    ["an hour of 24", { sendTime: "24:00" }, "sendTime"],
    ["a minute of 60", { sendTime: "12:60" }, "sendTime"],
    ["a send time without a leading zero", { sendTime: "8:00" }, "sendTime"],
    ["a weekly rule without a weekday", { repeatType: "WEEKLY" }, "dayOfWeek"],
    ["a weekday of 7", { repeatType: "WEEKLY", dayOfWeek: 7 }, "dayOfWeek"],
    ["a fractional weekday", { repeatType: "WEEKLY", dayOfWeek: 1.5 }, "dayOfWeek"],
    ["a monthly rule without a day", { repeatType: "MONTHLY" }, "dayOfMonth"],
    ["a month day of 0", { repeatType: "MONTHLY", dayOfMonth: 0 }, "dayOfMonth"],
    ["a month day of 32", { repeatType: "MONTHLY", dayOfMonth: 32 }, "dayOfMonth"],
    ["a once date that does not exist", { repeatType: "ONCE", repeatValue: "2026-02-30" }, "repeatValue"],
    ["a once date with month 13", { repeatType: "ONCE", repeatValue: "2026-13-01" }, "repeatValue"],
    ["a once date in another format", { repeatType: "ONCE", repeatValue: "10/03/2026" }, "repeatValue"],
    ["an N-times value of 0", { repeatUntil: "N_TIMES", repeatValue: "0" }, "repeatValue"],
    ["a negative N-times value", { repeatUntil: "N_TIMES", repeatValue: "-1" }, "repeatValue"],
    ["a fractional N-times value", { repeatUntil: "N_TIMES", repeatValue: "1.5" }, "repeatValue"],
    ["a missing N-times value", { repeatUntil: "N_TIMES" }, "repeatValue"],
    ["a date-only custom date", { repeatUntil: "CUSTOM_DATE", repeatValue: "2026-03-03" }, "repeatValue"],
    ["a custom instant without an offset", { repeatUntil: "CUSTOM_DATE", repeatValue: "2026-03-03T10:00:00" }, "repeatValue"],
    ["a custom instant that does not exist", { repeatUntil: "CUSTOM_DATE", repeatValue: "2026-02-30T10:00:00Z" }, "repeatValue"],
    ["a custom instant with hour 25", { repeatUntil: "CUSTOM_DATE", repeatValue: "2026-03-03T25:00:00Z" }, "repeatValue"],
    ["a missing custom date", { repeatUntil: "CUSTOM_DATE" }, "repeatValue"],
  ];

  for (const [name, overrides, field] of rejected) {
    it(`rejects ${name} and names the field ${field}`, () => {
      const parse = () => parseScheduleDetail({ ...baseDetail, ...overrides });
      expect(parse).toThrow(InvalidScheduleError);
      try {
        parse();
      } catch (error) {
        expect(error).toBeInstanceOf(InvalidScheduleError);
        expect((error as InvalidScheduleError).field).toBe(field);
        expect((error as InvalidScheduleError).reason.length).toBeGreaterThan(0);
      }
    });
  }
});
