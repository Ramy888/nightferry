import { z } from "zod";

export const apiConfigSchema = z
  .object({
    autoRenew: z.boolean().default(false),
    autoRenewDays: z.number().min(1).max(365).optional()
  })
  .optional();
