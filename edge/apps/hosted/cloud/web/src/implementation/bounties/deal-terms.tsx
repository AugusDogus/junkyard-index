import type { DeliveryMethod } from "@junkyard-index/hosted-cloud-web/bounties";
import type { ReactNode } from "react";

// Each line is a promise about money, so it must match the server: `canCancelBounty` ends the buyer's
// refund at the proof photo, and only `confirm_delivery` releases a payout.

function Steps({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <ol className="deal-terms" aria-label={label}>
      {children}
    </ol>
  );
}

/** What a buyer gets by paying here. */
export function BuyerTerms({
  puller,
  children,
}: {
  /** Null while the buyer is still choosing. */
  readonly puller: string | null;
  /** What else the payment page asks for. */
  readonly children?: ReactNode;
}) {
  return (
    <Steps label="How paying works">
      <li>
        {puller === null ? "You accept an offer and pay here" : "You pay here"}, and we hold the
        money. {children}
      </li>
      <li>
        {puller ?? "Your puller"} pulls the part and posts a photo. Until that photo is up, you can
        cancel for a full refund.
      </li>
      <li>You get the part and confirm it here. Only then is {puller ?? "your puller"} paid.</li>
    </Steps>
  );
}

/** What a puller agrees to by making an offer. */
export function PullerTerms({
  delivery,
  payoutsReady,
}: {
  readonly delivery: DeliveryMethod;
  readonly payoutsReady: boolean;
}) {
  return (
    <Steps label="How getting paid works">
      <li>The buyer pays first. Do not pull the part until we tell you the money is held.</li>
      <li>
        {delivery === "ship"
          ? "You then see where to send the part, "
          : "You then see how to reach them for the pickup, "}
        and they see your name and email.
      </li>
      <li>Pull the part and post a photo. Until the photo is up, the buyer can still cancel.</li>
      <li>
        They confirm they have the part, and you are paid.
        {!payoutsReady && " Set up payouts in your puller profile before then."}
      </li>
    </Steps>
  );
}
