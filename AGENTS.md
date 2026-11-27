# AGENTS.md

Read this file before any change.
Product behavior for the rewrite is locked here until a spec replaces it.
`CLAUDE.md` only points here.

## Phase

This repo is a brief, not a codebase.
Do not add packages, Worker config, schema, or tests until Theerakarn has sent the new screen design and the spec is approved.
Do not open a pull request for implementation in this phase.
Do not hand this repo to Freelance Coordinator until Theerakarn says to.

## Legacy

The legacy app at `/Users/jametirakarn/Desktop/Theerakarnm/25pmm-app` is a read-only reference.
Never edit it, run its migrations, or install dependencies in it.
Facts below were read from that tree on 2026-11-27.
Do not treat `GEMINI.md` in the legacy repo as current: the running app is Next.js 16.1.6, not Next.js 14.

## What must exist

Org: name, LINE channel id, secret, and token.
Secret and token are encrypted at rest with `ENCRYPTION_KEY`, and each stored value keeps a key version.
Timezone defaults to `Asia/Bangkok`.
Only a super-admin can create an org.

Staff sign in with email and password.
Roles are `ADMIN` and `STAFF`.
`ADMIN` can change org settings, manage staff, and delete a protocol.
The session is an HttpOnly cookie, and the session row lives in D1.
Hash passwords with Web Crypto PBKDF2.

A patient is created from the LINE `follow` webhook, with the profile name and picture.
`unfollow` sets the patient to `BLOCKED` and skips pending jobs.
Staff can edit `customName`.
The unique key is `(organization_id, line_user_id)`.

Protocols have details: order, message type (`TEXT`, `IMAGE`, `VIDEO`, `FLEX`), content, repeat type (`ONCE`, `DAILY`, `WEEKLY`, `MONTHLY`), `sendTime` as `HH:MM` in the org timezone, `dayOfWeek`, `dayOfMonth`, `repeatUntil` (`PROTOCOL_EXPIRY`, `N_TIMES`, `CUSTOM_DATE`), and `repeatValue`.
A protocol and its details save in one request.
Delete is soft, via `archivedAt`.

Apply has a dry-run preview and a real apply.
Every job is inserted at apply time.
Each job snapshots `messageType`, content, and meta.
Later edits to the template must not change jobs already created.

Changing an applied protocol's expiry shortens by skipping future pending jobs, and extends by inserting the missing future jobs without duplicating them.
Cancel skips pending jobs.
A daily task marks applied protocols past `expiresAt` as `COMPLETED`.

The dashboard reports active patients, active applied protocols, jobs today in the org timezone, the 7-day success rate, today's upcoming pending jobs, and recent failures and completions.
A patient page lists applied protocols and a paginated message history.

Upload goes to R2 through the binding.
The server checks a MIME allowlist and a size limit.
The object key is `{orgId}/{id}.{ext}`.
A `VIDEO` message stores a separate preview image URL.
A `FLEX` message stores `altText`.
Do not invent either field at send time.

## Dispatch, locked

One cron every minute claims due work in a single update.
The claim sets `status` to `QUEUED` and `queued_at` for up to 100 `PENDING` rows with `scheduled_at <= now + 120s`, using `RETURNING`, then `sendBatch` to the dispatch queue.
`delaySeconds` is `max(0, scheduled_at - now)`.
The same cron returns `QUEUED` jobs older than 30 minutes to `PENDING`.

The consumer reloads the job and sends only when it is still `QUEUED`, the patient is `ACTIVE`, and the applied protocol is `ACTIVE`.
Otherwise it marks `SKIPPED` with a reason.
The push sets `X-Line-Retry-Key` to the job id.
Success stores `SENT` and `sentAt`.
HTTP 429 and 5xx retry with exponential backoff and record the attempt and the last error.
Other 4xx responses are `FAILED` and are not retried.
The dead-letter consumer marks `FAILED` and writes a structured alert.
The alert includes job id and org id only.

The webhook checks `x-line-signature` with Web Crypto HMAC-SHA256 against the org's decrypted channel secret.
It inserts `webhook_events` with a unique `webhook_event_id`, ignores duplicates, returns 200, and then handles follow and unfollow on a second queue.

## Data rules

Store times as integer epoch milliseconds UTC.
Store enums as text with a `CHECK`.
Index `(status, scheduled_at)` and `(user_protocol_id, status)`.
There are no interactive transactions.
Multi-statement writes use `db.batch()`.
Statements stay at or under 100 bound parameters, so bulk inserts are chunked inside one batch.
Every query takes `organization_id` from the session, never from the client.
Tables beyond the legacy set are `sessions`, `webhook_events`, and `audit_logs` (actor, action, entity, before, after, at).

## Schedule engine

Port `expandSchedule` from the legacy `lib/schedule.ts` into `packages/core` as a pure function that takes an explicit timezone.
`MONTHLY` behavior for days 29 to 31 in a short month is not locked.
The legacy function simply finds no match in that month.
Decide it in `docs/PLAN.md` and test it.
Unit tests must cover `DAILY`, `WEEKLY`, `MONTHLY` including day 31, `ONCE` with and without a date, `N_TIMES`, `CUSTOM_DATE` earlier than expiry, a start after today's send time, and an expiry extend or shorten that does not duplicate jobs.

## Legacy bugs, do not copy

These were confirmed in the legacy source on 2026-11-27.

The cron in `app/api/cron/dispatch/route.ts` selects due `PENDING` jobs and sends them with no claim.
A second run can send the same job.
On failure it writes `PENDING` again until `retryCount` reaches 3, with no backoff, then `FAILED`.
It never sends `X-Line-Retry-Key`.

The same route reads `protocol_details.content` at send time.
`scheduled_jobs` stores `detail_id` only, so editing a template changes messages already applied.
`VIDEO` uses the content URL with the file extension replaced by `.jpg` as the preview.
`FLEX` uses the fixed alt text `Notification`.

`repeatUntil` and `repeatValue` exist on `protocol_details` and in `actions/protocols.ts`.
`components/protocol-form.tsx` has no fields for them and always submits `PROTOCOL_EXPIRY`.

`up_status` includes `COMPLETED`.
No statement sets it.
`actions/dashboard.ts` still queries it, so that list stays empty.

`users.line_user_id` is unique across every org.
The follow handler upserts on that column and does not change `organization_id`.

`lib/utils.ts` derives the AES-256-GCM key by hashing `NEXTAUTH_SECRET`.
There is no key version on the stored value.

`createOrganization` in `actions/organizations.ts` does not check a session.
`staff_users.role` exists, and migration `drizzle/0001_curly_wrecking_crew.sql` adds it.
The NextAuth JWT stores `organizationId` only.
No action checks `ADMIN` against `STAFF`, and there is no staff CRUD.

`createProtocol` and `addProtocolDetail` are separate writes.
A failed detail insert leaves a protocol with no details.
`deleteProtocol` is a hard delete.
There is no `archived_at`.
Foreign keys are `ON DELETE no action`, so a protocol that still has details fails to delete.

The webhook verifies the signature, then processes events before it responds.
There is no event-id table.

`app/api/uploads/presign/route.ts` uploads the bytes with the S3 client.
It does not presign, and it does not check MIME or size.
The key shape `{orgId}/{id}.{ext}` already matches v2.

`lib/schedule.test.ts` covers daily, a start after send time, and weekly.
It does not cover monthly, once, `N_TIMES`, or `CUSTOM_DATE`.

Auth is a NextAuth JWT plus `bcryptjs`.
v2 replaces both.

Dashboard "active protocols" counts applied rows with status `ACTIVE`, not protocol templates.
"Jobs today" counts every status inside the org-local day.
"Upcoming" is pending jobs for that day, limited to 10.
The success rate is `SENT / (SENT + FAILED)` over the last 7 days by `scheduled_at`, and it is 100 when nothing was attempted.
Patient detail loads every applied protocol and the latest 20 jobs on each, joined to the live detail.
That is not a paginated history.

When an expiry grows, the legacy extend can insert a slot again if an earlier shorten had marked it `SKIPPED` and that instant is still in the future.
v2 must not duplicate a job.
Whether a skipped slot is allowed to return is not locked.
Record the choice in the spec.

## Legacy screens

The new screens replace these.
Do not copy the gaps.

The nav is Dashboard, Protocols, Patients, and Apply.
The log out button in `components/nav.tsx` has no handler.
The footer name is the hardcoded text "Dr. Smith".
No page calls `updateUser`, so staff cannot edit `customName` even though the action exists.
No page calls `deleteProtocol`.
There is no org settings screen and no staff management screen.
The time picker only offers minutes 00, 10, 20, 30, 40, and 50.
The action still accepts any `HH:MM`, and v2 must accept any `HH:MM`.
Apply uses two dropdowns, not a search box.
The page calls `previewProtocol`, not `applyProtocol` with `preview` set.
A preview that expands to zero jobs can still be confirmed.
The image picker limits the client to jpeg, png, gif, and webp.
The server does not.

## Secrets and deploy

Name secrets only as `ENCRYPTION_KEY`, `SESSION_SECRET`, and `SUPERADMIN_BOOTSTRAP_TOKEN`.
Bindings are `DB`, `BUCKET`, `DISPATCH_QUEUE`, `EVENTS_QUEUE`, and `DLQ`.
Do not put secret values in code, tests, docs, or wrangler config.
Do not log decrypted secrets, tokens, or message content.
Log job ids and org ids only.

Do not run `wrangler deploy`.
Do not create remote D1, R2, or Queue resources.
Do not run `scripts/migrate-from-postgres.ts` against a real database.
That script, when it exists, may only read `DATABASE_URL` and write a D1 SQL file.
It must not write to Postgres.
It re-encrypts LINE credentials with the new key.

## Stop and ask before

Adding a dependency that the approved spec does not name.
Changing the dispatch design or any locked decision in this file.
Deploying, or touching a remote Cloudflare resource.
Deleting files.

## Checks

TypeScript is strict.
Do not use `any` without a comment that says why.
When a task is done, list the checks you ran and the checks left to CI.
