import * as Cloudflare from "alchemy/Cloudflare";
import type { RpcCallError } from "alchemy/Rpc";
import type { Effect } from "effect";
import type { DocumentRead } from "../dashboard/document.ts";

export type DashboardRenderer = {
  readonly render: (request: Request, read: DocumentRead) => Effect.Effect<Response, RpcCallError>;
};

export class Dashboard extends Cloudflare.Worker<Dashboard, DashboardRenderer>()("Dashboard") {}
