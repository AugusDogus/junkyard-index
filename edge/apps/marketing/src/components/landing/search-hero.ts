import { recordBuyerEvent } from "../../telemetry/record-buyer-event.ts";
import { LOCATION_PREFERENCE_STORAGE_KEY } from "../map/map-location.ts";

// The form and its links work as plain HTML until this runs, and without it.
const input = document.querySelector<HTMLInputElement>("#home-search");

input?.form?.addEventListener("submit", (event) => {
  event.preventDefault();
  const value = input.value.trim();
  recordBuyerEvent({
    event: "landing_search_submitted",
    properties: { source_page: "home", query_length: value.length, submit_source: "typed" },
  });
  window.location.assign(value ? "/search?q=" + encodeURIComponent(value) : "/search");
});

function hasSavedLocation() {
  try {
    return window.localStorage.getItem(LOCATION_PREFERENCE_STORAGE_KEY) !== null;
  } catch {
    // Storage may be disabled. The default link keeps the search location picker available.
    return false;
  }
}

const loadSavedNearby = () => import("./saved-nearby.ts");
const nearby = document.querySelector<HTMLAnchorElement>("a[data-nearby]");

if (hasSavedLocation()) void loadSavedNearby().catch(() => undefined);

nearby?.addEventListener("click", (event) => {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

  if (!hasSavedLocation()) return;
  event.preventDefault();
  void loadSavedNearby()
    .then(({ savedNearby }) => savedNearby())
    .catch(() => null)
    .then((href) => window.location.assign(href ?? nearby.href));
});
