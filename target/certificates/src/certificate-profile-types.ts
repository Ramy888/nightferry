export const EnrollmentType = {
  API: "api",
  EST: "est"
} as const;

export type EnrollmentType = (typeof EnrollmentType)[keyof typeof EnrollmentType];

// The columns of `pki_certificate_profiles` that the slice's base migration creates.
export type TCertificateProfile = {
  id: string;
  projectId: string;
  caId?: string | null;
  certificateTemplateId?: string | null;
  slug: string;
  description?: string | null;
  enrollmentType: EnrollmentType;
  estConfigId?: string | null;
  apiConfigId?: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type TCertificateProfileUpdate = {
  apiConfig?: {
    autoRenew?: boolean;
    renewBeforeDays?: number;
  };
};

export type TCertificateProfileWithConfigs = TCertificateProfile & {
  certificateAuthority?: {
    id: string;
    projectId: string;
    status: string;
    name: string;
  };
  apiConfig?: {
    id: string;
    autoRenew: boolean;
    renewBeforeDays?: number;
  };
};
