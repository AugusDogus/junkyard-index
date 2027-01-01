import * as Cloudflare from "alchemy/Cloudflare";
import type { RpcCallError } from "alchemy/Rpc";
import type { Effect } from "effect";
import type { OgCard } from "../og-image/card.ts";

export type OgImageRenderer = {
  readonly renderCard: (card: OgCard) => Effect.Effect<Uint8Array, RpcCallError>;
};

export class OgImage extends Cloudflare.Worker<OgImage, OgImageRenderer>()("OgImage") {}
