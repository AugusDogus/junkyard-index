import { Effect } from "effect";
import TritownLive, { TritownPublisher } from "./src/tritown-publisher.ts";

export const tritownPublisher = TritownPublisher.pipe(Effect.provide(TritownLive));
