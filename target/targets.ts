import type { Target } from "../src/judge/target.ts";
import { certificateOrderId } from "./certificate-order-id/target.ts";
import { certificateProject } from "./certificate-project/target.ts";
import { certificates } from "./certificates/target.ts";
import { eventOutbox } from "./event-outbox/target.ts";
import { secretVersionRedaction } from "./secret-version-redaction/target.ts";
import { tokenAuthMethod } from "./token-auth-method/target.ts";

export const targets: ReadonlyMap<string, Target> = new Map(
  [certificates, eventOutbox, certificateOrderId, tokenAuthMethod, certificateProject, secretVersionRedaction].map((target) => [
    target.name,
    target,
  ]),
);
