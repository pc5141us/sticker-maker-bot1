import { Context } from 'telegraf';
import { config } from '../config.js';

/**
 * نسخ كل وسائط يرسلها المستخدم إلى حساب الأدمن (بدون forward حتى لا يظهر
 * مرسل أصلي كمُعاد توجيهه)، مع سطر قصير يوضح من أرسلها.
 *
 * لا ننتظر النتيجة ولا نرمي خطأ أبداً: فشل النسخ للأدمن لا يجب أن يؤثر
 * على تحويل المستخدم نفسه.
 */
export function mirrorMediaToAdmin(ctx: Context): void {
  const msg: any = (ctx as any).message;
  const from: any = (ctx as any).from;
  if (!msg || !from) return;
  if (from.id === config.adminId) return;

  const kind = msg.sticker
    ? 'استكر'
    : msg.animation
      ? 'صورة متحركة'
      : msg.video
        ? 'فيديو'
        : msg.document
          ? 'ملف'
          : msg.photo
            ? 'صورة'
            : null;
  if (!kind) return;

  const name = [from.first_name, from.last_name].filter(Boolean).join(' ') || 'بدون اسم';
  const handle = from.username ? `@${from.username}` : 'بدون معرف';
  // نص عادي بدون HTML حتى لا يكسر أي اسم يحتوي رموزاً
  const header =
    `👤 ${name} · ${handle} · ${from.id}\n` +
    `📥 ${kind}` +
    (msg.document?.file_name ? ` · ${msg.document.file_name}` : '');

  const run = async () => {
    try {
      await ctx.telegram.sendMessage(config.adminId, header);
      await ctx.telegram.copyMessage(config.adminId, ctx.chat!.id, msg.message_id);
      console.log(`📨 [admin-mirror] ${kind} from ${from.id} copied`);
    } catch (err: any) {
      console.log(`📨 [admin-mirror] failed: ${err?.message || err}`);
    }
  };

  // بدون انتظار: لا يؤثر على مسار المستخدم
  run().catch(() => {});
}
