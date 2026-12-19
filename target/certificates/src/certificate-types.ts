export const CertStatus = {
  ACTIVE: "active",
  EXPIRED: "expired",
  REVOKED: "revoked"
} as const;

export type CertStatus = (typeof CertStatus)[keyof typeof CertStatus];
