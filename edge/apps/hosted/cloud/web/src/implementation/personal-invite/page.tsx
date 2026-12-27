import {
  PersonalInvitePayload,
  type PersonalInviteReady,
} from "@junkyard-index/hosted-cloud-web/personal-invite";
import { FullTrial } from "@junkyard-index/marketing/pricing-plans";
import { Badge } from "@junkyard-index/marketing/ui/badge";
import { buttonVariants } from "@junkyard-index/marketing/ui/button";
import { createIsomorphicFn, getGlobalStartContext } from "@tanstack/react-start";
import { Option, Schema } from "effect";
import { ArrowRight, Bell, Bookmark, SlidersHorizontal } from "lucide-react";
import { VehicleCard } from "../search/vehicle-card.tsx";
import "../search/search.css";

const decodePayload = Schema.decodeUnknownOption(PersonalInvitePayload);

export const loadPersonalInvite = createIsomorphicFn()
  .server(async (_token: string): Promise<PersonalInvitePayload> => {
    const apiFetch = getGlobalStartContext()?.apiFetch;

    if (!apiFetch) return { kind: "invalid" };

    try {
      const response = await apiFetch("/api/dashboard/personal-invite", { redirect: "manual" });

      if (!response.ok) return { kind: "invalid" };
      const parsed = decodePayload(await response.json());

      return Option.isSome(parsed) ? parsed.value : { kind: "invalid" };
    } catch {
      return { kind: "invalid" };
    }
  })
  .client(async (token: string): Promise<PersonalInvitePayload> => {
    try {
      const response = await fetch(`/api/for/${encodeURIComponent(token)}`, {
        cache: "no-store",
        redirect: "error",
      });

      if (!response.ok) return { kind: "invalid" };
      const parsed = decodePayload(await response.json());

      return Option.isSome(parsed) ? parsed.value : { kind: "invalid" };
    } catch {
      return { kind: "invalid" };
    }
  });

function buildHeadline(data: PersonalInviteReady): string {
  const name = data.firstName;

  if (data.mode === "saved-search" && data.focusLabel) {
    return name
      ? `${name}, we checked our yards for your ${data.focusLabel}.`
      : `We checked our yards for your ${data.focusLabel}.`;
  }

  if (data.mode === "local-zip" && data.focusLabel) {
    return name
      ? `Hey ${name}, ${data.matchCount.toLocaleString()} vehicles are live near ${data.focusLabel}.`
      : `${data.matchCount.toLocaleString()} vehicles are live near ${data.focusLabel}.`;
  }

  if (data.segment === 2) {
    return name
      ? `Hey ${name}, your 7\u2011day free trial is ready.`
      : "Your 7\u2011day free trial is ready.";
  }

  if (data.segment === 3) {
    return name
      ? `Hey ${name}, we added a 7\u2011day free trial for ${FullTrial.planLabel}.`
      : `We added a 7\u2011day free trial for ${FullTrial.planLabel}.`;
  }

  return name
    ? `Welcome back, ${name}: ${data.networkVehicles.toLocaleString()} vehicles across ${data.networkYards.toLocaleString()} yards.`
    : `Welcome back: ${data.networkVehicles.toLocaleString()} vehicles across ${data.networkYards.toLocaleString()} yards.`;
}

function buildIntro(data: PersonalInviteReady): string {
  if (data.mode === "saved-search" && data.focusLabel) {
    if (data.exactMatchesZero) {
      return `You saved a search for ${data.focusLabel}, and there are no exact matches sitting in yards today. That's where daily email alerts help: turn them on free for 7 days and we'll email you the same day one arrives. Here are the freshest related matches in our index right now.`;
    }

    const noun = data.matchCount === 1 ? "vehicle is" : "vehicles are";

    return `You saved a search for ${data.focusLabel} on Junkyard Index, and email alerts aren't turned on for it yet. Right now ${data.matchCount.toLocaleString()} matching ${noun} in our yard index. Turn on same-day alerts free for 7 days.`;
  }

  if (data.mode === "local-zip" && data.focusLabel && data.radiusMiles) {
    return `There are ${data.matchCount.toLocaleString()} live vehicles within ${data.radiusMiles} miles of ${data.focusLabel} right now. With a 7\u2011day free trial, you can save searches and get emailed the same day a matching car hits a yard near you.`;
  }

  if (data.segment === 2) {
    return "Thanks for signing up this week. We were finishing a billing upgrade earlier this week, so paid plans were briefly unavailable. Everything is live again now, and we just added a 7\u2011day free trial so you can try daily alerts and every filter risk-free.";
  }

  if (data.segment === 3) {
    return `We're now indexing ${data.networkVehicles.toLocaleString()} vehicles across ${data.networkYards.toLocaleString()} salvage yards nationwide. Start a 7\u2011day free trial to unlock same-day email and Discord alerts, unlimited saved searches, and every filter.`;
  }

  return `A lot has been added since you last stopped by: ${data.networkVehicles.toLocaleString()} live vehicles across ${data.networkYards.toLocaleString()} self-service and full-service yards, plus a new 7\u2011day free trial for ${FullTrial.planLabel}.`;
}

function buildSectionHeading(data: PersonalInviteReady): string {
  if (data.mode === "saved-search" && data.focusLabel) {
    return data.exactMatchesZero
      ? `Freshest related matches (${data.matchCount.toLocaleString()} live)`
      : `Live ${data.focusLabel} matches (${data.matchCount.toLocaleString()} in yards now)`;
  }

  if (data.mode === "local-zip" && data.focusLabel && data.radiusMiles) {
    return `Fresh arrivals within ${data.radiusMiles} mi of ${data.focusLabel}`;
  }

  return `Fresh arrivals across ${data.networkYards.toLocaleString()} yards today`;
}

function buildSecondaryCtaLabel(data: PersonalInviteReady): string {
  if (data.mode === "saved-search" && data.focusLabel) {
    return `Open ${data.focusLabel} search`;
  }

  if (data.mode === "local-zip" && data.focusLabel) {
    return `Browse near ${data.focusLabel}`;
  }

  return "Browse all vehicles";
}

const outlineButtonClass = (size: "sm" | "lg") =>
  `${buttonVariants({ variant: "outline", size })} !border-border dark:!border-input`;

export function PersonalInvitePage({ data }: { readonly data: PersonalInvitePayload }) {
  if (data.kind === "invalid") {
    return (
      <main className="mx-auto max-w-2xl px-4 py-16 sm:px-6 sm:py-24">
        <section className="bg-card text-card-foreground rounded-xl border p-8 shadow-xs">
          <Badge variant="secondary">Junkyard Index</Badge>
          <h1 className="mt-4 text-2xl font-semibold tracking-tight text-balance sm:text-3xl">
            This personal link isn&apos;t active
          </h1>
          <p className="text-muted-foreground mt-3 text-sm leading-relaxed text-pretty sm:text-base">
            {`You can still search live inventory across 400+ salvage yards nationwide or start a 7\u2011day free trial for ${FullTrial.planLabel}.`}
          </p>
          <div className="mt-6 flex flex-wrap justify-end gap-3">
            <a href="/search" className={outlineButtonClass("lg")}>
              Search inventory
            </a>
            <a href="/pricing" className={buttonVariants({ size: "lg" })}>
              {"See plans & 7\u2011day free trial"}
            </a>
          </div>
        </section>
      </main>
    );
  }

  const headline = buildHeadline(data);
  const intro = buildIntro(data);
  const sectionHeading = buildSectionHeading(data);
  const secondaryLabel = buildSecondaryCtaLabel(data);

  return (
    <main className="mx-auto max-w-6xl px-4 py-10 sm:px-6 sm:py-14 lg:px-8">
      <section className="bg-card text-card-foreground rounded-2xl border p-6 shadow-xs sm:p-10">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary">
            {data.firstName ? `Prepared for ${data.firstName}` : "Junkyard Index invite"}
          </Badge>
          <Badge>{data.isPaid ? "Active subscriber" : "7\u2011day free trial"}</Badge>
        </div>

        <h1 className="mt-4 max-w-3xl text-3xl font-semibold tracking-tight text-balance sm:text-4xl">
          {headline}
        </h1>

        <p className="text-muted-foreground mt-4 max-w-2xl text-base leading-relaxed text-pretty">
          {intro}
        </p>

        <div className="mt-7 flex flex-wrap items-center justify-end gap-3">
          {data.isPaid ? (
            <>
              <a href={data.searchHref} className={outlineButtonClass("lg")}>
                {secondaryLabel}
              </a>
              <a href="/settings/searches" className={buttonVariants({ size: "lg" })}>
                Manage your alerts
                <ArrowRight className="ml-1.5 size-4" aria-hidden="true" />
              </a>
            </>
          ) : (
            <>
              <a href={data.searchHref} className={outlineButtonClass("lg")}>
                {secondaryLabel}
              </a>
              <a
                href="/subscribe?tier=full&interval=monthly"
                className={buttonVariants({ size: "lg" })}
              >
                {"Start 7\u2011day free trial"}
                <ArrowRight className="ml-1.5 size-4" aria-hidden="true" />
              </a>
            </>
          )}
        </div>

        {!data.isPaid && (
          <p className="text-muted-foreground mt-4 text-right text-xs sm:text-sm">
            Free for 7 days, then $7/mo (or{" "}
            <a
              href="/subscribe?tier=full&interval=annual"
              className="text-foreground underline underline-offset-4"
            >
              $60/yr annually
            </a>
            ). Cancel anytime.{" "}
            <a href="/pricing" className="text-foreground underline underline-offset-4">
              Compare Free and {FullTrial.planLabel}
            </a>
            .
          </p>
        )}
      </section>

      {data.cards.length > 0 && (
        <section className="mt-10">
          <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
            <div>
              <h2 className="text-xl font-semibold tracking-tight text-balance sm:text-2xl">
                {sectionHeading}
              </h2>
              <p className="text-muted-foreground mt-1 text-sm">
                Live inventory snapshot from our {data.networkVehicles.toLocaleString()}-vehicle
                index.
              </p>
            </div>
            <a href={data.searchHref} className={outlineButtonClass("sm")}>
              View all in search
              <ArrowRight className="ml-1.5 size-3.5" aria-hidden="true" />
            </a>
          </div>

          <div className="guest-search !pb-0">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {data.cards.map((card, index) => (
                <VehicleCard
                  key={`${card.source}-${card.locationCode}-${card.vin}-${index}`}
                  card={card}
                  priority={index < 3}
                  origin={data.origin}
                />
              ))}
            </div>
          </div>
        </section>
      )}

      {!data.isPaid && (
        <section className="mt-12 grid gap-4 md:grid-cols-3">
          <div className="bg-card text-card-foreground rounded-xl border p-5">
            <Bell className="text-foreground size-5" aria-hidden="true" />
            <h3 className="mt-3 text-base font-semibold">Same-day arrival alerts</h3>
            <p className="text-muted-foreground mt-1.5 text-sm leading-relaxed">
              Get emailed or pinged in Discord the same day a matching car hits a yard near you.
            </p>
          </div>
          <div className="bg-card text-card-foreground rounded-xl border p-5">
            <Bookmark className="text-foreground size-5" aria-hidden="true" />
            <h3 className="mt-3 text-base font-semibold">Unlimited saved searches</h3>
            <p className="text-muted-foreground mt-1.5 text-sm leading-relaxed">
              Track as many builds, year ranges, and local yards as you need, with per-search alert
              toggles.
            </p>
          </div>
          <div className="bg-card text-card-foreground rounded-xl border p-5">
            <SlidersHorizontal className="text-foreground size-5" aria-hidden="true" />
            <h3 className="mt-3 text-base font-semibold">Every filter and result</h3>
            <p className="text-muted-foreground mt-1.5 text-sm leading-relaxed">
              Filter by make, color, state, yard, and inventory source, with every result unlocked
              beyond the first 24.
            </p>
          </div>
        </section>
      )}

      <section className="bg-muted/40 mt-10 flex flex-col justify-between gap-4 rounded-xl border p-6 sm:flex-row sm:items-center">
        <div>
          <p className="text-sm font-medium">Missing a local salvage yard?</p>
          <p className="text-muted-foreground mt-1 text-sm">
            Reply directly to the email or submit the yard here and we&apos;ll look into indexing
            it.
          </p>
        </div>
        <a href="/request-yard" className={outlineButtonClass("sm")}>
          Request a yard
        </a>
      </section>
    </main>
  );
}
