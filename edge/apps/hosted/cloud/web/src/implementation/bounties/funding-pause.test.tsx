import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { FundEscrowPanel } from "./page.tsx";

const panel = (state: { readonly paused?: boolean } = {}) =>
  renderToStaticMarkup(
    <FundEscrowPanel
      amountCents={23_500}
      pullerName="Sam"
      busy={false}
      onCancel={() => undefined}
      onFund={() => undefined}
      {...state}
    />,
  );

test("a funding pause hides the pay button, says why and still lets the buyer cancel", () => {
  const paused = panel({ paused: true });

  expect(paused).toContain("Bounty payments are paused for now, and nothing was charged.");
  expect(paused).not.toContain("Fund Escrow");
  expect(paused).toContain("Cancel</button>");
});

test("the buyer can pay or cancel by default", () => {
  const open = panel();

  expect(open).toContain("Fund Escrow ($235");
  expect(open).toContain("Cancel</button>");
  expect(open).not.toContain("paused");
});
