import type { Knex } from "knex";
import { createSecretTables } from "../../../../target/secret-version-slice.ts";

export { down } from "../../../../target/secret-version-redaction/migrations/20260205000000_base.ts";

// Not upstream's: Nightferry's own base, `secret_versions_v2` as it stands just before upstream's
// `20250305131152_add-actor-id-to-secret-versions-v2`.
export const up = (knex: Knex): Promise<void> => createSecretTables(knex);
