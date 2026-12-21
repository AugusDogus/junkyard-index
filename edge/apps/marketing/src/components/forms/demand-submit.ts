import { Result, Schema } from "effect";

export type DemandKind = "pro-waitlist" | "part-pull-request" | "puller-signup";

const accepted = Schema.Struct({ id: Schema.String.check(Schema.isUUID(4)) });
const serviceError = Schema.Struct({ error: Schema.NonEmptyString });

const textField = (form: FormData, key: string) => {
  const value = form.get(key);

  return Schema.is(Schema.String)(value) ? value.trim() : "";
};

const optionalField = (form: FormData, key: string) => {
  const value = textField(form, key);

  return value ? value : undefined;
};

function payloadFor(kind: DemandKind, form: FormData) {
  if (kind === "pro-waitlist") {
    return {
      email: textField(form, "email"),
      role: textField(form, "role"),
      targetPrice: textField(form, "targetPrice"),
      topFeature: textField(form, "topFeature"),
      donorFocus: optionalField(form, "donorFocus"),
      sourcePage: textField(form, "sourcePage") || "pro",
    };
  }

  if (kind === "part-pull-request") {
    return {
      requesterName: textField(form, "requesterName"),
      requesterEmail: textField(form, "requesterEmail"),
      vehicleSummary: textField(form, "vehicleSummary"),
      partNeeded: textField(form, "partNeeded"),
      destinationZip: textField(form, "destinationZip"),
      budgetRange: textField(form, "budgetRange"),
      deliveryPreference: textField(form, "deliveryPreference"),
      referenceVin: optionalField(form, "referenceVin"),
      notes: optionalField(form, "notes"),
    };
  }

  return {
    name: textField(form, "name"),
    email: textField(form, "email"),
    homeZip: textField(form, "homeZip"),
    metroArea: textField(form, "metroArea"),
    frequentYards: textField(form, "frequentYards"),
    canShip: form.get("canShip") === "on",
    specialties: optionalField(form, "specialties"),
  };
}

export async function submitDemand(kind: DemandKind, form: FormData) {
  const fallback = "Unable to submit right now. Please check your details and try again.";

  try {
    const response = await fetch("/api/" + kind, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payloadFor(kind, form)),
    });

    const wire: unknown = await response.json();

    if (response.ok && Schema.is(accepted)(wire)) return { kind: "success" } as const;
    const error = Schema.decodeUnknownResult(serviceError)(wire);

    return {
      kind: "error",
      message: Result.isSuccess(error) ? error.success.error : fallback,
    } as const;
  } catch {
    return { kind: "error", message: fallback } as const;
  }
}
