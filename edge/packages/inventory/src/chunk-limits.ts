/**
 * Maximum wall-clock duration the DailyIngestion Worker waits on a single
 * synchronous `/crawl/chunk` (container or HTTP worker) or `/engine/fetch`
 * request before aborting it with HTTP 503.
 */
export const CONTAINER_CHUNK_TIMEOUT_MS = 4 * 60 * 1000;

/**
 * Safety headroom reserved below `CONTAINER_CHUNK_TIMEOUT_MS` for in-flight
 * request/browser teardown, cursor serialization and gzip packing, JSON
 * response delivery, container startup jitter, and Worker R2 checkpoint writes.
 */
export const CONTAINER_CHUNK_CHECKPOINT_RESERVE_MS = 60 * 1000;

/**
 * Safe wall-clock budget for every synchronous `/crawl/chunk` crawler (legacy
 * connectors and unified engine). Strictly below `CONTAINER_CHUNK_TIMEOUT_MS`
 * by `CONTAINER_CHUNK_CHECKPOINT_RESERVE_MS` so chunks checkpoint cleanly
 * instead of being severed mid-flight by the Worker's 240 s timeout.
 */
export const CONTAINER_CHUNK_WALL_LIMIT_MS =
  CONTAINER_CHUNK_TIMEOUT_MS - CONTAINER_CHUNK_CHECKPOINT_RESERVE_MS;
