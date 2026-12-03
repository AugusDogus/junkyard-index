import { buildPrivatePublisher } from "./build-private-publisher.ts";

const output = process.argv[2];

if (!output) throw Error("Pass a new output directory for the Tritown publisher modules.");

await buildPrivatePublisher(
  "TritownPublisher",
  "tritown-publisher",
  "TritownDaily",
  "junkyard-index-rewrite",
  output,
);
