import { Effect, Result, Schema } from "effect";
import { useEffect, useRef, useState } from "react";

const lat = Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 }));
const lng = Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 }));
const zip = Schema.String.check(Schema.isPattern(/^\d{5}$/));
const Place = Schema.Struct({ lat, lng, label: Schema.String });

const Preference = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("auto"),
    zipCode: Schema.Null,
    lat: Schema.Null,
    lng: Schema.Null,
  }),
  Schema.Struct({ mode: Schema.Literal("zip"), zipCode: zip, lat, lng }),
]);

export type Preference = typeof Preference.Type;

const storageKey = "junkyard-index:location-preference";

export function readLocation(): Preference | null {
  try {
    const value = localStorage.getItem(storageKey);

    if (!value) return null;

    return Result.getOrNull(Schema.decodeUnknownResult(Schema.fromJsonString(Preference))(value));
  } catch {
    return null;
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
  onClose,
  onApply,
}: {
  saved: Preference | null;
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

    try {
      localStorage.setItem(storageKey, JSON.stringify(value));
    } catch {
      setError("Could not save your location in this browser. Allow site storage and try again.");

      return;
    }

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
        <div>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" disabled={pending}>
            {pending ? "Saving..." : "Save location"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
