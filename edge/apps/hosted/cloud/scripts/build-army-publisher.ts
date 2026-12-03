import { buildPrivatePublisher } from "./build-private-publisher.ts";

const output = process.argv[2];

if (!output) throw Error("Pass a new output directory for the army publisher modules.");

await buildPrivatePublisher(
  "ArmyPublisher",
  "army-publisher",
  "ArmyDaily",
  "junkyard-index-army",
  output,
);
