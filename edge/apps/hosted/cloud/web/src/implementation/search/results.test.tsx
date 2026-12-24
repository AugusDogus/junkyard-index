import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { InlineAlertBanner } from "./results.tsx";

test("InlineAlertBanner links Save this search directly to save even when onUpgrade is present", () => {
  const html = renderToStaticMarkup(
    <InlineAlertBanner
      surface="search_thin"
      vehiclePhrase="a Honda Civic"
      zipCode="78701"
      resultCount={2}
      signedIn={true}
      isFull={false}
      save="/search?q=Honda+Civic&saveSearch=1"
      onUpgrade={() => undefined}
      onAction={() => undefined}
    />,
  );

  expect(html).toContain('<a href="/search?q=Honda+Civic&amp;saveSearch=1">Save this search</a>');
  expect(html).toContain(
    '<button type="button" class="guest-btn-primary">Get arrival alerts</button>',
  );
  expect(html).not.toContain('<button type="button">Save this search</button>');
});
