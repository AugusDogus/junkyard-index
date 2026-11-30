import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SearchField } from "./SearchField";

test("the vehicle search box turns off iOS autocorrect, capitalization and spellcheck", () => {
  const html = renderToStaticMarkup(<SearchField />);
  expect(html).toContain('autoCorrect="off"');
  expect(html).toContain('autoCapitalize="none"');
  expect(html).toContain('spellCheck="false"');
});

test("callers can still turn spellcheck back on", () => {
  const html = renderToStaticMarkup(<SearchField spellCheck />);
  expect(html).toContain('spellCheck="true"');
});
