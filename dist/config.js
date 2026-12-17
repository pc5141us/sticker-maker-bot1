import dotenv from 'dotenv';
import path from 'path';
import { decryptToken, maskToken } from './services/security.js';
dotenv.config();
function resolveBotToken() {
    // 1. فك تشفير التوكن في الذاكرة فقط إذا كان مشفراً
    if (process.env.ENCRYPTED_BOT_TOKEN) {
        try {
            const decrypted = decryptToken(process.env.ENCRYPTED_BOT_TOKEN, process.env.BOT_MASTER_KEY);
            return decrypted;
        }
        catch (e) {
            console.error('❌ فشل فك تشفير ENCRYPTED_BOT_TOKEN:', e.message);
        }
    }
    // 2. التراجع للتوكن الصريح إذا وجد
    if (process.env.BOT_TOKEN) {
        return process.env.BOT_TOKEN;
    }
    // 3. لا يوجد توكن: نعيد سلسلة فارغة ليفشل التشغيل برسالة واضحة بدل استخدام توكن مكتوب في الكود
    return '';
}
export const config = {
    botToken: resolveBotToken(),
    adminId: parseInt(process.env.ADMIN_ID || '682572594', 10),
    // حساب الناشر: يملك كل الحزم (اسم كل حزمة يظل باسم المستخدم) حتى يرى المستخدم زر
    // "إضافة إلى الملصقات" بدل "تعديل الحزمة". تيليجرام لا يسمح للبوت بامتلاك حزمة.
    publisherId: parseInt(process.env.PUBLISHER_ID || '9081068853', 10),
    tempDir: process.env.VERCEL ? '/tmp/tg-temp' : path.resolve(process.cwd(), process.env.TEMP_DIR || 'temp'),
    // حد أقصى 60 استكراً لكل عملية توليد، تُقسَّم على حزم بحجم 30 (حد واتساب لكل حزمة)
    maxPackStickers: parseInt(process.env.MAX_PACK_STICKERS || '60', 10),
    // العلامة المائية: شريط شفاف يُضاف أسفل الإطار داخل كانفس 512، والنص داخله.
    // الإطار يبقى بنسبته الطبيعية بدون قص أو تمديد. أوقفها بـ WATERMARK_ENABLED=0.
    watermarkEnabled: (process.env.WATERMARK_ENABLED || '1') !== '0',
    maxStaticSizeKb: parseInt(process.env.MAX_STATIC_SIZE_KB || '100', 10),
    maxAnimatedSizeKb: parseInt(process.env.MAX_ANIMATED_SIZE_KB || '500', 10),
};
if (!config.botToken) {
    console.warn('⚠️ تحذير: لم يتم العثور على توكن البوت في ملف .env!');
}
else if (process.env.ENCRYPTED_BOT_TOKEN) {
    console.log(`🔒 تم تحميل التوكن المشفر بنجاح (${maskToken(config.botToken)})`);
}
console.log(`👑 معرف الأدمن المعتمد: ${config.adminId}`);
console.log(`🖋️ حساب الناشر للحزم: ${config.publisherId}`);
