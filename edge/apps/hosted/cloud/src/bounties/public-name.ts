import { hasContactDetails } from "@junkyard-index/hosted-cloud-web/contact-details";

const MAX_NAME = 200;

/**
 * The name other people see, such as "Sam P.". Without one, or with an email address in its place, it is
 * the fallback, usually their role: a public name must never come from an email, nor carry a phone number
 * or username past the check on what people write.
 */
export function publicName(name: string | null, fallback: "Buyer" | "Puller" | "") {
  // Accounts put no limit on a name, and every listed bounty checks one.
  const cleaned = name?.slice(0, MAX_NAME).trim() ?? "";

  const digits = cleaned.replace(/\D/gu, "").length;

  if (!cleaned || /\S@\S/u.test(cleaned) || digits >= 7 || hasContactDetails(cleaned))
    return fallback;

  const [first = cleaned, second] = cleaned.split(/\s+/u);

  return second === undefined ? cleaned.slice(0, 40) : `${first} ${second[0] ?? ""}.`;
}
