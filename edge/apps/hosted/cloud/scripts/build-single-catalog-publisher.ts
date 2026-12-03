import { buildPrivatePublisher } from "./build-private-publisher.ts";

const output = process.argv[2];

if (!output) throw Error("Pass a new output directory for the single-catalog publisher modules.");

await buildPrivatePublisher(
  "SingleCatalogPublisher",
  "single-catalog-publisher",
  ["SingleCatalogDaily", "PartsGaloreDaily"],
  "junkyard-index-single-catalog",
  output,
);
