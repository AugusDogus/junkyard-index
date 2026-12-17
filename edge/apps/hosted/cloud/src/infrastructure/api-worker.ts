import * as Cloudflare from "alchemy/Cloudflare";

import type { RpcCallError } from "alchemy/Rpc";
import type { Effect } from "effect";
import type { SerializedRequest, SerializedResponse } from "./rpc-http.ts";

export type InventoryReader = {
  readonly readInventory: (request: Request) => Effect.Effect<Response, RpcCallError>;
  readonly readInventoryBuffered: (
    request: SerializedRequest,
  ) => Effect.Effect<SerializedResponse, RpcCallError>;
};

export class Api extends Cloudflare.Worker<Api, InventoryReader>()("Api") {}
