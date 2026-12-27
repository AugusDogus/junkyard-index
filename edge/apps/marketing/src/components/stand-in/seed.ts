/** FNV-1a: small, and the same on the server and in the browser. */
export function seedOf(text: string): number {
  let hash = 2166136261;

  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);

  return hash >>> 0;
}

/** One pick out of a seed. Different salts give unrelated answers, and so do nearby seeds. */
export function mix(seed: number, salt: number): number {
  let hash = Math.imul(seed ^ Math.imul(salt + 1, 0x9e3779b1), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);

  return (hash ^ (hash >>> 16)) >>> 0;
}
