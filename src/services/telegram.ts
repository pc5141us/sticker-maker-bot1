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

/**
 * إرسال ملف محلي عبر sendDocument مباشرة باستخدام fetch القياسي (undici).
 *
 * السبب: Telegraf يرفع الملفات عبر node-fetch، وعلى Vercel لوحظ أن الرفع
 * يبدأ ثم لا يعود أبداً (لا نجاح ولا خطأ) حتى تنتهي المهلة. بناء
 * multipart/form-data بأنفسنا مع مهلة صريحة يتجاوز المشكلة.
 */
export interface SendDocumentParams {
  token: string;
  chatId: number | string;
  filePath: string;
  filename: string;
  caption?: string;
  parseMode?: 'HTML';
  replyToMessageId?: number;
  replyMarkup?: any;
  timeoutMs?: number;
  /** طريقة تليجرام: sendDocument (افتراضي) أو sendSticker */
  method?: string;
  /** اسم الحقل في الطلب: document (افتراضي) أو sticker */
  field?: string;
}

export async function sendDocumentFromFile(params: SendDocumentParams): Promise<any> {
  const {
    token, chatId, filePath, filename, caption, parseMode,
    replyToMessageId, replyMarkup, timeoutMs = 20000,
    method = 'sendDocument', field = 'document'
  } = params;

  const t0 = Date.now();
  const buffer = await fs.promises.readFile(filePath);

  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append(
    field,
    new Blob([new Uint8Array(buffer)], { type: 'application/octet-stream' }),
    filename
  );
  if (caption) form.append('caption', caption);
  if (parseMode) form.append('parse_mode', parseMode);
  if (replyToMessageId) {
    form.append('reply_parameters', JSON.stringify({
      message_id: replyToMessageId,
      allow_sending_without_reply: true
    }));
  }
  if (replyMarkup) {
    form.append('reply_markup', JSON.stringify(replyMarkup.reply_markup ?? replyMarkup));
  }

  const url = `https://api.telegram.org/bot${token}/${method}`;
  const res = await fetch(url, {
    method: 'POST',
    body: form as any,
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await res.text();
  console.log(
    `📤 [${method}] bytes=${buffer.length} status=${res.status} in ${Date.now() - t0}ms ${text.slice(0, 160)}`
  );
  if (!res.ok) {
    throw new Error(`فشل إرسال الملف إلى تليجرام (${res.status}): ${text.slice(0, 200)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** إرسال ملصق فيديو (.webm) — يظهر متحركاً داخل تليجرام */
export async function sendStickerFromFile(
  params: Omit<SendDocumentParams, 'method' | 'field'>
): Promise<any> {
  return sendDocumentFromFile({ ...params, method: 'sendSticker', field: 'sticker' });
}
