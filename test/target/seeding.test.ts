import { describe, expect, it } from "vitest";
import * as certificates from "../../target/certificates/ids.ts";
import * as seeding from "../../target/seeding.ts";
import { adminUrl, withClient } from "./support.ts";

describe.each([
  ["every slice", seeding],
  ["certificates", certificates],
])("the ids of %s", (_, { idOf, idSql }) => {
  it("are the first 32 hex digits of a SHA-256", () => {
    expect(idOf("project", 1)).toBe("a33e35d3-0212-5bbd-8e64-7043a4025b29");
  });

  it("are the same in TypeScript and in SQL", async () => {
    const { rows } = await withClient(adminUrl(), (client) =>
      client.query<{ n: number; project: string; certificate: string }>(
        `SELECT g AS n, ${idSql("project", "g")} AS project, ${idSql("certificate", "g + 1")} AS certificate
         FROM generate_series(1, 100) AS g ORDER BY g`,
      ),
    );
    expect(rows).toEqual(
      Array.from({ length: 100 }, (_, i) => ({ n: i + 1, project: idOf("project", i + 1), certificate: idOf("certificate", i + 2) })),
    );
  });
});
