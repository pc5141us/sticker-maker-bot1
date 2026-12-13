import { createBot } from '../src/bot.js';
import { ensureDir } from '../src/utils/helpers.js';
import { config } from '../src/config.js';
import { db } from '../src/services/db.js';

/**
 * معالجة التحديث كاملاً (قد تستغرق وقتاً في التحويل).
 * تُنفَّذ بعد الرد على تليجرام حتى لا يعيد إرسال نفس التحديث إذا طال الوقت،
 * وهو ما كان يسبب تكرار رسالة "جاري التحويل" بدون إنتاج الاستكر.
 */
async function processUpdate(update: any) {
  const t0 = Date.now();
  const uid = update && (update.update_id ?? 'none');
  console.log(`▶️ [webhook] start update=${uid} uptime=${Math.round(process.uptime() * 1000)}ms`);
  try {
    await ensureDir(config.tempDir);
    const bot = createBot();
    console.log(`⚙️ [webhook] bot created in ${Date.now() - t0}ms`);

    await db.syncFromTelegram(bot.telegram, config.adminId).catch((err: any) => {
      console.warn('⚠️ خطأ مزامنة السحابة في Webhook:', err?.message);
    });

    const tHandle = Date.now();
    await bot.handleUpdate(update);
    console.log(`✅ [webhook] handleUpdate done in ${Date.now() - tHandle}ms (total ${Date.now() - t0}ms)`);
  } catch (error: any) {
    console.error('❌ خطأ في معالجة Webhook:', error?.message || error);
  }
}

export default async function handler(req: any, res: any) {
  // للتحقق من أن الرابط يعمل في المتصفح
  if (req.method === 'GET') {
    return res.status(200).send('🤖 Telegram to WhatsApp Sticker Bot is active and running on Vercel!');
  }

  if (req.method === 'POST') {
    const update = req.body;

    // 1) الرد على تليجرام فوراً: أي تأخير هنا يجعل تليجرام يعيد إرسال نفس التحديث
    res.status(200).json({ ok: true });

    // 2) إكمال المعالجة في الخلفية مع إبقاء الدالة حيّة حتى تنتهي
    const work = processUpdate(update);
    try {
      const vercelFunctions: any = await import('@vercel/functions').catch(() => null);
      if (vercelFunctions && typeof vercelFunctions.waitUntil === 'function') {
        vercelFunctions.waitUntil(work);
        return;
      }
    } catch (_) {}
    await work;
    return;
  }

  return res.status(405).send('Method Not Allowed');
}
