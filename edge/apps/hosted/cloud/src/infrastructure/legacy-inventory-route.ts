// Check segment boundaries before decoding. Old links may contain encoded slashes.
export const legacyInventorySlug = (path: string) => /^\/inventory\/([^/]+)$/u.exec(path)?.[1];
