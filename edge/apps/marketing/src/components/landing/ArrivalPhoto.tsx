import { YardPhotoRelay } from "@junkyard-index/inventory/photo-relay";
import { ImageOff } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { siteOrigin } from "../../content/site-origin.ts";

// The photo is 256 or 304 px wide, on screens of up to 3x.
const widths = [256, 384, 640, 828, 1080];

// `we` keeps small originals from being enlarged, which adds bytes but no detail.
const resized = (url: string, width: number) =>
  "https://wsrv.nl/?" +
  new URLSearchParams({ url, w: String(width), we: "", q: "75", output: "webp" });

function MissingPhoto() {
  return (
    <div className="bg-muted text-muted-foreground flex aspect-[4/3] w-full shrink-0 flex-col items-center justify-center gap-1.5 border-b text-xs">
      <ImageOff aria-hidden="true" className="size-5 opacity-70" />
      No photo
    </div>
  );
}

function Photo({ src, eager }: { src: string; eager: boolean }) {
  const wsrv = YardPhotoRelay.wsrvSource(src, siteOrigin);

  const [state, setState] = useState<"proxy" | "direct" | "failed">(
    wsrv === null ? "direct" : "proxy",
  );

  const [loaded, setLoaded] = useState(false);
  const element = useRef<HTMLImageElement | null>(null);

  const fail = useCallback(() => {
    setLoaded(false);
    setState((current) => (current === "proxy" ? "direct" : "failed"));
  }, []);

  const ref = useCallback(
    (image: HTMLImageElement | null) => {
      element.current = image;

      if (!image?.complete) return;

      if (image.naturalWidth) setLoaded(true);
      else fail();
    },
    [fail],
  );

  useEffect(() => {
    const image = element.current;

    if (state !== "proxy" || loaded || !image) return;
    let timer: number | undefined;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          timer = window.setTimeout(
            () => setState((current) => (current === "proxy" ? "direct" : current)),
            4000,
          );
        }
      },
      { rootMargin: "200px" },
    );

    observer.observe(image);

    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
  }, [state, loaded]);

  if (state === "failed") return <MissingPhoto />;
  const proxied = state === "proxy" && wsrv !== null;

  return (
    <div className="bg-muted relative aspect-[4/3] w-full shrink-0 overflow-hidden border-b">
      {!loaded && (
        <span
          aria-hidden="true"
          data-photo-loading
          className="bg-muted absolute inset-0 animate-pulse"
        />
      )}
      <img
        ref={ref}
        src={proxied ? resized(wsrv, 640) : src}
        srcSet={
          proxied
            ? widths.map((width) => resized(wsrv, width) + " " + width + "w").join(", ")
            : undefined
        }
        sizes={proxied ? "(min-width: 640px) 304px, 256px" : undefined}
        alt=""
        className="absolute inset-0 size-full object-cover"
        loading={eager ? "eager" : "lazy"}
        fetchPriority={eager ? "high" : "auto"}
        decoding="async"
        referrerPolicy={state === "direct" && wsrv !== null ? "no-referrer" : undefined}
        onLoad={() => setLoaded(true)}
        onError={fail}
      />
    </div>
  );
}

export function ArrivalPhoto({ src, eager = false }: { src: string | null; eager?: boolean }) {
  const url = src?.trim();

  return url ? <Photo key={url} src={url} eager={eager} /> : <MissingPhoto />;
}
