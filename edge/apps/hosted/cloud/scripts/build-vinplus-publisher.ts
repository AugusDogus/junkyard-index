import { buildPrivatePublisher } from "./build-private-publisher.ts";

const output = process.argv[2];

if (!output) throw Error("Pass a new output directory for the VinPlus publisher modules.");

await buildPrivatePublisher(
  "VinplusPublisher",
  "vinplus-publisher",
  "VinplusDaily",
  "junkyard-index-vinplus",
  output,
);
