// The largest case matches Stricker's measured full card-body size and row count.
// Smaller cases exercise consecutive tenants in the same isolate.
export const hollanderProfileCases = [
  { code: "strickerauto", rows: 12_456, bytes: 47_899_239 },
  { code: "leblancsauto", rows: 550, bytes: 2_100_000 },
  { code: "blvdautoparts", rows: 100, bytes: 380_000 },
] as const;
