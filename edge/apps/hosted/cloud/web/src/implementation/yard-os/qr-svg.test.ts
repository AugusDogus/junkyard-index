import { describe, expect, test } from "bun:test";
import { encodeQrMatrix, qrSvgPath } from "./qr-svg.ts";

describe("Yard OS QR encoder", () => {
  test("encodes operator invite URLs into a valid QR matrix with finder patterns", () => {
    const url = "https://junkyardindex.com/yard-os/invite/AbCdEfGhIjKlMnOpQrStUvWxYz012345";
    const matrix = encodeQrMatrix(url);

    expect(matrix).not.toBeNull();

    if (matrix) {
      expect(matrix.size).toBe(33); // Version 4 for ~74-byte URL
      expect(matrix.modules.length).toBe(33 * 33);
      // Top-left finder corner (0,0) and center (3,3) must be dark
      expect(matrix.modules[0]).toBe(true);
      expect(matrix.modules[3 * matrix.size + 3]).toBe(true);
      // Separator around finder at (7,0) must be light
      expect(matrix.modules[7]).toBe(false);

      const path = qrSvgPath(matrix);
      expect(path.startsWith("M0 0h1v1h-1z")).toBe(true);
    }
  });

  test("returns null cleanly for payloads exceeding version 6 capacity", () => {
    expect(encodeQrMatrix("a".repeat(200))).toBeNull();
  });
});
