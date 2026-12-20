import type { Knex } from "knex";

import type { TApiEnrollmentConfigInsert, TApiEnrollmentConfigUpdate } from "./enrollment-config-types.ts";
import { ormify } from "./knex.ts";
import { TableName } from "./schema.ts";
import { DatabaseError, type TDbClient } from "./support.ts";

export type TApiEnrollmentConfigDALFactory = ReturnType<typeof apiEnrollmentConfigDALFactory>;

export const apiEnrollmentConfigDALFactory = (db: TDbClient) => {
  const apiEnrollmentConfigOrm = ormify(db, TableName.PkiApiEnrollmentConfig);

  const create = async (data: TApiEnrollmentConfigInsert, tx?: Knex) => {
    try {
      const [apiConfig] = await (tx || db)(TableName.PkiApiEnrollmentConfig).insert(data).returning("*");

      return apiConfig;
    } catch (error) {
      throw new DatabaseError({ error, name: "Create API enrollment config" });
    }
  };

  const updateById = async (id: string, data: TApiEnrollmentConfigUpdate, tx?: Knex) => {
    try {
      const [apiConfig] = await (tx || db)(TableName.PkiApiEnrollmentConfig).where({ id }).update(data).returning("*");

      return apiConfig;
    } catch (error) {
      throw new DatabaseError({ error, name: "Update API enrollment config" });
    }
  };

  const deleteById = async (id: string, tx?: Knex) => {
    try {
      const [apiConfig] = await (tx || db)(TableName.PkiApiEnrollmentConfig).where({ id }).del().returning("*");

      return apiConfig;
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete API enrollment config" });
    }
  };

  const findById = async (id: string, tx?: Knex) => {
    try {
      const apiConfig = await (tx || db)(TableName.PkiApiEnrollmentConfig).where({ id }).first();

      return apiConfig;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find API enrollment config by id" });
    }
  };

  const isConfigInUse = async (configId: string, tx?: Knex) => {
    try {
      const doc = await (tx || db)(TableName.PkiCertificateProfile).where({ apiConfigId: configId }).count("*").first();

      if (!doc || typeof doc !== "object") {
        return 0;
      }

      const countValue = (doc as Record<string, unknown>).count;
      if (typeof countValue === "number") {
        return countValue;
      }
      if (typeof countValue === "string") {
        const parsed = Number.parseInt(countValue, 10);
        return Number.isNaN(parsed) ? 0 : parsed;
      }

      return 0;
    } catch (error) {
      throw new DatabaseError({ error, name: "Check if API enrollment config is in use" });
    }
  };

  return {
    ...apiEnrollmentConfigOrm,
    create,
    updateById,
    deleteById,
    findById,
    isConfigInUse
  };
};
