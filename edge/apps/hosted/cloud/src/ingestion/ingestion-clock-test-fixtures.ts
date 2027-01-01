import { afterEach, beforeEach, setSystemTime } from "bun:test";

// Keep the fixture day and the driver's UTC day together, even across midnight.
// Deadlines and successive PGlite commits still need elapsed time.
export function useIngestionTestClock() {
  const noon = Date.parse("2027-01-01T12:00:00Z");
  const originalNow = Date.now;

  beforeEach(() => {
    setSystemTime(noon);
    const start = performance.now();
    // Date.now() advances with elapsed milliseconds while new Date() stays pinned at noon UTC.
    Date.now = () => noon + Math.floor(performance.now() - start);
  });

  afterEach(() => {
    Date.now = originalNow;
    setSystemTime();
  });

  return noon;
}
