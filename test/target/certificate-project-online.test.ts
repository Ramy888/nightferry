import { Client } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { judgeMigration, type JudgeOptions } from "../../src/judge/judge.ts";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { issuer, issuerProject, newCertificate } from "../../target/certificate-slice.ts";
import { certificateProject as target } from "../../target/certificate-project/target.ts";
import { migrateTo } from "../../target/migrate.ts";
import { idOf } from "../../target/seeding.ts";
import { insertInto } from "../../target/statements.ts";
import { databasesNamed, fixture, removeFixture, REPOSITORY } from "../judge/support.ts";
import { adminUrl, dropDatabase, dropTargetDatabase, freshDatabase, PREFIX, rollBackTo, withClient } from "./support.ts";

const DATABASE = `${PREFIX}certificate_project_online`;
const JUDGED = `${PREFIX}j_`;
const ORIGINAL = "certificate-project-original";
const ROWS = 2500;

let url: string;

const writer = (writers: WriteStatement[], name: string): WriteStatement => writers.find((statement) => statement.name === name)!;
const issue = writer(target.oldWriters, "issue-certificate");
const revoke = writer(target.oldWriters, "revoke-certificate");
const importOne = writer(target.newWriters, "import-certificate");
// The unfinished import at upstream's first commit: no authority, and no project either.
const importWithoutProject = insertInto("import-without-project", "certificates", newCertificate);

const send = async (client: Client, { sql, params }: WriteStatement, n: number) => (await client.query(sql, params?.(n))).rows[0];
const migrate = () => migrateTo(url, target.migrations, "latest");

async function disagreeing(client: Client): Promise<number[]> {
  const found: number[] = [];
  for (const { sql } of target.agree) found.push((await client.query<{ n: number }>(sql)).rows[0]!.n);
  return found;
}

const constraints = async (client: Client) =>
  (
    await client.query(
      `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
       WHERE conrelid = 'certificates'::regclass AND (contype = 'c' OR pg_get_constraintdef(oid) LIKE '%projects%')`,
    )
  ).rows;

const projectKey = { definition: 'FOREIGN KEY ("projectId") REFERENCES projects(id) ON DELETE CASCADE' };

describe("the rewritten certificate-project migration", () => {
  beforeEach(async () => {
    url = await freshDatabase(DATABASE);
    await migrateTo(url, target.migrations, target.before);
    await target.seed(url, ROWS);
  });

  afterEach(() => dropTargetDatabase(DATABASE));

  it("fills every batch and leaves a required column, a valid key and no helper constraint", async () => {
    await migrate();
    await withClient(url, async (client) => {
      expect(await disagreeing(client)).toEqual([0, 0]);
      expect(await constraints(client)).toEqual([projectKey]);
      const { rows } = await client.query(
        `SELECT is_nullable, character_maximum_length AS length FROM information_schema.columns
         WHERE table_name = 'certificates' AND column_name = 'projectId'`,
      );
      expect(rows).toEqual([{ is_nullable: "NO", length: 255 }]);
    });
  });

  it("gives a certificate of the running release the project of its authority", async () => {
    await migrate();
    await withClient(url, async (client) => {
      expect(await send(client, issue, 7)).toMatchObject({ projectId: issuerProject(7) });
    });
  });

  it("keeps the project of an imported certificate, until an authority takes it over", async () => {
    await migrate();
    await withClient(url, async (client) => {
      const imported = await send(client, importOne, 7);
      expect(imported).toMatchObject({ caId: null, projectId: issuerProject(7) });

      const move = `UPDATE certificates SET "caId" = $2 WHERE id = $1 RETURNING "projectId"`;
      expect((await client.query(move, [imported.id, issuer(8).caId])).rows).toEqual([{ projectId: issuerProject(8) }]);
      expect((await client.query(move, [imported.id, null])).rows).toEqual([{ projectId: issuerProject(8) }]);
    });
  });

  it("finishes the work of a run that was interrupted", async () => {
    await migrate();
    await withClient(url, async (client) => {
      await client.query("DELETE FROM knex_migrations WHERE name > $1", [`${target.before}.ts`]);
      await client.query('ALTER TABLE certificates ALTER COLUMN "projectId" DROP NOT NULL');
      await client.query("UPDATE certificates SET \"projectId\" = NULL WHERE id > '80000000-0000-0000-0000-000000000000'");
      await client.query('ALTER TABLE certificates ADD CONSTRAINT certificates_projectid_present CHECK ("projectId" IS NOT NULL) NOT VALID');
    });
    await expect(migrate()).resolves.toBeUndefined();
    await withClient(url, async (client) => {
      expect(await disagreeing(client)).toEqual([0, 0]);
      expect(await constraints(client)).toEqual([projectKey]);
    });
  });

  it("lets others write while it waits for a long transaction", async () => {
    await withClient(url, async (holder) => {
      await holder.query("BEGIN");
      await send(holder, revoke, 0);
      const migrated = migrate();
      await withClient(url, async (client) => {
        await client.query("SET statement_timeout = '5s'");
        const deadline = Date.now() + 1500;
        for (let n = 1; Date.now() < deadline; n++) {
          // Not the row the holder has locked.
          expect(await send(client, revoke, (n % 99) + 1)).toMatchObject({ status: "revoked" });
        }
      });
      await holder.query("COMMIT");
      await migrated;
    });
    expect(await withClient(url, disagreeing)).toEqual([0, 0]);
  });

  it("stops at a certificate without project or authority, which can still be revoked", async () => {
    const orphan = await withClient(url, (client) => send(client, importWithoutProject, 1));
    await expect(migrate()).rejects.toThrow("1 certificates have neither a project nor an authority");
    await withClient(url, async (client) => {
      const revoked = await client.query("UPDATE certificates SET status = 'revoked' WHERE id = $1", [orphan.id]);
      expect(revoked.rowCount).toBe(1);
      await client.query('UPDATE certificates SET "projectId" = $2 WHERE id = $1', [orphan.id, idOf("project", 1)]);
    });
    await migrate();
    expect(await withClient(url, disagreeing)).toEqual([0, 0]);
  });

  it("rolls back with an imported certificate in the table, and the running release still writes", async () => {
    await migrate();
    await withClient(url, (client) => send(client, importOne, 1));
    await rollBackTo(url, target.migrations, target.before);
    await withClient(url, async (client) => {
      const issued = await send(client, issue, 1);
      expect(issued).toMatchObject({ caId: issuer(1).caId });
      expect(issued).not.toHaveProperty("projectId");
    });
  });
});

describe("the judge", () => {
  const dropJudged = async () => {
    for (const name of await databasesNamed(JUDGED)) await dropDatabase(name);
  };

  afterAll(async () => {
    removeFixture(ORIGINAL);
    await dropJudged();
  });

  it("finds the rewrite safe next to the original", async () => {
    await dropJudged();
    const upstream = fixture(ORIGINAL);
    const options: JudgeOptions = {
      target,
      root: upstream.root,
      sha: upstream.sha,
      adminUrl: adminUrl(),
      rows: 5000,
      runs: 1,
      baselineMs: 200,
      overlapMs: 300,
      prefix: JUDGED,
    };
    const original = await judgeMigration(options);
    const { verdict, reasons } = await judgeMigration({ ...options, root: REPOSITORY, sha: "rewrite0", original });
    expect(reasons).toEqual([]);
    expect(verdict).toBe("safe");
  });
});
