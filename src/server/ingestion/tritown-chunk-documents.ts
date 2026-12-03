import { parseTritownContext } from "./tritown-parser";
import { tritownPagePath } from "./tritown-target";
import { TRITOWN_ORIGIN } from "./tritown-yard-metadata";

/** Each resumed chunk obtains a fresh nonce from its own directory response. */
export function validateTritownChunkDocuments(
  attempts: readonly { target: string; document: { text: string } | null }[],
  pagesBefore: number,
  pagesAfter: number,
) {
  const completed = attempts.filter((attempt) => attempt.document !== null);
  const [directory, ...pages] = completed;
  if (
    directory?.target !== TRITOWN_ORIGIN + "/cars/" ||
    !directory.document ||
    pages.length === 0 ||
    pages.length !== pagesAfter - pagesBefore
  )
    throw new Error(
      "TriTown checkpoint requires one directory followed by every accepted catalog page.",
    );
  const { nonce } = parseTritownContext(directory.document.text);
  for (const [index, page] of pages.entries()) {
    if (
      page.target !==
      TRITOWN_ORIGIN + tritownPagePath(pagesBefore + index + 1, nonce)
    )
      throw new Error(
        "TriTown checkpoint catalog order or directory nonce differs from the accepted page range.",
      );
  }
}
