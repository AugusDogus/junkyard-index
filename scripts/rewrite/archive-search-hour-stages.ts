import { z } from "zod/v4";
import {
  FIRST_SEARCH_WINDOW,
  type SearchWindowStart,
} from "../../src/lib/search-observation-period";
import {
  SOURCE_STAGE_BYTES,
  sourceStagePaths,
} from "../../src/server/search-hour-blob";
import {
  modes,
  privateStageStore,
  retainFixedBlobs,
  type SourceStageStore,
} from "./fixed-blob-archive";
import { archiveWindowArgument } from "./search-window-argument";

export async function retainSearchHourStages(
  mode: z.infer<typeof modes>,
  directory: string,
  store: SourceStageStore,
  now: number,
  windowStart: SearchWindowStart = FIRST_SEARCH_WINDOW,
) {
  return retainFixedBlobs(mode, directory, store, now, {
    windowStart,
    paths: sourceStagePaths(windowStart),
    count: 288,
    limit: SOURCE_STAGE_BYTES,
  });
}

if (import.meta.main) {
  const [mode, directory, start = FIRST_SEARCH_WINDOW] = z
    .tuple([modes, z.string().min(1), archiveWindowArgument])
    .parse(process.argv.slice(2));
  const token = z.string().min(1).parse(process.env.BLOB_READ_WRITE_TOKEN);
  console.log(
    await retainSearchHourStages(
      mode,
      directory,
      privateStageStore(token),
      Date.now(),
      start,
    ),
  );
}
