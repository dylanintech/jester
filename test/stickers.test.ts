import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { between, bottom, inside, layout, LOGO_SHAPE, send, Stickers, top } from "../src/stickers.ts";

const at = (w: number, h: number, cell: [number, number] = [8, 16]) => layout(w, h, cell, true);
const wide = (rows: string[]) => rows.map((r) => Bun.stringWidth(r));

describe("the logo and the tent", () => {
  test("they fit every screen, and the list keeps most of it", () => {
    for (let w = 10; w < 260; w++)
      for (let h = 5; h < 90; h += 5) {
        const l = at(w, h);
        const rows = [...top(l), ...bottom(l)];
        for (const x of wide(rows)) expect(x).toBeLessThanOrEqual(w);
        expect(h - rows.length - 1).toBeGreaterThanOrEqual(Math.min(h - 1, h * 0.6 - 1));
      }
    expect(at(180, 50)).toEqual({ logo: { x: 45, cols: 90, rows: 7 }, tent: { x: 39, width: 102, flags: true } });
    expect(at(30, 50)).toEqual({ logo: null, tent: null });
    expect(layout(180, 50, [8, 16], false)).toEqual({ logo: null, tent: null });
  });

  test("a row of the list is as wide as the tent", () => {
    const l = at(180, 50);
    const box = inside(l.tent as NonNullable<typeof l.tent>);
    const row = between(l, 3, "x".repeat(box.width));
    expect(Bun.stringWidth(row)).toBe(39 + 102);
    expect(Bun.stripANSI(row).indexOf("x")).toBeGreaterThan(box.x); // its marks take no room
    expect(new Set(wide([...bottom(l), top(l).at(-1) as string]))).toEqual(new Set([39 + 102]));
  });

  test("the logo's shape is its picture's", async () => {
    const { width, height } = await new Bun.Image(join(import.meta.dir, "../assets/logo.webp")).metadata();
    expect(width / height).toBeCloseTo(LOGO_SHAPE, 3);
  });

  test("a picture goes in pieces that together are its file", () => {
    const png = crypto.getRandomValues(new Uint8Array(10_000));
    const parts = [...send(7, png, 6, 2).matchAll(/\x1b_G([^;]*);([^\x1b]*)\x1b\\/g)];
    expect(parts.map((m) => m[1])).toEqual(["a=T,U=1,q=2,f=100,i=7,c=6,r=2,m=1", "m=1", "m=1", "m=0"]);
    expect(Buffer.from(parts.map((m) => m[2]).join(""), "base64")).toEqual(Buffer.from(png));
  });

  test("every picture can be read and sized", async () => {
    let got = "";
    const write = process.stdout.write;
    process.stdout.write = ((s: string) => ((got += s), true)) as typeof write;
    try {
      const s = new Stickers();
      await s.ready(at(180, 50), [8, 16]);
      const once = got.length;
      await s.ready(at(180, 50), [8, 16]);
      expect(got.length).toBe(once); // it has them already
      await s.ready(at(180, 50), [9, 18]);
      expect(got.length).toBeGreaterThan(once);
    } finally {
      process.stdout.write = write;
    }
    expect([...got.matchAll(/a=T,U=1/g)]).toHaveLength(18);
  });
});
