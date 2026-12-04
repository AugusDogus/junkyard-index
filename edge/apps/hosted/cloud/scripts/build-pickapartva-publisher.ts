import { buildPrivatePublisher } from "./build-private-publisher.ts";

const output = process.argv[2];

if (!output) throw Error("Pass a new output directory for the Pickapartva publisher modules.");

await buildPrivatePublisher(
  "PickapartvaPublisher",
  "pickapartva-publisher",
  "PickapartvaDaily",
  "junkyard-index-rewrite",
  output,
);
