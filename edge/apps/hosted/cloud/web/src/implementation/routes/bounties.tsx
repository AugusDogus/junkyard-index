import { createFileRoute } from "@tanstack/react-router";
import { Option, Schema } from "effect";
import { loadBountyBoard } from "../bounties/client.ts";
import { BountyBoardPage } from "../bounties/page.tsx";

const BountySearch = Schema.Struct({
  new: Schema.optionalKey(Schema.String),
  year: Schema.optionalKey(Schema.String),
  make: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  trim: Schema.optionalKey(Schema.String),
  vin: Schema.optionalKey(Schema.String),
  yard: Schema.optionalKey(Schema.String),
});

const decodeSearch = Schema.decodeUnknownOption(BountySearch);

export const Route = createFileRoute("/bounties")({
  validateSearch: (raw) => {
    const parsed = decodeSearch(raw);

    return Option.isSome(parsed) ? parsed.value : {};
  },
  loader: async () => loadBountyBoard("?status=open"),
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
        openNew: search.new === "1",
        year: search.year ?? "",
        make: search.make ?? "",
        model: search.model ?? "",
        trim: search.trim ?? "",
        vin: search.vin ?? "",
        yard: search.yard ?? "",
      }}
    />
  );
}
