import { afterEach, describe, spyOn } from "bun:test";
import { testPickersCorpus } from "./pickers-connector-test-support";

afterEach(() => {
  spyOn(globalThis, "fetch").mockRestore();
});

describe("Pickers frozen corpus through actual connector and cursor", () => {
  for (const budget of [7, 16]) testPickersCorpus(budget);
});
