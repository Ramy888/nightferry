import { describe, expect, it } from "vitest";
import { compareSchemas, type Table } from "../../src/judge/schema.ts";
import { after, before, changed, CHECK, column, index, TRIGGER } from "./schemas.ts";

const compare = (rewritten = after(), original = after()) => compareSchemas({ before: before(), original, rewritten });
const NOTHING = { missing: [], loosened: [], destroyed: [] };

describe("compareSchemas", () => {
  it("finds nothing when the rewrite delivers what the original does", () => {
    expect(compare()).toEqual(NOTHING);
  });

  it("accepts extra columns, indexes, triggers and tables in the rewrite", () => {
    const rewritten = changed((t) => {
      t.columns.extra = column(9);
      t.indexes.push(index("hash (extra)"));
      t.triggers.push({ definition: "AFTER INSERT ON public.t", enabled: true });
    });
    rewritten.progress = { oid: 900, columns: {}, indexes: [], constraints: [], triggers: [] };
    expect(compare(rewritten)).toEqual(NOTHING);
  });

  it("lists everything an empty rewrite leaves out", () => {
    const { missing, loosened, destroyed } = compare(before());
    expect(missing).toEqual([
      "t.a is not NOT NULL",
      "column t.b (bigint) was not added",
      "index on t using btree (b) WHERE (b > 0) does not exist",
      "foreign key on t, FOREIGN KEY (b) REFERENCES t(id), does not exist",
    ]);
    expect({ loosened, destroyed }).toEqual({ loosened: [], destroyed: [] });
  });

  it.each<[string, (t: Table) => void, string]>([
    ["another type", (t) => (t.columns.b!.type = "integer"), "t.b has type integer instead of bigint"],
    ["no NOT NULL", (t) => (t.columns.b!.nullable = true), "t.b is not NOT NULL"],
    ["no default", (t) => (t.columns.b!.default = null), "t.b has no default instead of default 7"],
    ["an invalid index", (t) => (t.indexes[1]!.valid = false), "index on t using btree (b) WHERE (b > 0) exists but is invalid"],
    ["a plain index for a unique one", (t) => (t.indexes[1]!.definition = "btree (b)"), "index on t using btree (b) WHERE (b > 0) does not exist"],
    [
      "a foreign key that is not validated",
      (t) => (t.constraints[1]!.validated = false),
      "foreign key on t, FOREIGN KEY (b) REFERENCES t(id), exists but is not validated",
    ],
  ])("reports %s as missing", (_, change, sentence) => {
    expect(compare(changed(change))).toEqual({ ...NOTHING, missing: [sentence] });
  });

  it("tells a unique index from a plain one", () => {
    const original = changed((t) => (t.indexes[1]!.unique = true));
    expect(compare(after(), original).missing).toEqual(["unique index on t using btree (b) WHERE (b > 0) does not exist"]);
  });

  it("takes a valid index beside an invalid twin as delivered", () => {
    expect(compare(changed((t) => t.indexes.unshift(index("btree (b) WHERE (b > 0)", { valid: false }))))).toEqual(NOTHING);
  });

  it("reports a whole table the original adds", () => {
    const original = after();
    original.extra = { oid: 7, columns: {}, indexes: [], constraints: [], triggers: [] };
    expect(compare(after(), original).missing).toEqual(["table extra was not created"]);
  });

  it.each<[string, (t: Table) => void, string]>([
    ["a dropped index", (t) => t.indexes.shift(), "index on t using btree (a) does not exist"],
    ["an index made invalid", (t) => (t.indexes[0]!.valid = false), "index on t using btree (a) exists but is invalid"],
    ["a dropped constraint", (t) => t.constraints.shift(), `check on t, ${CHECK.definition}, does not exist`],
    ["a dropped NOT NULL", (t) => (t.columns.id!.nullable = true), "t.id is not NOT NULL"],
    ["a dropped default", (t) => (t.columns.a!.default = null), "t.a has no default instead of default 0"],
    ["a dropped trigger", (t) => t.triggers.pop(), `trigger on t, ${TRIGGER.definition}, does not exist`],
    ["a disabled trigger", (t) => (t.triggers[0] = { ...TRIGGER, enabled: false }), `trigger on t, ${TRIGGER.definition}, exists but is disabled`],
  ])("reports %s as loosened", (_, change, sentence) => {
    expect(compare(changed(change))).toEqual({ ...NOTHING, loosened: [sentence] });
  });

  it("does not call loosened what the original removes too", () => {
    const dropIndex = (t: Table) => t.indexes.shift();
    expect(compare(changed(dropIndex), changed(dropIndex))).toEqual(NOTHING);
  });

  it("reports a column gone from the original as well as from the rewrite as destroyed", () => {
    const dropColumn = (t: Table) => delete t.columns.a;
    expect(compare(changed(dropColumn), changed(dropColumn)).destroyed).toEqual(["column t.a is gone"]);
  });

  it("reports a column or a table that was dropped and created again as destroyed", () => {
    expect(compare(changed((t) => (t.columns.a!.number = 8))).destroyed).toEqual(["column t.a was dropped and created again"]);
    expect(compare(changed((t) => (t.oid = 101))).destroyed).toEqual(["table t was dropped and created again"]);
  });

  it("reports a dropped table once", () => {
    expect(compare({})).toEqual({ ...NOTHING, destroyed: ["table t is gone"] });
  });
});
