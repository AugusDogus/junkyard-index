import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const tokensCss = readFileSync(new URL("./tokens.css", import.meta.url), "utf8");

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
 * Converts an achromatic `oklch(L 0 0)` token to its quantized 8-bit sRGB
 * relative luminance per WCAG 2.1.
 */
function achromaticOklchLuminance(value: string): number {
  const match = /^oklch\(\s*([\d.]+)\s+0\s+0\s*\)$/.exec(value);

  if (!match?.[1]) {
    throw new Error(`Expected achromatic oklch(L 0 0) token, got: ${value}`);
  }

  const l = Number(match[1]);
  const linear = l * l * l;
  const srgb = linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055;
  const channel8 = Math.round(Math.min(1, Math.max(0, srgb)) * 255) / 255;

  return channel8 <= 0.03928 ? channel8 / 12.92 : ((channel8 + 0.055) / 1.055) ** 2.4;
}

function contrastRatio(fgToken: string, bgToken: string): number {
  const l1 = achromaticOklchLuminance(fgToken);
  const l2 = achromaticOklchLuminance(bgToken);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);

  return (lighter + 0.05) / (darker + 0.05);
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
  }
});
