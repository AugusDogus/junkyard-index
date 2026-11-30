import type { BillingOverview } from "../subscriptions/billing-overview.ts";
import type { Unsubscribe, UnsubscribeState } from "../subscriptions/unsubscribe.ts";
import * as Cloudflare from "alchemy/Cloudflare";
import type { RpcCallError } from "alchemy/Rpc";
import type { Effect } from "effect";

import type { Contact, YardRequest } from "../forms/input.ts";

export type ViewerService = {
  readonly billingOverview: (cookie: string) => Effect.Effect<BillingOverview | null, RpcCallError>;
  readonly unsubscribe: (
    input: typeof Unsubscribe.Type,
  ) => Effect.Effect<UnsubscribeState, RpcCallError>;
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
