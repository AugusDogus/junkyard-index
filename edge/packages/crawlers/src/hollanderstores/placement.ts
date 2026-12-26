import { Schema } from "effect";

// Both the Workflow and the private parser use the placements measured under workerd.
export const HollanderBasicYard = Schema.Literals([
  "aabcoautoparts",
  "autorecycling",
  "flap",
  "nwaupiautoparts",
  "pascoauto",
  "strickerauto",
  "vatchers",
]);

export type HollanderBasicYard = typeof HollanderBasicYard.Type;

export const isHollanderBasicYard = Schema.is(HollanderBasicYard);
