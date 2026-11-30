import * as Cloudflare from "alchemy/Cloudflare";
import type { RpcCallError } from "alchemy/Rpc";
import type { Effect } from "effect";

import type { Contact, YardRequest } from "../forms/input.ts";

export type ViewerService = {
  readonly formEmail: (cookie: string) => Effect.Effect<string | null, RpcCallError>;
  readonly receiveContact: (input: typeof Contact.Type) => Effect.Effect<void, RpcCallError>;
  readonly receiveYard: (
    input: typeof YardRequest.Type,
    cookie: string,
    ip: string,
  ) => Effect.Effect<string | null, RpcCallError>;
  readonly viewer: (cookie: string) => Effect.Effect<"guest" | "account", RpcCallError>;
};

export class Account extends Cloudflare.Worker<Account, ViewerService>()("Account") {}
