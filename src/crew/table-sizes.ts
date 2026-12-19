import { quoteIdent } from "../rehearsal/copy.ts";
import { close, connect, databaseUrl } from "../rehearsal/db.ts";
import type { Target } from "../judge/target.ts";
import { ensureTemplate } from "../judge/template.ts";

export interface TableSizesOptions {
  adminUrl: string;
  root: string;
  target: Target;
  rows: number;
  prefix?: string;
}

/** Rows per table of the production-sized copy the judge measures on, which is built first when there is none. */
export async function tableSizes({ adminUrl, root, target, rows, prefix }: TableSizesOptions): Promise<Record<string, number>> {
  const client = await connect(databaseUrl(adminUrl, await ensureTemplate(adminUrl, root, target, rows, prefix)));
  try {
    const tables = await client.query<{ name: string }>(
      `SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename NOT LIKE 'knex%' ORDER BY tablename`,
    );
    const sizes: Record<string, number> = {};
    for (const { name } of tables.rows) {
      const counted = await client.query<{ n: number }>(`SELECT count(*)::float8 AS n FROM public.${quoteIdent(name)}`);
      sizes[name] = counted.rows[0]!.n;
    }
    return sizes;
  } finally {
    await close(client);
  }
}
