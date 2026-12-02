import { HttpApiBuilder } from "@effect/platform";
import { and, desc, eq, or, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import { users } from "@25pmm/db/schema";
import { Api, CurrentStaff, type PatientFilter } from "./api.ts";
import { query } from "./auth.ts";
import { PatientNotFound } from "./errors.ts";

const BLANK_CHARACTERS = " \t\n\v\f\r";

export const noRealName = sql`(${users.customName} IS NULL OR trim(${users.customName}, ${BLANK_CHARACTERS}) = '')`;

const filterConditions: Record<PatientFilter, SQL | undefined> = {
  all: undefined,
  active: eq(users.status, "ACTIVE"),
  blocked: eq(users.status, "BLOCKED"),
  noRealName,
};

// instr on lower() rather than LIKE, so "%" and "_" in a search are plain characters.
const matchesSearch = (search: string) =>
  or(sql`instr(lower(${users.customName}), lower(${search})) > 0`, sql`instr(lower(${users.displayName}), lower(${search})) > 0`);

const patientColumns = {
  id: users.id,
  displayName: users.displayName,
  pictureUrl: users.pictureUrl,
  customName: users.customName,
  status: users.status,
  createdAt: users.createdAt,
};

const countOf = (condition: SQL) => sql<number>`coalesce(sum(${condition}), 0)`;

export const PatientsGroupLive = HttpApiBuilder.group(Api, "patients", (handlers) =>
  handlers
    .handle("list", ({ urlParams }) =>
      Effect.gen(function* () {
        const { organizationId } = yield* CurrentStaff;
        const { filter, page, pageSize } = urlParams;
        const inScope = and(eq(users.organizationId, organizationId), urlParams.search ? matchesSearch(urlParams.search) : undefined);
        // One batch, so the counts and the page come from the same snapshot.
        const [countRows, patients] = yield* query("listPatients", (db) =>
          db.batch([
            db
              .select({
                all: sql<number>`count(*)`,
                active: countOf(sql`${users.status} = 'ACTIVE'`),
                blocked: countOf(sql`${users.status} = 'BLOCKED'`),
                noRealName: countOf(noRealName),
              })
              .from(users)
              .where(inScope),
            db
              .select(patientColumns)
              .from(users)
              .where(and(inScope, filterConditions[filter]))
              .orderBy(desc(users.createdAt), desc(users.id))
              .limit(pageSize)
              .offset((page - 1) * pageSize),
          ]),
        );
        const counts = countRows[0] ?? { all: 0, active: 0, blocked: 0, noRealName: 0 };
        return { patients, total: counts[filter], page, pageSize, counts };
      }),
    )
    .handle("updateName", ({ path, payload }) =>
      Effect.gen(function* () {
        const { organizationId } = yield* CurrentStaff;
        const rows = yield* query("updatePatientName", (db) =>
          db
            .update(users)
            .set({ customName: payload.customName })
            .where(and(eq(users.id, path.id), eq(users.organizationId, organizationId)))
            .returning(patientColumns),
        );
        if (rows[0] === undefined) return yield* new PatientNotFound();
        return rows[0];
      }),
    ),
);
