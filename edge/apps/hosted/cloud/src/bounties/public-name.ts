/**
 * The name other people see, such as "Sam P.". Without one, or with an email address in its place, it is
 * the fallback, usually their role: a public name must never come from an email.
 */
export function publicName(name: string | null, fallback: "Buyer" | "Puller" | "") {
  const cleaned = name?.trim() ?? "";

  if (!cleaned || /\S@\S/u.test(cleaned)) return fallback;

  const [first = cleaned, second] = cleaned.split(/\s+/u);

  return second === undefined ? cleaned.slice(0, 40) : `${first} ${second[0] ?? ""}.`;
}
