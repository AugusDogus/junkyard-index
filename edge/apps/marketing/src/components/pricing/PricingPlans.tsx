import "./pricing-plans.css";
import { Check } from "lucide-react";
import { Effect, Option, Schema } from "effect";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  annualSavingsPercent,
  BillingOverview,
  maxAnnualSavingsPercent,
  planAction,
  plans,
  price,
  Viewer,
  type Interval,
  type PricingViewer,
  type Tier,
} from "./plans.ts";
import { configurePricingAnalytics } from "./pricing-telemetry.ts";
import { IntentDrafts } from "../../drafts/intent-drafts.ts";
import { recordBuyerEvent } from "../../telemetry/record-buyer-event.ts";
import { Badge } from "../ui/badge.tsx";
import { Button, buttonVariants } from "../ui/button.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui/card.tsx";
import { Separator } from "../ui/separator.tsx";
import { Tabs, TabsList, TabsTrigger } from "../ui/tabs.tsx";
import { useInView } from "../landing/use-in-view.ts";
import { cn } from "cn";

const viewerUrl = "/api/dashboard/viewer?kind=pricing";
const billingUrl = "/api/dashboard/billing-overview";
const decodeInitialViewer = Schema.decodeUnknownOption(Schema.fromJsonString(Viewer));

interface InitialPricingViewer {
  readonly viewer: PricingViewer;
  readonly fromEdge: boolean;
}

function readInitialPricingViewer(): InitialPricingViewer {
  if (!("document" in globalThis)) return { viewer: { kind: "guest" }, fromEdge: false };
  const raw = document.getElementById("jyi-pricing-viewer")?.textContent;

  if (!raw) return { viewer: { kind: "guest" }, fromEdge: false };
  const parsed = decodeInitialViewer(raw);

  return Option.isSome(parsed)
    ? { viewer: parsed.value, fromEdge: true }
    : { viewer: { kind: "guest" }, fromEdge: false };
}

const readBillingOverview = Effect.tryPromise({
  try: async (signal) => {
    const response = await fetch(billingUrl, {
      signal,
      cache: "no-store",
      redirect: "error",
      credentials: "same-origin",
    });

    if (response.status === 401) return null;

    if (!response.ok) return '"unavailable"';

    return response.text();
  },
  catch: () => new Error("The billing lookup could not finish."),
}).pipe(
  Effect.flatMap((text) =>
    text === null
      ? Effect.succeed(null)
      : Schema.decodeUnknownEffect(Schema.fromJsonString(BillingOverview))(text),
  ),
  Effect.catch(() => Effect.succeed("unavailable" as const)),
);

const readViewer: Effect.Effect<PricingViewer, Error> = Effect.tryPromise({
  try: async (signal) => {
    const response = await fetch(viewerUrl, {
      signal,
      cache: "no-store",
      redirect: "error",
      credentials: "same-origin",
    });

    if (!response.ok) throw new Error("Account lookup returned HTTP " + response.status);

    return response.text();
  },
  catch: () => new Error("The account lookup could not finish."),
}).pipe(
  Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Viewer))),
  Effect.mapError(() => new Error("The account lookup returned an unexpected response.")),
  Effect.flatMap((viewer): Effect.Effect<PricingViewer> => {
    if (viewer.kind !== "account" || viewer.billing !== undefined) return Effect.succeed(viewer);

    return readBillingOverview.pipe(
      Effect.map((billing): PricingViewer =>
        billing === null ? { kind: "guest" } : { kind: "account", billing },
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
  sourcePage,
  returnTo,
}: {
  tier: Tier;
  interval: Interval;
  viewer: PricingViewer;
  sourcePage: SourcePage;
  returnTo: string | null;
}) {
  const featured = tier === "full";
  const plan = plans[tier];
  const amount = price(tier, interval);
  const savings = interval === "annual" ? annualSavingsPercent(tier) : 0;
  const rawAction = planAction(viewer, tier, interval);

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
          {featured && <Badge>7-day free trial</Badge>}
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
          <Button
            type="button"
            variant={featured ? "default" : "outline"}
            size="lg"
            className="w-full"
            data-pricing-tier={tier}
            disabled
          >
            {action.label}
          </Button>
        )}
        <Separator />
        <ul className="flex flex-col gap-2.5 text-sm">
          {plan.features.map((feature) => (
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

export default function PricingPlans({ sourcePage }: { sourcePage: SourcePage }) {
  const [interval, setInterval] = useState<Interval>("annual");
  const initialRef = useRef(readInitialPricingViewer());
  const [viewer, setViewer] = useState<PricingViewer>(() => initialRef.current.viewer);
  const [returnTo, setReturnTo] = useState<string | null>(null);

  useEffect(() => {
    const queryReturn = IntentDrafts.safeReturnPath(
      new URLSearchParams(window.location.search).get("returnTo"),
    );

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
    if (sourcePage === "home" || viewedRef.current) return;

    if (viewer.kind === "pending" || viewer.kind === "unavailable") return;

    viewedRef.current = true;
    recordBuyerEvent({
      event: "pricing_viewed",
      properties: {
        source_page: sourcePage,
        viewer: viewer.kind === "account" ? "account" : "guest",
      },
    });
  }, [sourcePage, viewer.kind]);

  useEffect(() => {
    if (sourcePage === "pricing" && analytics) configurePricingAnalytics(analytics);
  }, [analytics, sourcePage]);

  const maxSavings = maxAnnualSavingsPercent();

  return (
    <div className="flex flex-col gap-6">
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
      <div className="grid max-w-4xl gap-4 md:grid-cols-2 lg:gap-6">
        {displayTiers.map((tier) => (
          <PlanCard
            key={tier}
            tier={tier}
            interval={interval}
            viewer={viewer}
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
