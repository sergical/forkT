import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import Memory from "./ForkMigrations/001_ForkMemory.ts";
import Coordinators from "./ForkMigrations/002_ForkCoordinators.ts";
import ProjectHandoffReturns from "./ForkMigrations/003_ProjectHandoffReturns.ts";
import DreamReviews from "./ForkMigrations/004_DreamReviews.ts";
import AutomaticDreams from "./ForkMigrations/005_AutomaticDreams.ts";
import DropProjectHandoffReturns from "./ForkMigrations/006_DropProjectHandoffReturns.ts";
import AgenticMemory from "./ForkMigrations/007_AgenticMemory.ts";
import RoutedThreads from "./ForkMigrations/008_RoutedThreads.ts";

import ProjectThreadReturns from "./ForkMigrations/009_ProjectThreadReturns.ts";
import ProjectHandoffCheckout from "./ForkMigrations/010_ProjectHandoffCheckout.ts";

import DreamRecovery from "./ForkMigrations/011_DreamRecovery.ts";
import BackfillDreamRecovery from "./ForkMigrations/012_BackfillDreamRecovery.ts";

import DreamReplies from "./ForkMigrations/013_DreamReplies.ts";

import DreamQueue from "./ForkMigrations/014_DreamQueue.ts";

import DreamEvidence from "./ForkMigrations/015_DreamEvidence.ts";
import ProjectHandoffTitle from "./ForkMigrations/016_ProjectHandoffTitle.ts";
import ProjectHandoffWorkerThreadIndexes from "./ForkMigrations/017_ProjectHandoffWorkerThreadIndexes.ts";

const migrations = {
  "1_ForkMemory": Memory,
  "2_ForkCoordinators": Coordinators,
  "3_ProjectHandoffReturns": ProjectHandoffReturns,
  "4_DreamReviews": DreamReviews,
  "5_AutomaticDreams": AutomaticDreams,
  "6_DropProjectHandoffReturns": DropProjectHandoffReturns,
  "7_AgenticMemory": AgenticMemory,
  "8_RoutedThreads": RoutedThreads,
  "9_ProjectThreadReturns": ProjectThreadReturns,
  "10_ProjectHandoffCheckout": ProjectHandoffCheckout,
  "11_DreamRecovery": DreamRecovery,
  "12_BackfillDreamRecovery": BackfillDreamRecovery,
  "13_DreamReplies": DreamReplies,
  "14_DreamQueue": DreamQueue,
  "15_DreamEvidence": DreamEvidence,
  "16_ProjectHandoffTitle": ProjectHandoffTitle,
  "17_ProjectHandoffWorkerThreadIndexes": ProjectHandoffWorkerThreadIndexes,
};
const loader = Migrator.fromRecord(migrations);
const latestForkMigration = Math.max(...Object.keys(migrations).map((key) => Number.parseInt(key)));
const run = Migrator.make({});

export const hasPendingForkMigrations = Effect.fn("hasPendingForkMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables =
    yield* sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'fork_sql_migrations'`;
  if (tables.length === 0) return true;
  const [latest] = yield* sql<{
    readonly id: number | null;
  }>`SELECT MAX(migration_id) AS id FROM fork_sql_migrations`;
  return (latest?.id ?? 0) < latestForkMigration;
});

export const runForkMigrations = Effect.fn("runForkMigrations")(function* () {
  if (!(yield* hasPendingForkMigrations())) return [];
  return yield* run({ loader, table: "fork_sql_migrations" });
});
