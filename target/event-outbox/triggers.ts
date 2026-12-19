import type { Knex } from "knex";

export const createOnUpdateTrigger = async (knex: Knex, tableName: string): Promise<void> => {
  await knex.raw(`
    CREATE OR REPLACE FUNCTION on_update_timestamp() RETURNS TRIGGER AS $$
    BEGIN
      NEW."updatedAt" = NOW();
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);
  await knex.raw(`DROP TRIGGER IF EXISTS "${tableName}_updatedAt" ON "${tableName}"`);
  await knex.raw(`
    CREATE TRIGGER "${tableName}_updatedAt"
    BEFORE UPDATE ON "${tableName}"
    FOR EACH ROW
    EXECUTE PROCEDURE on_update_timestamp()
  `);
};

export const dropOnUpdateTrigger = async (knex: Knex, tableName: string): Promise<void> => {
  await knex.raw(`DROP TRIGGER IF EXISTS "${tableName}_updatedAt" ON "${tableName}"`);
};
