// Renders Textile's mark, the trefoil, into static/icons/<size>.png: the favicons, the touch and manifest icons, and
// the header's mark, also inlined into the consent page as packages/login/src/mark.ts; social.png, a padded avatar for social profiles and the Discord server; and banner.png, a profile
// header of the hero's threads beside its headline, also drawn at 1200×630 as static/og.png, the card social sites
// show for every page. It captures the study page (src/routes/dev/trefoil) on the site's ink, as the 1024 page at 2×
// pixel density, so every pixel of glow is the browser's own, then downsizes it the way Ditherette's
// lanczos3-scale-aware does: a Lanczos-3 kernel stretched by the scale factor, in linear light, so thin bright fibres
// average as light does instead of darkening. Sizes of 64 and below start from a capture with a thicker band, and
// smaller sizes get a little more light, for what fine glow loses averaged into few pixels.
//
// Needs the dev server running (`pnpm dev`; `LOGO_URL` overrides its address) and Chromium on PATH (`CHROMIUM`
// overrides it). Run with `pnpm logo` after changing the mark or the cord's shaders, and commit the images.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { MARK, SMALL_MARK } from '../src/lib/threads/trefoil.ts'

const URL_BASE = process.env.LOGO_URL ?? 'http://localhost:5173'
const OUT = new URL('../static/icons/', import.meta.url)
/** The sizes static/ serves: favicons, the header's mark at 2×, the touch icon, and the manifest's. */
const SIZES = [16, 32, 48, 64, 128, 180, 192, 512]
/**
 * The favicons, drawn as little app icons on a rounded tile of ink, and how round its corners are, as a share of its
 * size. The touch and manifest icons stay square: the systems that show them round their corners themselves.
 */
const FAVICONS = [16, 32, 48]
const TILE_RADIUS = 0.22
/** Below this size, the mark starts from the thicker capture. */
const SMALL = 64
/** The thicker capture: the small mark's band and intensity (SMALL_MARK in src/lib/threads/trefoil.ts). */
const THICK = `&band=${SMALL_MARK.band}&intensity=${SMALL_MARK.intensity}`
/**
 * The favicons' capture: the small mark drawn smaller in its square (`fill`), its band shrunk with it, so it keeps its
 * look with clear ink between the knot and the tile's rounded edge.
 */
const TILE_FILL = 0.6
const TILE = `&fill=${TILE_FILL}&band=${(SMALL_MARK.band * TILE_FILL) / SMALL_MARK.fill}&intensity=${SMALL_MARK.intensity}`
/**
 * The social avatar, social.png: the full mark drawn smaller still in its square, its band shrunk with it, so a round
 * crop leaves a wide ring of ink around all three lobes.
 */
const SOCIAL_FILL = 0.55
const SOCIAL_SIZE = 1024
const SOCIAL = `&fill=${SOCIAL_FILL}&band=${(MARK.band * SOCIAL_FILL) / MARK.fill}`
/** The social banner, banner.png (src/routes/dev/banner), at a profile header's 3:1. */
const BANNER = [1500, 500] as const
/** The same banner as the social card, static/og.png, at the 1.91:1 social sites show. */
const CARD = [1200, 630] as const
/** How much of the banner's width, from the left, is clear of its words and the shade behind them. */
const BANNER_CLEAR = 0.35
/** How far in from the light mark's edge it fades to nothing, in px: its lowest lobe reaches the edge. */
const LIGHT_EDGE = 2
/** The site's ink (src/lib/tokens.css): only light above it is brightened, so the ground stays the ink. */
const INK = '#07060c'

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const toSrgb = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055)
const ink = [1, 3, 5].map((i) => toLinear(Number.parseInt(INK.slice(i, i + 2), 16) / 255))
/** Extra light for a size: none at 512 and up, half again at 16. */
const gain = (size: number) => 1 + 0.1 * Math.max(0, Math.log2(512 / size))

interface Image {
  readonly width: number
  readonly height: number
  readonly data: Float32Array
}

/** How many times a capture is tried: headless Chromium now and then shoots before the page's first frame. */
const ATTEMPTS = 4

/** The mark's study page at 1024, still, with `query`'s settings. */
const study = (query = '') => capture(`/dev/trefoil?size=1024&still${query}`, 1024, 1024)

/**
 * A study page `width` by `height` CSS px, still, as a linear RGB image at 2× that. `clear` is how much of its width,
 * from the left, holds the threads alone: the banner's words are as bright as threads, and there before them.
 */
function capture(path: string, width: number, height: number, clear = 1): Image {
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const image = shoot(path, width, height)
    // Drawn, the threads light pixels far above the ink; a frame shot too early is ink all over.
    const edge = image.width * clear
    if (image.data.some((v, i) => v > 0.2 && Math.floor(i / 3) % image.width < edge)) return image
  }
  throw new Error(
    `${path} drew nothing in ${ATTEMPTS} tries. Is the dev server running at ${URL_BASE}?`,
  )
}

function shoot(path: string, width: number, height: number): Image {
  const folder = mkdtempSync(join(tmpdir(), 'textile-logo-'))
  const file = join(folder, 'shot.png')
  let png: PNG
  try {
    execFileSync(process.env.CHROMIUM ?? 'chromium', [
      '--headless=new',
      '--hide-scrollbars',
      // Software WebGL, so it renders the same on a machine without a GPU.
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      // The thread field's one still frame, at the moment its current looks settled.
      '--force-prefers-reduced-motion',
      '--force-device-scale-factor=2',
      `--window-size=${width},${height}`,
      '--virtual-time-budget=8000',
      `--screenshot=${file}`,
      `${URL_BASE}${path}`,
    ])
    png = PNG.sync.read(readFileSync(file))
  } finally {
    rmSync(folder, { recursive: true })
  }
  const data = new Float32Array(png.width * png.height * 3)
  for (let i = 0; i < png.width * png.height; i++)
    for (let c = 0; c < 3; c++) data[i * 3 + c] = toLinear((png.data[i * 4 + c] ?? 0) / 255)
  return { width: png.width, height: png.height, data }
}

const lanczos = (x: number) => {
  if (x === 0) return 1
  if (Math.abs(x) >= 3) return 0
  const px = Math.PI * x
  return (3 * Math.sin(px) * Math.sin(px / 3)) / (px * px)
}

/**
 * One pass of the scale-aware kernel along each of `lines` rows `from` samples long, to `to` samples, written
 * transposed, so the same pass run again resizes the other axis and turns the image back upright.
 */
function pass(src: Float32Array, from: number, to: number, lines: number) {
  const scale = from / to
  const out = new Float32Array(to * lines * 3)
  for (let o = 0; o < to; o++) {
    const centre = (o + 0.5) * scale - 0.5
    const reach = 3 * Math.max(1, scale)
    const lo = Math.max(0, Math.ceil(centre - reach))
    const hi = Math.min(from - 1, Math.floor(centre + reach))
    const weights = Array.from({ length: hi - lo + 1 }, (_, k) =>
      lanczos((lo + k - centre) / Math.max(1, scale)),
    )
    const sum = weights.reduce((a, b) => a + b, 0)
    for (let line = 0; line < lines; line++)
      for (let c = 0; c < 3; c++) {
        let acc = 0
        for (const [k, w] of weights.entries())
          acc += (src[(line * from + lo + k) * 3 + c] ?? 0) * w
        out[(o * lines + line) * 3 + c] = acc / sum
      }
  }
  return out
}

/**
 * How much of a pixel at (x, y) a rounded square `size` across covers, its corners `radius` round: 1 inside, 0 outside,
 * and the share in between along its edge, so the corners are smooth at any size.
 */
function cover(x: number, y: number, size: number, radius: number) {
  const corner = (v: number) => Math.max(radius - (v + 0.5), v + 0.5 - (size - radius), 0)
  const dx = corner(x)
  const dy = corner(y)
  return Math.min(1, Math.max(0, radius - Math.hypot(dx, dy) + 0.5))
}

/** `image` resized to `width` by `height`, one axis and then the other. */
const resize = (image: Image, width: number, height: number) =>
  pass(pass(image.data, image.width, width, image.height), image.height, height, width)

/**
 * The image on the site's ink, `width` by `height`, or as a little app icon: the ink a rounded square with clear
 * corners, so a favicon stands on its own dark tile in a light browser too.
 */
function icon(image: Image, width: number, height = width, rounded = false) {
  const data = resize(image, width, height)
  const png = new PNG({ width, height })
  const extra = gain(Math.min(width, height))
  const radius = width * TILE_RADIUS
  for (let i = 0; i < width * height; i++) {
    for (let c = 0; c < 3; c++) {
      const base = ink[c] ?? 0
      const lit = base + Math.max(0, (data[i * 3 + c] ?? 0) - base) * extra
      png.data[i * 4 + c] = Math.round(toSrgb(Math.min(1, lit)) * 255)
    }
    const alpha = rounded ? cover(i % width, Math.floor(i / width), width, radius) : 1
    png.data[i * 4 + 3] = Math.round(alpha * 255)
  }
  return PNG.sync.write(png)
}

/**
 * The mark as light alone, for laying over other light, as the header lays it over the hero's threads: the light
 * above the ink, less the bloom's veil (the brightest it is along the square's edge, so the square vanishes), as a
 * transparent PNG that is as opaque as its brightest channel, the way the page's canvases lay their light.
 */
function light(image: Image, size: number) {
  const data = resize(image, size, size)
  const extra = gain(size)
  const above = (i: number, c: number) =>
    Math.max(0, (data[i * 3 + c] ?? 0) - (ink[c] ?? 0)) * extra
  const last = size - 1
  const border = Array.from({ length: size }, (_, at) => [
    at,
    last * size + at,
    at * size,
    at * size + last,
  ]).flat()
  /** The brightest a pixel's light is, in any channel. */
  const peak = (i: number) => Math.max(above(i, 0), above(i, 1), above(i, 2))
  const veil = Math.max(...border.map(peak))
  const png = new PNG({ width: size, height: size })
  for (let i = 0; i < size * size; i++) {
    // Fading out over the veil's own level, so the shaded strands under the crossings keep their shape, and to nothing at
    // the square's edge. All three channels alike, so the light keeps its hue.
    const t = Math.min(1, Math.max(0, (peak(i) - veil * 0.6) / veil))
    const [x, y] = [i % size, Math.floor(i / size)]
    const inside = Math.min(1, Math.min(x, y, last - x, last - y) / LIGHT_EDGE)
    const keep = t * t * (3 - 2 * t) * inside
    const shown = [0, 1, 2].map((c) => toSrgb(Math.min(1, above(i, c) * keep)))
    const alpha = Math.max(...shown)
    for (let c = 0; c < 3; c++)
      png.data[i * 4 + c] = Math.round((alpha > 0 ? (shown[c] ?? 0) / alpha : 0) * 255)
    png.data[i * 4 + 3] = Math.round(alpha * 255)
  }
  return PNG.sync.write(png)
}

/** Every file this writes, kept until the last capture is in, so a failed run leaves the images as they were. */
const files: Array<[path: string, contents: Buffer | string]> = []

const mark = study()
const thick = study(THICK)
const tile = study(TILE)
for (const size of SIZES) {
  const favicon = FAVICONS.includes(size)
  const source = favicon ? tile : size <= SMALL ? thick : mark
  files.push([`${size}.png`, icon(source, size, size, favicon)])
}
/** The header's mark, as light, at 2× its 32px. */
const lightMark = light(thick, 64)
files.push(['light-64.png', lightMark])
/** The same mark for the auth server's consent page, which loads nothing from outside itself. */
files.push([
  '../../../../packages/login/src/mark.ts',
  `// Generated by \`pnpm logo\` (apps/web/scripts/logo.ts) from apps/web/static/icons/light-64.png. Don't edit.
/** Textile's mark as light, for dark backgrounds only: the consent page shows it inline. */
export const MARK_PNG =
  'data:image/png;base64,${lightMark.toString('base64')}'
`,
])
files.push(['social.png', icon(study(SOCIAL), SOCIAL_SIZE)])
for (const [file, [width, height]] of [
  ['banner.png', BANNER],
  ['../og.png', CARD],
] as const) {
  const banner = capture(`/dev/banner?w=${width}&h=${height}`, width, height, BANNER_CLEAR)
  files.push([file, icon(banner, width, height)])
}
for (const [path, contents] of files) writeFileSync(new URL(path, OUT), contents)
