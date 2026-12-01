import { join } from "node:path";
import { candidateCaps } from "./candidate-archive.ts";
import { digest } from "./candidate-slot.ts";
import { HOUR_MS, WINDOW_START } from "./hourly-shadow-inputs.ts";
import { readPrivate } from "./observation-files.ts";
import { slotName } from "./observation-transport.ts";
import { CaptureFailed } from "./private-capture.ts";

export async function candidateDue(directory: string, now: number) {
  const complete = Math.min(48, Math.max(0, Math.floor((now - WINDOW_START - 720_000) / HOUR_MS)));
  const pending: number[] = [];

  for (let index = 0; index < complete; index++) {
    const key = slotName(index),
      marker = await readPrivate(join(directory, "candidate-" + key + ".verified"), 64);

    if (!marker) {
      pending.push(index);
      continue;
    }

    const file = await readPrivate(
      join(directory, "candidate-" + key + ".json"),
      candidateCaps.candidate,
    );

    if (!file || marker.toString("utf8") !== digest(file.toString("utf8")))
      throw new CaptureFailed({
        message: "A previously verified local candidate hour has changed.",
      });
  }

  // Newest retains the closest measurement time. Rotate recovery so a missing
  // source or unacknowledged past scan cannot block the rest of the window.
  const latest = pending.pop();
  const cycle = Math.floor((now - WINDOW_START) / 900_000);
  const older = pending.length ? pending[cycle % pending.length] : undefined;

  return [latest, older].filter((i) => i !== undefined);
}
