import { Context } from 'telegraf';
import path from 'path';
import fs from 'fs/promises';
import sharp from 'sharp';
import { config } from '../config.js';
import { ensureDir, removeDir, formatBytes, escapeHtml } from '../utils/helpers.js';
import { getFileDownloadUrl, downloadFile } from '../services/telegram.js';
import { convertStaticSticker, convertVideoSticker, convertAnimatedWebp } from '../services/converter.js';
import { deliverAnimatedSticker, deliverStaticSticker } from '../services/animated-delivery.js';
import { db } from '../services/db.js';

/**
 * استقبال الصور المتحركة (GIF / APNG / WebP متحرك) أو فيديو GIF الذي يحوّله تليجرام إلى MP4،
 * وتحويلها إلى استكر متحرك متوافق مع واتساب (512×512، حتى 3 ثوانٍ، أقل من 500 كيلوبايت).
 */
export async function handleAnimatedMedia(ctx: Context) {
  const msg: any = (ctx as any).message;
  if (!msg) return;

  const media: any = msg.animation || msg.video || msg.document;
  if (!media) return;

  const mime: string = (media.mime_type || '').toLowerCase();
  const fileName: string = (media.file_name || '').toLowerCase();

  const isGif = mime === 'image/gif' || fileName.endsWith('.gif');
  const isApng = mime === 'image/apng' || fileName.endsWith('.apng');
  const isWebp = mime === 'image/webp' || fileName.endsWith('.webp');
  // تليجرام يحوّل صور GIF إلى فيديو MP4 ويضعها في animation
  // وإذا أُرسلت كملف (document) تصل أيضاً mp4 باسم ينتهي بـ .mp4 — وهذا كان يُهمَل تماماً
  const isVideoName = /\.(mp4|webm|mov|mkv|m4v)$/.test(fileName);
  const isTelegramAnimation = !!msg.animation && (mime.startsWith('video/') || isVideoName);
  const isVideoDocument = !!(msg.document || msg.video) && (mime.startsWith('video/') || isVideoName || !!msg.video);

  console.log(
    `🎬 [media] in kind=${msg.animation ? 'animation' : 'document'} mime=${mime || 'none'} ` +
    `name=${fileName || 'none'} size=${media.file_size || 0}`
  );

  if (!isGif && !isApng && !isWebp && !isTelegramAnimation && !isVideoDocument) return;

  // حد أقصى للحجم: الملفات الضخمة تفشل داخل مهلة Vercel (60 ثانية)
  const sizeBytes = Number(media.file_size || 0);
  if (sizeBytes > 12 * 1024 * 1024) {
    await ctx
      .reply(
        `⚠️ <b>الملف كبير جداً (${formatBytes(sizeBytes)}).</b>\n` +
        `الحد الأقصى للتحويل ${formatBytes(12 * 1024 * 1024)}. جرّب ملفاً أصغر أو أرسله كملصق (Sticker).`,
        { parse_mode: 'HTML' }
      )
      .catch(() => {});
    return;
  }

  const tStart = Date.now();
  const uptimeMs = Math.round(process.uptime() * 1000);
  let tDownloaded = 0;
  let tConverted = 0;

  const replyToMessageId = msg.message_id;
  // بدون انتظار: لا نضيّع زمن شبكة قبل بدء التحميل
  const statusPromise = ctx.reply('⏳ جاري تحويل الصورة المتحركة إلى استكر واتساب…', {
    reply_parameters: replyToMessageId ? { message_id: replyToMessageId } : undefined,
    reply_to_message_id: replyToMessageId
  } as any).catch(() => null);

  const sessionId = `anim_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const sessionDir = path.join(config.tempDir, sessionId);

  try {
    await ensureDir(sessionDir);

    let ext = '.gif';
    if (isApng) ext = '.apng';
    else if (isWebp) ext = '.webp';
    else if (isTelegramAnimation || isVideoDocument) ext = '.mp4';

    const inputPath = path.join(sessionDir, `input${ext}`);
    const outputPath = path.join(sessionDir, 'whatsapp_sticker.webp');

    console.log(
      `🎬 [media] path=${isVideoDocument ? 'video-document->ffmpeg' : isTelegramAnimation ? 'animation->ffmpeg' : isWebp ? 'webp->sharp' : 'gif/apng->ffmpeg'} ext=${ext}`
    );
    const downloadUrl = await getFileDownloadUrl(ctx.telegram as any, media.file_id);
    await downloadFile(downloadUrl, inputPath);
    tDownloaded = Date.now();

    let animated = true;
    if (isWebp) {
      try {
        const meta = await sharp(inputPath, { animated: true }).metadata();
        if ((meta.pages || 1) <= 1) animated = false;
      } catch (_) {}
    }

    const convertWithTimeout = async (fn: () => Promise<any>) =>
      Promise.race([
        fn(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('انتهت مهلة التحويل (40 ثانية)')), 40000)
        )
      ]);

    if (!animated) {
      await convertWithTimeout(() => convertStaticSticker(inputPath, outputPath));
    } else if (isWebp) {
      // ffmpeg لا يفك ترميز WebP المتحرك، لذا نستخدم sharp
      await convertWithTimeout(() => convertAnimatedWebp(inputPath, outputPath));
    } else {
      await convertWithTimeout(() => convertVideoSticker(inputPath, outputPath));
    }

    tConverted = Date.now();
    const stats = await fs.stat(outputPath);
    // تشخيص: هل الناتج متحرك فعلاً (صفحات + ANIM/ANMF) أم صورة ثابتة
    try {
      const outMeta = await sharp(outputPath, { animated: true }).metadata();
      const outBuf = await fs.readFile(outputPath);
      console.log(
        `🔎 [media] out format=${outMeta.format} w=${outMeta.width} h=${outMeta.height} ` +
        `pages=${outMeta.pages} ANIM=${outBuf.indexOf(Buffer.from('ANIM')) !== -1} ` +
        `ANMF=${outBuf.indexOf(Buffer.from('ANMF')) !== -1} bytes=${outBuf.length}`
      );
    } catch (e: any) {
      console.log(`🔎 [media] out inspect failed: ${e?.message}`);
    }
    // المسار المتحرك: نرسل الاستكر المتحرك فقط (لا ملف .webp ثابت)
    let animatedSent = false;
    if (ext !== '.webp') {
      try {
        await deliverAnimatedSticker(ctx, inputPath, sessionDir, replyToMessageId);
        animatedSent = true;
      } catch (e: any) {
        console.log(`🎬 [media] animated delivery failed: ${e?.message}`);
      }
    }

    // احتياط فقط: لا نُرسل ملفاً ثابتاً إلا إذا تعذّرت النسخة المتحركة
    if (!animatedSent) {
      console.log(`🎬 [media] falling back to static webp file (ext=${ext})`);
      await ctx.replyWithDocument(
        { source: outputPath, filename: 'sticker_wa_anim.webp' },
        {
          reply_parameters: replyToMessageId ? { message_id: replyToMessageId } : undefined,
          reply_to_message_id: replyToMessageId,
          caption:
            `✅ <b>تم تحويل الصورة المتحركة إلى استكر واتساب!</b>\n\n` +
            `• <b>النوع:</b> ${animated ? 'متحرك' : 'ثابت'}\n` +
            `• <b>المقاس:</b> 512×512 بكسل\n` +
            `• <b>الحجم:</b> ${formatBytes(stats.size)} (متوافق مع واتساب)\n\n` +
            `💡 احفظ الملف وأضفه إلى واتساب مباشرة.`,
          parse_mode: 'HTML'
        } as any
      );
    }

    if (ctx.from) db.incrementConversions(ctx.from.id);

    const tUploaded = Date.now();
    console.log(
      `⏱️ [media] ext=${ext} cold=${uptimeMs}ms download=${tDownloaded - tStart}ms ` +
      `convert=${tConverted - tDownloaded}ms send=${tUploaded - tConverted}ms animated=${animatedSent} ` +
      `total=${tUploaded - tStart}ms size=${stats.size}`
    );

    const statusMsg = await statusPromise;
    if (statusMsg) {
      await ctx.telegram.deleteMessage(ctx.chat!.id, (statusMsg as any).message_id).catch(() => {});
    }
  } catch (error: any) {
    console.error('خطأ في تحويل الصورة المتحركة:', error);
    const text = `❌ عذراً، تعذر تحويل الصورة المتحركة:\n${escapeHtml(error.message || 'خطأ غير معروف')}`;
    const statusMsg = await statusPromise;
    if (statusMsg) {
      await ctx.telegram
        .editMessageText(ctx.chat!.id, (statusMsg as any).message_id, undefined, text, { parse_mode: 'HTML' })
        .catch(() => {});
    } else {
      await ctx.reply(text, { parse_mode: 'HTML' }).catch(() => {});
    }
  } finally {
    await removeDir(sessionDir);
  }
}

/**
 * تحويل صورة عادية إلى استكر ثابت (512×512، webp أقل من 100 كيلوبايت)
 * وإضافتها إلى حزمة المستخدم الثابتة المنفصلة عن حزمة المتحرك.
 */
export async function handlePhoto(ctx: Context) {
  const msg: any = (ctx as any).message;
  const sizes: any[] = msg?.photo;
  if (!sizes || sizes.length === 0) return;

  const largest = sizes[sizes.length - 1];
  const replyToMessageId = msg.message_id;
  const statusPromise = ctx
    .reply('⏳ جاري تحويل الصورة إلى استكر...', {
      reply_parameters: replyToMessageId ? { message_id: replyToMessageId } : undefined,
      reply_to_message_id: replyToMessageId
    } as any)
    .catch(() => null);

  const sessionId = `photo_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const sessionDir = path.join(config.tempDir, sessionId);

  try {
    await ensureDir(sessionDir);
    const inputPath = path.join(sessionDir, 'input.jpg');
    const outputPath = path.join(sessionDir, 'whatsapp_sticker.webp');

    const downloadUrl = await getFileDownloadUrl(ctx.telegram as any, largest.file_id);
    await downloadFile(downloadUrl, inputPath);
    await convertStaticSticker(inputPath, outputPath);
    const stats = await fs.stat(outputPath);
    console.log(`🖼️ [photo] converted bytes=${stats.size}`);

    await deliverStaticSticker(ctx, outputPath, replyToMessageId);
    if (ctx.from) db.incrementConversions(ctx.from.id);

    const statusMsg = await statusPromise;
    if (statusMsg) await ctx.telegram.deleteMessage(ctx.chat!.id, (statusMsg as any).message_id).catch(() => {});
  } catch (error: any) {
    console.error('خطأ في تحويل الصورة:', error);
    const text = `❌ عذراً، تعذر تحويل الصورة إلى استكر:\n${escapeHtml(error.message || 'خطأ غير معروف')}`;
    const statusMsg = await statusPromise;
    if (statusMsg) {
      await ctx.telegram
        .editMessageText(ctx.chat!.id, (statusMsg as any).message_id, undefined, text, { parse_mode: 'HTML' })
        .catch(() => {});
    } else {
      await ctx.reply(text, { parse_mode: 'HTML' }).catch(() => {});
    }
  } finally {
    await removeDir(sessionDir);
  }
}
