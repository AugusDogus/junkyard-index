import { verifyModelDocument } from "../model-census/full-read.ts";
import { SourceValidationPolicy } from "../model-census/types.ts";
import { centralSnapshot, type ModelListing } from "./snapshot.ts";

/** Projects an already closed model graph, in its original listing order. */
export const projectCentralRoster = (entries: readonly ModelListing[]) =>
  verifyModelDocument(() => {
    const snapshot = centralSnapshot(entries);
    const { vehicles, accounting } = snapshot;
    const total = vehicles.length + accounting.recordsRejected + accounting.duplicateVehicles;

    if (total !== accounting.recordsProcessed || vehicles.length < 1985)
      throw new Error(
        "Central inventory is below 1985 donors or the accepted, rejected and duplicate counts do not account for every card.",
      );

    if (
      accounting.recordsRejected / total > SourceValidationPolicy.maximumRejectionRatio ||
      accounting.duplicateVehicles / total > SourceValidationPolicy.maximumDuplicateRatio
    )
      throw new Error(
        "Central rejected more than 10% of cards or duplicates exceeded 25%. Inspect the rejected observations before publication.",
      );

    return snapshot;
  });
