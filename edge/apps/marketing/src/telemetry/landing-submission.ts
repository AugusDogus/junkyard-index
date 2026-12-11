import { Option, Schema } from "effect";
import { BuyerEvent } from "./buyer-events.ts";

const Receipt = Schema.fromJsonString(
  Schema.Struct({
    ...BuyerEvent.members[0].fields,
    documentId: Schema.String.check(Schema.isUUID(4)),
    at: Schema.Natural,
  }),
);

const decode = Schema.decodeUnknownOption(Receipt, { onExcessProperty: "error" });

type LandingStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const session = (): LandingStorage => sessionStorage;
const key = "junkyard-index:landing-submission:";

// WebKit may cancel a keepalive POST during the hero form's full document
// navigation. Carry only the reviewed aggregate into the new search document.
export function holdLandingSubmission(
  token: string,
  receipt: typeof Receipt.Type,
  storage = session,
) {
  try {
    storage().setItem(key + token, JSON.stringify(receipt));

    return true;
  } catch {
    return false;
  }
}

export function takeLandingSubmission(token: string, now: number, storage = session) {
  try {
    const tab = storage();
    const stored = tab.getItem(key + token);
    tab.removeItem(key + token);
    const receipt = decode(stored);

    if (Option.isNone(receipt) || now < receipt.value.at || now - receipt.value.at > 30000)
      return undefined;

    return receipt.value;
  } catch {
    return undefined;
  }
}
