import { buildPrivatePublisher } from "./build-private-publisher.ts";

const output = process.argv[2];

if (!output) throw Error("Pass a new Ario ordinary publisher output directory.");

await buildPrivatePublisher(
  "ArioOrdinaryPublisher",
  "ario-ordinary-publisher",
  "ArioOrdinaryDaily",
  "junkyard-index-ario-ordinary",
  output,
);
