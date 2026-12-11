import * as Cloudflare from "alchemy/Cloudflare";

import type { RpcCallError } from "alchemy/Rpc";
import type { Effect } from "effect";

export type InventoryReader = {
  readonly readInventory: (request: Request) => Effect.Effect<Response, RpcCallError>;
};

export class Api extends Cloudflare.Worker<Api, InventoryReader>()("Api") {}
