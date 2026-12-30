import { Effect } from "effect";

export const CONTAINER_INACTIVITY_TIMEOUT_MS = 45_000;

const CONTAINER_RELEASE_TIMEOUT = "8 seconds" as const;

export type ContainerStopResult =
  | { readonly stopped: true; readonly reason: "destroyed" }
  | { readonly stopped: false; readonly reason: "busy" | "already_stopped" | "error" };

export interface ManagedContainerHandle<R = never> {
  readonly running: Effect.Effect<boolean, never, R>;
  readonly destroy: () => Effect.Effect<void, never, R>;
  /** Ends what the container still pays for elsewhere, such as a hosted
   * browser. Failing or taking too long never holds back the destroy. */
  readonly release?: (authorization: string) => Effect.Effect<unknown, never, R>;
  readonly setInactivityTimeout: (durationMs: number) => Effect.Effect<void, never, R>;
}

/**
 * Concurrency-safe lifecycle controller for a single IngestionContainerRunner
 * Durable Object slot. Tracks in-flight chunks so an overlapping cron tick
 * finishing early never destroys a container while another tick is mid-chunk,
 * while always arming Cloudflare's inactivity timeout as a second safety net.
 */
export function createContainerSlotLifecycle<R = never>(
  container: ManagedContainerHandle<R>,
  inactivityTimeoutMs = CONTAINER_INACTIVITY_TIMEOUT_MS,
) {
  let activeChunks = 0;

  const armInactivityTimeout = container
    .setInactivityTimeout(inactivityTimeoutMs)
    .pipe(Effect.ignore);

  return {
    trackChunk: <A, E, R2>(effect: Effect.Effect<A, E, R2>): Effect.Effect<A, E, R | R2> =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          activeChunks += 1;
        }).pipe(Effect.andThen(armInactivityTimeout)),
        () => effect,
        () =>
          Effect.sync(() => {
            activeChunks = Math.max(0, activeChunks - 1);
          }).pipe(Effect.andThen(armInactivityTimeout)),
      ),

    stop: (authorization = ""): Effect.Effect<ContainerStopResult, never, R> =>
      Effect.gen(function* () {
        if (activeChunks > 0) return { stopped: false, reason: "busy" } as const;

        const running = yield* container.running;

        if (!running) return { stopped: false, reason: "already_stopped" } as const;

        if (container.release) {
          yield* container
            .release(authorization)
            .pipe(Effect.timeout(CONTAINER_RELEASE_TIMEOUT), Effect.ignore);

          // A chunk may have started meanwhile.
          if (activeChunks > 0) return { stopped: false, reason: "busy" } as const;
        }

        yield* container.destroy();

        return { stopped: true, reason: "destroyed" } as const;
      }).pipe(
        Effect.catchCause(() => Effect.succeed({ stopped: false, reason: "error" } as const)),
      ),
  };
}
