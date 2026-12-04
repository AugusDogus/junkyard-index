import { gopullitPageNumber } from "./gopullit-pages";

type PageAttempt = { target: string; document: { text: string } | null };

// Concurrent requests may finish out of order. Each successful catalog page
// has one original body. Empty lookahead pages stay in the physical archive.
export function validateGopullitChunkDocuments(
  attempts: readonly PageAttempt[],
  before: number,
  after: number,
  final: boolean,
) {
  const lengths = new Map<number, number>();
  for (const attempt of attempts) {
    if (!attempt.document) continue;
    const page = gopullitPageNumber(attempt.target);
    const records: unknown = JSON.parse(attempt.document.text);
    if (
      page === null ||
      lengths.has(page) ||
      !Array.isArray(records) ||
      records.length > 10
    )
      throw new Error(
        "Go Pull-It checkpoint contains an invalid or repeated catalog page.",
      );
    lengths.set(page, records.length);
  }
  if (
    attempts.some(
      (a) => !a.document && !lengths.has(gopullitPageNumber(a.target) ?? -1),
    )
  )
    throw new Error(
      "Go Pull-It sent a page request without a winning response in this checkpoint.",
    );
  let terminal = false;
  for (let page = before + 1; page <= before + lengths.size; page++) {
    const length = lengths.get(page);
    if (
      length === undefined ||
      page <= after !== length > 0 ||
      (terminal && length > 0)
    )
      throw new Error(
        "Go Pull-It checkpoint has a gap or records beyond its terminal page.",
      );
    if (length < 10) terminal = true;
  }
  if (
    !lengths.size ||
    after < before ||
    after > before + lengths.size ||
    terminal !== final
  )
    throw new Error(
      "Go Pull-It checkpoint does not account for its page totals and terminal response.",
    );
}
