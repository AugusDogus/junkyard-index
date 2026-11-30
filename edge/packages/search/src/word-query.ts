// Input terms use the SearchSpec ASCII word schema. Only the last term is a prefix.
export function wordQuery(term: string, prefix: boolean) {
  const suffix = prefix ? ":*" : "";
  const exact = term + suffix;

  if (term.length < 3 || /^[0-9]+$/u.test(term)) return { exact, interior: null, all: exact };

  const inner = new Set<string>();

  for (let i = 1; i < term.length; i++) inner.add(term.slice(0, i) + term.slice(i + 1) + suffix);
  const leading = term.slice(1) + suffix;
  const alternatives = new Set([exact, ...inner, leading]);

  return {
    exact,
    interior: "(" + [...inner].join(" | ") + ")",
    all: "(" + [...alternatives].join(" | ") + ")",
  };
}
