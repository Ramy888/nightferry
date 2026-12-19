import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { secretWriters } from "../secret-version-slice.ts";

export const oldWriters: WriteStatement[] = secretWriters();

// The next release changes one read, which the index serves, and no write.
export const newWriters: WriteStatement[] = oldWriters;
