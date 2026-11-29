# 25PMM v2

25PMM is a multi-tenant SaaS for clinics.
Staff build follow-up protocols, apply them to patients who follow the clinic LINE Official Account, and the system sends the messages on schedule.
This repository is the rewrite of that backend.
The frontend is not part of this repo.

## Status

As of 2026-11-27 the repo holds this brief only.
There is no application code, schema, or Worker config yet.
The spec waits for a new screen design from Theerakarn.
Do not write `docs/PLAN.md` and do not implement until that design is in hand.
Freelance Coordinator owns the spec after that.
Nothing has been handed over.

## Locations

Remote: https://github.com/theerakarnm/25pmmv2
Local checkout: `/Users/jametirakarn/Desktop/Theerakarnm/25pmm-v2`
Legacy app, read only: `/Users/jametirakarn/Desktop/Theerakarnm/25pmm-app` (https://github.com/theerakarnm/25pmm-app)
Never edit, migrate, or install anything in the legacy app.

## Locked stack

One Cloudflare Worker handles `fetch`, `scheduled`, and `queue`.
The database is D1.
Async work uses Cloudflare Queues plus a cron trigger every minute.
Files use an R2 binding.
Backend code is Effect-TS.
The toolchain is Bun, and deploy uses wrangler.
The HTTP API is `@effect/platform` HttpApi exposed for Workers.
If that API does not fit the installed version, stop and propose an alternative.
Call the LINE Messaging API with `fetch`.
Do not use `@line/bot-sdk`.

## Configuration

`MEDIA_BASE_URL` is not a secret.
It is the bare https origin of this Worker, for example `https://25pmm.example.com`: no path, query, or credentials.
Set it as a Worker var per environment.
Without it, IMAGE and VIDEO jobs that use uploaded files retry and then dead-letter.
Messages with legacy https media, TEXT, and FLEX still send.

Uploaded media stays private in R2.
LINE gets signed links `<origin>/media/<orgId>/<file>?expires=...&signature=...`, valid for 30 days after the job's scheduled time (at least 24 hours from the send).
The signing key derives from `ENCRYPTION_KEY`.
Rotating `ENCRYPTION_KEY` breaks media links that were already sent.

## Layout, later

`packages/core` holds the schedule engine and domain types, with no IO.
`packages/db` holds the Drizzle sqlite schema and migrations.
`apps/worker` holds the Worker.
Do not create these packages before the spec is approved.

Read `AGENTS.md` before changing anything.
