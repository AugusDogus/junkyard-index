import { Option, Schema } from "effect";
import { readSessionAccount } from "../components/header-account.ts";
import { IntentDrafts } from "../drafts/intent-drafts.ts";
import { holdLandingSubmission, takeLandingSubmission } from "./landing-submission.ts";
import { BuyerEvent } from "./buyer-events.ts";
import { permitsAnalytics } from "./analytics-consent.ts";
import { Experiments, type ExperimentId } from "./experiments.ts";
import { clearPendingDiscordSignup, peekPendingDiscordSignup } from "./record-buyer-event.ts";

const decode = Schema.decodeUnknownOption(BuyerEvent, { onExcessProperty: "error" });
const UuidV4 = Schema.String.check(Schema.isUUID(4));
const SESSION_KEY = "junkyard-index:session-id";
const POSTHOG_HOSTS = new Set(["https://us.i.posthog.com", "https://eu.i.posthog.com"]);

const AlertSurface = Schema.Literals([
  "search_zero",
  "search_thin",
  "model_page",
  "yard_page",
  "yard_header",
]);

const AlertAction = Schema.Literals(["start_trial", "save_search", "see_plans"]);

const PricingSource = Schema.Literals([
  "pricing",
  "home",
  "search_zero",
  "search_thin",
  "model_page",
  "yard_page",
  "yard_header",
  "region_page",
  "city_page",
  "chain_page",
  "search_upgrade",
  "search_filters",
  "search_modal",
]);

const PricingLocation = Schema.Literals([
  "pricing_plan",
  "bottom_start_free",
  "bottom_search",
  "inline_alert",
  "upgrade_card",
  "locked_filter",
  "filters_unlock",
  "advanced_search",
  "result_cap",
  "save_search",
  "alert_cta",
]);

const PricingTier = Schema.Literals(["free", "lite", "full"]);
const PricingInterval = Schema.Literals(["monthly", "annual"]);

type TelemetryRoute = "/" | "/search" | "public" | "app";

let started = false;

function browserFamily(ua: string) {
  if (/\bEdg(?:e|A|iOS)?\//u.test(ua)) return "edge";

  if (/\bSamsungBrowser\//u.test(ua)) return "samsung";

  if (/\b(?:Firefox|FxiOS)\//u.test(ua)) return "firefox";

  if (/\b(?:Chrome|CriOS)\//u.test(ua)) return "chrome";

  if (/\bSafari\//u.test(ua)) return "safari";

  return "other";
}

function deviceClass(ua: string, touch: number) {
  if (/\biP(?:hone|od)\b/u.test(ua)) return "phone";

  if (/\bAndroid\b/u.test(ua)) return /\bMobile\b/u.test(ua) ? "phone" : "tablet";

  if (/\biPad\b/u.test(ua) || (/\bMacintosh\b/u.test(ua) && touch > 1)) return "tablet";

  return "desktop";
}

function resolveSessionId(): string {
  try {
    const existing = sessionStorage.getItem(SESSION_KEY);

    if (existing && Schema.is(UuidV4)(existing)) return existing;

    const fresh = crypto.randomUUID();
    sessionStorage.setItem(SESSION_KEY, fresh);

    return fresh;
  } catch {
    return crypto.randomUUID();
  }
}

function isSensitiveRoute(pathname: string): boolean {
  return (
    pathname.startsWith("/auth") ||
    pathname.startsWith("/settings") ||
    pathname.startsWith("/admin") ||
    pathname.startsWith("/subscribe") ||
    pathname.startsWith("/saved-searches") ||
    pathname.startsWith("/unsubscribe")
  );
}

function experimentForEvent(event: BuyerEvent): ExperimentId {
  if (
    event.event === "yard_puller_cta_exposed" ||
    event.event === "yard_puller_cta_clicked" ||
    event.event === "puller_profile_saved" ||
    event.event === "bounty_posted" ||
    event.event === "bounty_offer_sent"
  ) {
    return "yard_puller_cta_v1";
  }

  if (
    event.event === "pricing_viewed" ||
    event.event === "upgrade_modal_opened" ||
    event.event === "signup_viewed" ||
    event.event === "signup_completed" ||
    event.event === "sign_in_completed" ||
    event.event === "subscribe_viewed" ||
    event.event === "checkout_started" ||
    event.event === "saved_search_dialog_opened" ||
    event.event === "saved_search_created" ||
    event.event === "saved_search_failed" ||
    event.event === "quick_save_card_shown" ||
    event.event === "quick_save_card_dismissed" ||
    event.event === "quick_save_card_edit_clicked"
  ) {
    return "trial_proof_geo_v1";
  }

  if (
    event.event === "trial_cta_clicked" &&
    (event.properties.source_page === "pricing" ||
      event.properties.source_page === "home" ||
      event.properties.source_page === "search_upgrade" ||
      event.properties.source_page === "search_modal")
  ) {
    return "trial_proof_geo_v1";
  }

  return "inline_alert_cta_v1";
}

function enrichWithExperiment(event: BuyerEvent): BuyerEvent {
  if (event.event === "web_vital") return event;

  if (event.properties.experiment_id && event.properties.variant) return event;

  const assignments = Experiments.readDocumentAssignments();
  const primary = Experiments.primaryExperiment(assignments, experimentForEvent(event));

  const merged = decode({
    event: event.event,
    properties: {
      ...event.properties,
      experiment_id: event.properties.experiment_id ?? primary.experiment_id,
      variant: event.properties.variant ?? primary.variant,
    },
  });

  return Option.isSome(merged) ? merged.value : event;
}

function attachDomFunnelObservers(send: (event: BuyerEvent) => void) {
  const seen = new WeakSet<Element>();

  const observeCta = (element: Element) => {
    if (seen.has(element)) return;

    const surface = element.getAttribute("data-exp-surface");

    if (!Schema.is(AlertSurface)(surface)) return;

    seen.add(element);
    send({
      event: "alert_cta_shown",
      properties: { surface },
    });
  };

  const ctas = Array.from(document.querySelectorAll("[data-exp-cta][data-exp-surface]"));

  if (ctas.length > 0) {
    if ("IntersectionObserver" in window) {
      const observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;

            observeCta(entry.target);
            observer.unobserve(entry.target);
          }
        },
        { threshold: 0.25 },
      );

      for (const cta of ctas) observer.observe(cta);
    } else {
      for (const cta of ctas) observeCta(cta);
    }
  }

  const pullerMarker = document.querySelector<HTMLElement>(
    '[data-exp-yard-puller="yard_puller_cta_v1"], [data-puller-cta="yard_puller_cta_v1"]',
  );

  if (pullerMarker) {
    send({
      event: "yard_puller_cta_exposed",
      properties: {
        has_chain:
          pullerMarker.dataset.expHasChain === "true" ||
          pullerMarker.dataset.pullerHasChain === "true",
      },
    });
  }

  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;

    const pullerLink = event.target.closest<HTMLElement>(
      '[data-puller-click="yard_puller_cta_v1"]',
    );

    if (pullerLink) {
      send({
        event: "yard_puller_cta_clicked",
        properties: {
          has_chain: pullerLink.dataset.pullerHasChain === "true",
        },
      });
    }

    const actionLink = event.target.closest<HTMLElement>("[data-cro-action][data-cro-surface]");

    if (actionLink) {
      const action = actionLink.dataset.croAction;
      const surface = actionLink.dataset.croSurface;

      if (Schema.is(AlertAction)(action) && Schema.is(AlertSurface)(surface)) {
        send({
          event: "alert_cta_clicked",
          properties: { surface, cta_action: action },
        });
      }
    }

    const pricingLink = event.target.closest<HTMLElement>(
      "[data-pricing-source][data-pricing-location]",
    );

    if (pricingLink) {
      const source = pricingLink.dataset.pricingSource;
      const location = pricingLink.dataset.pricingLocation;
      const tier = pricingLink.dataset.pricingTier;
      const interval = pricingLink.dataset.pricingInterval;

      if (Schema.is(PricingSource)(source) && Schema.is(PricingLocation)(location)) {
        const resolvedTier = Schema.is(PricingTier)(tier) ? tier : "free";

        send({
          event: "trial_cta_clicked",
          properties: {
            source_page: source,
            tier: resolvedTier,
            ...(Schema.is(PricingInterval)(interval) ? { interval } : undefined),
            cta_location: location,
          },
        });
      }
    }

    const affiliateLink = event.target.closest<HTMLElement>(
      "[data-affiliate-partner][data-affiliate-surface]",
    );

    if (affiliateLink) {
      const partner = affiliateLink.dataset.affiliatePartner;
      const surface = affiliateLink.dataset.affiliateSurface;

      if (partner === "ebay_motors" && Schema.is(AlertSurface)(surface)) {
        send({
          event: "affiliate_fallback_clicked",
          properties: {
            surface,
            partner: "ebay_motors",
            has_vehicle_context: affiliateLink.dataset.affiliateHasVehicle === "true",
          },
        });
      }
    }
  });
}

function startDeferredPostHogSession(token: string, host: string | undefined, sessionId: string) {
  if (!host || !POSTHOG_HOSTS.has(host) || isSensitiveRoute(window.location.pathname)) return;

  let loaded = false;

  const boot = () => {
    if (loaded || !permitsAnalytics(token)) return;

    loaded = true;
    const assignments = Experiments.readDocumentAssignments();

    void import("posthog-js")
      .then(({ default: posthog }) => {
        if (!permitsAnalytics(token)) return;

        posthog.init(token, {
          api_host: host,
          defaults: "2026-01-30",
          person_profiles: "identified_only",
          persistence: "memory",
          bootstrap: { distinctID: sessionId },
          autocapture: true,
          capture_pageview: true,
          capture_pageleave: true,
          capture_dead_clicks: true,
          enable_heatmaps: true,
          disable_session_recording: false,
          session_recording: {
            maskAllInputs: true,
            maskTextSelector: "[data-ph-mask]",
          },
          disable_surveys: true,
          advanced_disable_feature_flags: true,
          respect_dnt: true,
        });

        posthog.register({
          experiment_id: "inline_alert_cta_v1",
          variant: assignments.inline_alert_cta_v1,
          exp_inline_alert_cta_v1: assignments.inline_alert_cta_v1,
          exp_trial_proof_geo_v1: assignments.trial_proof_geo_v1,
          exp_yard_puller_cta_v1: assignments.yard_puller_cta_v1,
        });
      })
      .catch(() => undefined);
  };

  const triggers = ["pointerdown", "keydown", "touchstart", "scroll"];

  const startOnce = () => {
    for (const trigger of triggers) window.removeEventListener(trigger, startOnce);

    boot();
  };

  for (const trigger of triggers)
    window.addEventListener(trigger, startOnce, { once: true, passive: true });

  const afterLoad = () => window.setTimeout(startOnce, 5000);

  if (document.readyState === "complete") afterLoad();
  else window.addEventListener("load", afterLoad, { once: true });
}

// A tab-scoped anonymous session UUID stitches funnel events across pages without cookies or PII.
export function startBuyerTelemetry(token: string, route: TelemetryRoute, host?: string) {
  IntentDrafts.installNavigationCapture();

  if (!token || started) return;

  started = true;
  const landing = route === "/search" ? takeLandingSubmission(token, Date.now()) : undefined;

  if (!permitsAnalytics(token)) return;

  const sessionId = resolveSessionId();

  const send = (event: BuyerEvent, id: string = sessionId) => {
    if (!permitsAnalytics(token)) return;

    const payload = enrichWithExperiment(event);

    void fetch("/api/buyer-telemetry", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ documentId: id, ...payload }),
      keepalive: true,
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
    }).catch(() => undefined);
  };

  if (landing) send({ event: landing.event, properties: landing.properties }, landing.documentId);

  const pendingDiscordSignup = !window.location.pathname.startsWith("/auth/")
    ? peekPendingDiscordSignup(Date.now())
    : null;

  if (pendingDiscordSignup) {
    clearPendingDiscordSignup();
    void readSessionAccount().then((account) => {
      if (!account || !permitsAnalytics(token)) return;

      if (pendingDiscordSignup.mode === "sign-in") {
        send({
          event: "sign_in_completed",
          properties: {
            method: "discord",
            source: pendingDiscordSignup.source,
          },
        });

        return;
      }

      send({
        event: "signup_completed",
        properties: {
          method: "discord",
          has_trial_intent: pendingDiscordSignup.hasTrialIntent,
          source: pendingDiscordSignup.source,
        },
      });
    });
  }

  window.addEventListener("analytics:capture", (e) => {
    if (!(e instanceof CustomEvent)) return;

    const value = decode(e.detail);

    if (Option.isNone(value) || !permitsAnalytics(token)) return;

    if (
      route === "/" &&
      value.value.event === "landing_search_submitted" &&
      holdLandingSubmission(token, { ...value.value, documentId: sessionId, at: Date.now() })
    )
      return;

    send(value.value);
  });

  attachDomFunnelObservers(send);
  startDeferredPostHogSession(token, host, sessionId);

  if ((route !== "/" && route !== "/search") || Math.random() >= 0.5) return;

  const browser = browserFamily(navigator.userAgent),
    device = deviceClass(navigator.userAgent, navigator.maxTouchPoints);

  let settled = false;
  const queued: BuyerEvent[] = [];

  const flush = () => {
    settled = true;

    for (const event of queued.splice(0)) send(event);
  };

  // Production starts deferred delivery on interaction or five seconds after load.
  const triggers = ["pointerdown", "keydown", "touchstart", "scroll"];

  const settledOnce = () => {
    if (settled) return;

    for (const trigger of triggers) window.removeEventListener(trigger, settledOnce);
    flush();
  };

  for (const trigger of triggers)
    window.addEventListener(trigger, settledOnce, { once: true, passive: true });
  const afterLoad = () => window.setTimeout(settledOnce, 5000);

  if (document.readyState === "complete") afterLoad();
  else window.addEventListener("load", afterLoad, { once: true });
  void import("web-vitals")
    .then(({ onLCP, onINP, onCLS, onFCP, onTTFB }) => {
      for (const observe of [onLCP, onINP, onCLS, onFCP, onTTFB])
        observe(({ name, value, rating }) => {
          const event = decode({
            event: "web_vital",
            properties: {
              metric: name,
              value: name === "CLS" ? Math.round(value * 1000) / 1000 : Math.round(value),
              rating,
              route,
              browser,
              device,
            },
          });

          if (Option.isNone(event)) return;

          if (settled) send(event.value);
          else queued.push(event.value);
        });
    })
    .catch(() => undefined);
}
