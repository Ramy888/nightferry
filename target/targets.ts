import type { Target } from "../src/judge/target.ts";
import { certificateCaVersion } from "./certificate-ca-version/target.ts";
import { certificateExpiryIndex } from "./certificate-expiry-index/target.ts";
import { certificateKeyUsages } from "./certificate-key-usages/target.ts";
import { certificateNullUsages } from "./certificate-null-usages/target.ts";
import { certificateOrderId } from "./certificate-order-id/target.ts";
import { certificatePolicyRename } from "./certificate-policy-rename/target.ts";
import { certificateProject } from "./certificate-project/target.ts";
import { certificateRequestIndex } from "./certificate-request-index/target.ts";
import { certificates } from "./certificates/target.ts";
import { eventOutbox } from "./event-outbox/target.ts";
import { folderIndex } from "./folder-index/target.ts";
import { metadataCertificate } from "./metadata-certificate/target.ts";
import { secretIndexes } from "./secret-indexes/target.ts";
import { secretVersionActor } from "./secret-version-actor/target.ts";
import { secretVersionFolderIndex } from "./secret-version-folder-index/target.ts";
import { secretVersionRedaction } from "./secret-version-redaction/target.ts";
import { tokenAuthMethod } from "./token-auth-method/target.ts";
import { tokenIndexes } from "./token-indexes/target.ts";
import { tokenSubOrganization } from "./token-sub-organization/target.ts";
import { userEmailCase } from "./user-email-case/target.ts";

export const targets: ReadonlyMap<string, Target> = new Map(
  [
    ...[certificates, eventOutbox, certificateOrderId, tokenAuthMethod, certificateProject, secretVersionRedaction],
    ...[secretVersionActor, tokenSubOrganization, certificateRequestIndex, secretVersionFolderIndex],
    ...[certificateCaVersion, certificateExpiryIndex, certificateKeyUsages, certificateNullUsages, certificatePolicyRename],
    ...[folderIndex, metadataCertificate, secretIndexes, tokenIndexes, userEmailCase],
  ].map((target) => [target.name, target]),
);
