import { Effect, Schema } from "effect";
import { Digest } from "./bristol-projection-contract.ts";
import { CaptureFailed } from "./private-capture.ts";

const id = Schema.String.check(Schema.isPattern(/^dpl_[A-Za-z0-9]{20,64}$/u));

const promotion = Schema.Struct({
  deploymentId: id,
  commit: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u)),
  promotedAt: Schema.Natural,
  // Digest of the independently verified Vercel control-plane promotion receipt.
  promotionReceiptSha256: Digest,
});

const Coverage = Schema.Struct({
  day: Schema.Literal("2026-12-02"),
  project: Schema.Literal("junkyard-index"),
  through: Schema.Natural,
  // The last production alias assignment before midnight and every subsequent promotion.
  active: Schema.Array(promotion).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
});

// Provisioned at the source after enumerating this project's complete production
// history and verifying that every commit contains the native recorder release.
export const nativeBristolDeployments = (
  wire: string,
  start: number,
  end: number,
  capturedAt: number,
) =>
  Effect.gen(function* () {
    const evidence = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Coverage))(wire, {
      onExcessProperty: "error",
    });

    const first = evidence.active[0];

    if (
      !first ||
      first.promotedAt > start ||
      evidence.through < end ||
      evidence.through > capturedAt
    )
      return yield* new CaptureFailed({
        message:
          "The Bristol recorder was not proven active for the full UTC day and its delivery horizon.",
      });
    const pins = new Set<string>();
    let previous = -1;

    for (const [index, entry] of evidence.active.entries()) {
      if (
        entry.promotedAt <= previous ||
        entry.promotedAt > evidence.through ||
        (index > 0 && entry.promotedAt <= start) ||
        pins.has(entry.deploymentId)
      )
        return yield* new CaptureFailed({
          message:
            "The Bristol promotion evidence repeats a deployment or includes an out-of-order alias assignment.",
        });
      pins.add(entry.deploymentId);
      previous = entry.promotedAt;
    }

    return pins;
  });
