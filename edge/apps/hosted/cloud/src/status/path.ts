import { IngestionSource } from "@junkyard-index/inventory/source";
import { Schema } from "effect";

export type StatusPath =
  | { readonly kind: "sources" | "search" | "alerts" | "provider-links" }
  | { readonly kind: "provider"; readonly source: IngestionSource | undefined };

export function statusPath(path: string): StatusPath | undefined {
  if (path === "/api/status") return { kind: "sources" };

  if (path === "/api/status/search") return { kind: "search" };

  if (path === "/api/status/alerts") return { kind: "alerts" };

  if (path === "/api/status/provider-links") return { kind: "provider-links" };

  const segment = /^\/api\/status\/([^/]+)$/u.exec(path)?.[1];

  if (segment === undefined) return;

  try {
    const source = decodeURIComponent(segment);

    return { kind: "provider", source: Schema.is(IngestionSource)(source) ? source : undefined };
  } catch {
    return { kind: "provider", source: undefined };
  }
}
