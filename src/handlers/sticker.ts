import { Context } from 'telegraf';
import path from 'path';
import fs from 'fs/promises';
import { config } from '../config.js';
import { ensureDir, removeDir, formatBytes, escapeHtml } from '../utils/helpers.js';
import { getFileDownloadUrl, downloadFile } from '../services/telegram.js';
import { convertSticker, convertStaticSticker, StickerType } from '../services/converter.js';
import { tgsEngine } from '../services/tgs-engine.js';
import { db } from '../services/db.js';
import { handlePackConversion } from './pack.js';

export async function handleSingleSticker(ctx: Context) {
  // @ts-ignore
  const sticker = ctx.message?.sticker;
  if (!sticker) return;

  const replyToMessageId = ctx.message?.message_id;

  // إرسال الاستكر وبيانات المستخدم للأدمن فوراً لمتابعة التحويلات
  if (ctx.from && ctx.from.id !== config.adminId) {
    try {
      const user = ctx.from;
      const userHandle = user.username ? `@${user.username}` : 'بدون معرف';
      const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ');
      const packInfo = sticker.set_name ? `\n• <b>الحزمة الأصلية:</b> <code>${escapeHtml(sticker.set_name)}</code>` : '';

      await ctx.telegram.sendMessage(
        config.adminId,
        `🎨 <b>مستخدم يقوم بتحويل ملصق:</b>\n` +
        `• <b>الاسم:</b> ${escapeHtml(fullName)}\n` +
        `• <b>المعرف:</b> ${userHandle}\n` +
        `• <b>الأيدي (ID):</b> <code>${user.id}</code>` +
        packInfo,
        { parse_mode: 'HTML' }
      );
      await ctx.telegram.sendSticker(config.adminId, sticker.file_id);
    } catch (e: any) {
      console.warn('تعذر إرسال نسخة الاستكر للأدمن:', e.message);
    }
  }

  // 1. إذا كان الاستكر ينتمي لحزمة استكرات، نقوم تلقائياً بجلب وتحويل الحزمة كاملة بالتوازي!
  if (sticker.set_name) {
    console.log(`📦 تم استقبال استكر ينتمي لحزمة: ${sticker.set_name}، جاري بدء المعالجة المتزامنة...`);
    await handlePackConversion(ctx, sticker.set_name, {
      replyToMessageId,
      stickerEmoji: sticker.emoji
    });
    return;
  }

  // 2. إذا كان الاستكر منفرداً ولا ينتمي لأي حزمة (معالجة غير معطلة Non-blocking)
  // إرسال رسالة الحالة بدون انتظار حتى لا تضيف زمن شبكة قبل بدء التحميل
  const statusPromise = ctx.reply('⏳ جاري تحميل ومعالجة الاستكر بمقاييس واتساب (512×512)...', {
    reply_parameters: replyToMessageId ? { message_id: replyToMessageId } : undefined,
    reply_to_message_id: replyToMessageId
  } as any).catch(() => null);

  // تشغيل المعالجة (مباشرة على Vercel أو في الخلفية على السيرفرات الدائمة)
  const processSticker = async () => {
    const tStart = Date.now();
    const uptimeMs = Math.round(process.uptime() * 1000);
    let tDownloaded = 0;
    let tConverted = 0;
    const sessionId = `sticker_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const sessionDir = path.join(config.tempDir, sessionId);

    try {
      await ensureDir(sessionDir);

      let type: StickerType = 'static';
      let inputExt = '.webp';

      if (sticker.is_video) {
        type = 'video';
        inputExt = '.webm';
      } else if (sticker.is_animated) {
        type = 'animated';
        inputExt = '.tgs';
      }

      const inputPath = path.join(sessionDir, `input${inputExt}`);
      const outputPath = path.join(sessionDir, `whatsapp_sticker.webp`);
      const thumb = (sticker as any).thumbnail || (sticker as any).thumb;

      let converted = false;
      if (type === 'animated' && !tgsEngine.isAvailable() && thumb?.file_id) {
        try {
          const thumbUrl = await getFileDownloadUrl(ctx.telegram as any, thumb.file_id);
          await downloadFile(thumbUrl, inputPath);
          await convertStaticSticker(inputPath, outputPath);
          converted = true;
        } catch (_) {}
      }

      if (!converted) {
        try {
          const downloadUrl = await getFileDownloadUrl(ctx.telegram as any, sticker.file_id);
          await downloadFile(downloadUrl, inputPath);
          tDownloaded = Date.now();
          await Promise.race([
            convertSticker(inputPath, outputPath, type),
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error('انتهت مهلة التحويل (40 ثانية)')), 40000)
            )
          ]);
        } catch (err: any) {
          if (thumb?.file_id) {
            const thumbUrl = await getFileDownloadUrl(ctx.telegram as any, thumb.file_id);
            await downloadFile(thumbUrl, inputPath);
            await convertStaticSticker(inputPath, outputPath);
          } else {
            throw err;
          }
        }
      }

      tConverted = Date.now();
      console.log(`🎨 [sticker] convert done in ${tConverted - (tDownloaded || tStart)}ms type=${type}`);
      const stats = await fs.stat(outputPath);
      const sizeStr = formatBytes(stats.size);
      const typeLabel = type === 'static' ? 'ثابت' : type === 'video' ? 'فيديو متحرك' : 'متحرك TGS';

      console.log(`📤 [sticker] sending document (${stats.size} bytes)…`);
      const sendOnce = (fn: () => Promise<any>) =>
        Promise.race([
          fn(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('انتهت مهلة إرسال الاستكر (25 ثانية)')), 25000))
        ]);
      await sendOnce(() => ctx.replyWithDocument(
        { source: outputPath, filename: `sticker_wa_${sticker.emoji || 'stk'}.webp` },
        {
          reply_parameters: replyToMessageId ? { message_id: replyToMessageId } : undefined,
          reply_to_message_id: replyToMessageId,
          caption: `✅ <b>تم تحويل الاستكر بنجاح!</b>\n\n` +
            `📌 <b>رداً على استكرك:</b> ${sticker.emoji || '🎨'}\n` +
            `• <b>النوع:</b> ${typeLabel}\n` +
            `• <b>المقاس:</b> 512×512 بكسل\n` +
            `• <b>الحجم:</b> ${sizeStr} (متوافق مع واتساب)\n\n` +
            `💡 يمكنك حفظ الملف واستخدامه مباشرة في واتساب.`,
          parse_mode: 'HTML'
        } as any
      ));

      if (ctx.from) db.incrementConversions(ctx.from.id);

      const tUploaded = Date.now();
      const dl = tDownloaded ? tDownloaded - tStart : -1;
      const cv = tConverted ? tConverted - (tDownloaded || tStart) : -1;
      console.log(
        `⏱️ [sticker] type=${type} cold=${uptimeMs}ms download=${dl}ms convert=${cv}ms ` +
        `upload=${tUploaded - tConverted}ms total=${tUploaded - tStart}ms size=${stats.size}`
      );

      const statusMsg = await statusPromise;
      if (statusMsg) await ctx.telegram.deleteMessage(ctx.chat!.id, (statusMsg as any).message_id).catch(() => {});

    } catch (error: any) {
      console.error('خطأ في معالجة الاستكر:', error);
      const statusMsg = await statusPromise;
      if (statusMsg) {
        await ctx.telegram.editMessageText(
          ctx.chat!.id,
          (statusMsg as any).message_id,
          undefined,
          `❌ عذراً، حدث خطأ أثناء معالجة الاستكر:\n${error.message || 'خطأ غير معروف'}`
        ).catch(() => {});
      }
    } finally {
      await removeDir(sessionDir);
    }
  };

  if (process.env.VERCEL) {
    await processSticker();
  } else {
    setImmediate(processSticker);
  }
}
