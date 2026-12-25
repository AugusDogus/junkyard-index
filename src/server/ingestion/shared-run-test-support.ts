/** Makes `first` once, when a test first asks for it, and gives every caller
 * its own deep copy, so tests that start with the same run can share it
 * without seeing each other's changes. */
export function sharedRun<A>(first: () => Promise<A>): () => Promise<A> {
  let run: Promise<A> | undefined;
  return async () => structuredClone(await (run ??= first()));
}
