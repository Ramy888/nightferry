import type { Target } from "../src/judge/target.ts";
import { certificates } from "./certificates/target.ts";
import { eventOutbox } from "./event-outbox/target.ts";

export const targets: ReadonlyMap<string, Target> = new Map(
  [certificates, eventOutbox].map((target) => [target.name, target]),
);
