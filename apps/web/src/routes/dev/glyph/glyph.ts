import { ROW, TEXELS } from '$lib/threads/cord'
import { SHAPE } from '$lib/threads/geometry'
import { type Mark, type MarkCord, STILL_TIME } from '$lib/threads/trefoil'

/** The plait's radius and the samples' spacing, as shares of the square: as `markCord` draws the knot. */
const RADIUS = 0.018
const SAMPLES_PER_SIZE = 1 / 256
/** How many band-widths a stroke's open end takes to fade in or out, and a closed one runs past its start. */
const FADE = 1.5

/**
 * The mark's cord laid along `strokes`, SVG path data in a 100 by 100 box, drawn `fill` of a square `size` CSS px
 * across, in the browser (it measures the paths with the DOM). A stroke ending in `Z` is a loop, closed as the knot is,
 * its end cross-fading into its start; an open one fades in and out at its ends. Between strokes the cord runs on
 * dark. The colour turns violet to amber from top left to bottom right, as on the mark.
 */
export function glyphCord(
  size: number,
  mark: Mark,
  strokes: ReadonlyArray<string>,
  fill = 0.7,
): MarkCord {
  const step = Math.max(0.25, size * SAMPLES_PER_SIZE)
  const band = size * mark.band
  const radius = size * RADIUS
  const scale = (size * fill) / 100
  const offset = (size - 100 * scale) / 2
  const fade = FADE * band
  type Point = { x: number; y: number; light: number }
  const route: Point[] = []
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'path')

  for (const d of strokes) {
    svg.setAttribute('d', d)
    const closed = /z\s*$/i.test(d)
    const length = svg.getTotalLength() * scale
    const run = closed ? length + fade : length
    const at = (s: number) => {
      const p = svg.getPointAtLength((s % length) / scale)
      return { x: offset + p.x * scale, y: offset + p.y * scale }
    }
    const first = at(0)
    const last = route.at(-1)
    // Dark from the last stroke's end to this one's start.
    if (last) {
      const gap = Math.hypot(first.x - last.x, first.y - last.y)
      for (let s = step; s < gap; s += step)
        route.push({
          x: last.x + ((first.x - last.x) * s) / gap,
          y: last.y + ((first.y - last.y) * s) / gap,
          light: 0,
        })
    }
    for (let s = 0; s <= run; s += step) {
      const ease = (x: number) => Math.sin((Math.PI / 2) * Math.min(1, Math.max(0, x))) ** 2
      route.push({ ...at(s), light: ease(s / fade) * ease((run - s) / fade) })
    }
  }

  const n = route.length
  const twists = (n * step) / (SHAPE.pitch * radius)
  const rows = Math.ceil(n / ROW)
  const data = new Float32Array(rows * ROW * TEXELS * 4)
  for (const [k, { x, y, light }] of route.entries()) {
    const prev = route[Math.max(0, k - 1)] ?? route[k]
    const next = route[Math.min(n - 1, k + 1)] ?? route[k]
    if (!prev || !next) continue
    const tx = next.x - prev.x
    const ty = next.y - prev.y
    const l = Math.hypot(tx, ty) || 1
    const s = k * step
    // Warmth runs 0 to 1 across the diagonal; the shader turns hue into it as markCord's `hueAt` does.
    const warmth = Math.min(1, Math.max(0, (x + y) / (2 * size)))
    const hue = (Math.PI * warmth - Math.PI / 2) / (2 * Math.PI) + STILL_TIME * SHAPE.flow
    // See `Sample` in cord.ts for each texel's fields.
    data.set(
      [
        x,
        y,
        (k / n) * twists * 2 * Math.PI,
        0,
        s,
        mark.open,
        band,
        hue,
        -ty / l,
        tx / l,
        light,
        0,
        s,
        0,
        1,
        0,
      ],
      k * TEXELS * 4,
    )
  }
  return { size, canvas: size, radius, data, rows, count: n, length: n * step }
}

/** The Textile server's resource pages, as strokes in a 100 by 100 box. */
export const GLYPHS: Record<string, ReadonlyArray<string>> = {
  // A clipboard: its board, its clip, and three ruled lines.
  rules: [
    'M40 14 H28 a8 8 0 0 0 -8 8 V86 a8 8 0 0 0 8 8 H72 a8 8 0 0 0 8 -8 V22 a8 8 0 0 0 -8 -8 H60 Z',
    'M40 20 V10 a4 4 0 0 1 4 -4 H56 a4 4 0 0 1 4 4 V20 Z',
    'M34 42 H66',
    'M34 58 H66',
    'M34 74 H54',
  ],
  // Two open chain links, Lucide's "link" icon (ISC) on its 24-unit grid, scaled to the box.
  links: [
    'M41.7 54.2 a20.8 20.8 0 0 0 31.4 2.25 l12.5 -12.5 a20.8 20.8 0 0 0 -29.5 -29.5 l-7.2 7.1',
    'M58.3 45.8 a20.8 20.8 0 0 0 -31.4 -2.25 l-12.5 12.5 a20.8 20.8 0 0 0 29.5 29.5 l7.1 -7.1',
  ],
  // A question mark and its dot.
  faq: [
    'M34 32 a16 16 0 1 1 22 15 c-5 2.5 -6 6 -6 11 v6',
    'M50 82 m-2.5 0 a2.5 2.5 0 1 0 5 0 a2.5 2.5 0 1 0 -5 0 Z',
  ],
}
