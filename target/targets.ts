import type { Target } from "../src/judge/target.ts";
import { certificateOrderId } from "./certificate-order-id/target.ts";
import { certificateProject } from "./certificate-project/target.ts";
import { certificateRequestIndex } from "./certificate-request-index/target.ts";
import { certificates } from "./certificates/target.ts";
import { eventOutbox } from "./event-outbox/target.ts";
import { secretVersionActor } from "./secret-version-actor/target.ts";
import { secretVersionFolderIndex } from "./secret-version-folder-index/target.ts";
import { secretVersionRedaction } from "./secret-version-redaction/target.ts";
import { tokenAuthMethod } from "./token-auth-method/target.ts";
import { tokenSubOrganization } from "./token-sub-organization/target.ts";

export const targets: ReadonlyMap<string, Target> = new Map(
  [
    ...[certificates, eventOutbox, certificateOrderId, tokenAuthMethod, certificateProject, secretVersionRedaction],
    ...[secretVersionActor, tokenSubOrganization, certificateRequestIndex, secretVersionFolderIndex],
  ].map((target) => [target.name, target]),
);
