import { expect, test } from "bun:test";
import { isRestOfOpeningClick } from "./auth-dialog.tsx";

test("only the second half of the double click that opened the pop-up is ignored", () => {
  expect(isRestOfOpeningClick({ detail: 2, timeStamp: 1_250 }, 1_000)).toBe(true);
  // A first click always counts, however fast.
  expect(isRestOfOpeningClick({ detail: 1, timeStamp: 1_100 }, 1_000)).toBe(false);
  // Later double clicks, such as on a word in a field, are the person's own.
  expect(isRestOfOpeningClick({ detail: 2, timeStamp: 3_000 }, 1_000)).toBe(false);
  // Pressing Enter or Space on a button has no click count.
  expect(isRestOfOpeningClick({ detail: 0, timeStamp: 1_050 }, 1_000)).toBe(false);
});
