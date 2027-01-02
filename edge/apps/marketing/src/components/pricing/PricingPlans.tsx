import "./pricing-plans.css";
import { Check } from "lucide-react";
import { Effect, Option, Schema } from "effect";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  annualSavingsPercent,
  BillingOverview,
  FullTrial,
  maxAnnualSavingsPercent,
  planAction,
  plans,
  price,
  Viewer,
  type Interval,
  type PricingViewer,
  type Tier,
  type TrialEligibility,
} from "./plans.ts";
import { pricingProofHeadline, type GeoProofCatalog } from "./geo-proof.ts";
import { configurePricingAnalytics } from "./pricing-telemetry.ts";
import { IntentDrafts } from "../../drafts/intent-drafts.ts";
import { recordBuyerEvent } from "../../telemetry/record-buyer-event.ts";
import { Badge } from "../ui/badge.tsx";
import { buttonVariants } from "../ui/button.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui/card.tsx";
import { Separator } from "../ui/separator.tsx";
import { Tabs, TabsList, TabsTrigger } from "../ui/tabs.tsx";
import { useInView } from "../landing/use-in-view.ts";
import { cn } from "cn";

const viewerUrl = "/api/dashboard/viewer?kind=pricing";
const billingUrl = "/api/dashboard/billing-overview";
const decodeInitialViewer = Schema.decodeUnknownOption(Schema.fromJsonString(Viewer));

const guest: PricingViewer = { kind: "guest" };

interface InitialPricingViewer {
  readonly viewer: PricingViewer;
  readonly fromEdge: boolean;
}

function readInitialPricingViewer(): InitialPricingViewer {
  if (!("document" in globalThis)) return { viewer: guest, fromEdge: false };
  const raw = document.getElementById("jyi-pricing-viewer")?.textContent;

  if (!raw) return { viewer: guest, fromEdge: false };
  const parsed = decodeInitialViewer(raw);

  return Option.isSome(parsed)
    ? { viewer: parsed.value, fromEdge: true }
    : { viewer: guest, fromEdge: false };
}

interface BillingOverviewResult {
  readonly billing: BillingOverview;
  readonly trialEligible: boolean | null;
}

const readBillingOverview: Effect.Effect<BillingOverviewResult | null> = Effect.tryPromise({
  try: async (signal) => {
    const response = await fetch(billingUrl, {
      signal,
      cache: "no-store",
      redirect: "error",
      credentials: "same-origin",
    });

    if (response.status === 401) return null;

    if (!response.ok) return { text: '"unavailable"', trialEligible: null };

    return {
      text: await response.text(),
      trialEligible: FullTrial.parseTrialEligibleHeader(
        response.headers.get("x-jyi-trial-eligible"),
      ),
    };
  },
  catch: () => new Error("The billing lookup could not finish."),
}).pipe(
  Effect.flatMap((result) =>
    result === null
      ? Effect.succeed(null)
      : Schema.decodeUnknownEffect(Schema.fromJsonString(BillingOverview))(result.text).pipe(
          Effect.map((billing): BillingOverviewResult => ({
            billing,
            trialEligible: result.trialEligible,
          })),
        ),
  ),
  Effect.catch(() =>
    Effect.succeed<BillingOverviewResult>({ billing: "unavailable", trialEligible: null }),
  ),
);

function parseRegionHeader(raw: string | null): string | null {
  if (!raw) return null;

  const normalized = raw.trim().toUpperCase();

  return /^[A-Z0-9]{1,4}$/u.test(normalized) ? normalized : null;
}

const readViewer: Effect.Effect<PricingViewer, Error> = Effect.tryPromise({
  try: async (signal) => {
    const response = await fetch(viewerUrl, {
      signal,
      cache: "no-store",
      redirect: "error",
      credentials: "same-origin",
    });

    if (!response.ok) throw new Error("Account lookup returned HTTP " + response.status);

    return {
      text: await response.text(),
      trialEligible: FullTrial.parseTrialEligibleHeader(
        response.headers.get("x-jyi-trial-eligible"),
      ),
      region: parseRegionHeader(response.headers.get("x-jyi-region")),
    };
  },
  catch: () => new Error("The account lookup could not finish."),
}).pipe(
  Effect.flatMap((result) =>
    Schema.decodeUnknownEffect(Schema.fromJsonString(Viewer))(result.text).pipe(
      Effect.mapError(() => new Error("The account lookup returned an unexpected response.")),
      Effect.map((viewer) => ({ viewer, result })),
    ),
  ),
  Effect.flatMap(({ viewer, result }): Effect.Effect<PricingViewer> => {
    const region = viewer.region ?? result.region ?? undefined;

    if (viewer.kind !== "account") {
      return Effect.succeed({
        ...viewer,
        ...(region ? { region } : undefined),
      });
    }

    if (viewer.billing !== undefined) {
      const trialEligible = viewer.trialEligible ?? result.trialEligible ?? undefined;

      return Effect.succeed({
        ...viewer,
        ...(trialEligible !== undefined ? { trialEligible } : undefined),
        ...(region ? { region } : undefined),
      });
    }

    return readBillingOverview.pipe(
      Effect.map((overview): PricingViewer =>
        overview === null
          ? { kind: "guest", ...(region ? { region } : undefined) }
          : {
              kind: "account",
              billing: overview.billing,
              ...(overview.trialEligible !== null
                ? { trialEligible: overview.trialEligible }
                : undefined),
              ...(region ? { region } : undefined),
            },
      ),
    );
  }),
);

type SourcePage = "home" | "pricing";

/**
 * The featured plan's animated frame (pricing-plans.css). The light runs
 * only while the card is on screen, and not at all with reduced motion.
 */
function FeaturedFrame({ children, className }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref);

  return (
    <div
      ref={ref}
      className={cn("pricing-plan-frame relative isolate h-full p-px", className)}
      data-animated={inView}
    >
      <div
        className="pricing-plan-glow pointer-events-none absolute -inset-1.5 -z-10 overflow-hidden"
        aria-hidden="true"
      >
        <div className="pricing-plan-border-beam absolute -inset-full" />
      </div>
      <div
        className="pricing-plan-beam-clip pointer-events-none absolute inset-0 overflow-hidden"
        aria-hidden="true"
      >
        <div className="pricing-plan-border-beam absolute -inset-full" />
      </div>
      {children}
    </div>
  );
}

const displayTiers: readonly Tier[] = ["free", "full"];

const tierOrderClass: Record<Tier, string> = {
  full: "order-1 md:order-2",
  lite: "order-2 md:order-3",
  free: "order-2 md:order-1",
};

function PlanCard({
  tier,
  interval,
  viewer,
  buttonViewer,
  eligibility,
  sourcePage,
  returnTo,
}: {
  tier: Tier;
  interval: Interval;
  viewer: PricingViewer;
  buttonViewer: PricingViewer;
  eligibility: TrialEligibility;
  sourcePage: SourcePage;
  returnTo: string | null;
}) {
  const featured = tier === "full";
  const plan = plans[tier];
  const amount = price(tier, interval);
  const savings = interval === "annual" ? annualSavingsPercent(tier) : 0;
  const rawAction = planAction(buttonViewer, tier, interval);
  const features = FullTrial.featuresFor(tier, eligibility);
  const showTrialBadge = featured && FullTrial.pricingCardOffersTrial(viewer, eligibility);
  const ctaSubline = featured ? FullTrial.pricingCardSubline(viewer, eligibility) : null;

  const action =
    rawAction.kind === "link" && returnTo
      ? {
          ...rawAction,
          href: IntentDrafts.mergeReturnToIntoHref(rawAction.href, returnTo),
        }
      : rawAction;

  const Heading = sourcePage === "home" ? "h3" : "h2";

  const card = (
    <Card className={cn("h-full gap-6 py-6", featured ? "relative ring-0" : tierOrderClass[tier])}>
      <CardHeader className="px-6">
        <div className="flex items-center justify-between gap-2">
          <CardTitle>
            <Heading className="text-lg font-semibold">{plan.name}</Heading>
          </CardTitle>
          {showTrialBadge && <Badge>{FullTrial.badgeLabel}</Badge>}
        </div>
        <CardDescription className="min-h-10 text-pretty">{plan.description}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-6 px-6">
        <div className="flex flex-col gap-1 md:min-h-24 lg:min-h-20">
          <p className="flex items-baseline gap-1.5">
            <span className="text-4xl leading-none font-semibold tracking-tight tabular-nums">
              {amount.amount}
            </span>
            <span className="text-muted-foreground text-sm">/ month</span>
          </p>
          <div className="flex min-h-5 flex-wrap items-center gap-2">
            <p className="text-muted-foreground text-xs">{amount.detail}</p>
            {savings > 0 && <Badge variant="secondary">Save {savings}%</Badge>}
          </div>
        </div>
        <div className="flex flex-col gap-2 md:min-h-[4.25rem]">
          {action.kind === "link" ? (
            <a
              href={action.href}
              className={cn(
                buttonVariants({ variant: featured ? "default" : "outline", size: "lg" }),
                "w-full",
              )}
              data-pricing-source={sourcePage}
              data-pricing-location="pricing_plan"
              data-pricing-tier={tier}
              data-pricing-interval={interval}
            >
              {action.label}
            </a>
          ) : (
            <button
              type="button"
              className={cn(
                buttonVariants({ variant: featured ? "default" : "outline", size: "lg" }),
                "w-full",
              )}
              data-pricing-tier={tier}
              disabled
            >
              {action.label}
            </button>
          )}
          {ctaSubline && (
            <p className="text-muted-foreground text-center text-xs text-pretty">{ctaSubline}</p>
          )}
        </div>
        <Separator />
        <ul className="flex flex-col gap-2.5 text-sm">
          {features.map((feature) => (
            <li key={feature} className="flex items-start gap-2.5">
              <Check className="text-foreground mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span className="text-muted-foreground">{feature}</span>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );

  return featured ? <FeaturedFrame className={tierOrderClass[tier]}>{card}</FeaturedFrame> : card;
}

export default function PricingPlans({
  sourcePage,
  proofCatalog,
}: {
  sourcePage: SourcePage;
  proofCatalog?: GeoProofCatalog | undefined;
}) {
  const [interval, setInterval] = useState<Interval>("annual");
  const initialRef = useRef(readInitialPricingViewer());
  // The first render has to match the page's HTML: the shared guest page, where
  // the Worker patched only the plan buttons for this visitor (edge-viewer.ts).
  const [mountedViewer, setViewer] = useState<PricingViewer | null>(null);
  const viewer = mountedViewer ?? guest;
  const buttonViewer = mountedViewer ?? initialRef.current.viewer;
  const [returnTo, setReturnTo] = useState<string | null>(null);
  const [fromFilters, setFromFilters] = useState(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);

    if (sourcePage === "pricing" && params.get("from") === "filters") setFromFilters(true);

    const queryReturn = IntentDrafts.safeReturnPath(params.get("returnTo"));

    const resolved = queryReturn ?? IntentDrafts.readPendingReturn()?.path ?? null;

    if (!resolved) return;

    if (queryReturn) IntentDrafts.savePendingReturn({ path: queryReturn, action: "enable_alerts" });
    setReturnTo(resolved);

    if (sourcePage === "pricing") {
      const startFreeLink = document.querySelector<HTMLAnchorElement>(
        'a[data-pricing-location="bottom_start_free"]',
      );

      if (startFreeLink) {
        startFreeLink.setAttribute(
          "href",
          IntentDrafts.mergeReturnToIntoHref("/auth/sign-up", resolved),
        );
      }

      if (resolved.startsWith("/search")) {
        const searchLink = document.querySelector<HTMLAnchorElement>(
          'a[data-pricing-location="bottom_search"]',
        );

        if (searchLink) searchLink.setAttribute("href", resolved);
      }
    }
  }, [sourcePage]);

  useEffect(() => {
    setViewer(initialRef.current.viewer);

    if (initialRef.current.fromEdge && initialRef.current.viewer.kind === "account") return;

    const controller = new AbortController();
    void Effect.runPromise(readViewer, { signal: controller.signal }).then(
      (value) => {
        if (!controller.signal.aborted) setViewer(value);
      },
      () => {
        // Keep the guest CTA state rather than flashing an unavailable error for signed-out visitors.
      },
    );

    return () => controller.abort();
  }, []);

  const analytics = viewer.kind === "guest" ? viewer.analytics : undefined;
  const viewedRef = useRef(false);

  // The home page records this event itself (landing/pricing-viewed.ts).
  useEffect(() => {
    if (sourcePage === "home" || viewedRef.current || mountedViewer === null) return;

    if (mountedViewer.kind === "pending" || mountedViewer.kind === "unavailable") return;

    viewedRef.current = true;
    recordBuyerEvent({
      event: "pricing_viewed",
      properties: {
        source_page: sourcePage,
        viewer: mountedViewer.kind === "account" ? "account" : "guest",
      },
    });
  }, [sourcePage, mountedViewer]);

  useEffect(() => {
    if (sourcePage === "pricing" && analytics) configurePricingAnalytics(analytics);
  }, [analytics, sourcePage]);

  const maxSavings = maxAnnualSavingsPercent();
  const eligibility = FullTrial.fromPricingViewer(viewer);
  const viewerRegion = viewer.kind === "account" || viewer.kind === "guest" ? viewer.region : null;
  const proof = sourcePage === "pricing" ? pricingProofHeadline(proofCatalog, viewerRegion) : null;

  return (
    <div className="flex flex-col gap-6">
      {proof && (
        <div
          className="bg-card border-border rounded-xl border px-4 py-3 text-sm"
          data-pricing-proof-geo={proof.geo}
        >
          <p className="text-foreground font-medium text-pretty">{proof.headline}</p>
        </div>
      )}
      {fromFilters && (
        <p className="text-ink text-sm font-medium text-pretty">
          {eligibility === "ineligible"
            ? `Power filters (Make, State, Salvage yard, Color, Sources) unlock with ${FullTrial.planLabel}.`
            : `Power filters (Make, State, Salvage yard, Color, Sources) unlock with ${FullTrial.planLabel} (${FullTrial.FIRST_TIME_QUALIFIER}).`}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Tabs
          value={interval}
          onValueChange={(value) => {
            if (value === "monthly" || value === "annual") {
              setInterval(value);
              recordBuyerEvent({
                event: "billing_interval_toggled",
                properties: {
                  source_page: sourcePage,
                  interval: value,
                },
              });
            }
          }}
        >
          <TabsList aria-label="Billing interval">
            <TabsTrigger value="monthly">Monthly</TabsTrigger>
            <TabsTrigger value="annual">Annual</TabsTrigger>
          </TabsList>
        </Tabs>
        {maxSavings > 0 && <Badge variant="secondary">Save {maxSavings}% annually</Badge>}
      </div>
      <div className="grid gap-4 md:grid-cols-2 lg:gap-6">
        {displayTiers.map((tier) => (
          <PlanCard
            key={tier}
            tier={tier}
            interval={interval}
            viewer={viewer}
            buttonViewer={buttonViewer}
            eligibility={eligibility}
            sourcePage={sourcePage}
            returnTo={returnTo}
          />
        ))}
      </div>
      {interval === "annual" && (
        <p className="text-muted-foreground text-xs sm:text-sm">
          Annual plans are billed once per year. Manage or cancel anytime from your subscription
          portal.
        </p>
      )}
    </div>
  );
}
