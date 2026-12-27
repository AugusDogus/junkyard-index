import { picture, type StandInCar, type StandInSize } from "./picture.ts";

export { domId } from "./drawing-id.ts";

export type { StandInCar } from "./picture.ts";

/**
 * The shapes this page's pictures point at, each once. Keep it mounted for as long as any picture
 * that uses it.
 */
export function StandInArt({ art }: { readonly art: Readonly<Record<string, string>> }) {
  const markup = Object.values(art).join("");

  return markup ? (
    <div
      className="si-art"
      dangerouslySetInnerHTML={{ __html: `<svg aria-hidden="true"><defs>${markup}</defs></svg>` }}
    />
  ) : null;
}

/** A drawn picture for a car the yard has not photographed. Fills its parent. */
export function StandIn({
  car,
  size = "card",
}: {
  readonly car: StandInCar;
  readonly size?: StandInSize;
}) {
  const { label, markup } = picture(car, size);

  return (
    <>
      <span
        role="img"
        aria-label={label}
        className="si-tile"
        dangerouslySetInnerHTML={{ __html: markup }}
      />
      {/* Too small to read in a yard row, where the same words are the picture's name. */}
      {size !== "thumb" && (
        <span aria-hidden="true" className="si-label">
          No photo from the yard
        </span>
      )}
    </>
  );
}
