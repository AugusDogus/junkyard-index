import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const tokensCss = readFileSync(new URL("./tokens.css", import.meta.url), "utf8");

type Rgb255 = readonly [number, number, number];

function parseBlockTokens(css: string, selector: ":root" | ".dark"): Map<string, string> {
  const escaped = selector.replace(".", "\\.");
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([\\s\\S]*?)\\n\\}`, "u").exec(css);

  if (!match?.[1]) {
    throw new Error(`Could not find ${selector} block in tokens.css`);
  }

  const tokens = new Map<string, string>();

  for (const line of match[1].split("\n")) {
    const decl = /^\s*(--[\w-]+)\s*:\s*([^;]+);/.exec(line);

    if (decl?.[1] && decl[2]) {
      tokens.set(decl[1], decl[2].trim());
    }
  }

  return tokens;
}

/**
 * Converts an `oklch(L C H)` token to linear sRGB channels per CSS Color 4.
 */
function oklchToLinearSrgb(value: string): readonly [number, number, number] {
  const match = /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)$/.exec(value);

  if (!match?.[1] || !match[2] || !match[3]) {
    throw new Error(`Expected oklch(L C H) token, got: ${value}`);
  }

  const l = Number(match[1]);
  const c = Number(match[2]);
  const hRad = (Number(match[3]) * Math.PI) / 180;
  const a = c * Math.cos(hRad);
  const b = c * Math.sin(hRad);

  const lPrime = l + 0.3963377774 * a + 0.2158037573 * b;
  const mPrime = l - 0.1055613458 * a - 0.0638541728 * b;
  const sPrime = l - 0.0894841775 * a - 1.291485548 * b;

  const l3 = lPrime * lPrime * lPrime;
  const m3 = mPrime * mPrime * mPrime;
  const s3 = sPrime * sPrime * sPrime;

  return [
    +4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3,
    -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3,
    -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3,
  ];
}

function linearToSrgbByte(channel: number): number {
  const clamped = Math.min(1, Math.max(0, channel));
  const encoded = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;

  return Math.round(Math.min(1, Math.max(0, encoded)) * 255);
}

function oklchToRgb255(value: string): Rgb255 {
  const [r, g, b] = oklchToLinearSrgb(value);

  return [linearToSrgbByte(r), linearToSrgbByte(g), linearToSrgbByte(b)];
}

function relativeLuminance(rgb: Rgb255): number {
  const [r, g, b] = rgb.map((byte) => {
    const s = byte / 255;

    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });

  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
}

function alphaComposite(fg: Rgb255, alpha: number, bg: Rgb255): Rgb255 {
  return [
    Math.round(fg[0] * alpha + bg[0] * (1 - alpha)),
    Math.round(fg[1] * alpha + bg[1] * (1 - alpha)),
    Math.round(fg[2] * alpha + bg[2] * (1 - alpha)),
  ];
}

function contrastRatioRgb(fg: Rgb255, bg: Rgb255): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);

  return (lighter + 0.05) / (darker + 0.05);
}

function contrastRatio(fgToken: string, bgToken: string): number {
  return contrastRatioRgb(oklchToRgb255(fgToken), oklchToRgb255(bgToken));
}

describe("tokens.css WCAG 2.1 AA contrast", () => {
  for (const theme of [":root", ".dark"] as const) {
    test(`${theme} muted-foreground and foreground meet 4.5:1 AA contrast on background, card, and muted surfaces`, () => {
      const tokens = parseBlockTokens(tokensCss, theme);

      const pairs = [
        ["--muted-foreground", "--muted"],
        ["--muted-foreground", "--background"],
        ["--muted-foreground", "--card"],
        ["--foreground", "--background"],
        ["--foreground", "--muted"],
      ] as const;

      for (const [fgName, bgName] of pairs) {
        const fg = tokens.get(fgName);
        const bg = tokens.get(bgName);

        expect(fg, `${theme} missing ${fgName}`).toBeDefined();
        expect(bg, `${theme} missing ${bgName}`).toBeDefined();

        if (!fg || !bg) continue;

        const ratio = contrastRatio(fg, bg);

        expect(
          ratio,
          `Expected ${theme} ${fgName} (${fg}) on ${bgName} (${bg}) >= 4.5:1 WCAG AA, got ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    });

    test(`${theme} destructive meets 4.5:1 AA contrast across solid surfaces and tinted alert/button backgrounds`, () => {
      const tokens = parseBlockTokens(tokensCss, theme);
      const destructive = tokens.get("--destructive");

      expect(destructive, `${theme} missing --destructive`).toBeDefined();

      if (!destructive) return;

      // Keep --destructive inside the sRGB gamut so CSS Color 4 gamut mapping matches
      // quantized sRGB across browsers and displays without silent contrast drift.
      const linear = oklchToLinearSrgb(destructive);

      for (const channel of linear) {
        expect(
          channel,
          `Expected ${theme} --destructive (${destructive}) within sRGB gamut [0, 1], got linear channel ${channel.toFixed(4)}`,
        ).toBeGreaterThanOrEqual(-0.0005);
        expect(
          channel,
          `Expected ${theme} --destructive (${destructive}) within sRGB gamut [0, 1], got linear channel ${channel.toFixed(4)}`,
        ).toBeLessThanOrEqual(1.0005);
      }

      const destructiveRgb = oklchToRgb255(destructive);

      // Solid surfaces: background, card, popover, muted
      for (const bgName of ["--background", "--card", "--popover", "--muted"] as const) {
        const bg = tokens.get(bgName);

        expect(bg, `${theme} missing ${bgName}`).toBeDefined();

        if (!bg) continue;

        const ratio = contrastRatioRgb(destructiveRgb, oklchToRgb255(bg));

        expect(
          ratio,
          `Expected ${theme} --destructive (${destructive}) on ${bgName} (${bg}) >= 4.5:1 WCAG AA, got ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }

      // Tinted alert/button/badge backgrounds (resting & hover states):
      // 8% (.bounty-alert-error), 10% (alerts, light buttons/badges, saved-searches Delete),
      // 18% (saved-searches Delete hover), 20% (light button/badge hover, dark button/badge resting),
      // 30% (dark button hover on --background/--card/--popover).
      const tintedChecks: ReadonlyArray<{
        readonly surface: "--background" | "--card" | "--popover" | "--muted";
        readonly alpha: number;
      }> =
        theme === ":root"
          ? [
              { surface: "--background", alpha: 0.08 },
              { surface: "--background", alpha: 0.1 },
              { surface: "--background", alpha: 0.18 },
              { surface: "--background", alpha: 0.2 },
              { surface: "--card", alpha: 0.08 },
              { surface: "--card", alpha: 0.1 },
              { surface: "--card", alpha: 0.18 },
              { surface: "--card", alpha: 0.2 },
              { surface: "--popover", alpha: 0.1 },
              { surface: "--popover", alpha: 0.18 },
              { surface: "--muted", alpha: 0.1 },
              { surface: "--muted", alpha: 0.2 },
            ]
          : [
              { surface: "--background", alpha: 0.08 },
              { surface: "--background", alpha: 0.1 },
              { surface: "--background", alpha: 0.18 },
              { surface: "--background", alpha: 0.2 },
              { surface: "--background", alpha: 0.3 },
              { surface: "--card", alpha: 0.08 },
              { surface: "--card", alpha: 0.1 },
              { surface: "--card", alpha: 0.18 },
              { surface: "--card", alpha: 0.2 },
              { surface: "--card", alpha: 0.3 },
              { surface: "--popover", alpha: 0.1 },
              { surface: "--popover", alpha: 0.18 },
              { surface: "--popover", alpha: 0.2 },
              { surface: "--popover", alpha: 0.3 },
              { surface: "--muted", alpha: 0.1 },
              { surface: "--muted", alpha: 0.2 },
            ];

      for (const { surface, alpha } of tintedChecks) {
        const bg = tokens.get(surface);

        expect(bg, `${theme} missing ${surface}`).toBeDefined();

        if (!bg) continue;

        const compositedBg = alphaComposite(destructiveRgb, alpha, oklchToRgb255(bg));
        const ratio = contrastRatioRgb(destructiveRgb, compositedBg);

        expect(
          ratio,
          `Expected ${theme} --destructive (${destructive}) on bg-destructive/${Math.round(alpha * 100)} over ${surface} (${bg}) >= 4.5:1 WCAG AA, got ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }

      if (theme === ":root") {
        const whiteOnSolid = contrastRatioRgb([255, 255, 255], destructiveRgb);

        expect(
          whiteOnSolid,
          `Expected white on :root --destructive (${destructive}) >= 4.5:1 WCAG AA, got ${whiteOnSolid.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    });
  }
});
