import { AsyncLocalStorage } from "node:async_hooks";

export type PypNativeResponse = {
  attemptId: string;
  receivedAt: number;
  body: Uint8Array;
} & ({ kind: "directory" } | { kind: "page"; yard: string; page: number });

type Capture = (response: PypNativeResponse) => Promise<void>;

const scope = new AsyncLocalStorage<{ capture: Capture; complete: boolean }>();

export async function observePypNativeChunk<T>(
  capture: Capture,
  work: () => Promise<T>,
): Promise<{ value: T; complete: boolean }> {
  const observer = { capture, complete: true };
  const value = await scope.run(observer, work);
  return { value, complete: observer.complete };
}

export async function recordPypNativeResponse(
  response: () => PypNativeResponse,
) {
  const observer = scope.getStore();
  if (!observer?.complete) return;
  try {
    await observer.capture(response());
  } catch {
    // The ordinary checkpoint still runs. Its caller must withhold the
    // evidence chain if any native body could not be extracted or retained.
    observer.complete = false;
  }
}
