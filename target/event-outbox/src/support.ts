import type { Knex } from "knex";

export type TReadOptions = { forcePrimary?: boolean };

export type TStoreConnection = {
  writer: () => Knex;
  reader: (options?: TReadOptions) => Knex;
};

// One connection serves reads and writes, whether it is a pool or a single transaction.
export const storeConnection = (db: Knex): TStoreConnection => ({
  writer: () => db,
  reader: () => db
});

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

export class RuleViolationError extends Error {
  constructor({ message }: { message: string }) {
    super(message);
    this.name = "RuleViolationError";
  }
}

export const chunkArray = <T>(array: T[], chunkSize: number): T[][] => {
  const chunks: T[][] = [];
  for (let i = 0; i < array.length; i += chunkSize) {
    chunks.push(array.slice(i, i + chunkSize));
  }
  return chunks;
};
