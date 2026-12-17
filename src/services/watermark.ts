import fs from 'fs/promises';
import path from 'path';
import sharp from 'sharp';
import type { Sharp } from 'sharp';
import { config } from '../config.js';
import { WATERMARK_PNG_BASE64, WATERMARK_WIDTH, WATERMARK_HEIGHT } from '../assets/watermark.js';

/**
 * العلامة المائية كمساحة إضافية، لا كرسم فوق الصورة.
 *
 * الفكرة: كانفس الاستكر 512×512. الإطار الأصلي يُصغَّر فقط (بدون قص أو تمديد)
 * ليدخل في 512×(512-ارتفاع الشريط)، والباقي شفاف، والشريط المضاف أسفل الإطار
 * يحمل صورة العلامة. فلا يُغطى أي جزء من الصورة ولا يُقص منها شيء.
 */

export const CANVAS = 512;
const STRIP_RATIO = 0.098;

/** ارتفاع الشريط المضاف أسفل الإطار (≈50px عند 512) */
export const STRIP_HEIGHT = Math.max(16, Math.round(CANVAS * STRIP_RATIO));
/** ارتفاع المساحة المتاحة للإطار نفسه */
export const CONTENT_HEIGHT = CANVAS - STRIP_HEIGHT;

export function watermarkEnabled(): boolean {
  return config.watermarkEnabled;
}

/** موضع العلامة داخل الشريط (في منتصفه أفقياً ورأسياً) */
export function watermarkPlacement() {
  return {
    left: Math.max(0, Math.round((CANVAS - WATERMARK_WIDTH) / 2)),
    top: CONTENT_HEIGHT + Math.max(0, Math.round((STRIP_HEIGHT - WATERMARK_HEIGHT) / 2))
  };
}

let cachedPath: string | null = null;

/** مسار صورة العلامة على القرص (تُكتب مرة واحدة في مجلد المؤقت) */
export async function watermarkPngPath(): Promise<string | null> {
  if (!config.watermarkEnabled) return null;
  if (cachedPath) {
    try {
      await fs.access(cachedPath);
      return cachedPath;
    } catch (_) {
      cachedPath = null;
    }
  }
  await fs.mkdir(config.tempDir, { recursive: true }).catch(() => {});
  const target = path.join(config.tempDir, 'watermark_strip.png');
  await fs.writeFile(target, Buffer.from(WATERMARK_PNG_BASE64, 'base64'));
  cachedPath = target;
  return target;
}

/** نفس الصورة في الذاكرة، لمسارات sharp */
export function watermarkBuffer(): Buffer | null {
  if (!config.watermarkEnabled) return null;
  return Buffer.from(WATERMARK_PNG_BASE64, 'base64');
}

/**
 * فلتر ffmpeg: يصغّر الإطار بالنسبة الطبيعية داخل مساحة 512×462، يجعل ما حوله شفافاً،
 * ثم يوسّع الكانفس إلى 512×512 بشريط شفاف أسفله.
 * contentScale: تصغير إضافي للإطار (لخطوات ضغط الحجم) مع بقاء الكانفس 512.
 */
export function fitFilter(contentScale?: number): string {
  const scale = contentScale
    ? `scale=${contentScale}:${contentScale}:force_original_aspect_ratio=decrease:flags=fast_bilinear`
    : `scale=${CANVAS}:${CONTENT_HEIGHT}:force_original_aspect_ratio=decrease:flags=fast_bilinear`;
  return (
    `${scale},format=rgba` +
    `,pad=${CANVAS}:${CONTENT_HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=0x00000000` +
    `,pad=${CANVAS}:${CANVAS}:0:0:color=0x00000000`
  );
}

/**
 * filter_complex كامل: الإطار + العلامة فوقه في الشريط.
 * يتطلب أن يكون الدخل الثاني (1:v) هو صورة العلامة.
 */
export function watermarkComplexFilter(fps: number | null, contentScale?: number): string {
  const { left, top } = watermarkPlacement();
  const pre = fps ? `fps=${fps},` : '';
  return (
    `[0:v]${pre}${fitFilter(contentScale)}[bg];` +
    `[1:v]format=rgba[wm];` +
    `[bg][wm]overlay=x=${left}:y=${top}[out]`
  );
}

/**
 * نفس المعالجة بمسار sharp (الصور الثابتة): تصغير بالنسبة الطبيعية، كانفس 512×512 شفاف،
 * والعلامة داخل الشريط.
 */
export async function buildStaticCanvas(inputPath: string): Promise<Sharp> {
  const resized = await sharp(inputPath)
    .resize(CANVAS, CONTENT_HEIGHT, {
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 0 }
    })
    // .png() ضروري: بدونها sharp يعيد الترميز بصيغة الدخل (JPEG) وتضيع قناة الشفافية
    .png()
    .toBuffer({ resolveWithObject: true });

  const padTop = Math.max(0, Math.round((CONTENT_HEIGHT - resized.info.height) / 2));
  const padLeft = Math.max(0, Math.round((CANVAS - resized.info.width) / 2));

  let canvas = sharp(resized.data).extend({
    top: padTop,
    bottom: Math.max(0, CONTENT_HEIGHT - resized.info.height - padTop) + STRIP_HEIGHT,
    left: padLeft,
    right: Math.max(0, CANVAS - resized.info.width - padLeft),
    background: { r: 0, g: 0, b: 0, alpha: 0 }
  });

  const wm = watermarkBuffer();
  if (wm) {
    const { left, top } = watermarkPlacement();
    canvas = canvas.composite([{ input: wm, left, top }]);
  }
  return canvas;
}
