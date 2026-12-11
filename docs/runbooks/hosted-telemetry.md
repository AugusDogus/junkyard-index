# Hosted telemetry

The Marketing, API, Dashboard and Account Workers export failures through the Cloudflare Sentry SDK. Events identify the Worker operation, failure class, release and stage. Request URLs, exception text, SQL, stack arguments, cookies and account details are excluded.

Astro landing searches and completed or empty TanStack buyer searches use their existing PostHog event names. The browser sends query length and result count. A document-scoped anonymous UUID groups readings for one page load. The landing form carries its aggregate submission through the navigation in tab storage for up to 30 seconds so WebKit can deliver it after the search page opens. The landing and search routes sample 50% of loads for LCP, INP, CLS, FCP and TTFB. Samples carry the route template, browser family and device class. Browser opt-out, Do Not Track and Global Privacy Control suppress capture.

## Stage configuration

All telemetry defaults off. The parallel stage supplies zero analytics bindings, including when production credentials are present. Local verification uses a loopback collector.

| Alchemy stage | Opt-in environment |
| --- | --- |
| verification | `JUNKYARD_TELEMETRY_ENABLED=true`, `JUNKYARD_TELEMETRY_RELEASE`, `JUNKYARD_TELEMETRY_LOCAL_PORT` |
| production | `JUNKYARD_TELEMETRY_ENABLED=true`, `JUNKYARD_TELEMETRY_RELEASE`, `JUNKYARD_PRODUCTION_SENTRY_DSN`, `JUNKYARD_PRODUCTION_POSTHOG_TOKEN`, `JUNKYARD_PRODUCTION_POSTHOG_HOST` |

Production accepts the Junkyard Index Sentry project DSN and PostHog project token supplied by its operator. Supported PostHog ingest origins are `https://us.i.posthog.com` and `https://eu.i.posthog.com`. The browser build uses the public PostHog token to honor existing opt-out storage. Submissions go to the same-origin Marketing Worker. Production exports require the public Junkyard Index host. Requests carrying an oracle authorization header produce zero PostHog events.

Run `bun test apps/hosted/cloud/src/telemetry` from `edge/` for the loopback transport and privacy checks. This change creates no provider resources and adds $0/month fixed cost. Enabled production exports consume the configured projects' quotas. The existing 5,400 monthly pageview estimate implies at most 13,500 sampled vital events at five readings per sampled pageview, before limiting to these two routes.
