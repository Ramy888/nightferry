import { CERTIFICATE_VALUES, insertCertificates, PARENT_ROWS } from "../certificate-slice.ts";
import { fill } from "../seeding.ts";

const CERTIFICATES = insertCertificates(CERTIFICATE_VALUES);

/** Fills the slice with `rows` certificates, issued by 40 authorities in 20 projects. */
export const seed = (url: string, rows: number): Promise<void> => fill(url, [...PARENT_ROWS, [CERTIFICATES, rows]]);
