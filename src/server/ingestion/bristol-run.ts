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

const Mode = z.enum(["paired", "fallback"]);
export const BristolTransport = BristolRun.extend({ mode: Mode });
export type BristolTransport = z.infer<typeof BristolTransport>;

export function configuredBristolMode() {
  const value = process.env.BRISTOL_CRAWL_MODE;
  if (value === undefined) return undefined;
  const mode = Mode.safeParse(value);
  if (!mode.success)
    throw new Error(
      "Invalid BRISTOL_CRAWL_MODE. Set paired or fallback, or unset it for ordinary transport.",
    );
  return mode.data;
}

/** Resume only a checkpoint created by this durable ingestion run on this transport. */
export function bindBristolTransport(
  owner: boolean,
  saved: BristolTransport | undefined,
  run: BristolRun | undefined,
) {
  const mode = configuredBristolMode();
  if (!mode && !saved) return undefined;
  if (
    !mode ||
    !run ||
    (!owner &&
      (!saved ||
        saved.mode !== mode ||
        saved.runId !== run.runId ||
        saved.day !== run.day))
  )
    throw new Error(
      "Bristol transport does not match the durable run or checkpoint. Resume the original run with its configured mode, or schedule a new separately admitted run.",
    );
  return BristolTransport.parse({ ...run, mode });
}
