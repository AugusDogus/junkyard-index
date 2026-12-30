import { Schema } from "effect";

const VitalMetric = Schema.Literals(["LCP", "CLS", "INP", "FCP", "TTFB"]);
const VitalRating = Schema.Literals(["good", "needs-improvement", "poor"]);
const ViewerKind = Schema.Literals(["guest", "free", "lite", "full", "unconfirmed"]);

const AlertSurface = Schema.Literals([
  "search_zero",
  "search_thin",
  "model_page",
  "yard_page",
  "yard_header",
]);

const count = Schema.Natural;

export const BuyerEvent = Schema.Union([
  Schema.Struct({
    event: Schema.Literal("landing_search_submitted"),
    properties: Schema.Struct({
      source_page: Schema.Literal("home"),
      submit_source: Schema.Literal("typed"),
      query_length: count,
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("search_completed"),
    properties: Schema.Struct({
      query_length: count,
      result_count: count.check(Schema.isGreaterThan(0)),
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("search_empty"),
    properties: Schema.Struct({
      query_length: count,
      result_count: Schema.Literal(0),
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("search_performed"),
    properties: Schema.Struct({
      query_length: count,
      result_count: count,
      has_filters: Schema.Boolean,
      has_location: Schema.Boolean,
      viewer: ViewerKind,
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("search_zero_results"),
    properties: Schema.Struct({
      query_length: count,
      has_filters: Schema.Boolean,
      has_location: Schema.Boolean,
      extra_full_service_count: count,
      viewer: ViewerKind,
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("alert_cta_shown"),
    properties: Schema.Struct({
      surface: AlertSurface,
      result_count: Schema.optionalKey(count),
      has_location: Schema.optionalKey(Schema.Boolean),
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("alert_cta_clicked"),
    properties: Schema.Struct({
      surface: AlertSurface,
      cta_action: Schema.Literals(["start_trial", "save_search", "see_plans"]),
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("pricing_viewed"),
    properties: Schema.Struct({
      source_page: Schema.Literals(["pricing", "home"]),
      viewer: Schema.Literals(["guest", "account"]),
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("billing_interval_toggled"),
    properties: Schema.Struct({
      source_page: Schema.Literals(["pricing", "home", "subscribe", "search_modal"]),
      interval: Schema.Literals(["monthly", "annual"]),
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("upgrade_modal_opened"),
    properties: Schema.Struct({
      trigger_feature: Schema.Literals([
        "locked_filter",
        "filters_unlock",
        "advanced_search",
        "result_cap",
        "save_search",
        "alert_cta",
      ]),
      viewer: ViewerKind,
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("trial_cta_clicked"),
    properties: Schema.Struct({
      source_page: Schema.Literals([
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
      ]),
      tier: Schema.Literals(["free", "lite", "full"]),
      interval: Schema.optionalKey(Schema.Literals(["monthly", "annual"])),
      cta_location: Schema.Literals([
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
      ]),
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("checkout_started"),
    properties: Schema.Struct({
      tier: Schema.Literals(["lite", "full"]),
      interval: Schema.Literals(["monthly", "annual"]),
      provider: Schema.Literals(["stripe", "polar"]),
      source: Schema.optionalKey(Schema.Literals(["subscribe_page", "inline_modal"])),
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("signup_viewed"),
    properties: Schema.Struct({
      has_checkout_intent: Schema.Boolean,
      tier: Schema.optionalKey(Schema.Literals(["lite", "full"])),
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("signup_completed"),
    properties: Schema.Struct({
      method: Schema.Literals(["email", "discord"]),
      has_trial_intent: Schema.Boolean,
      source: Schema.optionalKey(Schema.Literals(["auth_page", "inline_modal"])),
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("sign_in_completed"),
    properties: Schema.Struct({
      method: Schema.Literals(["email", "discord"]),
      source: Schema.Literals(["auth_page", "inline_modal"]),
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("subscribe_viewed"),
    properties: Schema.Struct({
      tier: Schema.Literals(["lite", "full"]),
      interval: Schema.Literals(["monthly", "annual"]),
      overview: Schema.Literals([
        "none",
        "stripe-checkout",
        "checkout-paused",
        "active-lite",
        "active-full",
        "needs_attention",
        "unavailable",
      ]),
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("affiliate_fallback_clicked"),
    properties: Schema.Struct({
      surface: AlertSurface,
      partner: Schema.Literals(["ebay_motors"]),
      has_vehicle_context: Schema.Boolean,
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("nearby_bounty_pill_clicked"),
    properties: Schema.Struct({
      bounty_count: count,
      max_bounty_cents: count,
      radius_miles: count,
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("puller_profile_saved"),
    properties: Schema.Struct({
      has_yard_prefill: Schema.Boolean,
      is_new_profile: Schema.Boolean,
    }),
  }),
  /** A buyer or puller could not see the delivery details of a paid part. Also reported to Sentry. */
  Schema.Struct({
    event: Schema.Literal("bounty_details_failed"),
    properties: Schema.Struct({
      status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("bounty_posted"),
    properties: Schema.Struct({
      delivery_preference: Schema.Literals(["ship_to_me", "local_pickup", "either"]),
      bounty_cents: count,
      shipping_cents: count,
      has_preferred_yard: Schema.Boolean,
      has_reference_vin: Schema.Boolean,
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("bounty_offer_sent"),
    properties: Schema.Struct({
      offer_cents: count,
      shipping_cents: count,
      is_update: Schema.Boolean,
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("shipping_yards_shown"),
    properties: Schema.Struct({
      surface: Schema.Literals(["post_dialog", "open_bounty"]),
      yard_count: count,
      has_zip: Schema.Boolean,
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("shipping_yard_clicked"),
    properties: Schema.Struct({
      surface: Schema.Literals(["post_dialog", "open_bounty"]),
      action: Schema.Literals(["parts_link", "phone"]),
      source: Schema.Literals([
        "hollanderstores",
        "urgiis",
        "aviation",
        "beavers",
        "cars4parts",
        "hawaiiparts",
        "northwest",
        "jandj",
        "autorecycler",
      ]),
      rank: count,
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("saved_search_dialog_opened"),
    properties: Schema.Struct({
      tier: Schema.Literals(["free", "lite", "full", "unconfirmed"]),
      has_query: Schema.Boolean,
      has_filters: Schema.Boolean,
      source: Schema.Literals(["search_toolbar", "checkout_return", "inline_prompt", "direct_url"]),
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("saved_search_created"),
    properties: Schema.Struct({
      tier: Schema.Literals(["free", "lite", "full"]),
      has_query: Schema.Boolean,
      has_filters: Schema.Boolean,
      email_alerts_enabled: Schema.Boolean,
      discord_alerts_enabled: Schema.Boolean,
      source: Schema.optionalKey(Schema.Literal("settings_starter")),
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("saved_search_failed"),
    properties: Schema.Struct({
      tier: Schema.Literals(["free", "lite", "full", "unconfirmed"]),
      status: count,
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("quick_save_card_shown"),
    properties: Schema.Struct({
      source: Schema.Literals(["checkout_return", "first_save"]),
      has_query: Schema.Boolean,
      has_filters: Schema.Boolean,
      discord_ready: Schema.Boolean,
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("quick_save_card_dismissed"),
    properties: Schema.Struct({
      source: Schema.Literals(["checkout_return", "first_save"]),
      had_failure: Schema.Boolean,
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("quick_save_card_edit_clicked"),
    properties: Schema.Struct({
      source: Schema.Literals(["checkout_return", "first_save"]),
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("vehicle_listing_clicked"),
    properties: Schema.Struct({
      element: Schema.Literals(["title", "button"]),
      destination_kind: Schema.Literals(["inventory", "manual-search"]),
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("web_vital"),
    properties: Schema.Struct({
      metric: VitalMetric,
      rating: VitalRating,
      value: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      route: Schema.Literals(["/", "/search"]),
      browser: Schema.Literals(["safari", "chrome", "firefox", "edge", "samsung", "other"]),
      device: Schema.Literals(["phone", "tablet", "desktop"]),
    }),
  }),
]);

export type BuyerEvent = typeof BuyerEvent.Type;
