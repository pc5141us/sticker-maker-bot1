import { Context } from 'telegraf';
import path from 'path';
import fs from 'fs/promises';
import sharp from 'sharp';
import { config } from '../config.js';
import { ensureDir, removeDir, formatBytes, escapeHtml } from '../utils/helpers.js';
import { getFileDownloadUrl, downloadFile } from '../services/telegram.js';
import { convertStaticSticker, convertVideoSticker, convertAnimatedWebp, convertVideoStickerWebm } from '../services/converter.js';
import { sendStickerFromFile } from '../services/telegram.js';
import { ensureUserStickerSet, sendStickerById } from '../services/stickerset.js';
import { db } from '../services/db.js';

/**
 * استقبال الصور المتحركة (GIF / APNG / WebP متحرك) أو فيديو GIF الذي يحوّله تليجرام إلى MP4،
 * وتحويلها إلى استكر متحرك متوافق مع واتساب (512×512، حتى 3 ثوانٍ، أقل من 500 كيلوبايت).
 */
export async function handleAnimatedMedia(ctx: Context) {
  const msg: any = (ctx as any).message;
  if (!msg) return;

  const media: any = msg.animation || msg.document;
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
  const isVideoDocument = !!msg.document && (mime.startsWith('video/') || isVideoName);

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
    const sizeStr = formatBytes(stats.size);

    await ctx.replyWithDocument(
      { source: outputPath, filename: 'sticker_wa_anim.webp' },
      {
        reply_parameters: replyToMessageId ? { message_id: replyToMessageId } : undefined,
        reply_to_message_id: replyToMessageId,
        caption:
          `✅ <b>تم تحويل الصورة المتحركة إلى استكر واتساب!</b>\n\n` +
          `• <b>النوع:</b> ${animated ? 'متحرك' : 'ثابت'}\n` +
          `• <b>المقاس:</b> 512×512 بكسل\n` +
          `• <b>الحجم:</b> ${sizeStr} (متوافق مع واتساب)\n\n` +
          `💡 احفظ الملف وأضفه إلى واتساب مباشرة.`,
        parse_mode: 'HTML'
      } as any
    );

    // معاينة متحركة داخل تليجرام: ملف .webp يُعرض في المحادثة كصورة ثابتة (أول إطار فقط)
    if (ext !== '.webp') {
      try {
        const previewPath = path.join(sessionDir, 'preview.webm');
        await convertVideoStickerWebm(inputPath, previewPath);
        const pv = await fs.stat(previewPath);
        if (pv.size <= 512 * 1024) {
          // 1) إضافة الاستكر إلى حزمة المستخدم في تيليجرام (حتى يحفظه في مكتبته)
          let setResult: any = null;
          if (ctx.from) {
            try {
              const me = await ctx.telegram.getMe();
              setResult = await ensureUserStickerSet({
                token: config.botToken,
                botUsername: me.username || 'stickermakerusbot',
                userId: ctx.from.id,
                webmPath: previewPath
              });
              console.log(
                `📚 [set] ${setResult.setName} created=${setResult.created} count=${setResult.stickerCount}`
              );
            } catch (e: any) {
              console.log(`📚 [set] add failed: ${e?.message}`);
            }
          }

          // 2) إرسال الاستكر نفسه ليظهر متحركاً في المحادثة
          let sent = false;
          if (setResult?.stickerFileId) {
            try {
              await sendStickerById(config.botToken, ctx.chat!.id as any, setResult.stickerFileId, replyToMessageId);
              sent = true;
            } catch (e: any) {
              console.log(`🎬 [media] sendSticker by id failed: ${e?.message}`);
            }
          }
          if (!sent) {
            await sendStickerFromFile({
              token: config.botToken,
              chatId: ctx.chat!.id as any,
              filePath: previewPath,
              filename: 'preview.webm',
              replyToMessageId
            });
          }
          console.log(`🎬 [media] webm sticker sent bytes=${pv.size}`);

          // 3) رابط الحزمة مرة واحدة عند إنشائها فقط
          // نرسل الرابط عند أول استكر في الحزمة (سواء أُنشئت الآن أو كانت فارغة)
          if (setResult && (setResult.created || setResult.stickerCount === 1)) {
            await ctx.reply(
              `🎉 <b>تم إنشاء حزمة استكراتك في تيليجرام!</b>\n\n` +
              `كل استكر متحرك تحوّله سيُضاف تلقائياً إلى هذه الحزمة (حتى 50 استكراً).\n` +
              `اضغط لإضافتها إلى مكتبتك:\n${setResult.link}`,
              { parse_mode: 'HTML' }
            ).catch(() => {});
          }
        } else {
          console.log(`🎬 [media] webm preview skipped bytes=${pv.size} (>512KB)`);
        }
      } catch (e: any) {
        console.log(`🎬 [media] webm preview failed: ${e?.message}`);
      }
    }

    if (ctx.from) db.incrementConversions(ctx.from.id);

    const tUploaded = Date.now();
    console.log(
      `⏱️ [media] ext=${ext} cold=${uptimeMs}ms download=${tDownloaded - tStart}ms ` +
      `convert=${tConverted - tDownloaded}ms upload=${tUploaded - tConverted}ms ` +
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
