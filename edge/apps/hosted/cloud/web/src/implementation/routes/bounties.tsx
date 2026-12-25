import { createFileRoute } from "@tanstack/react-router";
import { Option, Schema } from "effect";
import { loadBountyBoard } from "../bounties/client.ts";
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
  head: () => ({
    meta: [
      { title: "Parts-Puller Bounty Board | Junkyard Index" },
      {
        name: "description",
        content:
          "Post a salvage part bounty or earn pull bounties at local self-service yards. Every bounty automatically matches live donor vehicles across 459 yards.",
      },
    ],
  }),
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
