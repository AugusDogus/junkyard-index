import { Effect } from "effect";
import PickapartvaLive, { PickapartvaPublisher } from "./src/pickapartva-publisher.ts";

export const pickapartvaPublisher = PickapartvaPublisher.pipe(Effect.provide(PickapartvaLive));
