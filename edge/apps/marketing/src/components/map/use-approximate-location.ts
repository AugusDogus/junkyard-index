import { Option } from "effect";
import { useEffect, useState } from "react";
import { VisitorLocation } from "./map-location.ts";
import type { YardLocation } from "./yard-directory.ts";

/**
 * The visitor's city-level location from their IP, or null until it arrives
 * or when there is none. It only orders the yard directory, so a failed
 * request leaves the directory in its default order.
 */
export function useApproximateLocation(): YardLocation | null {
  const [location, setLocation] = useState<YardLocation | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/visitor-location", { signal: controller.signal })
      .then((response) => (response.ok ? response.text() : ""))
      .then((body) => {
        const parsed = VisitorLocation(body);
        setLocation(Option.isSome(parsed) ? parsed.value.location : null);
      })
      .catch(() => {
        // Aborted on unmount, or offline: the default order stands.
      });

    return () => controller.abort();
  }, []);

  return location;
}
