import { CERTIFICATE_VALUES, insertCertificates, ISSUER_PROJECT, PARENT_ROWS } from "../certificate-slice.ts";
import { fill } from "../seeding.ts";

const CERTIFICATES = insertCertificates({
  ...CERTIFICATE_VALUES,
  projectId: ISSUER_PROJECT,
  notBefore: "now() - g % 500 * INTERVAL '1 day'",
  notAfter: "now() + (397 - g % 500) * INTERVAL '1 day'",
  fingerprintSha256: "md5('sha256-' || g) || md5('256-' || g)",
});

/** Fills the slice with `rows` certificates, of which one in five has expired. */
export const seed = (url: string, rows: number): Promise<void> => fill(url, [...PARENT_ROWS, [CERTIFICATES, rows]]);
