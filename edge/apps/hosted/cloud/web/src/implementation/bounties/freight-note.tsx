import type { DeliveryPreference } from "@junkyard-index/hosted-cloud-web/bounties";
import { useEffect, useState } from "react";
import { isFreightSizePart } from "./freight-size.ts";

/** "Bed" is on the way to "bed light", so wait until the person pauses. */
const PAUSE_MS = 700;

/** Whether the named part is often too big for a parcel, once the name has settled. */
export function useFreightSize(partName: string, vehicle: string): boolean {
  const large = isFreightSizePart(partName, vehicle);
  const [settled, setSettled] = useState(large);

  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(large), PAUSE_MS);

    return () => window.clearTimeout(timer);
  }, [large, partName, vehicle]);

  return settled;
}

/** What to expect from the shipping price. A big part gets a word about freight, and a way around it. */
export function ShippingHelp({
  id,
  large,
  preference,
  onChange,
}: {
  readonly id: string;
  readonly large: boolean;
  readonly preference: DeliveryPreference;
  readonly onChange: (preference: DeliveryPreference) => void;
}) {
  // Only someone who switched here is offered the way back.
  const [switched, setSwitched] = useState(false);
  const freight = large && preference !== "local_pickup";
  const undo = switched && preference === "either";

  return (
    <div id={id} className={freight ? "contact-note" : undefined}>
      <div role="status">
        {freight && (
          <p>
            A part this size often has to ship by freight, which usually costs far more.{" "}
            {preference === "ship_to_me" &&
              "If you allow pickup too, a puller nearby can offer that."}
            {undo && "Pullers nearby can now offer pickup too."}
          </p>
        )}
      </div>
      {!freight && (
        <p className="text-muted-foreground text-xs">
          Usually $15 to $75. Engines and transmissions cost more.
        </p>
      )}
      {freight && (preference === "ship_to_me" || undo) && (
        <button
          type="button"
          className="bounties-btn bounties-btn-touch"
          onClick={() => {
            setSwitched(!undo);
            onChange(undo ? "ship_to_me" : "either");
          }}
        >
          {undo ? "Undo" : "Allow pickup too"}
        </button>
      )}
    </div>
  );
}
