import { z } from "zod";

export const pullapartUuid = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
const dayPolicy = z
  .object({ day: z.string().date(), workerRunId: pullapartUuid })
  .strict();
export const pullapartPair = dayPolicy.extend({ ordinaryRunId: pullapartUuid });
export type PullapartPair = z.infer<typeof pullapartPair>;

export function configuredPullapartPair() {
  const day = process.env.PULLAPART_PAIRED_DAY;
  const workerRunId = process.env.PULLAPART_PAIRED_WORKER_RUN_ID;
  if (day === undefined && workerRunId === undefined) return null;
  const parsed = dayPolicy.safeParse({ day, workerRunId });
  if (!parsed.success)
    throw Error(
      "Pull-A-Part pairing requires a UTC day and a Worker run UUID.",
    );
  return parsed.data;
}
