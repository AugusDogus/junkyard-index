import { Option, Schema } from "effect";
import { recordBuyerEvent } from "../../telemetry/record-buyer-event.ts";

const EdgeViewer = Schema.fromJsonString(Schema.Struct({ kind: Schema.String }));

// Counts every home page visit, as it did when the pricing cards hydrated on
// load. The layout's telemetry script, which listens for it, runs after this
// module and before DOMContentLoaded.
document.addEventListener("DOMContentLoaded", () => {
  const viewer = Schema.decodeUnknownOption(EdgeViewer)(
    document.getElementById("jyi-pricing-viewer")?.textContent,
  );

  recordBuyerEvent({
    event: "pricing_viewed",
    properties: {
      source_page: "home",
      viewer: Option.isSome(viewer) && viewer.value.kind === "account" ? "account" : "guest",
    },
  });
});
