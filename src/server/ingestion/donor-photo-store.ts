import { createHash } from "node:crypto";
import { DonorPhoto } from "./donor-photo";

export interface DonorPhotoStore {
  /** Returns the stored content hash only after verifying independent readback. */
  save(bytes: Uint8Array): Promise<string>;
  load(hash: string): Promise<DonorPhoto | null>;
  /** Immutable published URL to verified content. A missing image is a cache miss. */
  findByUrl(url: string): Promise<string | null>;
  rememberUrl(url: string, hash: string): Promise<void>;
}

export const DonorPhotoStore = {
  /** Cloudflare R2 DonorPhotos store accessed through the authenticated
   * internal API (`/internal/donor-photos/:hash` and `/internal/donor-photo-references/:key`).
   */
  remoteR2(remote: {
    url: string;
    token: string;
    fetchFn?: typeof fetch;
    delayFn?: (ms: number) => Promise<void>;
  }): DonorPhotoStore {
    const baseUrl = remote.url.replace(/\/+$/u, "");
    const send = remote.fetchFn ?? fetch;
    const delay =
      remote.delayFn ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const isTransientStatus = (status: number) =>
      status === 429 ||
      status === 500 ||
      status === 502 ||
      status === 503 ||
      status === 504;
    const MAX_ATTEMPTS = 3;
    const BACKOFF_MS = [250, 750] as const;

    const sendWithRetry = async (
      target: string,
      init: RequestInit,
      label: string,
    ): Promise<Response> => {
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        let response: Response;
        try {
          response = await send(target, init);
        } catch (cause) {
          if (attempt < MAX_ATTEMPTS) {
            await delay(BACKOFF_MS[attempt - 1] ?? 750);
            continue;
          }
          throw cause;
        }
        if (response.ok || response.status === 404) return response;
        await response.body?.cancel().catch(() => {});
        if (attempt < MAX_ATTEMPTS && isTransientStatus(response.status)) {
          await delay(BACKOFF_MS[attempt - 1] ?? 750);
          continue;
        }
        throw new Error(`${label} failed with HTTP ${response.status}`);
      }
      throw new Error(`${label} exhausted retries`);
    };

    const refKey = (url: string) =>
      createHash("sha256").update(url).digest("hex");

    const store: DonorPhotoStore = {
      async findByUrl(url) {
        const response = await sendWithRetry(
          `${baseUrl}/internal/donor-photo-references/${refKey(url)}`,
          {
            method: "GET",
            headers: { authorization: `Bearer ${remote.token}` },
          },
          "Donor photo reference R2 read",
        );
        if (response.status === 404) {
          await response.body?.cancel().catch(() => {});
          return null;
        }
        const hash = (await response.text()).trim();
        if (!DonorPhoto.validHash(hash))
          throw new Error("Stored photo reference has an invalid content hash");
        return (await store.load(hash)) ? hash : null;
      },
      async rememberUrl(url, hash) {
        if (!DonorPhoto.validHash(hash))
          throw new Error("Cannot cache an invalid photo content hash");
        const response = await sendWithRetry(
          `${baseUrl}/internal/donor-photo-references/${refKey(url)}`,
          {
            method: "PUT",
            headers: {
              authorization: `Bearer ${remote.token}`,
              "content-type": "text/plain",
            },
            body: hash,
          },
          "Donor photo reference R2 write",
        );
        await response.body?.cancel().catch(() => {});
        if (!response.ok)
          throw new Error(
            `Donor photo reference R2 write failed with HTTP ${response.status}`,
          );
      },
      async save(bytes) {
        const photo = await DonorPhoto.parse(bytes);
        const response = await sendWithRetry(
          `${baseUrl}/internal/donor-photos/${photo.hash}`,
          {
            method: "PUT",
            headers: {
              authorization: `Bearer ${remote.token}`,
              "content-type": photo.mime,
            },
            body: new Uint8Array(photo.bytes),
          },
          `Donor photo R2 write for ${photo.hash}`,
        );
        await response.body?.cancel().catch(() => {});
        if (!response.ok)
          throw new Error(
            `Donor photo R2 write failed for ${photo.hash} with HTTP ${response.status}`,
          );
        const stored = await store.load(photo.hash);
        if (!stored || !stored.bytes.equals(photo.bytes))
          throw new Error(
            "Donor photo storage readback failed; no durable image may be published",
          );
        return photo.hash;
      },
      async load(hash) {
        if (!DonorPhoto.validHash(hash)) return null;
        const response = await sendWithRetry(
          `${baseUrl}/internal/donor-photos/${hash}`,
          {
            method: "GET",
            headers: { authorization: `Bearer ${remote.token}` },
          },
          `Donor photo R2 read for ${hash}`,
        );
        if (response.status === 404) {
          await response.body?.cancel().catch(() => {});
          return null;
        }
        const photo = await DonorPhoto.read(response);
        if (photo.hash !== hash)
          throw new Error(
            "Stored donor photo failed its content hash; do not fall back to an expiring provider URL",
          );
        return photo;
      },
    };
    return store;
  },
  memory(): DonorPhotoStore {
    const saved = new Map<string, Buffer>();
    const references = new Map<string, string>();
    return {
      async findByUrl(url) {
        const hash = references.get(url);
        return hash && saved.has(hash) ? hash : null;
      },
      async rememberUrl(url, hash) {
        if (!DonorPhoto.validHash(hash) || !saved.has(hash))
          throw new Error("Cannot cache an unpreserved photo");
        references.set(url, hash);
      },
      async save(bytes) {
        const photo = await DonorPhoto.parse(bytes);
        saved.set(photo.hash, photo.bytes);
        return photo.hash;
      },
      async load(hash) {
        const bytes = saved.get(hash);
        return bytes ? DonorPhoto.parse(bytes) : null;
      },
    };
  },
} as const;
