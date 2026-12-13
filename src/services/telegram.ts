import fs from 'fs';
import { pipeline } from 'stream/promises';
import { Readable } from 'stream';

export interface StickerInfo {
  fileId: string;
  fileUniqueId: string;
  emoji?: string;
  isAnimated: boolean;
  isVideo: boolean;
}

/**
 * الحصول على رابط تحميل الملف من تليجرام مع إعادة المحاولة التلقائية
 */
export async function getFileDownloadUrl(tg: any, fileId: string, retries = 2): Promise<string> {
  const telegram = tg?.telegram || tg;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const fileLink = await telegram.getFileLink(fileId);
      return fileLink.toString();
    } catch (err) {
      if (attempt === retries) throw err;
      await new Promise(r => setTimeout(r, 600));
    }
  }
  throw new Error('فشل جلب رابط الملف من تليجرام');
}

/**
 * تحميل الملف وحفظه محلياً في المسار المحدد مع إعادة المحاولة التلقائية
 */
export async function downloadFile(url: string, destinationPath: string, retries = 1): Promise<void> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const t0 = Date.now();
    try {
      // مهلة قصيرة لكل محاولة: التحميل من تليجرام يجب أن يكون سريعاً، والتعلّق يعني مشكلة شبكة
      const response = await fetch(url, { signal: AbortSignal.timeout(12000) } as any);
      if (!response.ok || !response.body) {
        throw new Error(`فشل تحميل الملف: ${response.status} ${response.statusText}`);
      }

      const nodeStream = Readable.fromWeb(response.body as any);
      const fileWriteStream = fs.createWriteStream(destinationPath);
      await pipeline(nodeStream, fileWriteStream);
      console.log(`⬇️ [download] ok attempt=${attempt + 1} in ${Date.now() - t0}ms`);
      return;
    } catch (err: any) {
      console.warn(`⬇️ [download] attempt=${attempt + 1} failed after ${Date.now() - t0}ms: ${err?.message || err}`);
      if (attempt === retries) throw err;
      await new Promise(r => setTimeout(r, 500));
    }
  }
}

/**
 * جلب تفاصيل حزمة استكرات تليجرام كاملة
 */
export async function getStickerSet(tg: any, name: string) {
  const telegram = tg?.telegram || tg;
  try {
    const stickerSet = await telegram.getStickerSet(name);
    return stickerSet;
  } catch (error: any) {
    throw new Error(`تعذر العثور على حزمة الاستكرات باسم: "${name}". تأكد من صحة الرابط أو الاسم.`);
  }
}
