import type { GetStaticPaths } from "astro";
import type { Art } from "../../../components/stand-in/page-art.ts";
import { drawingFiles } from "../../../components/stand-in/drawing-files.ts";

export const getStaticPaths = (() =>
  Object.entries(drawingFiles).map(([file, art]) => ({
    params: { file },
    props: { art },
  }))) satisfies GetStaticPaths;

export function GET({ props }: { props: { readonly art: Art } }) {
  return Response.json(props.art);
}
