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

  expect(html).toContain("Only 2 matches right now. Notify me when another arrives near 78701");
  expect(html).toContain('<a href="/search?q=Honda+Civic&amp;saveSearch=1">Save this search</a>');
  expect(html).toContain(
    '<button type="button" class="guest-btn-primary">Get arrival alerts</button>',
  );
});

test("InlineAlertBanner omits nearby when there is no ZIP or distance location", () => {
  const zeroHtml = renderToStaticMarkup(
    <InlineAlertBanner
      surface="search_zero"
      vehiclePhrase="a 1998 McLaren F1"
      zipCode={null}
      hasLocation={false}
      resultCount={0}
      signedIn={false}
      isFull={false}
      save="/search?q=1998+McLaren+F1&saveSearch=1"
      onAction={() => undefined}
    />,
  );

  expect(zeroHtml).toContain("Notify me when a 1998 McLaren F1 arrives</h3>");
  expect(zeroHtml).not.toContain("nearby");

  const thinNoLocationHtml = renderToStaticMarkup(
    <InlineAlertBanner
      surface="search_thin"
      vehiclePhrase="a 2005 Subaru Baja"
      zipCode={null}
      hasLocation={false}
      resultCount={3}
      signedIn={false}
      isFull={false}
      save="/search?q=2005+Subaru+Baja&saveSearch=1"
      onAction={() => undefined}
    />,
  );

  expect(thinNoLocationHtml).toContain(
    "Only 3 matches right now. Notify me when another arrives</h3>",
  );
  expect(thinNoLocationHtml).not.toContain("nearby");

  const thinWithAreaHtml = renderToStaticMarkup(
    <InlineAlertBanner
      surface="search_thin"
      vehiclePhrase="a 2005 Subaru Baja"
      zipCode={null}
      hasLocation={true}
      resultCount={3}
      signedIn={false}
      isFull={false}
      save="/search?q=2005+Subaru+Baja&saveSearch=1"
      onAction={() => undefined}
    />,
  );

  expect(thinWithAreaHtml).toContain(
    "Only 3 matches right now. Notify me when another arrives nearby</h3>",
  );
});
