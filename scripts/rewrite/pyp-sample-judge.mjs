import { isDeepStrictEqual } from "node:util";

function rowsCompared(expected, actual) {
  let fields = 0;
  let differences = 0;
  for (let i = 0; i < Math.max(expected.length, actual.length); i++) {
    const left = expected[i],
      right = actual[i];
    if (!left || !right) {
      differences++;
      continue;
    }
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      fields++;
      if (
        Object.hasOwn(left, key) !== Object.hasOwn(right, key) ||
        !isDeepStrictEqual(left[key], right[key])
      )
        differences++;
    }
  }
  return { fields, differences };
}

export function comparePypSample(expected, actual) {
  const yards = rowsCompared(expected.yards, actual.yards);
  const vehicles = rowsCompared(expected.vehicles, actual.vehicles);
  // This committed fixture is a reduced first page. A short array here is
  // explicitly not the end of a yard census or an independent transport receipt.
  return {
    fixture: "riverside-reduced",
    locations: expected.yards.length,
    vehicles: expected.vehicles.length,
    yardFieldsCompared: yards.fields,
    vehicleFieldsCompared: vehicles.fields,
    differences: yards.differences + vehicles.differences,
    completeFilterPages: 0,
    completeYardCensuses: 0,
    acceptedDailyRuns: 0,
  };
}
