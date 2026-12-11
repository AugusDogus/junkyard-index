import { buildPrivatePublisher } from "./build-private-publisher.ts";

const output = process.argv[2];

if (!output) throw Error("Pass a new output directory for the Pratt publisher modules.");

await buildPrivatePublisher(
  "PrattPublisher",
  "pratt-publisher",
  "PrattDaily",
  "junkyard-index-pratt",
  output,
);
