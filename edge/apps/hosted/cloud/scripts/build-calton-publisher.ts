import { buildPrivatePublisher } from "./build-private-publisher.ts";

const output = process.argv[2];

if (!output) throw Error("Pass a new output directory for the Calton publisher modules.");

await buildPrivatePublisher(
  "CaltonPublisher",
  "calton-publisher",
  "CaltonDaily",
  "junkyard-index-calton",
  output,
);
