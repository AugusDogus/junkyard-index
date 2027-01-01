import { createFileRoute } from "@tanstack/react-router";
import { Option, Schema } from "effect";
import { loadBountyBoard } from "../bounties/client.ts";
import { bountiesHead } from "../bounties/metadata.ts";
import { BountyBoardPage } from "../bounties/page.tsx";

const BountySearch = Schema.Struct({
  action: Schema.optionalKey(Schema.String),
  new: Schema.optionalKey(Schema.String),
  bounty: Schema.optionalKey(Schema.String),
  escrow: Schema.optionalKey(Schema.String),
  q: Schema.optionalKey(Schema.String),
  zip: Schema.optionalKey(Schema.String),
  radius: Schema.optionalKey(Schema.String),
  year: Schema.optionalKey(Schema.String),
  make: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  trim: Schema.optionalKey(Schema.String),
  vin: Schema.optionalKey(Schema.String),
  yard: Schema.optionalKey(Schema.String),
  city: Schema.optionalKey(Schema.String),
  state: Schema.optionalKey(Schema.String),
});

const decodeSearch = Schema.decodeUnknownOption(BountySearch);

export const Route = createFileRoute("/bounties")({
  validateSearch: (raw) => {
    const parsed = decodeSearch(raw);

    return Option.isSome(parsed) ? parsed.value : {};
  },
  loaderDeps: ({ search }) => ({ bounty: search.bounty }),
  loader: async ({ deps }) =>
    loadBountyBoard(
      "?" + new URLSearchParams({ status: "open", ...(deps.bounty && { bounty: deps.bounty }) }),
    ),
  head: ({ match, loaderData }) => {
    const bountyId = match.search.bounty?.trim().toLowerCase();

    const focusedBounty =
      bountyId && loaderData
        ? (loaderData.bounties.find(
            (bounty) => bounty.id.toLowerCase() === bountyId && bounty.status !== "cancelled",
          ) ?? null)
        : null;

    return bountiesHead(Object.keys(match.search).length > 0, focusedBounty);
  },
  component: BountiesRoute,
});

function BountiesRoute() {
  const initialState = Route.useLoaderData();
  const search = Route.useSearch();

  return (
    <BountyBoardPage
      initialState={initialState}
      prefill={{
        openNew: search.new === "1" || search.action === "post",
        openPuller: search.action === "become-puller",
        openOffer: search.action === "offer",
        highlightBountyId: search.bounty ?? "",
        paidAtCheckout: search.escrow === "funded",
        initialQuery: search.q ?? "",
        initialZip: search.zip ?? "",
        initialRadius: search.radius ?? "",
        year: search.year ?? "",
        make: search.make ?? "",
        model: search.model ?? "",
        trim: search.trim ?? "",
        vin: search.vin ?? "",
        yard: search.yard ?? "",
        city: search.city ?? "",
        state: search.state ?? "",
      }}
    />
  );
}
