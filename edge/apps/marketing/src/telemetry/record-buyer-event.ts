import type { BuyerEvent } from "./buyer-events.ts";

export function recordBuyerEvent(detail: BuyerEvent) {
  window.dispatchEvent(new CustomEvent("analytics:capture", { detail }));
}
