import * as Cloudflare from "alchemy/Cloudflare";
import type { RpcCallError } from "alchemy/Rpc";
import type { Effect } from "effect";
import type { DocumentPreloads, DocumentRead } from "../dashboard/document.ts";
import type { SerializedRequest, SerializedResponse } from "./rpc-http.ts";

export type DashboardRenderer = {
  readonly render: (request: Request, read: DocumentRead) => Effect.Effect<Response, RpcCallError>;
  readonly renderBuffered: (
    request: SerializedRequest,
    preloads: DocumentPreloads,
  ) => Effect.Effect<SerializedResponse, RpcCallError>;
};

export class Dashboard extends Cloudflare.Worker<Dashboard, DashboardRenderer>()("Dashboard") {}
