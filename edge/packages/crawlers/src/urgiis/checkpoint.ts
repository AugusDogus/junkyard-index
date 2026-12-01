import { Effect, Schema } from "effect";
import { hasUrgiisReadBudget, URGIIS_SOURCE_BYTES, URGIIS_SOURCE_REQUESTS } from "./limits.ts";
import {
  evidenceControls,
  evidenceRecords,
  parseEvidence,
  taskUrl,
  type SavedUrgiisDocument,
  type UrgiisEvidence,
  type UrgiisTask,
} from "./evidence.ts";
import { checkUrgiisModel } from "./census.ts";
import { UrgiisControl } from "./record.ts";
import type { UrgiisTenant } from "./tenant.ts";

const directory = Schema.Array(UrgiisControl).check(Schema.isMaxLength(1024));

// Only published controls travel with a checkpoint. Donor records live in
// immutable, run-scoped receipts and never in the Workflow return value.
export const UrgiisCheckpoint = Schema.Struct({
  ordinal: Schema.Natural.check(Schema.isLessThanOrEqualTo(URGIIS_SOURCE_REQUESTS)),
  bytes: Schema.Natural.check(Schema.isLessThanOrEqualTo(URGIIS_SOURCE_BYTES)),
  makes: directory,
  menus: Schema.Array(directory).check(Schema.isMaxLength(1024)),
});

export type UrgiisCheckpoint = typeof UrgiisCheckpoint.Type;

export const firstCheckpoint: UrgiisCheckpoint = { ordinal: 0, bytes: 0, makes: [], menus: [] };

type ReadTask = { task: UrgiisTask; opening: boolean };

function nextTask({ ordinal, makes, menus }: UrgiisCheckpoint): ReadTask | undefined {
  if (ordinal === 0) return { task: { kind: "owner" }, opening: true };

  if (ordinal === 1) return { task: { kind: "makes" }, opening: true };

  if (ordinal === 2) return { task: { kind: "arrivals" }, opening: true };
  let offset = ordinal - 3;

  if (offset < makes.length) {
    const make = makes[offset];

    if (!make || menus.length !== offset) throw new Error("Invalid opening make-menu checkpoint");

    return { task: { kind: "menu", make }, opening: true };
  }

  if (menus.length !== makes.length || makes.length === 0)
    throw new Error("Incomplete opening directories in IIS checkpoint");
  offset -= makes.length;

  for (const [makeIndex, models] of menus.entries()) {
    if (offset < models.length) {
      const model = models[offset];

      const make = makes[makeIndex];

      if (!model || !make || !model.path.startsWith(make.path.replace(/\/$/, "") + "/"))
        throw new Error("Invalid model parent in IIS checkpoint");

      return { task: { kind: "model", model }, opening: true };
    }

    offset -= models.length;
  }

  if (offset === 0) return { task: { kind: "owner" }, opening: false };

  if (offset === 1) return { task: { kind: "makes" }, opening: false };
  const make = makes[offset - 2];

  if (make) return { task: { kind: "menu", make }, opening: false };

  if (offset !== makes.length + 2)
    throw new Error("IIS checkpoint is past its closing directories");

  return undefined;
}

interface Storage {
  /** Atomic create in the yard/run namespace. Reservations never expire: an
   * unknown send stays blocked until its original receipt can be reconciled. */
  reserve(ordinal: number): Promise<boolean>;
  sealed(ordinal: number): Promise<boolean>;
  seal(ordinal: number): Promise<void>;
  read(ordinal: number): Promise<UrgiisEvidence | undefined>;
  append(ordinal: number, receipt: UrgiisEvidence): Promise<void>;
}

class UrgiisCheckpointRejected extends Schema.TaggedError<UrgiisCheckpointRejected>()(
  "UrgiisCheckpointRejected",
  {
    yard: Schema.String,
    ordinal: Schema.Natural,
    message: Schema.String,
  },
) {}

export function advanceUrgiisCheckpoint(
  tenant: UrgiisTenant,
  prior: UrgiisCheckpoint,
  read: (ordinal: number) => Promise<SavedUrgiisDocument | undefined>,
  storage: Storage,
) {
  return Effect.tryPromise({
    try: async () => {
      let state = prior;
      let nativeReads = 0;
      let reused = 0;
      let eofReads = 0;

      const dispatch = async (ordinal: number) => {
        if (!hasUrgiisReadBudget(ordinal, state.bytes))
          throw new Error(
            "IIS source budget has insufficient request or byte headroom; preserve the prior publication",
          );

        if (!(await storage.reserve(ordinal)))
          throw new Error(
            `IIS ordinal ${ordinal} is reserved without a confirmed result. Reconcile the original response before resuming this run.`,
          );

        return read(ordinal);
      };

      for (let attempt = 0; attempt < 8; attempt++) {
        const scheduled = nextTask(state);

        if (!scheduled) {
          if (!(await storage.sealed(state.ordinal))) {
            if ((await dispatch(state.ordinal)) !== undefined)
              throw new Error("Unexpected document after closing IIS directories");
            eofReads++;
            await storage.seal(state.ordinal);
          }

          return { state, complete: true, nativeReads, eofReads, reused };
        }

        const { task, opening } = scheduled;
        const url = taskUrl(tenant, task);
        let receipt = await storage.read(state.ordinal);

        if (receipt === undefined) {
          const doc = await dispatch(state.ordinal);

          if (!doc) throw new Error("Missing native document at IIS ordinal " + state.ordinal);
          nativeReads++;
          receipt = parseEvidence(tenant, task, doc);
          await storage.append(state.ordinal, receipt);
        } else {
          reused++;

          if (receipt.url !== url || receipt.kind !== task.kind)
            throw new Error("Saved IIS receipt differs from the expected native route");
        }

        // A stored response must reach the same verdict after a lost write acknowledgement.
        if (task.kind === "model") checkUrgiisModel(task.model, evidenceRecords(receipt).length);

        const makes = opening && task.kind === "makes" ? evidenceControls(receipt) : state.makes;

        const menus =
          opening && task.kind === "menu"
            ? [...state.menus, evidenceControls(receipt)]
            : state.menus;

        state = { ordinal: state.ordinal + 1, bytes: state.bytes + receipt.bytes, makes, menus };
      }

      return { state, complete: false, nativeReads, eofReads, reused };
    },
    catch: (cause) =>
      new UrgiisCheckpointRejected({
        yard: tenant.code,
        ordinal: prior.ordinal,
        message: cause instanceof Error ? cause.message : "Cannot advance IIS checkpoint",
      }),
  });
}
