import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlatformProxy } from "wrangler";

const configPath = join(import.meta.dir, "..", "wrangler.jsonc");
const migrationsDir = join(import.meta.dir, "..", "..", "..", "packages", "db", "migrations");

function migrationStatements(): string[] {
  return readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .flatMap((name) => readFileSync(join(migrationsDir, name), "utf8").split("--> statement-breakpoint"))
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

export type LocalWorkerEnv = {
  readonly env: Env;
  readonly dispose: () => Promise<void>;
};

/** Real local D1 with the real migrations; state lives in a temp directory that dispose removes. */
export async function openLocalWorkerEnv(): Promise<LocalWorkerEnv> {
  const persistDir = mkdtempSync(join(tmpdir(), "25pmm-d1-"));
  const proxy = await getPlatformProxy<Env>({ configPath, persist: { path: persistDir } });
  for (const statement of migrationStatements()) await proxy.env.DB.prepare(statement).run();
  return {
    env: proxy.env,
    dispose: async () => {
      await proxy.dispose();
      rmSync(persistDir, { recursive: true, force: true });
    },
  };
}
