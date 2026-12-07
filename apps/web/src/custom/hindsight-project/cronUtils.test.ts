import { describe, expect, it } from "vite-plus/test";

import { computeNextUtcCronRun, formatUtcTimestamp, inspectUtcCron } from "./cronUtils";

describe("cronUtils", () => {
  const BASE_DATE = new Date("2026-12-04T10:15:30Z"); // Friday

  it("validates, describes, and computes next UTC run for hourly, daily, weekly, and monthly schedules", () => {
    const hourly = inspectUtcCron("36 * * * *", BASE_DATE);
    expect(hourly).toEqual({
      valid: true,
      normalized: "36 * * * *",
      description: "每小时第 36 分（UTC）",
      nextRunText: "2026-12-04 10:36 UTC",
    });

    const daily = inspectUtcCron("0 3 * * *", BASE_DATE);
    expect(daily).toEqual({
      valid: true,
      normalized: "0 3 * * *",
      description: "每天 03:00（UTC）",
      nextRunText: "2026-12-05 03:00 UTC",
    });

    const monday = inspectUtcCron("0 3 * * 1", BASE_DATE);
    expect(monday).toEqual({
      valid: true,
      normalized: "0 3 * * 1",
      description: "每周一 03:00（UTC）",
      nextRunText: "2026-12-07 03:00 UTC",
    });

    const sunday0 = inspectUtcCron("0 3 * * 0", BASE_DATE);
    expect(sunday0).toEqual({
      valid: true,
      normalized: "0 3 * * 0",
      description: "每周日 03:00（UTC）",
      nextRunText: "2026-12-06 03:00 UTC",
    });

    const sunday7 = inspectUtcCron("0 3 * * 7", BASE_DATE);
    expect(sunday7).toEqual({
      valid: true,
      normalized: "0 3 * * 7",
      description: "每周日 03:00（UTC）",
      nextRunText: "2026-12-06 03:00 UTC",
    });

    const monthly = inspectUtcCron("0 3 1 * *", BASE_DATE);
    expect(monthly).toEqual({
      valid: true,
      normalized: "0 3 1 * *",
      description: "每月 1 日 03:00（UTC）",
      nextRunText: "2027-01-01 03:00 UTC",
    });

    const stepMin = inspectUtcCron("*/15 * * * *", BASE_DATE);
    expect(stepMin.valid).toBe(true);
    if (stepMin.valid) {
      expect(stepMin.description).toBe("每 15 分钟（UTC）");
      expect(stepMin.nextRunText).toBe("2026-12-04 10:30 UTC");
    }
  });

  it("rejects empty, 4-field, 6-field, and out-of-range cron expressions", () => {
    expect(inspectUtcCron("", BASE_DATE).valid).toBe(false);
    expect(inspectUtcCron("0 3 * *", BASE_DATE).valid).toBe(false);
    expect(inspectUtcCron("0 0 3 * * *", BASE_DATE).valid).toBe(false);
    expect(inspectUtcCron("60 * * * *", BASE_DATE).valid).toBe(false);
    expect(inspectUtcCron("0 24 * * *", BASE_DATE).valid).toBe(false);
    expect(inspectUtcCron("0 3 32 * *", BASE_DATE).valid).toBe(false);
    expect(inspectUtcCron("0 3 * 13 *", BASE_DATE).valid).toBe(false);
    expect(inspectUtcCron("*/0 * * * *", BASE_DATE).valid).toBe(false);
    expect(computeNextUtcCronRun("invalid", BASE_DATE)).toBeNull();
  });

  it("handles month rollover and leap day accurately", () => {
    const next = computeNextUtcCronRun("0 3 29 2 *", new Date("2026-12-04T10:15:00Z"));
    expect(next).not.toBeNull();
    expect(formatUtcTimestamp(next!)).toBe("2028-02-29 03:00 UTC");
  });
});
