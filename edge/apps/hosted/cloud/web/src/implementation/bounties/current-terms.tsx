import { formatUsd, sameTerms, type BountyTerms } from "@junkyard-index/hosted-cloud-web/bounties";
import { useEffect, useRef, useState } from "react";
import { formatDeliveryPreference } from "./terms-fields.tsx";

/** One line for each term that is not what it was. */
export function changedTerms(before: BountyTerms, now: BountyTerms): readonly string[] {
  const lines = [
    ["Delivery", ...[now, before].map((t) => formatDeliveryPreference(t.deliveryPreference))],
    ["Pull bounty", ...[now, before].map((t) => formatUsd(t.bountyCents))],
    ["Shipping", ...[now, before].map((t) => formatUsd(t.shippingCents))],
  ] as const;

  return lines.flatMap(([name, value, was]) =>
    value === was ? [] : [`${name}: ${value} (was ${was})`],
  );
}

/**
 * Watches for a request changing while a form about it is open. The form is sent only on terms the person
 * was shown: `mustLook` shows them and says so when they were not.
 */
export function useCurrentTerms(
  bounty: BountyTerms,
  onNew: (before: BountyTerms, now: BountyTerms) => void,
) {
  const { deliveryPreference, bountyCents, shippingCents } = bounty;
  const now: BountyTerms = { deliveryPreference, bountyCents, shippingCents };
  const [first] = useState(now);
  const last = useRef(now);
  const seen = useRef(now);
  const noticeRef = useRef<HTMLDivElement>(null);
  const changes = changedTerms(first, now);

  const look = () => {
    seen.current = now;
    noticeRef.current?.scrollIntoView({ block: "center" });
    noticeRef.current?.focus({ preventScroll: true });
  };

  useEffect(() => {
    if (sameTerms(last.current, now)) return;

    onNew(last.current, now);
    last.current = now;

    // Sending drops the focus to the page. Never take it from another place the person is typing in.
    const at = document.activeElement;

    if (at === document.body || noticeRef.current?.closest("form")?.contains(at)) look();
  });

  return {
    now,
    changes,
    noticeRef,
    mustLook: () => {
      if (changes.length === 0 || sameTerms(seen.current, now)) return false;

      look();

      return true;
    },
  };
}

export function TermsNotice({
  terms,
  title,
}: {
  readonly terms: ReturnType<typeof useCurrentTerms>;
  readonly title: string;
}) {
  if (terms.changes.length === 0) return null;

  return (
    <div ref={terms.noticeRef} tabIndex={-1} className="contact-note">
      <strong>{title}</strong>
      <ul>
        {terms.changes.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </div>
  );
}
