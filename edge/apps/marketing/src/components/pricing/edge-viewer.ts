import { planAction, type PricingViewer } from "./plans.ts";

/**
 * Patches a signed-in visitor's plan buttons into the shared guest page, and
 * leaves the viewer in the head for PricingPlans. React hydrates this markup, so
 * the first render of PricingPlans has to produce exactly the same thing.
 */
export function rewritePricingViewer(rewriter: HTMLRewriter, viewer: PricingViewer): HTMLRewriter {
  return rewriter
    .on("a[data-pricing-tier]", {
      element(element) {
        const tier = element.getAttribute("data-pricing-tier");

        if (tier !== "free" && tier !== "lite" && tier !== "full") return;
        const action = planAction(viewer, tier, "annual");

        if (action.kind === "link") {
          element.setAttribute("href", action.href);
          element.setInnerContent(action.label);
        } else {
          const cls = element.getAttribute("class") ?? "";
          const escapedCls = cls.replaceAll('"', "&quot;");

          const escapedLabel = action.label
            .replaceAll("&", "&amp;")
            .replaceAll("<", "&lt;")
            .replaceAll(">", "&gt;");

          element.replace(
            `<button type="button" disabled class="${escapedCls}" data-pricing-tier="${tier}">${escapedLabel}</button>`,
            { html: true },
          );
        }
      },
    })
    .on("head", {
      element(element) {
        const safeJson = JSON.stringify(viewer).replaceAll("<", "\\u003c");
        element.append(
          `<script id="jyi-pricing-viewer" type="application/json">${safeJson}</script>`,
          { html: true },
        );
      },
    });
}
