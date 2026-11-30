import { Option, Schema } from "effect";
import { holdLandingSubmission, takeLandingSubmission } from "./landing-submission.ts";
import { BuyerEvent } from "./buyer-events.ts";

const decode = Schema.decodeUnknownOption(BuyerEvent, { onExcessProperty: "error" });

type Route = "/" | "/search";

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

const denied = new Set(["0", "false", "no", '"0"', '"false"', '"no"']);

function permitsAnalytics(token: string) {
  if (
    ["1", "true", "yes"].includes(navigator.doNotTrack ?? "") ||
    ("globalPrivacyControl" in navigator && navigator.globalPrivacyControl === true)
  )
    return false;
  const key = "__ph_opt_in_out_" + token;

  try {
    return (
      !denied.has(localStorage.getItem(key) ?? "") &&
      !document.cookie.split(";").some((item) => {
        const cookie = item.trim();

        return (
          cookie.startsWith(key + "=") &&
          denied.has(decodeURIComponent(cookie.slice(key.length + 1)))
        );
      })
    );
  } catch {
    return false;
  }
}

// A fresh anonymous document ID connects readings on this page without an account or a cross-page visitor identifier.
export function startBuyerTelemetry(token: string, route: Route) {
  if (!token) return;
  const landing = route === "/search" ? takeLandingSubmission(token, Date.now()) : undefined;

  if (!permitsAnalytics(token)) return;
  const documentId = crypto.randomUUID();

  const send = (event: BuyerEvent, id: string = documentId) => {
    if (!permitsAnalytics(token)) return;
    void fetch("/api/buyer-telemetry", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ documentId: id, ...event }),
      keepalive: true,
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
    }).catch(() => undefined);
  };

  if (landing) send({ event: landing.event, properties: landing.properties }, landing.documentId);
  window.addEventListener("analytics:capture", (e) => {
    if (!(e instanceof CustomEvent)) return;
    const value = decode(e.detail);

    if (Option.isNone(value) || !permitsAnalytics(token)) return;

    if (
      route === "/" &&
      value.value.event === "landing_search_submitted" &&
      holdLandingSubmission(token, { ...value.value, documentId, at: Date.now() })
    )
      return;
    send(value.value);
  });

  if (Math.random() >= 0.5) return;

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
