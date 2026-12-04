import { createHash } from "node:crypto";
import { z } from "zod/v4";

const reportId = z.uuid();
const batch = z.strictObject({
  id: reportId,
  rows: z.int().min(1).max(256),
  dispatches: z.int().nonnegative(),
});
export type BristolBatch = z.infer<typeof batch>;

export const BristolReceipt = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("plan"), batches: z.array(batch).max(64) }),
  z.strictObject({
    kind: z.literal("terminal"),
    id: reportId,
    attempts: z
      .array(z.union([z.literal("transport"), z.int().min(100).max(599)]))
      .min(1)
      .max(2),
  }),
]);
export type BristolReceipt = z.infer<typeof BristolReceipt>;
export type BristolStep = { runId: string; stepId: string; attempt: number };

export const bristolDeliveryPrefix = "rewrite/bristol-deliveries/v1/";

export const partsGaloreDeliveryPrefix = "rewrite/partsgalore-deliveries/v1/";
export const armyDeliveryPrefix = "rewrite/army-deliveries/v1/";
export const tulsaDeliveryPrefix = "rewrite/tulsa-deliveries/v1/";
export const chesterfieldDeliveryPrefix = "rewrite/chesterfield-deliveries/v1/";
export const hollanderDeliveryPrefix = "rewrite/hollander-deliveries/v1/";
const pipesDeliveryPrefix = "rewrite/pipes-deliveries/v1/";
const nvpapDeliveryPrefix = "rewrite/nvpap-deliveries/v1/";
const pontiacDeliveryPrefix = "rewrite/pontiac-deliveries/v1/";
export type DeliveryPrefix =
  | typeof pontiacDeliveryPrefix
  | typeof nvpapDeliveryPrefix
  | typeof pipesDeliveryPrefix
  | typeof partsGaloreDeliveryPrefix
  | typeof armyDeliveryPrefix
  | typeof hollanderDeliveryPrefix
  | typeof chesterfieldDeliveryPrefix
  | typeof bristolDeliveryPrefix
  | typeof tulsaDeliveryPrefix;

export const sourceDeliveryPrefixes: ReadonlyMap<string, DeliveryPrefix> =
  new Map([
    ["alshned", bristolDeliveryPrefix],
    ["chasencars", tulsaDeliveryPrefix],
    ["chesterfield", chesterfieldDeliveryPrefix],
    ["hollanderstores", hollanderDeliveryPrefix],
    ["pipes", pipesDeliveryPrefix],
    ["nvpap", nvpapDeliveryPrefix],
    ["pontiac", pontiacDeliveryPrefix],
  ]);

export function bristolStepPrefix(
  { runId, stepId, attempt }: BristolStep,
  namespace: DeliveryPrefix = bristolDeliveryPrefix,
) {
  if (!runId || !stepId || !Number.isSafeInteger(attempt) || attempt < 1)
    throw Error("Missing native Bristol source step identity");
  const key = createHash("sha256")
    .update(JSON.stringify([runId, stepId, attempt]))
    .digest("hex");
  return namespace + key + "/";
}

export function bristolReceiptName(value: BristolReceipt) {
  return value.kind === "plan" ? "plan.json" : value.id + ".json";
}

const acknowledged = (attempt: number | "transport") =>
  attempt === 201 || attempt === 204;

// The caller obtains expected step attempts from complete native workflow histories.
// Multiple plans indicate that the same attempt ran twice; even identical plans are ambiguous.
export function reconcileBristolDeliveries(
  steps: readonly {
    prefix: string;
    receipts: readonly { pathname: string; body: unknown }[];
  }[],
  namespace: DeliveryPrefix = bristolDeliveryPrefix,
) {
  const seenSteps = new Set<string>();
  const reports = new Map<string, BristolBatch>();
  const failedReportIds: string[] = [];
  if (!steps.length || steps.length > 256)
    throw Error("Bristol delivery proof needs 1 to 256 native chunk attempts");
  for (const { prefix, receipts } of steps) {
    if (
      !prefix.startsWith(namespace) ||
      !/^[a-f0-9]{64}\/$/.test(prefix.slice(namespace.length)) ||
      seenSteps.has(prefix)
    )
      throw Error("Duplicate or invalid native Bristol step");
    seenSteps.add(prefix);
    if (!receipts.length || receipts.length > 65)
      throw Error("Missing or oversized Bristol step receipts");
    const parsed = receipts.map(({ pathname, body }) => {
      const value = BristolReceipt.parse(body);
      if (!pathname.startsWith(prefix))
        throw Error("Bristol receipt belongs to a different step");
      const [attempt, name, ...extra] = pathname
        .slice(prefix.length)
        .split("/");
      if (
        !reportId.safeParse(attempt).success ||
        name !== bristolReceiptName(value) ||
        extra.length
      )
        throw Error("Bristol receipt identity disagrees with its pathname");
      return { attempt, value };
    });
    const plans = parsed.flatMap(({ value }) =>
      value.kind === "plan" ? [value] : [],
    );
    const plan = plans[0];
    if (
      !plan ||
      plans.length !== 1 ||
      new Set(parsed.map((row) => row.attempt)).size !== 1
    )
      throw Error("Missing or repeated Bristol dispatch plan");
    const pending = new Set<string>();
    for (const batch of plan.batches) {
      if (reports.has(batch.id)) throw Error("Repeated Bristol report ID");
      reports.set(batch.id, batch);
      pending.add(batch.id);
    }
    for (const { value } of parsed) {
      if (value.kind !== "terminal") continue;
      const first = value.attempts[0];
      const last = value.attempts.at(-1);
      if (
        !pending.delete(value.id) ||
        first === undefined ||
        last === undefined ||
        (value.attempts.length === 2 && first !== "transport" && first < 500) ||
        (value.attempts.length === 1 && (last === "transport" || last >= 500))
      )
        throw Error("Invalid or unexpected Bristol terminal delivery");
      if (!acknowledged(last)) failedReportIds.push(value.id);
    }
    if (pending.size)
      throw Error(
        "A dispatched Bristol report is missing its terminal receipt",
      );
  }
  return { reports: [...reports.values()], failedReportIds };
}
