import { fileURLToPath } from "node:url";

import { migrateTo as migrate } from "../migrate.ts";

const directory = fileURLToPath(new URL("./migrations", import.meta.url));

export const migrateTo = (url: string, name: string | "latest"): Promise<void> => migrate(url, directory, name);
