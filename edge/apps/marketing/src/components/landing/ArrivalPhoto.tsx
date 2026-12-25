import { YardPhotoRelay } from "@junkyard-index/inventory/photo-relay";
import { ImageOff } from "lucide-react";
import { siteOrigin } from "../../content/site-origin.ts";

// The photo is 256 or 304 px wide, on screens of up to 3x.
const widths = [256, 384, 640, 828, 1080];

// `we` keeps small originals from being enlarged, which adds bytes but no detail.
const resized = (url: string, width: number) =>
  "https://wsrv.nl/?" +
  new URLSearchParams({ url, w: String(width), we: "", q: "75", output: "webp" });

export function MissingPhoto() {
  return (
    <div className="bg-muted text-muted-foreground flex aspect-[4/3] w-full shrink-0 flex-col items-center justify-center gap-1.5 border-b text-xs">
      <ImageOff aria-hidden="true" className="size-5 opacity-70" />
      No photo
    </div>
  );
}

/** Static markup: arrival-photos.ts settles photos that load, stall or fail. */
function Photo({ src, eager }: { src: string; eager: boolean }) {
  const wsrv = YardPhotoRelay.wsrvSource(src, siteOrigin);

  const proxied =
    wsrv === null
      ? undefined
      : {
          "data-original": src,
          src: resized(wsrv, 640),
          srcSet: widths.map((width) => resized(wsrv, width) + " " + width + "w").join(", "),
          sizes: "(min-width: 640px) 304px, 256px",
        };

  return (
    <div className="bg-muted relative aspect-[4/3] w-full shrink-0 overflow-hidden border-b">
      <span
        aria-hidden="true"
        data-photo-loading
        className="bg-muted absolute inset-0 animate-pulse"
      />
      <img
        src={src}
        {...proxied}
        alt=""
        className="absolute inset-0 size-full object-cover"
        loading={eager ? "eager" : "lazy"}
        fetchPriority={eager ? "high" : "auto"}
        decoding="async"
      />
    </div>
  );
}

export function ArrivalPhoto({ src, eager = false }: { src: string | null; eager?: boolean }) {
  const url = src?.trim();

  return url ? <Photo src={url} eager={eager} /> : <MissingPhoto />;
}
