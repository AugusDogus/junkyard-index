import * as Cloudflare from "alchemy/Cloudflare";
import type { RpcCallError } from "alchemy/Rpc";
import type { Effect } from "effect";

export type ViewerService = {
  readonly viewer: (cookie: string) => Effect.Effect<"guest" | "account", RpcCallError>;
};

export class Account extends Cloudflare.Worker<Account, ViewerService>()("Account") {}
