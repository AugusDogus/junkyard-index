import { YardPhotoRelay } from "./yard-photo-relay";

type LoaderProps = { src: string; width: number; quality?: number };

const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? "https://junkyardindex.com";

export default function wsrvLoader({ src, width, quality }: LoaderProps) {
  // The shared yard CDN rejects wsrv's own fetch, so wsrv reads its photos
  // through our relay; one the relay does not serve stays full size.
  const source = YardPhotoRelay.wsrvSource(src, APP_URL);
  if (source === null) return src;
  const params = new URLSearchParams({
    url: source,
    w: String(width),
    q: String(quality ?? 75),
    output: "webp",
  });
  return `https://wsrv.nl/?${params.toString()}`;
}
