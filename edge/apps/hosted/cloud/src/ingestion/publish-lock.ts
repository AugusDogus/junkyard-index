import { type Effect, Semaphore } from "effect";

/**
 * Creates a fresh 1-permit publish lock scoped to a single Worker invocation
 * (`runDuePass`).
 *
 * In Cloudflare Workers, every `scheduled` / `fetch` request runs in its own
 * `AsyncLocalStorage` context (captured by Alchemy's `CloudflareTracer`).
 * Sharing an Effect `Semaphore` at Worker isolate scope across overlapping
 * ticks causes a fiber from tick B releasing the permit to resume a waiting
 * fiber from tick A outside tick A's request context, throwing
 * `Cannot call this AsyncLocalStorage bound function outside of the request in which it was created.`
 * and permanently orphaning the waiting fiber.
 *
 * Allocating the `Semaphore` per pass serializes concurrent lanes within one
 * invocation safely inside a single request context, while cross-tick and
 * cross-isolate publish serialization is enforced by PostgreSQL
 * (`pg_advisory_xact_lock` and `LOCK TABLE ... IN SHARE ROW EXCLUSIVE MODE`
 * with a bounded `lock_timeout` inside `publishSourceCensus`).
 */
export function createPassPublishLock() {
  const publishSemaphore = Semaphore.makeUnsafe(1);

  return <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    publishSemaphore.withPermit(effect);
}
