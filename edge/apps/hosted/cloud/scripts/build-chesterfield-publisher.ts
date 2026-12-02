import { buildPrivatePublisher } from "./build-private-publisher.ts";

const output = process.argv[2];

if (!output) throw Error("Pass a new output directory for the Chesterfield publisher modules.");

await buildPrivatePublisher(
  "ChesterfieldPublisher",
  "chesterfield-publisher",
  "ChesterfieldDaily",
  "junkyard-index-chesterfield",
  output,
);
