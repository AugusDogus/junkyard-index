import { MapYard } from "@junkyard-index/inventory/landing-page";
import { Schema } from "effect";
import { use } from "react";

const decode = Schema.decodeUnknownPromise(Schema.fromJsonString(Schema.Array(MapYard)));
const provided = new Map<string, readonly MapYard[]>();
const downloads = new Map<string, Promise<readonly MapYard[]>>();

async function download(path: string) {
  // A connection can stall without failing, also halfway through the list.
  const response = await fetch(path, { signal: AbortSignal.timeout(30_000) });

  if (!response.ok) throw new Error("The yard list returned HTTP " + response.status + ".");

  return decode(await response.text());
}

/** Waits for the delay to pass, or for a lost connection to come back. */
const pause = (delay: number) =>
  new Promise<void>((resolve) => {
    const done = () => {
      window.clearTimeout(timer);
      window.removeEventListener("online", done);
      resolve();
    };

    const timer = window.setTimeout(done, delay);
    window.addEventListener("online", done);
  });

/** Never rejects: until the list arrives, the page keeps the server's map. */
export async function downloadYards(path: string, wait = pause): Promise<readonly MapYard[]> {
  for (let delay = 1000; ; delay = Math.min(delay * 2, 60_000)) {
    try {
      return await download(path);
    } catch {
      await wait(delay);
    }
  }
}

/** The build already holds the list, so its render does not download it. */
export function provideYards(path: string, yards: readonly MapYard[]) {
  provided.set(path, yards);
}

export function useYards(path: string): readonly MapYard[] {
  const yards = provided.get(path);

  if (yards) return yards;
  const pending = downloads.get(path) ?? downloadYards(path);
  downloads.set(path, pending);

  return use(pending);
}
