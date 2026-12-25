import { SearchLocationPreference } from "@junkyard-index/inventory/map-location";
import { Effect, Result, Schema } from "effect";
import { useEffect, useRef, useState } from "react";

const lat = Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 }));
const lng = Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 }));
const zip = Schema.String.check(Schema.isPattern(/^\d{5}$/));
const Place = Schema.Struct({ lat, lng, label: Schema.String });

const AccountLocationEnvelope = Schema.Struct({
  location: Schema.Union([
    Schema.Struct({
      mode: Schema.Literal("auto"),
      zipCode: Schema.Null,
      lat: Schema.Null,
      lng: Schema.Null,
    }),
    Schema.Struct({
      mode: Schema.Literal("zip"),
      zipCode: Schema.NullOr(Schema.String),
      lat: Schema.NullOr(Schema.Number),
      lng: Schema.NullOr(Schema.Number),
    }),
  ]),
});

export type Preference = typeof SearchLocationPreference.Type;

export type LocationHydrationAction =
  | { readonly kind: "noop" }
  | { readonly kind: "use_stored"; readonly location: Preference }
  | { readonly kind: "fetch_account" };

export function resolveLocationHydration({
  place,
  signedIn,
  readStored,
}: {
  readonly place: Preference | null;
  readonly signedIn: boolean;
  readonly readStored: () => Preference | null;
}): LocationHydrationAction {
  if (place !== null) return { kind: "noop" };

  const stored = readStored();

  if (stored) return { kind: "use_stored", location: stored };

  if (signedIn) return { kind: "fetch_account" };

  return { kind: "noop" };
}

const storageKey = "junkyard-index:location-preference";

export function readLocation(): Preference | null {
  try {
    const value = localStorage.getItem(storageKey);

    if (!value) return null;

    return Result.getOrNull(
      Schema.decodeUnknownResult(Schema.fromJsonString(SearchLocationPreference))(value),
    );
  } catch {
    return null;
  }
}

export function writeLocation(value: Preference): boolean {
  try {
    localStorage.setItem(storageKey, JSON.stringify(value));

    return true;
  } catch {
    return false;
  }
}

export async function fetchAccountLocation(signal: AbortSignal): Promise<Preference | null> {
  try {
    const response = await fetch("/api/dashboard/settings", {
      credentials: "same-origin",
      headers: { accept: "application/json" },
      signal,
    });

    if (!response.ok) return null;

    const raw: unknown = await response.json();
    const decoded = Schema.decodeUnknownResult(AccountLocationEnvelope)(raw);

    if (Result.isFailure(decoded)) return null;

    const loc = decoded.success.location;

    if (
      loc.mode === "zip" &&
      loc.zipCode !== null &&
      loc.lat !== null &&
      loc.lng !== null &&
      Schema.is(zip)(loc.zipCode) &&
      Schema.is(lat)(loc.lat) &&
      Schema.is(lng)(loc.lng)
    ) {
      return { mode: "zip", zipCode: loc.zipCode, lat: loc.lat, lng: loc.lng };
    }

    return { mode: "auto", zipCode: null, lat: null, lng: null };
  } catch {
    return null;
  }
}

async function persistAccountLocation(value: Preference): Promise<void> {
  try {
    await fetch("/api/dashboard/settings", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        value.mode === "zip"
          ? { kind: "update_location", mode: "zip", zipCode: value.zipCode }
          : { kind: "update_location", mode: "auto" },
      ),
    });
  } catch {
    // Local preference is already applied; ignore background sync failures.
  }
}

async function lookup(zipCode: string, signal: AbortSignal) {
  const request = Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: () => fetch("/api/dashboard/zip?zip=" + zipCode, { signal }),
      catch: () => "Could not verify that ZIP code right now.",
    });

    if (!response.ok)
      return yield* Effect.fail(
        response.status === 400 || response.status === 404
          ? "Enter a valid 5-digit US ZIP code."
          : "Could not verify that ZIP code right now.",
      );

    const raw: unknown = yield* Effect.tryPromise({
      try: () => response.json(),
      catch: () => "Could not verify that ZIP code right now.",
    });

    return yield* Schema.decodeUnknownEffect(Place)(raw).pipe(
      Effect.mapError(() => "Could not verify that ZIP code right now."),
    );
  });

  return Effect.runPromise(Effect.result(request));
}

export function DistanceLocation({
  saved,
  signedIn = false,
  onClose,
  onApply,
}: {
  saved: Preference | null;
  signedIn?: boolean;
  onClose(): void;
  onApply(value: Preference): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const active = useRef<AbortController | null>(null);
  const [mode, setMode] = useState<Preference["mode"]>(saved?.mode ?? "auto");
  const [zipCode, setZipCode] = useState(saved?.zipCode ?? "");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();

    return () => {
      active.current?.abort();
      element?.close();
    };
  }, []);

  async function save() {
    if (pending) return;
    let value: Preference = { mode: "auto", lat: null, lng: null, zipCode: null };

    if (mode === "zip") {
      if (!Schema.is(zip)(zipCode)) {
        setError("Enter a valid 5-digit US ZIP code.");

        return;
      }

      const controller = new AbortController();
      active.current = controller;
      setPending(true);
      const result = await lookup(zipCode, controller.signal);

      if (controller.signal.aborted) return;

      setPending(false);

      if (Result.isFailure(result)) {
        setError(result.failure);

        return;
      }

      value = { mode: "zip", zipCode, lat: result.success.lat, lng: result.success.lng };
    }

    if (!writeLocation(value)) {
      setError("Could not save your location in this browser. Allow site storage and try again.");

      return;
    }

    if (signedIn) void persistAccountLocation(value);

    onApply(value);
  }

  return (
    <dialog
      className="guest-location-dialog"
      ref={dialog}
      onCancel={onClose}
      aria-labelledby="distance-title"
    >
      <h2 id="distance-title">Distance Location</h2>
      <p>
        Choose a location for nearby inventory. The radius works with any sort, including Newest
        First.
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label>
          <input type="radio" checked={mode === "auto"} onChange={() => setMode("auto")} />
          Automatic
        </label>
        <p>Approximate location based on your IP address</p>
        <label>
          <input type="radio" checked={mode === "zip"} onChange={() => setMode("zip")} />
          ZIP code
        </label>
        <p>Enter a ZIP code for precise distance results</p>
        {mode === "zip" && (
          <input
            aria-label="ZIP code"
            inputMode="numeric"
            autoComplete="postal-code"
            pattern="[0-9]{5}"
            maxLength={5}
            required
            placeholder="e.g. 90210"
            value={zipCode}
            onChange={(e) => setZipCode(e.target.value)}
          />
        )}
        {error && <p role="alert">{error}</p>}
        <div className="guest-dialog-actions">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="guest-btn-primary" disabled={pending}>
            {pending ? "Saving..." : "Save location"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
