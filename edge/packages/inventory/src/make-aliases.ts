import { VehicleName } from "./vehicle-name.ts";

/** Match a record's canonical make or the make under which it was saved. */
function aliases(make: string, sourceMake?: string | null): string[] {
  return [
    ...new Set([make, ...(sourceMake ? [sourceMake, VehicleName.makeName(sourceMake)] : [])]),
  ];
}

/** An exact make token in the already-filterable searchTokens field. */
function token(make: string): string {
  return `make=${make.trim().replace(/\s+/g, " ").toLocaleLowerCase("en-US")}`;
}

export const MakeAliases = { aliases, token } as const;
