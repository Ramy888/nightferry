import type { Schema, Table } from "../../src/judge/schema.ts";

export const column = (number: number, extra: Partial<Table["columns"][string]> = {}): Table["columns"][string] => ({
  number,
  type: "integer",
  nullable: true,
  default: null,
  ...extra,
});

export const index = (definition: string, extra: Partial<Table["indexes"][number]> = {}): Table["indexes"][number] => ({
  definition,
  unique: false,
  valid: true,
  ...extra,
});

export const CHECK = { kind: "check", definition: "CHECK ((a > 0))", validated: true };
export const FOREIGN_KEY = { kind: "foreign key", definition: "FOREIGN KEY (b) REFERENCES t(id)", validated: true };
export const TRIGGER = { definition: "BEFORE UPDATE ON public.t", enabled: true };

/** One table `t` as it stands before the migration. */
export const before = (): Schema => ({
  t: {
    oid: 100,
    columns: {
      id: column(1, { nullable: false }),
      a: column(2, { default: "0" }),
    },
    indexes: [index("btree (a)")],
    constraints: [CHECK],
    triggers: [TRIGGER],
  },
});

/** The same after the original migration: a column, an index and a foreign key more, and `a` NOT NULL. */
export const after = (): Schema => {
  const schema = before();
  const t = schema.t!;
  t.columns.a!.nullable = false;
  t.columns.b = column(3, { type: "bigint", nullable: false, default: "7" });
  t.indexes.push(index("btree (b) WHERE (b > 0)"));
  t.constraints.push({ ...FOREIGN_KEY });
  return schema;
};

/** The schema after the original migration, changed by `change`. */
export const changed = (change: (table: Table) => void): Schema => {
  const schema = after();
  change(schema.t!);
  return schema;
};
