import { z } from "zod";
export const BristolUuid = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
export const BristolRun = z
  .object({ day: z.string().date(), runId: BristolUuid })
  .strict();
export type BristolRun = z.infer<typeof BristolRun>;
