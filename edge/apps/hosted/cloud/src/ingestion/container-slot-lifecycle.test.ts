import { describe, expect, it } from "bun:test";
import { Deferred, Effect, Fiber } from "effect";
import {
  CONTAINER_INACTIVITY_TIMEOUT_MS,
  createContainerSlotLifecycle,
} from "./container-slot-lifecycle.ts";

describe("createContainerSlotLifecycle", () => {
  it("refuses to destroy while a concurrent chunk is in flight, then destroys once idle", async () => {
    let running = true;
    let destroyCalls = 0;
    const timeouts: number[] = [];

    const lifecycle = createContainerSlotLifecycle({
      running: Effect.sync(() => running),
      destroy: () =>
        Effect.sync(() => {
          destroyCalls += 1;
          running = false;
        }),
      setInactivityTimeout: (ms) =>
        Effect.sync(() => {
          timeouts.push(ms);
        }),
    });

    const gate = await Effect.runPromise(Deferred.make<void>());

    const fiber = Effect.runFork(
      lifecycle.trackChunk(Deferred.await(gate).pipe(Effect.as("chunk-ok"))),
    );

    // Yield once so acquire runs and activeChunks increments.
    await new Promise((resolve) => setTimeout(resolve, 10));

    const busyStop = await Effect.runPromise(lifecycle.stop());
    expect(busyStop).toEqual({ stopped: false, reason: "busy" });
    expect(destroyCalls).toBe(0);
    expect(timeouts).toEqual([CONTAINER_INACTIVITY_TIMEOUT_MS]);

    await Effect.runPromise(Deferred.succeed(gate, undefined));
    expect(await Effect.runPromise(Fiber.join(fiber))).toBe("chunk-ok");
    expect(timeouts).toEqual([CONTAINER_INACTIVITY_TIMEOUT_MS, CONTAINER_INACTIVITY_TIMEOUT_MS]);

    const destroyed = await Effect.runPromise(lifecycle.stop());
    expect(destroyed).toEqual({ stopped: true, reason: "destroyed" });
    expect(destroyCalls).toBe(1);

    const alreadyStopped = await Effect.runPromise(lifecycle.stop());
    expect(alreadyStopped).toEqual({ stopped: false, reason: "already_stopped" });
    expect(destroyCalls).toBe(1);
  });

  it("releases the container's browser before destroying it, however the release ends", async () => {
    for (const release of [Effect.void, Effect.never]) {
      const events: string[] = [];

      const lifecycle = createContainerSlotLifecycle({
        running: Effect.succeed(true),
        release: (authorization) =>
          Effect.sync(() => events.push(`release ${authorization}`)).pipe(Effect.andThen(release)),
        destroy: () => Effect.sync(() => void events.push("destroy")),
        setInactivityTimeout: () => Effect.void,
      });

      expect(await Effect.runPromise(lifecycle.stop("Bearer x"))).toEqual({
        stopped: true,
        reason: "destroyed",
      });
      expect(events).toEqual(["release Bearer x", "destroy"]);
    }
  }, 12_000);

  it("releases active chunk count and re-arms inactivity timeout even when a chunk fails", async () => {
    let running = true;
    let destroyCalls = 0;
    const timeouts: number[] = [];

    const lifecycle = createContainerSlotLifecycle({
      running: Effect.sync(() => running),
      destroy: () =>
        Effect.sync(() => {
          destroyCalls += 1;
          running = false;
        }),
      setInactivityTimeout: (ms) =>
        Effect.sync(() => {
          timeouts.push(ms);
        }),
    });

    const exit = await Effect.runPromiseExit(lifecycle.trackChunk(Effect.fail("boom")));
    expect(exit._tag).toBe("Failure");
    expect(timeouts).toEqual([CONTAINER_INACTIVITY_TIMEOUT_MS, CONTAINER_INACTIVITY_TIMEOUT_MS]);

    const stopped = await Effect.runPromise(lifecycle.stop());
    expect(stopped).toEqual({ stopped: true, reason: "destroyed" });
    expect(destroyCalls).toBe(1);
  });
});
