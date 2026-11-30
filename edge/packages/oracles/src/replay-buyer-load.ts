import { createHash } from "node:crypto";
import { join } from "node:path";
import { Effect, Result, Schema } from "effect";
import { compileLoadWindow, LoadWindow } from "./load-window.ts";
import { TrafficArchive } from "./load-traffic.ts";
import { loopbackOrigin, receiveLocal } from "./load-receiver.ts";
import { scheduleLoad } from "./load-scheduler.ts";
import { CaptureFailed, publishCapture } from "./private-capture.ts";

const Timing = Schema.Struct({
  timestamp: Schema.String,
  pathname: Schema.String,
  status: Schema.String,
  processingTimeMs: Schema.String,
});

const Level = Schema.Literals([1, 10, 50]);

const Budget = Schema.Struct({
  scale: Level,
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 })),
});

const Receipt = Schema.Struct({
  identity: Schema.String,
  scale: Level,
  passed: Schema.Boolean,
  receiverVersion: Schema.String,
});

const failure = (message: string) => new CaptureFailed({ message });

const read = (path: string) =>
  Effect.tryPromise({
    try: () => Bun.file(path).text(),
    catch: () => failure("Could not read the private capture or saved load receipt."),
  });

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

const percentile = (numbers: readonly number[]) =>
  numbers.toSorted((a, b) => a - b)[Math.ceil(numbers.length * 0.95) - 1];

await Effect.runPromise(
  Effect.gen(function* () {
    const [corpus, trace, directory, target, rawScale, rawLimit] = process.argv.slice(2);
    const origin = target && loopbackOrigin(target);

    if (!corpus || !trace || !directory || !origin)
      return yield* failure(
        "Pass the private archive, paired load window, existing private receipt directory, loopback origin, scale and in-flight cap.",
      );

    const { scale, limit } = yield* Schema.decodeUnknownEffect(Budget)({
      scale: Number(rawScale),
      limit: Number(rawLimit),
    });

    const input = yield* read(corpus);
    const raw = yield* read(trace);
    const archive = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(TrafficArchive))(input);
    const window = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(LoadWindow))(raw);
    const calls = yield* compileLoadWindow(archive, window);

    const timing = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Timing)))(
      input,
    );

    const searches = timing.filter(
      (r) =>
        r.status === "200" &&
        ["/1/indexes/*/queries", "/1/indexes/vehicles/query"].includes(r.pathname),
    );

    const day = searches
      .map((r) => r.timestamp.slice(0, 10))
      .sort()
      .at(-1);

    const durations = searches
      .filter((r) => r.timestamp.startsWith(day ?? ""))
      .map((r) => (/^\d+$/u.test(r.processingTimeMs) ? Number(r.processingTimeMs) : NaN));

    const reference = percentile(durations);

    if (reference === undefined || durations.some((n) => !Number.isSafeInteger(n)))
      return yield* failure(
        "The archive lacks a complete processing-time reference for its latest UTC search day.",
      );

    if (calls.length > 25_000)
      return yield* failure(
        "More than 25,000 calls exceed the local driver's bounded input. Record the window as untested.",
      );

    const identity = sha(
      JSON.stringify({ corpus: sha(input), trace: sha(raw), origin, limit, reference }),
    );

    const file = (s: number) => join(directory, "level-" + s + ".json");

    const receipt = (path: string) =>
      read(path).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Receipt))));

    const marker = join(directory, "level-" + scale + "-started.json");
    const existing = yield* Effect.promise(() => Bun.file(file(scale)).exists());

    if (existing) {
      const saved = yield* receipt(file(scale));

      if (saved.identity !== identity || saved.scale !== scale || !saved.passed)
        return yield* failure(
          "This level holds a different or failed receipt. Inspect it before replaying.",
        );

      return yield* Effect.logInfo("Local load level already recorded", { scale });
    }

    const prior = scale === 1 ? null : yield* receipt(file(scale === 10 ? 1 : 10));

    if (
      prior &&
      (!prior.passed || prior.identity !== identity || prior.scale !== (scale === 10 ? 1 : 10))
    )
      return yield* failure(
        "The preceding load level must pass with identical traffic, receiver and limits.",
      );

    if (yield* Effect.promise(() => Bun.file(marker).exists()))
      return yield* failure(
        "This level started without a final receipt. Check outstanding work, preserve this run, and use a fresh directory after the receiver drains.",
      );
    yield* publishCapture(
      marker,
      JSON.stringify({ identity, scale, at: Date.now(), planned: calls.length }),
    );
    let sent = 0;
    let completed = 0;

    const run = yield* Effect.result(
      scheduleLoad(calls, window.from, window.to, scale, limit, (call) =>
        Effect.gen(function* () {
          sent++;
          const value = yield* receiveLocal(origin, call);
          completed++;

          return value;
        }),
      ),
    );

    if (Result.isFailure(run)) {
      yield* publishCapture(
        file(scale),
        JSON.stringify({
          identity,
          scale,
          passed: false,
          receiverVersion: "unknown",
          sent,
          completed,
          reason: run.failure.message,
        }),
      );

      return yield* run.failure;
    }

    const values = run.success.results.map((r) => r.receipt);
    const versions = new Set(values.map((v) => v.version));
    const receiverVersion = values[0]?.version ?? "unknown";
    const p95Ms = percentile(values.map((v) => v.receiverMs));
    const maxLagMs = Math.max(...run.success.results.map((r) => r.offsetMs));

    const passed =
      versions.size === 1 &&
      (!prior || prior.receiverVersion === receiverVersion) &&
      p95Ms !== undefined &&
      p95Ms <= reference &&
      maxLagMs <= 10;

    yield* publishCapture(
      file(scale),
      JSON.stringify({
        identity,
        scale,
        passed,
        receiverVersion,
        scope: "loopback",
        sent,
        completed,
        day,
        reference,
        p95Ms,
        maxLagMs,
        ...run.success,
      }),
    );

    if (!passed)
      return yield* failure(
        "Local receiver p95, version consistency or 10 ms dispatch precision failed. Stop before the next level.",
      );
    yield* Effect.logInfo("Local load level recorded", {
      scale,
      sent,
      completed,
      p95Ms,
      reference,
      maxLagMs,
    });
  }),
);
