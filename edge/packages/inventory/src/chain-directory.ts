import { Schema } from "effect";
import { YardBrand } from "./yard-brand.ts";
import { DirectoryGroup, YardDirectoryCapture, yardDirectory } from "./yard-directory.ts";

export const ChainCapture = YardDirectoryCapture;
export const ChainPages = Schema.Array(DirectoryGroup);

export function chainPages(capture: typeof ChainCapture.Type) {
  const directory = yardDirectory(capture);

  return YardBrand.chains(directory.routed).map((chain) => ({
    name: chain.name,
    slug: chain.slug,
    ...directory.publishGroup(chain.yards),
  }));
}
