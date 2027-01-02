import type {
  AccountMapPreference,
  SearchLocationPreference,
} from "@junkyard-index/inventory/map-location";
import type {
  NearbySavedSearchBounty,
  SavedSearchCommand,
  SaveSearchOnce,
} from "@junkyard-index/search/saved-search";
import type { SavedListResult, SavedWriteResult } from "../account/saved-searches/service.ts";
import type { AdminAction } from "../account/admin-contract.ts";
import type { AdminMutateResult, AdminReadResult } from "../account/admin-service.ts";
import type { PersonalInviteProfile } from "../account/personal-invite.ts";
import type { AccountSettingsAction } from "../account/settings-contract.ts";
import type {
  AccountSettingsActionResult,
  AccountSettingsReadResult,
} from "../account/settings-service.ts";
import type { BillingOverview } from "../subscriptions/billing-overview.ts";
import type { Unsubscribe, UnsubscribeState } from "../subscriptions/unsubscribe.ts";
import * as Cloudflare from "alchemy/Cloudflare";
import type { RpcCallError } from "alchemy/Rpc";
import type { Effect } from "effect";

import type { BountyCommand } from "@junkyard-index/hosted-cloud-web/bounties";
import type {
  BountyConnectOnboardingResult,
  BountyConnectStatusResult,
  BountyMutateResult,
  BountyPayoutReleaseResult,
  BountyReadResult,
  BountyUrlResult,
  PublicBountyOgReadResult,
} from "../bounties/service.ts";
import type { BountyHandoffResult } from "../bounties/handoff.ts";
import type { BountyListFilter } from "../bounties/store.ts";
import type { Contact, YardRequest } from "../forms/input.ts";
import type { PartPullRequest, ProWaitlist, PullerApplication } from "../forms/demand-input.ts";
import type { SerializedRequest, SerializedResponse } from "./rpc-http.ts";

export type ViewerService = {
  readonly readSavedSearches: (cookie: string) => Effect.Effect<SavedListResult, RpcCallError>;
  readonly readNearbyBounties: (
    cookie: string,
  ) => Effect.Effect<readonly NearbySavedSearchBounty[], RpcCallError>;
  readonly writeSavedSearch: (
    cookie: string,
    command: SavedSearchCommand | SaveSearchOnce,
  ) => Effect.Effect<SavedWriteResult, RpcCallError>;
  readonly billingOverview: (cookie: string) => Effect.Effect<BillingOverview | null, RpcCallError>;
  readonly fullTrialEligible: (cookie: string) => Effect.Effect<boolean | null, RpcCallError>;
  readonly unsubscribe: (
    input: typeof Unsubscribe.Type,
  ) => Effect.Effect<UnsubscribeState, RpcCallError>;
  readonly mapPreference: (
    cookie: string,
  ) => Effect.Effect<typeof AccountMapPreference.Type, RpcCallError>;
  readonly searchLocationPreference: (
    cookie: string,
  ) => Effect.Effect<typeof SearchLocationPreference.Type | null, RpcCallError>;
  readonly formEmail: (cookie: string) => Effect.Effect<string | null, RpcCallError>;
  readonly receiveContact: (input: typeof Contact.Type) => Effect.Effect<void, RpcCallError>;
  readonly receiveYard: (
    input: typeof YardRequest.Type,
    cookie: string,
    ip: string,
  ) => Effect.Effect<string | null, RpcCallError>;
  readonly receiveProWaitlist: (
    input: typeof ProWaitlist.Type,
    cookie: string,
    ip: string,
  ) => Effect.Effect<string | null, RpcCallError>;
  readonly receivePartPullRequest: (
    input: typeof PartPullRequest.Type,
    cookie: string,
    ip: string,
  ) => Effect.Effect<string | null, RpcCallError>;
  readonly receivePullerApplication: (
    input: typeof PullerApplication.Type,
    cookie: string,
    ip: string,
  ) => Effect.Effect<string | null, RpcCallError>;
  readonly viewer: (cookie: string) => Effect.Effect<"guest" | "account", RpcCallError>;
  readonly handleAuth: (request: Request) => Effect.Effect<Response, RpcCallError>;
  readonly handleAuthBuffered: (
    request: SerializedRequest,
  ) => Effect.Effect<SerializedResponse, RpcCallError>;
  readonly stripeWebhook: (
    body: ArrayBuffer,
    signature: string,
  ) => Effect.Effect<number, RpcCallError>;
  readonly checkoutReturn: (
    cookie: string,
  ) => Effect.Effect<boolean | "prepaid-refused" | null, RpcCallError>;
  readonly createCheckout: (
    cookie: string,
    tier: "lite" | "full",
    interval: "monthly" | "annual",
    provider: "stripe" | "polar",
  ) => Effect.Effect<
    { readonly status: 200; readonly url: string } | { readonly status: 401 | 503 },
    RpcCallError
  >;
  readonly createPortal: (
    cookie: string,
  ) => Effect.Effect<
    { readonly status: 200; readonly url: string } | { readonly status: 401 | 503 },
    RpcCallError
  >;
  readonly readSettings: (cookie: string) => Effect.Effect<AccountSettingsReadResult, RpcCallError>;
  readonly mutateSettings: (
    cookie: string,
    action: AccountSettingsAction,
  ) => Effect.Effect<AccountSettingsActionResult, RpcCallError>;
  readonly readAdmin: (cookie: string) => Effect.Effect<AdminReadResult, RpcCallError>;
  readonly mutateAdmin: (
    cookie: string,
    action: AdminAction,
  ) => Effect.Effect<AdminMutateResult, RpcCallError>;
  readonly readPersonalInvite: (
    token: string,
  ) => Effect.Effect<PersonalInviteProfile, RpcCallError>;
  readonly readBountyBoard: (
    cookie: string,
    filter: BountyListFilter,
  ) => Effect.Effect<BountyReadResult, RpcCallError>;
  readonly readPublicBountyOg: (
    bountyId: string,
  ) => Effect.Effect<PublicBountyOgReadResult, RpcCallError>;
  readonly writeBountyBoard: (
    cookie: string,
    command: BountyCommand,
  ) => Effect.Effect<BountyMutateResult, RpcCallError>;
  readonly canUploadBountyProof: (
    cookie: string,
    bountyId: string,
  ) => Effect.Effect<boolean, RpcCallError>;
  readonly resolveOperator: (cookie: string) => Effect.Effect<
    {
      readonly userId: string;
      readonly email: string;
      readonly name: string;
      readonly isAdmin: boolean;
    } | null,
    RpcCallError
  >;
  readonly startPullerConnectOnboarding: (
    cookie: string,
    origin: string,
  ) => Effect.Effect<BountyConnectOnboardingResult, RpcCallError>;
  readonly syncPullerConnectStatus: (
    cookie: string,
  ) => Effect.Effect<BountyConnectStatusResult, RpcCallError>;
  readonly readBountyHandoff: (
    cookie: string,
    bountyId: string,
  ) => Effect.Effect<BountyHandoffResult, RpcCallError>;
  readonly startBountyEscrowCheckout: (
    cookie: string,
    bountyId: string,
    origin: string,
  ) => Effect.Effect<BountyUrlResult, RpcCallError>;
  readonly releaseBountyPayout: (
    cookie: string,
    bountyId: string,
  ) => Effect.Effect<BountyPayoutReleaseResult, RpcCallError>;
  readonly bountyStripeWebhook: (
    body: ArrayBuffer,
    signature: string,
  ) => Effect.Effect<number, RpcCallError>;
};

export class Account extends Cloudflare.Worker<Account, ViewerService>()("Account") {}
