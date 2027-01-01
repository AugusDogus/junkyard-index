import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SaveOutcomeNotice } from "./save-after-sign-in.tsx";

test("SaveOutcomeNotice renders inline arrival-alert upgrade button for Free accounts, primary alerts link for Full, and no trial button for Lite", () => {
  const freeHtml = renderToStaticMarkup(
    <SaveOutcomeNotice
      outcome={{ outcome: "saved", id: "s1", name: "Honda Civic", tier: "free" }}
      retrying={false}
      onRetry={() => undefined}
      onUpgrade={() => undefined}
      onDismiss={() => undefined}
    />,
  );

  expect(freeHtml).toContain("Saved &quot;Honda Civic&quot;");
  expect(freeHtml).toContain('<a href="/saved-searches/s1/edit">Rename</a>');
  expect(freeHtml).toContain(
    '<button type="button" class="guest-btn-primary">Turn on arrival alerts</button>',
  );

  const fullHtml = renderToStaticMarkup(
    <SaveOutcomeNotice
      outcome={{ outcome: "saved", id: "s2", name: "Ford F-150", tier: "full" }}
      retrying={false}
      onRetry={() => undefined}
      onUpgrade={() => undefined}
      onDismiss={() => undefined}
    />,
  );

  expect(fullHtml).toContain(
    '<a href="/saved-searches/s2/edit?focus=alerts" class="guest-btn-primary">Turn on alerts</a>',
  );
  expect(fullHtml).not.toContain("Turn on arrival alerts");

  const liteHtml = renderToStaticMarkup(
    <SaveOutcomeNotice
      outcome={{ outcome: "saved", id: "s3", name: "Toyota Tacoma", tier: "lite" }}
      retrying={false}
      onRetry={() => undefined}
      onUpgrade={() => undefined}
      onDismiss={() => undefined}
    />,
  );

  expect(liteHtml).toContain('<a href="/saved-searches/s3/edit">Rename</a>');
  expect(liteHtml).not.toContain("Turn on arrival alerts");
});
