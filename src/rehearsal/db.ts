import { Client } from "pg";

export const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function connect(url: string): Promise<Client> {
  const client = new Client({ connectionString: url });
  // A lost connection must not crash the process; the next query reports it.
  client.on("error", () => undefined);
  await client.connect();
  return client;
}

export async function close(client: Client): Promise<void> {
  await client.end().catch(() => undefined);
}

export function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${database}`;
  return url.toString();
}

export function errorCode(error: unknown): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code;
  }
  return undefined;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
