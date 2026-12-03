import { buildPrivatePublisher } from "./build-private-publisher.ts";

const output = process.argv[2];

if (!output) throw Error("Pass a new output directory for the model-census publisher modules.");

await buildPrivatePublisher(
  "ModelCensusPublisher",
  "model-census-publisher",
  "ModelCensusDaily",
  "junkyard-index-model-census",
  output,
);
