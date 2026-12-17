import { Context } from 'telegraf';
import { escapeHtml } from '../utils/helpers.js';
import { extractPackName } from '../utils/helpers.js';
import { getStickerSet } from '../services/telegram.js';
import { db } from '../services/db.js';
import { taskManager } from '../services/task-manager.js';
import {
  PackJob,
  newPackJobId,
  saveJob,
  startPackJob
} from '../services/pack-batch.js';
import { config } from '../config.js';

export interface PackConversionOptions {
  replyToMessageId?: number;
  stickerEmoji?: string;
}

/**
 * تحويل حزمة استكرات كاملة إلى ملفات .wastickers لواتساب.
 *
 * الحزمة تُحوَّل على دفعات: كل دفعة في استدعاء مستقل بمهلة جديدة، وتستدعي
 * الدفعة التالية من نهايتها، فلا يوجد حد أقصى لعدد استكرات الحزمة.
 */
export async function handlePackConversion(ctx: Context, input: string, options?: PackConversionOptions) {
  const packName = extractPackName(input);
  const replyParams = options?.replyToMessageId ? { message_id: options.replyToMessageId } : undefined;

  if (!packName) {
    await ctx.reply(
      '❌ الرابط أو الاسم غير صالح. يرجى إرسال رابط حزمة صالح مثل:\n' +
      '<code>https://t.me/addstickers/Animals</code>\nأو اسم الحزمة مباشرة.',
      {
        parse_mode: 'HTML',
        reply_parameters: replyParams,
        reply_to_message_id: options?.replyToMessageId
      } as any
    );
    return;
  }

  // إرسال رسالة الحالة فوراً في أجزاء من الثانية دون تعطيل البوت
  const statusMsg = await ctx.reply(
    `🔍 جاري فحص الحزمة: <code>${escapeHtml(packName)}</code>...`,
    {
      parse_mode: 'HTML',
      reply_parameters: replyParams,
      reply_to_message_id: options?.replyToMessageId
    } as any
  );

  const taskId = `pack_${packName}_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
  const userId = ctx.from?.id || 0;
  const userName = ctx.from?.username ? `@${ctx.from.username}` : (ctx.from?.first_name || 'مستخدم');
  const chatId = ctx.chat!.id;
  const statusMsgId = statusMsg.message_id;

  await taskManager.enqueue(
    taskId,
    userId,
    userName,
    packName,
    async () => {
      const stickerSet = await getStickerSet(ctx.telegram as any, packName);
      const totalStickers = stickerSet.stickers.length;

      if (totalStickers === 0) {
        await ctx.telegram.editMessageText(
          chatId,
          statusMsgId,
          undefined,
          '⚠️ هذه الحزمة فارغة ولا تحتوي على أي استكرات!'
        ).catch(() => {});
        return;
      }

      // إشعار الأدمن عند تحويل حزمة عبر رابط نصي (وليس استكراً مباشراً)
      if (ctx.from && ctx.from.id !== config.adminId && !options?.stickerEmoji) {
        try {
          const user = ctx.from;
          const userHandle = user.username ? `@${user.username}` : 'بدون معرف';
          const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ');
          await ctx.telegram.sendMessage(
            config.adminId,
            `📦 <b>مستخدم يقوم بتحويل حزمة استكرات:</b>\n` +
            `• <b>الاسم:</b> ${escapeHtml(fullName)}\n` +
            `• <b>المعرف:</b> ${userHandle}\n` +
            `• <b>الأيدي (ID):</b> <code>${user.id}</code>\n` +
            `• <b>اسم الحزمة:</b> <code>${escapeHtml(stickerSet.title)}</code> (<code>${escapeHtml(packName)}</code>)\n` +
            `• <b>رابط الحزمة:</b> https://t.me/addstickers/${packName}`,
            { parse_mode: 'HTML' }
          );
          if (stickerSet.stickers.length > 0) {
            await ctx.telegram.sendSticker(config.adminId, stickerSet.stickers[0].file_id);
          }
        } catch (_) {}
      }

      const totalParts = Math.ceil(totalStickers / 30);
      const stickerEmojiText = options?.stickerEmoji ? `${options.stickerEmoji} ` : '';

      await ctx.telegram.editMessageText(
        chatId,
        statusMsgId,
        undefined,
        `📦 <b>تم العثور على الحزمة:</b>\n` +
        `• <b>الاستكر المستلم:</b> ${stickerEmojiText}<code>${escapeHtml(stickerSet.title)}</code>\n` +
        `• <b>إجمالي الاستكرات:</b> ${totalStickers}\n` +
        `• <b>سيتم التحويل كاملاً في:</b> ${totalParts} جزء (30 استكر لكل جزء)\n\n` +
        `⚡ يبدأ التحويل الآن ويُرسل كل جزء فور جهوزه (0/${totalStickers})...`,
        { parse_mode: 'HTML' }
      ).catch(() => {});

      // عدّ الحزمة كتحويل واحد في إحصائيات المستخدم
      if (ctx.from) db.incrementConversions(ctx.from.id);

      const job: PackJob = {
        id: newPackJobId(),
        packName,
        title: stickerSet.title,
        chatId,
        userId,
        userName,
        statusMsgId,
        replyToMessageId: options?.replyToMessageId,
        stickerEmoji: options?.stickerEmoji,
        offset: 0,
        total: totalStickers,
        partIndex: 0,
        createdAt: new Date().toISOString()
      };
      await saveJob(job);
      console.log(`📦 [pack] job=${job.id} pack=${packName} total=${totalStickers} parts=${totalParts}`);
      await startPackJob(job.id);
    },
    async (queuePosition) => {
      await ctx.telegram.editMessageText(
        chatId,
        statusMsgId,
        undefined,
        `⏳ <b>طلبك في قائمة الانتظار (ترتيبك #${queuePosition})...</b>\n` +
        `البوت يعالج حالياً عدة حزم أخرى بالتوازي، وسيبدأ تحويل حزمتك تلقائياً بعد قليل!`,
        { parse_mode: 'HTML' }
      ).catch(() => {});
    }
  );
}
