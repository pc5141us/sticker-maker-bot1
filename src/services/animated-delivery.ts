import { Context } from 'telegraf';
import path from 'path';
import fs from 'fs/promises';
import { config } from '../config.js';
import { convertVideoStickerWebm } from './converter.js';
import { sendStickerFromFile } from './telegram.js';
import { ensureUserStickerSet, sendStickerById } from './stickerset.js';

/**
 * تسليم النسخة المتحركة من التحويل لكل مستخدم (وليس للأدمن فقط):
 * 1) إضافة الاستكر إلى حزمة المستخدم في تيليجرام (حتى يحفظه في مكتبته)
 * 2) إرسال الاستكر نفسه ليظهر متحركاً في المحادثة
 * 3) إرسال رابط الحزمة عند أول استكر فيها
 *
 * ملف .webp الذي يُسلَّم لواتساب يظهر في تيليجرام كصورة ثابتة (أول إطار فقط)،
 * لذلك هذا الجزء هو ما يجعل النتيجة تبدو متحركة للمستخدم.
 */
export async function deliverAnimatedSticker(
  ctx: Context,
  inputPath: string,
  sessionDir: string,
  replyToMessageId?: number
): Promise<void> {
  const previewPath = path.join(sessionDir, 'preview.webm');
  await convertVideoStickerWebm(inputPath, previewPath);
  const preview = await fs.stat(previewPath);

  if (preview.size > 512 * 1024) {
    console.log(`🎬 [sticker] webm skipped bytes=${preview.size} (>512KB)`);
    return;
  }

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
      // إشعار الأدمن عند إنشاء حزمة جديدة فقط (مرة واحدة لكل حزمة) — بدون انتظار
      if (setResult.created) {
        const from: any = (ctx as any).from;
        const name = [from?.first_name, from?.last_name].filter(Boolean).join(' ') || 'بدون اسم';
        const handle = from?.username ? `@${from.username}` : 'بدون معرف';
        const text =
          `🆕 حزمة استكرات جديدة\n` +
          `👤 ${name} · ${handle} · ${from?.id}\n` +
          `${setResult.title}\n` +
          `${setResult.link}`;
        ctx.telegram.sendMessage(config.adminId, text).catch((err: any) => {
          console.log(`📚 [set] admin notify failed: ${err?.message}`);
        });
      }
    } catch (e: any) {
      console.log(`📚 [set] add failed: ${e?.message}`);
    }
  }

  let sent = false;
  if (setResult?.stickerFileId) {
    try {
      await sendStickerById(config.botToken, ctx.chat!.id as any, setResult.stickerFileId, replyToMessageId);
      sent = true;
    } catch (e: any) {
      console.log(`🎬 [sticker] sendSticker by id failed: ${e?.message}`);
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
  console.log(`🎬 [sticker] webm sticker sent bytes=${preview.size}`);

  if (setResult && (setResult.created || setResult.stickerCount === 1)) {
    await ctx.reply(
      `🎉 <b>تم إنشاء حزمة استكراتك في تيليجرام!</b>\n\n` +
      `كل استكر متحرك تحوّله سيُضاف تلقائياً إلى هذه الحزمة (حتى 50 استكراً).\n` +
      `اضغط لإضافتها إلى مكتبتك:\n${setResult.link}`,
      { parse_mode: 'HTML' }
    ).catch(() => {});
  }
}
