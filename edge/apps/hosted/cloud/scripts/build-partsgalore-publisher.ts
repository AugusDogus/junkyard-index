import { buildPrivatePublisher } from "./build-private-publisher.ts";

const output = process.argv[2];

if (!output) throw Error("Pass a new output directory for the partsgalore publisher modules.");

await buildPrivatePublisher(
  "PartsGalorePublisher",
  "partsgalore-publisher",
  "PartsGaloreDaily",
  "junkyard-index-partsgalore",
  output,
);
