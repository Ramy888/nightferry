import { TableName as SharedTableName } from "./tables.ts";

/** The shared table names with those of the folders, the first secrets and the resource metadata. */
export const TableName = {
  ...SharedTableName,
  DynamicSecret: "dynamic_secrets",
  Environment: "project_environments",
  ResourceMetadata: "resource_metadata",
  Secret: "secrets",
  SecretFolder: "secret_folders",
} as const;
