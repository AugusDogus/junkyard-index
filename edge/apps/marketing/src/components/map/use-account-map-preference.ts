import { AccountMapPreference } from "@junkyard-index/inventory/map-location";
import { Option, Schema } from "effect";
import { useEffect, useState } from "react";

const decodePreference = Schema.decodeUnknownOption(Schema.fromJsonString(AccountMapPreference));

export function useAccountMapPreference() {
  const [preference, setPreference] = useState<typeof AccountMapPreference.Type>(null);

  useEffect(() => {
    let controller: AbortController | undefined;
    let freshUntil = 0;

    async function refresh() {
      if (document.visibilityState === "hidden" || Date.now() < freshUntil) return;

      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;

      try {
        const response = await fetch("/api/map/location-preference", { signal, cache: "no-store" });

        if (!response.ok) return;

        const result = decodePreference(await response.text());

        if (!signal.aborted && Option.isSome(result)) {
          setPreference(result.value);
          freshUntil = Date.now() + 30_000;
        }
      } catch {
        // The local preference and approximate location remain usable while offline.
      }
    }

    void refresh();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", refresh);

    return () => {
      controller?.abort();
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("online", refresh);
    };
  }, []);

  return preference;
}
