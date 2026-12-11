import { resolve } from "node:path";
import { Config, Effect, Schema } from "effect";
import { failed, safely } from "./auth-transfer/snapshot.ts";
import { Hash } from "./polar-transfer/model.ts";
import {
  Action,
  connectSource,
  Grant,
  Scope,
  transition,
  type Change,
} from "./polar-admission-control-store.ts";

const parseChange = Effect.fnUntraced(function* (action: typeof Action.Type) {
  if (action === "read") return { action } satisfies Change;
  const previous = yield* Config.NonEmptyString("POLAR_CONTROL_PREVIOUS_GRANT");

  if (previous !== "none" && !Schema.is(Grant)(previous))
    return yield* failed("Supply the previous committed writer grant UUID or none.");

  if (action === "fence" || action === "emergency-fence") {
    if (previous === "none")
      return yield* failed("Fencing an active legacy writer requires its current grant.");

    return { action, previous } satisfies Change;
  }

  const grant = yield* Config.NonEmptyString("POLAR_CONTROL_GRANT");
  const digest = yield* Config.NonEmptyString("POLAR_CONTROL_LEDGER_SHA256");

  if (!Schema.is(Grant)(grant) || grant === previous || !Schema.is(Hash)(digest))
    return yield* failed("Supply a fresh reserved grant and the verified frozen ledger digest.");

  return {
    action,
    previous: previous === "none" ? null : previous,
    grant,
    digest,
    proof: "bootstrap" as const,
  } satisfies Change;
});

const control = Effect.gen(function* () {
  const [target, action, ...extra] = process.argv.slice(2);

  if ((target !== "sqlite" && target !== "turso") || !Schema.is(Action)(action) || extra.length)
    return yield* failed("Pass sqlite or turso and read, fence, emergency-fence or activate.");

  const pins = {
    generation: yield* Config.NonEmptyString("POLAR_INGRESS_GENERATION"),
    read_end: yield* Config.NonEmptyString("POLAR_CONTROL_READ_END"),
    organization_id: yield* Config.NonEmptyString("BILLING_POLAR_ORGANIZATION_ID"),
    environment: yield* Config.NonEmptyString("BILLING_POLAR_ENVIRONMENT"),
  };

  const scope = yield* safely(
    () => Schema.decodeUnknownSync(Scope)(pins),
    "Invalid legacy deployment scope, generation or UTC microsecond horizon.",
  );

  const requested = yield* parseChange(action);

  if (target === "sqlite" && scope.environment !== "sandbox" && action !== "read")
    return yield* failed("Local writer transitions require an isolated sandbox ledger.");

  let change: Change = requested;

  if (
    requested.action === "activate" &&
    (target === "turso" || process.env.PG_ADMISSION_READ_URL)
  ) {
    const runtime = yield* Config.NonEmptyString("BILLING_RUNTIME_CLOUD");

    const proof = yield* Effect.tryPromise({
      try: async () => {
        const child = Bun.spawn(
          [process.execPath, resolve(runtime, "scripts/verify-polar-legacy-grant.ts")],
          {
            stdin: "ignore",
            stdout: "pipe",
            stderr: "ignore",
          },
        );

        const [code, body] = await Promise.all([child.exited, new Response(child.stdout).text()]);

        if (code !== 0) throw failed("Legacy grant reservation differs.");

        return Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.Struct({
              verified: Schema.Literal(true),
              source: Schema.Literals(["bootstrap", "rollback-release"]),
            }),
          ),
        )(body, { onExcessProperty: "error" });
      },
      catch: () =>
        failed(
          "Legacy activation requires the exact committed candidate reservation. Check both writer controls.",
        ),
    });

    change = { ...requested, proof: proof.source };
  }

  const client = yield* Effect.acquireRelease(connectSource(target), (c) =>
    Effect.sync(() => c.close()),
  );

  return yield* Effect.tryPromise({
    try: async () => {
      const tx = await client.transaction(action === "read" ? "read" : "write");

      try {
        const result = await transition(tx, scope, change);
        await tx.commit();

        if (action === "read") return result;
        const readback = await client.transaction("read");

        try {
          const observed = await transition(readback, scope, { action: "read" });
          await readback.commit();

          if (observed.mode !== result.mode || observed.grantId !== result.grantId)
            throw failed("Committed source readback differs.");

          return observed;
        } finally {
          readback.close();
        }
      } finally {
        tx.close();
      }
    },
    catch: () =>
      failed(
        "Cannot confirm the legacy writer transition. Read the pinned source and durable grant before retrying.",
      ),
  });
});

console.log(JSON.stringify(await Effect.runPromise(Effect.scoped(control))));
