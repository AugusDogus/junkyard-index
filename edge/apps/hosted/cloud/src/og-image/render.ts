import { readFileSync } from "node:fs";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm";
import { Predicate } from "effect";
import geist400Bin from "./fonts/geist-400.ttf.bin";
import geist500Bin from "./fonts/geist-500.ttf.bin";
import geist700Bin from "./fonts/geist-700.ttf.bin";
import { buildOgSvg, OG_WIDTH, type OgCard } from "./card.ts";

let wasmInitialized = false;
let cachedFontBuffers: readonly Uint8Array[] | null = null;

function toUint8Array(asset: ArrayBuffer | string): Uint8Array {
  if (asset instanceof ArrayBuffer) return new Uint8Array(asset);

  if (Predicate.isString(asset)) return new Uint8Array(readFileSync(asset));

  throw new Error("Unsupported binary font asset format.");
}

function getFontBuffers(): Uint8Array[] {
  if (cachedFontBuffers === null) {
    cachedFontBuffers = [
      toUint8Array(geist400Bin),
      toUint8Array(geist500Bin),
      toUint8Array(geist700Bin),
    ];
  }

  return [...cachedFontBuffers];
}

/**
 * Ensures the resvg WASM module is initialized without sharing an in-flight
 * Promise across Cloudflare Worker requests (see AGENTS.md concurrency rule).
 */
async function ensureWasmReady(): Promise<void> {
  if (wasmInitialized) return;

  const input: WebAssembly.Module | Uint8Array =
    resvgWasm instanceof WebAssembly.Module
      ? resvgWasm
      : Predicate.isString(resvgWasm)
        ? new Uint8Array(readFileSync(resvgWasm))
        : resvgWasm;

  try {
    await initWasm(input);
    wasmInitialized = true;
  } catch (error) {
    // Another concurrent cold-start request finished initWasm first.
    if (error instanceof Error && error.message.includes("Already initialized")) {
      wasmInitialized = true;

      return;
    }

    throw error;
  }
}

export async function renderOgSvgToPng(svg: string): Promise<Uint8Array> {
  await ensureWasmReady();

  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: OG_WIDTH },
    font: {
      fontBuffers: getFontBuffers(),
      defaultFontFamily: "Geist",
      sansSerifFamily: "Geist",
    },
  });

  try {
    const rendered = resvg.render();

    try {
      return new Uint8Array(rendered.asPng());
    } finally {
      rendered.free();
    }
  } finally {
    resvg.free();
  }
}

export async function renderOgCardToPng(card: OgCard): Promise<Uint8Array> {
  return renderOgSvgToPng(buildOgSvg(card));
}
