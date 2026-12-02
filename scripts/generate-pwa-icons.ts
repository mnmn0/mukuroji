import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

/** One raster icon rendered from the brand mark. */
type IconVariant = {
  /** Output file name under `web/public`. */
  fileName: string
  /** Square edge length in CSS pixels. */
  size: number
  /**
   * Fraction of the edge occupied by the symbol's 1024px canvas, whose seeds already fill only its
   * middle 72%; maskable icons shrink it so the seeds stay inside the 80% safe zone.
   */
  markScale: number
}

/** The logo's ground color, so every raster icon matches `web/src/assets/mukuroji-icon.svg`. */
const iconBackground = '#1c2c27'

/** Icons referenced by `manifest.webmanifest`, `index.html`, and `offline.html`. */
const iconVariants: IconVariant[] = [
  { fileName: 'pwa-192x192.png', size: 192, markScale: 1 },
  { fileName: 'pwa-512x512.png', size: 512, markScale: 1 },
  { fileName: 'pwa-maskable-512x512.png', size: 512, markScale: 0.8 },
  { fileName: 'apple-touch-icon.png', size: 180, markScale: 1 },
]

const repositoryRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const sourceSvgPath = resolve(repositoryRoot, 'web/src/assets/mukuroji-symbol.svg')
const outputDirectory = resolve(repositoryRoot, 'web/public')

/**
 * Renders every PWA icon from the brand SVG with headless Chromium.
 *
 * Set `PWA_ICON_CHROMIUM_PATH` to use a system Chromium instead of the Playwright download.
 *
 * @returns A promise that settles once every icon is written.
 */
async function generatePwaIcons(): Promise<void> {
  const svg = await readFile(sourceSvgPath)
  const markUrl = `data:image/svg+xml;base64,${svg.toString('base64')}`
  const executablePath = process.env.PWA_ICON_CHROMIUM_PATH
  const browser = await chromium.launch(executablePath ? { executablePath } : {})

  try {
    const page = await browser.newPage({ deviceScaleFactor: 1 })

    for (const variant of iconVariants) {
      const markSize = Math.round(variant.size * variant.markScale)

      await page.setViewportSize({ width: variant.size, height: variant.size })
      await page.setContent(
        `<body style="margin:0;width:${variant.size}px;height:${variant.size}px;background:${iconBackground};`
        + 'display:flex;align-items:center;justify-content:center">'
        + `<img src="${markUrl}" alt="" style="width:${markSize}px;height:${markSize}px;object-fit:contain"></body>`,
      )
      await page.waitForFunction(() => Array.from(document.images).every((image) => image.complete))
      await page.screenshot({ path: resolve(outputDirectory, variant.fileName) })
    }
  } finally {
    await browser.close()
  }
}

await generatePwaIcons()
