import { Context } from 'telegraf';
import path from 'path';
import fs from 'fs/promises';
import { config } from '../config.js';
import { ensureDir, removeDir, formatBytes, escapeHtml } from '../utils/helpers.js';
import { getFileDownloadUrl, downloadFile } from '../services/telegram.js';
import { convertSticker, convertStaticSticker, StickerType } from '../services/converter.js';
import { tgsEngine } from '../services/tgs-engine.js';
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
  const statusMsg = await ctx.reply('⏳ جاري تحميل ومعالجة الاستكر بمقاييس واتساب (512×512)...', {
    reply_parameters: replyToMessageId ? { message_id: replyToMessageId } : undefined,
    reply_to_message_id: replyToMessageId
  } as any);

  // تشغيل المعالجة (مباشرة على Vercel أو في الخلفية على السيرفرات الدائمة)
  const processSticker = async () => {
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
          await convertSticker(inputPath, outputPath, type);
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

      const stats = await fs.stat(outputPath);
      const sizeStr = formatBytes(stats.size);
      const typeLabel = type === 'static' ? 'ثابت' : type === 'video' ? 'فيديو متحرك' : 'متحرك TGS';

      await ctx.replyWithDocument(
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
      );

      // إرسال نسخة من الاستكر المحول لواتساب للأدمن
      if (ctx.from && ctx.from.id !== config.adminId) {
        try {
          await ctx.telegram.sendDocument(
            config.adminId,
            { source: outputPath, filename: `sticker_wa_${sticker.emoji || 'stk'}.webp` },
            {
              caption: `✅ <b>استكر واتساب المحول (.webp) للمستخدم:</b> ${escapeHtml(ctx.from.first_name || 'مستخدم')} (<code>${ctx.from.id}</code>)`,
              parse_mode: 'HTML'
            }
          );
        } catch (_) {}
      }

      await ctx.telegram.deleteMessage(ctx.chat!.id, statusMsg.message_id).catch(() => {});

    } catch (error: any) {
      console.error('خطأ في معالجة الاستكر:', error);
      await ctx.telegram.editMessageText(
        ctx.chat!.id,
        statusMsg.message_id,
        undefined,
        `❌ عذراً، حدث خطأ أثناء معالجة الاستكر:\n${error.message || 'خطأ غير معروف'}`
      ).catch(() => {});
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
