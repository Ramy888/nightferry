import type { Knex } from "knex";

// Upstream's database client also knows a read replica; here the one connection serves reads and writes.
export type TDbClient = Knex & { replicaNode: () => Knex };

export const dbClient = (db: Knex): TDbClient => Object.assign(db, { replicaNode: () => db });

export class DatabaseError extends Error {
  readonly operation: string;

  readonly error: unknown;

  constructor({ error, name }: { error: unknown; name: string }) {
    super(error instanceof Error ? error.message : String(error), { cause: error });
    this.name = "DatabaseError";
    this.operation = name;
    this.error = error;
  }
}
