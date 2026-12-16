import fs from 'fs';

/**
 * إدارة حزمة استكرات تيليجرام الخاصة بكل مستخدم.
 *
 * الهدف: كل مستخدم يحصل على حزمة واحدة باسمه تنمو مع كل تحويل، بدل ملف منفصل
 * لا يمكن حفظه في مكتبة تيليجرام. الحزمة تُنشأ باسم ينتهي بـ _by_<bot_username>
 * (شرط تيليجرام)، وتُضاف الاستكرات إليها بـ addStickerToSet حتى حد 50 استكر،
 * ثم تُفتح حزمة جديدة مرقّمة.
 */

const API = 'https://api.telegram.org/bot';
export const MAX_STICKERS_PER_SET = 50;
export type StickerKind = 'animated' | 'static';

export interface StickerSetOutcome {
  setName: string;
  link: string;
  created: boolean;
  stickerCount: number;
  title: string;
  /** معرّف الاستكر داخل الحزمة (لإرساله كما هو) */
  stickerFileId?: string;
}

function sanitize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_]/g, '');
}

async function parseResponse(res: Response, method: string): Promise<any> {
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch (_) {}
  if (!res.ok || !json?.ok) {
    throw new Error(`${method} failed (${res.status}): ${json?.description || text.slice(0, 200)}`);
  }
  return json.result;
}

async function callJson(token: string, method: string, payload: any, timeoutMs = 15000): Promise<any> {
  const res = await fetch(`${API}${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs)
  });
  return parseResponse(res, method);
}

async function callWithStickerFile(
  token: string,
  method: string,
  fields: Record<string, string>,
  filePath: string,
  contentType = 'video/webm',
  fileName = 'sticker.webm',
  timeoutMs = 30000
): Promise<any> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  const buffer = await fs.promises.readFile(filePath);
  form.append('file0', new Blob([new Uint8Array(buffer)], { type: contentType }), fileName);
  const res = await fetch(`${API}${token}/${method}`, {
    method: 'POST',
    body: form as any,
    signal: AbortSignal.timeout(timeoutMs)
  });
  return parseResponse(res, method);
}

/** يعيد الحزمة أو null إذا لم تكن موجودة */
export async function getStickerSetOrNull(token: string, name: string): Promise<any | null> {
  try {
    return await callJson(token, 'getStickerSet', { name });
  } catch (err: any) {
    const message = String(err?.message || '');
    if (/STICKERSET_INVALID|not found|invalid/i.test(message)) return null;
    throw err;
  }
}


/** ضبط صورة غلاف للحزمة (تيليجرام يولّدها عادةً، لكن ضبطها صراحةً يمنع حزمة تبدو فارغة) */
async function setSetThumbnail(
  token: string,
  name: string,
  userId: number,
  fileId: string,
  format: 'static' | 'video' | 'animated'
): Promise<void> {
  try {
    await callJson(token, 'setStickerSetThumbnail', {
      name,
      user_id: String(userId),
      thumbnail: fileId,
      format
    });
    console.log(`🖼️ [set] thumbnail set for ${name}`);
  } catch (err: any) {
    console.log(`🖼️ [set] thumbnail failed for ${name}: ${err?.message}`);
  }
}

/** اسم الحزمة المتوقع للمستخدم عند رقم حزمة معين (1 = الأولى) */
export function stickerSetName(
  userId: number,
  botUsername: string,
  index = 1,
  kind: StickerKind = 'animated'
): string {
  const bot = sanitize(botUsername);
  // حزمة منفصلة للصور الثابتة: تيليجرام يمنع خلط الثابت والمتحرك في حزمة واحدة
  const base = kind === 'static' ? `sm_${userId}_static` : `sm_${userId}`;
  return index <= 1 ? `${base}_by_${bot}` : `${base}_${index}_by_${bot}`;
}

/**
 * إضافة استكر فيديو (.webm) إلى حزمة المستخدم، وإنشاء الحزمة أول مرة.
 * يعيد اسم الحزمة والرابط وعدد الاستكرات وما إذا كانت الحزمة أُنشئت الآن.
 */
export async function ensureUserStickerSet(params: {
  token: string;
  botUsername: string;
  userId: number;
  webmPath: string;
  emoji?: string;
  titleBase?: string;
  maxPerSet?: number;
  /** animated = ملصق فيديو webm، static = صورة webp ثابتة */
  kind?: StickerKind;
}): Promise<StickerSetOutcome> {
  const { token, botUsername, userId, webmPath } = params;
  const kind: StickerKind = params.kind || 'animated';
  const stickerFormat = kind === 'static' ? 'static' : 'video';
  const contentType = kind === 'static' ? 'image/webp' : 'video/webm';
  const fileName = kind === 'static' ? 'sticker.webp' : 'sticker.webm';
  const maxPerSet = params.maxPerSet ?? MAX_STICKERS_PER_SET;
  const emoji = params.emoji && params.emoji.trim() ? params.emoji.trim() : '🎨';
  const titleBase = (params.titleBase || (kind === 'static' ? 'Sticker Maker US - صور' : 'Sticker Maker US')).slice(0, 58);
  const singleSticker = { sticker: 'attach://file0', format: stickerFormat as any, emoji_list: [emoji] };
  const stickerList = JSON.stringify([singleSticker]);
  const stickerOne = JSON.stringify(singleSticker);

  for (let index = 1; index <= 10; index++) {
    const name = stickerSetName(userId, botUsername, index, kind);
    const title = (index <= 1 ? titleBase : `${titleBase} ${index}`).slice(0, 64);
    const existing = await getStickerSetOrNull(token, name);

    if (existing && existing.stickers.length < maxPerSet) {
      await callWithStickerFile(
        token,
        'addStickerToSet',
        { user_id: String(userId), name, sticker: stickerOne },
        webmPath,
        contentType,
        fileName
      );
      const after = await getStickerSetOrNull(token, name);
      return {
        setName: name,
        link: `https://t.me/addstickers/${name}`,
        created: false,
        stickerCount: after?.stickers?.length ?? existing.stickers.length + 1,
        title: existing.title,
        stickerFileId: after?.stickers?.[after.stickers.length - 1]?.file_id
      };
    }

    if (!existing) {
      await callWithStickerFile(
        token,
        'createNewStickerSet',
        {
          user_id: String(userId),
          name,
          title,
          sticker_format: stickerFormat,
          stickers: stickerList
        },
        webmPath,
        contentType,
        fileName
      );
      const after = await getStickerSetOrNull(token, name);
      const firstId = after?.stickers?.[0]?.file_id;
      if (firstId) {
        await setSetThumbnail(token, name, userId, firstId, stickerFormat as any);
      }
      return {
        setName: name,
        link: `https://t.me/addstickers/${name}`,
        created: true,
        stickerCount: after?.stickers?.length ?? 1,
        title,
        stickerFileId: after?.stickers?.[after.stickers.length - 1]?.file_id
      };
    }
    // الحزمة موجودة وممتلئة: ننتقل للحزمة التالية
    console.log(`📚 [set] ${name} ممتلئة (${existing.stickers.length}) — تجربة الحزمة ${index + 1}`);
  }

  throw new Error('تعذر العثور على حزمة متاحة: تجاوزنا الحد الأقصى لعدد الحزم');
}

/** إرسال ملصق موجود في المكتبة عبر معرّف الملف (يظهر متحركاً في المحادثة) */
export async function sendStickerById(
  token: string,
  chatId: number | string,
  fileId: string,
  replyToMessageId?: number
): Promise<any> {
  const payload: any = { chat_id: String(chatId), sticker: fileId };
  if (replyToMessageId) {
    payload.reply_parameters = { message_id: replyToMessageId, allow_sending_without_reply: true };
  }
  return callJson(token, 'sendSticker', payload);
}

/** حذف حزمة أنشأها البوت بالاسم. يعيد true إذا حُذفت فعلاً */
export async function deleteStickerSetByName(token: string, name: string): Promise<boolean> {
  try {
    await callJson(token, 'deleteStickerSet', { name });
    return true;
  } catch (err: any) {
    const message = String(err?.message || '');
    if (/STICKERSET_INVALID|not found|invalid/i.test(message)) return false;
    throw err;
  }
}

/** حذف كل حزم مستخدم معيّن (الأساسية والمرقّمة) */
export async function deleteUserStickerSets(
  token: string,
  userId: number,
  botUsername: string,
  maxIndex = 5
): Promise<string[]> {
  const deleted: string[] = [];
  for (const kind of ['animated', 'static'] as StickerKind[]) {
    for (let index = 1; index <= maxIndex; index++) {
      const name = stickerSetName(userId, botUsername, index, kind);
      if (await deleteStickerSetByName(token, name)) deleted.push(name);
    }
  }
  return deleted;
}
