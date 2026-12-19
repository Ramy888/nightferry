import { knex, type Knex } from "knex";
import type { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { down, up } from "../../target/certificate-request-index/migrations/20260608123213_add-certificate-requests-certificate-id-index.ts";
import { certificateRequestIndex } from "../../target/certificate-request-index/target.ts";
import { migrateTo } from "../../target/migrate.ts";
import { waitUntil } from "../rehearsal/support.ts";
import { filled, on, sliceChecks } from "./slice-contract.ts";
import { dropTargetDatabase, freshDatabase, PREFIX, withClient } from "./support.ts";

const REQUESTS = "certificate_requests";
const CREATED = filled(
  ...["status", "projectId", "profileId", "caId", "commonName", "keyUsages", "extendedKeyUsages", "notBefore", "notAfter"],
  ...["keyAlgorithm", "signatureAlgorithm", "ttl", "enrollmentType", "altNames", "createdAt"],
);

const queries = (db: Knex) => [
  on(db, REQUESTS).insert(CREATED),
  on(db, REQUESTS).where({ id: 1 }).whereIn("status", [1, 2, 3]).update(filled("certificateId", "status", "pendingMessage")),
  on(db, "certificates")
    .where((b) => void b.where({ id: 1 }))
    .update(filled("status", "revokedAt", "revocationReason")),
];

const failedBuild = (table: string) =>
  `UPDATE pg_index SET indisvalid = false WHERE indrelid = '${table}'::regclass AND NOT indisprimary`;

describe("certificate-request-index", () => {
  const { prepare, cleanUp, checks } = sliceChecks(certificateRequestIndex, {
    rows: 1000,
    oldQueries: queries,
    newQueries: queries,
    shapes: [
      {
        name: "requests, most of them with the certificate they led to",
        sql: `SELECT count(*)::int AS requests, count(c.id)::int AS issued, count(*) FILTER (WHERE r.status = 'pending')::int AS pending,
                     count(r."profileId")::int AS with_profile, count(r."applicationId")::int AS with_application,
                     (SELECT count(*)::int FROM certificates) AS certificates,
                     count(*) FILTER (WHERE c."projectId" <> r."projectId" OR c."caId" <> r."caId")::int AS mismatched
              FROM certificate_requests r LEFT JOIN certificates c ON c.id = r."certificateId"`,
        row: { requests: 1000, issued: 800, pending: 100, with_profile: 750, with_application: 200, certificates: 1000, mismatched: 0 },
      },
    ],
    nonsense: {
      "an index on the requests whose build failed": failedBuild(REQUESTS),
      "an index on the certificates whose build failed": failedBuild("certificates"),
      "requests with certificates that do not exist": `UPDATE certificate_requests SET "certificateId" = gen_random_uuid() WHERE status = 'issued'`,
      "pending requests taken for issued": `UPDATE certificate_requests SET status = 'issued' WHERE status = 'pending'`,
      "deleted requests": `DELETE FROM certificate_requests WHERE status = 'failed'`,
      "deleted certificates": `DELETE FROM certificates WHERE status = 'revoked'`,
    },
  });

  beforeAll(prepare);
  afterAll(cleanUp);
  for (const { name, check } of checks) it(name, check);
});

const COMPOSITE = "certificate_requests_certificate_id_created_at_idx";
const partial = (name: string, table: string, column: string) =>
  `CREATE INDEX ${name} ON public.${table} USING btree ("${column}") WHERE ("${column}" IS NOT NULL)`;
const DEFINITIONS = [
  `CREATE INDEX ${COMPOSITE} ON public.certificate_requests USING btree ("certificateId", "createdAt")`,
  partial("certificate_requests_caid_idx", REQUESTS, "caId"),
  partial("certificate_requests_profileid_idx", REQUESTS, "profileId"),
  partial("certificate_requests_applicationid_idx", REQUESTS, "applicationId"),
  partial("certificates_caid_idx", "certificates", "caId"),
];
const NAMES = DEFINITIONS.map((definition) => definition.split(" ")[2]);
const VALID = DEFINITIONS.map((definition) => ({ definition, valid: true }));

/** Those of the migration, in the order they were created. */
async function indexesIn(url: string): Promise<{ definition: string; valid: boolean }[]> {
  const { rows } = await withClient(url, (client) =>
    client.query<{ definition: string; valid: boolean }>(
      `SELECT pg_get_indexdef(i.indexrelid) AS definition, i.indisvalid AS valid
       FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
       WHERE c.relname = ANY ($1) ORDER BY c.oid`,
      [NAMES],
    ),
  );
  return rows;
}

const firstBuildWaits = (client: Client) =>
  waitUntil("the first build to wait", async () => {
    const { rowCount } = await client.query(
      "SELECT 1 FROM pg_stat_progress_create_index WHERE index_relid = to_regclass($1) AND phase LIKE 'waiting%'",
      [COMPOSITE],
    );
    return rowCount === 1;
  });

const createRequest = (client: Client, n: number) => {
  const { sql, params } = certificateRequestIndex.oldWriters[0]!;
  return client.query(sql, params!(n));
};

const writeDuringFirstBuild = (url: string) =>
  withClient(url, async (client) => {
    await firstBuildWaits(client);
    await client.query("SET lock_timeout = '250ms'");
    expect((await createRequest(client, 2)).rowCount).toBe(1);
  });

async function setTimeouts(db: Knex): Promise<void> {
  await db.raw("SET lock_timeout = '7s'");
  await db.raw("SET statement_timeout = '8s'");
}

async function expectTimeoutsKept(db: Knex): Promise<void> {
  const { rows } = await db.raw("SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement");
  expect(rows).toEqual([{ lock: "7s", statement: "8s" }]);
}

describe("the indexes of certificate-request-index", () => {
  const database = `${PREFIX}certificate_request_index_builds`;
  let url: string;

  beforeEach(async () => {
    url = await freshDatabase(database);
    await migrateTo(url, certificateRequestIndex.migrations, certificateRequestIndex.before);
  });
  afterAll(() => dropTargetDatabase(database));

  /** A pool of one connection, so that what the migration leaves on it can be seen. */
  const withKnex = async (use: (db: Knex) => Promise<void>): Promise<void> => {
    const db = knex({ client: "pg", connection: url, pool: { min: 1, max: 1 } });
    try {
      await use(db);
    } finally {
      await db.destroy();
    }
  };

  it("are upstream's, and both directions can be repeated", () =>
    withKnex(async (db) => {
      await setTimeouts(db);
      await up(db);
      expect(await indexesIn(url)).toEqual(VALID);
      await up(db);
      expect(await indexesIn(url)).toEqual(VALID);
      await down(db);
      expect(await indexesIn(url)).toEqual([]);
      await down(db);
      await expectTimeoutsKept(db);
    }));

  it("do not block writes while a build waits for an open transaction, and are completed by the next run", () =>
    withKnex(async (db) => {
      await certificateRequestIndex.seed(url, 1000);
      await setTimeouts(db);
      await withClient(url, async (open) => {
        await open.query("BEGIN");
        await createRequest(open, 1);
        await Promise.all([expect(up(db)).rejects.toMatchObject({ code: "55P03" }), writeDuringFirstBuild(url)]);
        await open.query("COMMIT");
      });
      await expectTimeoutsKept(db);
      expect(await indexesIn(url)).toEqual([{ definition: DEFINITIONS[0], valid: false }]);

      await up(db);
      expect(await indexesIn(url)).toEqual(VALID);
    }));

  it("are left out where the column or the table is missing", () =>
    withKnex(async (db) => {
      await db.schema.alterTable(REQUESTS, (t) => void t.dropColumn("applicationId"));
      await up(db);
      expect(await indexesIn(url)).toEqual(VALID.filter(({ definition }) => !definition.includes("applicationId")));

      await down(db);
      await db.schema.renameTable(REQUESTS, "moved_requests");
      await up(db);
      expect(await indexesIn(url)).toEqual([VALID[4]]);
    }));

  it("are not taken for an index of the same name on other columns", () =>
    withKnex(async (db) => {
      await db.raw(`CREATE INDEX ${COMPOSITE} ON certificate_requests ("createdAt")`);
      await expect(up(db)).rejects.toThrow(/different definition/);
    }));
});
