export type JobStatus = "PENDING" | "QUEUED" | "SENT" | "FAILED" | "SKIPPED";

export type ExistingJob = { readonly scheduledAt: Date; readonly status: JobStatus };

export type ExpiryChangePlan = { readonly inserts: Date[]; readonly skips: Date[] };

/**
 * `jobs` must belong to ONE protocol detail; grouping jobs by detail is the caller's job.
 * `expansion` is expandSchedule with the original apply instant and the NEW expiry.
 */
export function planExpiryChange(input: {
  readonly expansion: readonly Date[];
  readonly jobs: readonly ExistingJob[];
  readonly newExpiry: Date;
  readonly now: Date;
}): ExpiryChangePlan {
  const { expansion, jobs, newExpiry, now } = input;
  const taken = new Set(jobs.map((job) => job.scheduledAt.getTime()));
  const inserts: Date[] = [];
  for (const instant of expansion) {
    const time = instant.getTime();
    if (time > now.getTime() && time < newExpiry.getTime() && !taken.has(time)) {
      taken.add(time);
      inserts.push(instant);
    }
  }
  const skips = jobs
    // `>=` because the window is [apply, expiry): a job at the new expiry is outside it.
    .filter((job) => job.status === "PENDING" && job.scheduledAt.getTime() > now.getTime() && job.scheduledAt.getTime() >= newExpiry.getTime())
    .map((job) => job.scheduledAt);
  return { inserts, skips };
}
