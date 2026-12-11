/**
 * A Kernel browser's top-level navigation to a Northwest make page, recorded
 * December 11, 2026 (headless, direct egress, Windows Chrome 142 user agent).
 * Cloudflare answers navigations under `/parts/` with a managed challenge
 * whose `Critical-CH` header makes Chrome restart the request once with the
 * client hints, which Playwright reports as a 307 to the same URL. The same
 * browser's same-origin in-page fetch of the page was served HTTP 200.
 */
export const northwestNavigationChallenge = (url: string) => ({
  restart: { status: 307, url, headers: { location: url } },
  challenge: {
    status: 403,
    url,
    headers: {
      "cf-mitigated": "challenge",
      "content-type": "text/html; charset=UTF-8",
      "critical-ch":
        "Sec-CH-UA-Bitness, Sec-CH-UA-Arch, Sec-CH-UA-Full-Version, Sec-CH-UA-Mobile, Sec-CH-UA-Model, Sec-CH-UA-Platform-Version, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform, Sec-CH-UA, UA-Bitness, UA-Arch, UA-Full-Version, UA-Mobile, UA-Model, UA-Platform-Version, UA-Platform, UA",
      server: "cloudflare",
    },
    body: '<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title></head><body></body></html>',
  },
});
