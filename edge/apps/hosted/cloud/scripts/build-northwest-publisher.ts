import { buildPrivatePublisher } from "./build-private-publisher.ts";

const output = process.argv[2];

if (!output) throw Error("Pass a new output directory for the Northwest publisher modules.");

await buildPrivatePublisher(
  "NorthwestPublisher",
  "northwest-publisher",
  "NorthwestDaily",
  "junkyard-index-northwest",
  output,
);
