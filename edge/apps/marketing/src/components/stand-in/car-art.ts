import type { BodyType } from "@junkyard-index/inventory/search-card";
import { type BodySpec, bodies } from "./bodies.ts";
import { unknownCover } from "./cover.ts";
import { domId } from "./drawing-id.ts";
import type { ModelSpec } from "./model-drawing.ts";

const round = (value: number) => Number(value.toFixed(1));

/** The full painted shape: the outline closed along the bottom, with an arch over each wheel. */
function bodyPath(spec: BodySpec & Pick<ModelSpec, "arch">): string {
  const arch = spec.tire + 3.5;
  const center = 100 - spec.tire;
  const rise = spec.sill - center;
  const half = Math.sqrt(Math.max(arch * arch - rise * rise, 0));

  const arches = spec.wheels
    .slice(0, spec.arches)
    .reverse()
    .map((x) => {
      if (spec.arch !== "square")
        return `L${round(x + half)} ${spec.sill}A${arch} ${arch} 0 0 0 ${round(x - half)} ${spec.sill}`;

      const shoulder = round(center - arch * 0.66);
      const top = round(center - arch);

      return (
        `L${round(x + arch + 1.5)} ${spec.sill}L${round(x + arch * 0.78)} ${shoulder}` +
        `Q${round(x + arch * 0.6)} ${top} ${round(x + arch * 0.3)} ${top}H${round(x - arch * 0.3)}` +
        `Q${round(x - arch * 0.6)} ${top} ${round(x - arch * 0.78)} ${shoulder}` +
        `L${round(x - arch - 1.5)} ${spec.sill}`
      );
    });

  return `${spec.outline}${arches.join("")}Z`;
}

const path = (className: string, d: string | undefined) =>
  d ? `<path class="${className}" d="${d}"/>` : "";

const wheel = (x: number, radius: number, rim: ModelSpec["rim"] = "five") =>
  `<use href="#si-wheel-${rim}" transform="translate(${x} ${100 - radius}) scale(${round(radius) / 20})"/>`;

/** The dark inside of each wheel arch, stopping at the sill so nothing shows below the body. */
const archShadow = (spec: BodySpec) =>
  spec.wheels
    .slice(0, spec.arches)
    .map((x) => {
      const reach = spec.tire + 5;
      const center = 100 - spec.tire;

      return path(
        "si-dark",
        `M${x - reach} ${spec.sill - 1}V${center}Q${x - reach} ${center - reach} ${x} ${center - reach}Q${x + reach} ${center - reach} ${x + reach} ${center}V${spec.sill - 1}Z`,
      );
    })
    .join("");

/** Paint with its shaded lower half and shoulder highlight. `inside` is clipped to the body. */
function paintwork(id: string, spec: BodySpec, body: string, inside: string): string {
  const [front, rear] = spec.crease;
  const end = spec.length + 9;
  const turn = spec.length - 80;

  return (
    `<path id="si-o-${id}" class="si-paint" d="${body}"/>` +
    `<clipPath id="si-c-${id}"><use href="#si-o-${id}"/></clipPath>` +
    `<g clip-path="url(#si-c-${id})">` +
    path("si-shade", `M-9 ${front}C60 ${front - 5} ${turn} ${rear - 3} ${end} ${rear}V110H-9Z`) +
    path("si-shine", `M-9 ${front - 6}C60 ${front - 11} ${turn} ${rear - 9} ${end} ${rear - 6}`) +
    inside +
    "</g>"
  );
}

function car(id: string, spec: BodySpec): string {
  const body = bodyPath(spec);

  return (
    path("si-trim", spec.behind) +
    archShadow(spec) +
    path("si-box", spec.box) +
    paintwork(id, spec, body, path("si-trim", spec.trim)) +
    path("si-glass", spec.glass.join("")) +
    path("si-cut", spec.cuts) +
    path("si-lamp", spec.headlight) +
    path("si-tail", spec.taillight) +
    path("si-line", body) +
    spec.wheels.map((x) => wheel(x, spec.tire)).join("")
  );
}

function model(id: string, spec: ModelSpec): string {
  const body = bodyPath(spec);
  const glass = spec.glass.join("");

  const lamps =
    path("si-lamp", spec.headlight) +
    path("si-amber", spec.amber) +
    path("si-tail", spec.taillight);

  return (
    path("si-trim", spec.behind) +
    archShadow(spec) +
    paintwork(id, spec, body, path("si-trim", spec.trim) + lamps) +
    path("si-dlo", glass) +
    path("si-glass", glass) +
    path("si-cut", spec.cuts) +
    path("si-mold", spec.molding) +
    path("si-line", body) +
    path("si-metal", spec.chrome) +
    path("si-paint si-edge", spec.mirror) +
    spec.wheels.map((x) => wheel(x, spec.tire, spec.rim)).join("")
  );
}

function motorcycle(spec: BodySpec): string {
  return (
    path("si-pipe", "M178 68L132 62L84 74") +
    path("si-pipe", "M36 68L66 16L74 8L88 5") +
    spec.wheels.map((x) => wheel(x, spec.tire)).join("") +
    path("si-line", "M36 68L62 20M70 30L84 78H128L146 46M128 78L178 68") +
    path("si-dark", "M90 50H122L130 58L126 80H88L82 62Z") +
    path("si-metal", "M94 52L100 44H114L118 52ZM96 60H118V63H96ZM95 67H119V70H95Z") +
    path("si-metal", "M112 80H196C200 80 200 87 196 87H112C106 87 106 80 112 80Z") +
    path(
      "si-trim",
      "M130 40C138 38 142 44 152 43C162 42 168 34 180 33C184 33 185 38 182 41C172 48 150 52 134 49Z",
    ) +
    path("si-paint si-edge", "M150 40C164 30 190 32 202 52L196 54C186 42 170 42 154 48Z") +
    path("si-paint si-edge", "M8 54C16 36 44 32 62 48L58 52C44 42 24 44 13 57Z") +
    path("si-paint si-edge", spec.outline + "Z") +
    path("si-cut", spec.cuts) +
    path("si-lamp", spec.headlight) +
    path("si-tail", spec.taillight)
  );
}

const cover =
  `<path id="si-w" class="si-cloth" d="${unknownCover.cloth}"/>` +
  `<clipPath id="si-k"><use href="#si-w"/></clipPath><g clip-path="url(#si-k)">` +
  path("si-fold", unknownCover.folds) +
  path("si-crease", unknownCover.creases) +
  "</g>";

/**
 * Wraps a drawing so that every one is placed the same way: its middle at x = 0, its wheels on
 * y = 0, and never wider or taller than a card has room for.
 */
function placed(id: string, spec: BodySpec, art: string): string {
  const fit = Math.min(1, 330 / spec.length, 122 / (100 - spec.top));
  const width = spec.length * fit;

  return (
    `<g id="${domId(id)}"><ellipse class="si-shadow" rx="${round(width * 0.52)}" ry="5"/>` +
    `<g transform="translate(${round(-width / 2)} ${round(-100 * fit)}) scale(${fit.toFixed(3)})">${art}</g></g>`
  );
}

export const modelArt = (id: string, spec: ModelSpec) => placed(id, spec, model(id, spec));

export function bodyArt(id: BodyType | "covered"): string {
  if (id === "covered") return placed(id, bodies.sedan, car(id, bodies.sedan) + cover);

  if (id === "motorcycle") return placed(id, bodies.motorcycle, motorcycle(bodies.motorcycle));

  return placed(id, bodies[id], car(id, bodies[id]));
}

const spokes = (count: number, d: string) =>
  Array.from(
    { length: count },
    (_, i) => `<path d="${d}" transform="rotate(${(360 / count) * i})"/>`,
  ).join("");

const rim = (name: string, outer: number, inner: number, hub: number, art: string) =>
  `<g id="si-wheel-${name}"><circle class="si-tire" r="20"/><circle class="si-rim" r="${outer}"/>` +
  `<circle class="si-well" r="${inner}"/><g class="si-rim">${art}<circle r="${hub}"/></g></g>`;

export const wheelArt =
  rim("five", 12.8, 10.6, 3.6, spokes(5, "M-2.6 -3L-1.7 -11.5H1.7L2.6 -3Z")) +
  rim("multi", 13.2, 11.2, 3.8, spokes(10, "M-1.4 -3L-1 -11.8H1L1.4 -3Z"));
