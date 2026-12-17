import { Effect, Schema } from "effect";
import { useEffect, useRef, useState } from "react";
import {
  BillingOverview,
  planAction,
  plans,
  price,
  tiers,
  Viewer,
  type Interval,
  type PricingViewer,
  type Tier,
} from "./plans.ts";
import { configurePricingAnalytics } from "./pricing-telemetry.ts";
import "./pricing.css";

const viewerUrl = "/api/dashboard/viewer";
const billingUrl = "/api/dashboard/billing-overview";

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
    if (viewer.kind !== "account") return Effect.succeed(viewer);

    return readBillingOverview.pipe(
      Effect.map((billing): PricingViewer =>
        billing === null ? { kind: "guest" } : { kind: "account", billing },
      ),
    );
  }),
);

type SourcePage = "home" | "pricing";

function PlanCard({
  tier,
  interval,
  viewer,
  sourcePage,
}: {
  tier: Tier;
  interval: Interval;
  viewer: PricingViewer;
  sourcePage: SourcePage;
}) {
  const featured = tier === "lite";
  const ref = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!featured || !ref.current) return;

    const observer = new IntersectionObserver(([entry]) =>
      setVisible(entry?.isIntersecting === true),
    );

    observer.observe(ref.current);

    return () => observer.disconnect();
  }, [featured]);
  const plan = plans[tier];
  const amount = price(tier, interval);
  const action = planAction(viewer, tier, interval);
  const Heading = sourcePage === "home" ? "h3" : "h2";
  const muted = featured ? "text-board-muted" : "text-ink-2";

  const actionClass = featured
    ? "pricing-button pricing-featured-button w-full"
    : "pricing-button pricing-outline w-full";

  return (
    <article
      ref={ref}
      className={
        "relative isolate h-full " +
        (featured ? "featured-pricing-plan bg-board-rule rounded-2xl p-px" : "")
      }
      data-animated={featured && visible}
    >
      {featured && (
        <>
          <div
            className="pricing-plan-glow pointer-events-none absolute -inset-1.5 -z-10 overflow-hidden rounded-2xl"
            aria-hidden="true"
          >
            <div className="pricing-plan-border-beam absolute -inset-full" />
          </div>
          <div
            className="pointer-events-none absolute inset-0 overflow-hidden rounded-2xl"
            aria-hidden="true"
          >
            <div className="pricing-plan-border-beam absolute -inset-full" />
          </div>
        </>
      )}
      <div
        className={
          "relative flex h-full flex-col rounded-2xl p-6 lg:p-8 " +
          (featured ? "bg-board text-board-ink" : "border-rule bg-paper-3 dark:bg-paper-2 border")
        }
      >
        <Heading className="text-title leading-tight font-semibold">{plan.name}</Heading>
        <p className={"mt-2 min-h-12 text-sm leading-relaxed text-pretty " + muted}>
          {plan.description}
        </p>
        <p className="mt-6 flex items-baseline gap-2">
          <span
            className={
              "font-mono text-[3rem] leading-none font-medium tracking-[-0.03em] tabular-nums " +
              (featured ? "text-figure" : "")
            }
          >
            {amount.amount}
          </span>
          <span className={"text-sm " + muted}>/ month</span>
        </p>
        <p className={"mt-2.5 text-sm " + muted}>{amount.detail}</p>
        <div className="mt-6">
          {action.kind === "link" ? (
            <a
              href={action.href}
              className={actionClass}
              data-pricing-source={sourcePage}
              data-pricing-location="pricing_plan"
            >
              {action.label}
            </a>
          ) : (
            <button type="button" className={actionClass} disabled>
              {action.label}
            </button>
          )}
        </div>
        <ul
          className={
            "mt-8 space-y-3 border-t pt-6 text-sm " +
            (featured ? "border-board-rule" : "border-rule-strong")
          }
        >
          {plan.features.map((feature) => (
            <li key={feature} className="flex items-start gap-3">
              <svg
                className="mt-0.5 size-4 shrink-0"
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="m20 6-11 11-5-5" />
              </svg>
              <span className={muted}>{feature}</span>
            </li>
          ))}
        </ul>
      </div>
    </article>
  );
}

export default function PricingPlans({ sourcePage }: { sourcePage: SourcePage }) {
  const [interval, setInterval] = useState<Interval>("annual");

  const [viewer, setViewer] = useState<PricingViewer>({
    kind: sourcePage === "home" ? "guest" : "pending",
  });

  useEffect(() => {
    const controller = new AbortController();
    void Effect.runPromise(readViewer, { signal: controller.signal }).then(
      (value) => {
        if (!controller.signal.aborted) setViewer(value);
      },
      () => {
        if (!controller.signal.aborted) setViewer({ kind: "unavailable" });
      },
    );

    return () => controller.abort();
  }, []);

  const analytics = viewer.kind === "guest" ? viewer.analytics : undefined;
  useEffect(() => {
    if (sourcePage === "pricing" && analytics) configurePricingAnalytics(analytics);
  }, [analytics, sourcePage]);

  return (
    <div>
      <div
        className="border-rule bg-paper-2 inline-flex rounded-full border p-1"
        aria-label="Billing interval"
        role="group"
      >
        {(["monthly", "annual"] as const).map((option) => (
          <button
            key={option}
            type="button"
            className={
              "board-step focus-visible:outline-focus h-9 cursor-pointer rounded-full px-5 text-sm font-medium outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid " +
              (option === interval ? "bg-ink text-paper shadow-sm" : "text-ink-2 hover:text-ink")
            }
            aria-pressed={option === interval}
            onClick={() => setInterval(option)}
          >
            {option === "annual" ? "Annual" : "Monthly"}
          </button>
        ))}
      </div>
      <div className="mt-8 grid gap-4 md:grid-cols-3 lg:gap-8">
        {tiers.map((tier) => (
          <PlanCard
            key={tier}
            tier={tier}
            interval={interval}
            viewer={viewer}
            sourcePage={sourcePage}
          />
        ))}
      </div>
      {interval === "annual" && (
        <p className="text-ink-2 mt-6 text-sm">
          Annual plans are billed once per year. Manage or cancel anytime from your subscription
          portal.
        </p>
      )}
    </div>
  );
}
