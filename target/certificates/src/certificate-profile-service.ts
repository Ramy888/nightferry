import type { Knex } from "knex";

import type { TApiEnrollmentConfigDALFactory } from "./api-enrollment-config-dal.ts";
import type { TCertificateProfile, TCertificateProfileUpdate } from "./certificate-profile-types.ts";
import type { TApiConfigData } from "./enrollment-config-types.ts";

// From createProfile: the config is created first and the profile then points at its id.
export const createApiConfig = async (
  apiEnrollmentConfigDAL: Pick<TApiEnrollmentConfigDALFactory, "create">,
  apiConfig: TApiConfigData,
  tx?: Knex
): Promise<string> => {
  const created = await apiEnrollmentConfigDAL.create(
    {
      autoRenew: apiConfig.autoRenew,
      renewBeforeDays: apiConfig.renewBeforeDays
    },
    tx
  );
  return created!.id;
};

// From updateProfile: the config of the existing profile is updated in the profile's transaction.
export const updateApiConfig = async (
  apiEnrollmentConfigDAL: Pick<TApiEnrollmentConfigDALFactory, "updateById">,
  existingProfile: Pick<TCertificateProfile, "apiConfigId">,
  apiConfig: TCertificateProfileUpdate["apiConfig"],
  tx?: Knex
): Promise<void> => {
  if (apiConfig && existingProfile.apiConfigId) {
    await apiEnrollmentConfigDAL.updateById(
      existingProfile.apiConfigId,
      {
        autoRenew: apiConfig.autoRenew,
        renewBeforeDays: apiConfig.renewBeforeDays
      },
      tx
    );
  }
};
