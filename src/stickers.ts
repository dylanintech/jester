// The pictures on the home screen: the logo, and the tent around the sessions. The terminal keeps
// each one under a number, and a row of text says where it goes, with a character that stands for
// one cell of a picture (kitty's Unicode placeholders). So pictures are drawn, moved and wiped
// with the rows they are in, like any other text.

import { join } from "node:path";
import { ROOT } from "./config.ts";

/** How many cells each picture takes. The logo's size is worked out for the screen. */
const PIECES = {
  roof: [6, 2],
  corner: [6, 2],
  cornerRight: [6, 2],
  pole: [3, 4],
  poleRight: [3, 4],
  floor: [6, 1],
  flag: [4, 2],
  flagRight: [4, 2],
} as const;
type Piece = keyof typeof PIECES | "logo";

const NAMES = ["logo", ...Object.keys(PIECES)] as Piece[];
const idOf = (p: Piece) => 0x6a6501 + NAMES.indexOf(p);
/** The marks that number a placeholder's row or column, from 0. */
const MARKS = "\u0305\u030d\u030e\u0310\u0312\u033d\u033e\u033f";
export const LOGO_SHAPE = 1803 / 280; // width over height
const TILE = PIECES.roof[0];
const POLE = PIECES.pole[0];

/** Pure: `n` cells of a picture's row, from its left edge. The marks are counted on by the terminal. */
export function cells(piece: Piece, row: number, n: number): string {
  const id = idOf(piece);
  return `\x1b[38;2;${id >> 16};${(id >> 8) & 255};${id & 255}m\u{10eeee}${MARKS[row]}${MARKS[0]}${"\u{10eeee}".repeat(n - 1)}\x1b[39m`;
}

export interface Layout {
  logo: { x: number; cols: number; rows: number } | null;
  /** The tent: where it starts, how wide it is, and whether its flags have room beside the logo. */
  tent: { x: number; width: number; flags: boolean } | null;
}

/** Pure: how large everything is on a screen. The list comes first: a small screen has only that. */
export function layout(w: number, h: number, cell: [number, number], on: boolean): Layout {
  if (!on || w < 40 || h < 16) return { logo: null, tent: null };
  let rows = Math.min(7, Math.floor(h / 6));
  const colsOf = (r: number) => Math.round((r * LOGO_SHAPE * cell[1]) / cell[0]);
  while (rows > 2 && colsOf(rows) > w - 2) rows--;
  const cols = colsOf(rows);
  const logo = rows > 2 ? { x: Math.floor((w - cols) / 2), cols, rows } : null;
  // Whole tiles: room for a flag on each side of the logo, if the screen has it.
  const width = Math.min(Math.floor(w / TILE), Math.ceil(Math.max(cols + 10, 96) / TILE)) * TILE;
  const x = Math.floor((w - width) / 2);
  const flag = PIECES.flag[0];
  const flags = logo !== null && x + flag <= logo.x && logo.x + cols + flag <= x + width;
  return { logo, tent: { x, width, flags } };
}

/** Pure: the rows above the sessions. */
export function top({ logo, tent }: Layout): string[] {
  const out: string[] = [];
  for (let r = 0; logo && r < logo.rows; r++) {
    const flag = tent?.flags ? r - (logo.rows - PIECES.flag[1]) : -1;
    const left = flag >= 0 && tent ? " ".repeat(tent.x) + cells("flag", flag, 4) + " ".repeat(logo.x - tent.x - 4) : " ".repeat(logo.x);
    const right = flag >= 0 && tent ? " ".repeat(tent.x + tent.width - 4 - logo.x - logo.cols) + cells("flagRight", flag, 4) : "";
    out.push(left + cells("logo", r, logo.cols) + right);
  }
  for (let r = 0; tent && r < PIECES.roof[1]; r++) out.push(" ".repeat(tent.x) + cells("corner", r, TILE) + cells("roof", r, TILE).repeat(tent.width / TILE - 2) + cells("cornerRight", r, TILE));
  return out;
}

/** Pure: a row of the list, between the poles. `text` is as wide as `inside` says. */
export function between({ tent }: Layout, row: number, text: string): string {
  const r = (row + PIECES.roof[1]) % PIECES.pole[1]; // the corners have the poles' first rows
  return tent ? `${" ".repeat(tent.x)}${cells("pole", r, POLE)} ${text} ${cells("poleRight", r, POLE)}` : text;
}
export const inside = (tent: NonNullable<Layout["tent"]>) => ({ x: tent.x + POLE + 1, width: tent.width - 2 * (POLE + 1) });

export const bottom = ({ tent }: Layout): string[] => (tent ? [" ".repeat(tent.x) + cells("floor", 0, TILE).repeat(tent.width / TILE)] : []);

/** Pure: a picture on its way to the terminal, to be shown over `cols` by `rows` cells. */
export function send(id: number, png: Uint8Array, cols: number, rows: number): string {
  const data = Buffer.from(png).toString("base64");
  let out = "";
  for (let i = 0; i < data.length; i += 4096) out += `\x1b_G${i ? "" : `a=T,U=1,q=2,f=100,i=${id},c=${cols},r=${rows},`}m=${i + 4096 < data.length ? 1 : 0};${data.slice(i, i + 4096)}\x1b\\`;
  return out;
}

export class Stickers {
  private sent = "";

  /** Have the terminal keep the pictures at the size this screen needs. Nothing when it does already. */
  async ready({ logo, tent }: Layout, cell: [number, number], again = false): Promise<void> {
    const want = [...(logo ? [["logo", logo.cols, logo.rows] as const] : []), ...(tent ? Object.entries(PIECES).map(([k, [c, r]]) => [k as Piece, c, r] as const) : [])];
    const key = JSON.stringify([want, cell]);
    if (!want.length || (key === this.sent && !again)) return;
    this.sent = key;
    const dense = cell[0] < 14 ? 2 : 1; // the cells of a sharp screen are often given in half its pixels
    const out = await Promise.all(
      want.map(async ([piece, cols, rows]) => {
        const right = piece.endsWith("Right");
        const file = join(ROOT, "assets", piece === "logo" ? "logo.webp" : `${right ? piece.slice(0, -5) : piece}.png`);
        // Exactly the pixels of its cells: a picture of another shape would be shown with gaps.
        let image = new Bun.Image(file).resize(cols * cell[0] * dense, rows * cell[1] * dense);
        if (right) image = image.flop();
        return send(idOf(piece), await image.png().bytes(), cols, rows);
      }),
    ).catch(() => []);
    if (key === this.sent) process.stdout.write(out.join(""));
  }

  /** Have the terminal forget them. */
  forget(): void {
    if (this.sent) process.stdout.write(NAMES.map((p) => `\x1b_Ga=d,d=I,q=2,i=${idOf(p)}\x1b\\`).join(""));
    this.sent = "";
  }
}
