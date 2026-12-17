import fs from 'fs/promises';
import path from 'path';
import { config } from '../config.js';
import { ensureDir, removeDir, formatBytes, escapeHtml } from '../utils/helpers.js';
import { convertSticker, convertStaticSticker, StickerType } from './converter.js';
import { tgsEngine } from './tgs-engine.js';
import { packageStickers, PackagedPart } from './packager.js';

/**
 * تحويل حزمة كاملة إلى حزم واتساب على دفعات متسلسلة.
 *
 * السبب: مهلة دالة Vercel هي 60 ثانية، والحزمة الكبيرة لا تكفيها. لذلك تُقسَّم
 * الحزمة إلى دفعات، كل دفعة تُنفَّذ في استدعاء مستقل (مهلة جديدة) وتستدعي
 * الدفعة التالية من نهايتها، حتى تنتهي الحزمة كلها بلا حد أقصى لعدد الاستكرات.
 */

const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
const JOB_KEY = (id: string) => `stickerbot:packjob:${id}`;
const JOB_TTL_SECONDS = 60 * 60 * 3;

/** أقصى عدد استكرات تُسلَّم للتحويل في الاستدعاء الواحد (يُقلَّص تلقائياً حسب المهلة) */
export const PACK_CHUNK = 40;
/** بعد هذه المدة من بدء الدفعة نتوقف عن تسليم استكرات جديدة ونكمل في الاستدعاء التالي */
const CHUNK_BUDGET_MS = 30000;
const STICKERS_PER_PART = 30;

export interface PackJob {
  id: string;
  packName: string;
  title: string;
  chatId: number;
  userId: number;
  userName: string;
  statusMsgId: number | null;
  replyToMessageId?: number;
  stickerEmoji?: string;
  offset: number;
  total: number;
  partIndex: number;
  /** عدد المحاولات الفاشلة المتتالية (لإيقاف الحلقة عند عطل متكرر) */
  errors?: number;
  createdAt: string;
}

/** رابط تنفيذ الدفعة التالية من نفس المهمة */
export function packJobUrl(jobId: string): string {
  const base =
    process.env.VERCEL_PROJECT_PRODUCTION_URL ||
    process.env.VERCEL_URL ||
    'sticker-maker-bot1.vercel.app';
  const k = encodeURIComponent(process.env.ADMIN_ID || '682572594');
  return `https://${base}/api/packjob?k=${k}&job=${encodeURIComponent(jobId)}`;
}

/** بدء/تكملة مهمة تحويل حزمة (كل استدعاء ينفّذ دفعة واحدة بمهلة جديدة) */
export async function startPackJob(jobId: string): Promise<void> {
  const t0 = Date.now();
  try {
    const res = await fetch(packJobUrl(jobId), { signal: AbortSignal.timeout(5000) });
    console.log(`🔗 [packjob] step ${jobId} status=${res.status} in ${Date.now() - t0}ms`);
  } catch (e: any) {
    console.warn(`🔗 [packjob] step failed ${jobId}: ${e?.message || e}`);
  }
}

export function newPackJobId(): string {
  return `pj_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

async function redis(command: any[]): Promise<any> {
  if (!REDIS_URL || !REDIS_TOKEN) return null;
  try {
    const res = await fetch(REDIS_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${REDIS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(8000)
    });
    const json: any = await res.json();
    return json?.result ?? null;
  } catch (e: any) {
    console.warn('⚠️ [packjob] Redis:', e?.message || e);
    return null;
  }
}

export async function saveJob(job: PackJob): Promise<void> {
  await redis(['SET', JOB_KEY(job.id), JSON.stringify(job), 'EX', String(JOB_TTL_SECONDS)]);
}

export async function loadJob(id: string): Promise<PackJob | null> {
  const raw = await redis(['GET', JOB_KEY(id)]);
  if (!raw) return null;
  try {
    return JSON.parse(String(raw)) as PackJob;
  } catch (_) {
    return null;
  }
}

export async function dropJob(id: string): Promise<void> {
  await redis(['DEL', JOB_KEY(id)]);
}

async function tg(method: string, payload: Record<string, any>): Promise<any> {
  const res = await fetch(`https://api.telegram.org/bot${config.botToken}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20000)
  });
  const json: any = await res.json().catch(() => null);
  if (!json?.ok) throw new Error(`${method} failed: ${json?.description || res.status}`);
  return json.result;
}

async function getFileUrl(fileId: string): Promise<string> {
  const file = await tg('getFile', { file_id: fileId });
  return `https://api.telegram.org/file/bot${config.botToken}/${file.file_path}`;
}

async function download(url: string, dest: string): Promise<void> {
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) } as any);
  if (!res.ok || !res.body) throw new Error(`download failed ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(dest, buf);
}

async function editStatus(job: PackJob, text: string): Promise<void> {
  if (!job.statusMsgId) return;
  await tg('editMessageText', {
    chat_id: job.chatId,
    message_id: job.statusMsgId,
    text,
    parse_mode: 'HTML'
  }).catch(() => {});
}

function partCaption(job: PackJob, part: PackagedPart, partNumber: number, totalParts: number, sizeBytes: number) {
  const partInfoText = totalParts > 1 ? ` (الجزء ${partNumber} من ${totalParts})` : '';
  const header = job.replyToMessageId
    ? `📌 <b>رداً على الاستكر المرسل:</b> <code>${escapeHtml(job.title)}</code>\n`
    : `📦 <b>الحزمة الأصلية:</b> <code>${escapeHtml(job.title)}</code>\n`;
  return (
    `🎉 <b>تم تجهيز حزمة واتساب${partInfoText}!</b>\n\n` +
    header +
    `• <b>اسم الحزمة لواتساب:</b> ${escapeHtml(part.title)}\n` +
    `• <b>الاستكرات في هذا الجزء:</b> ${part.count} استكر (حد واتساب 30)\n` +
    `• <b>الحجم:</b> ${formatBytes(sizeBytes)}\n\n` +
    `📲 <b>طريقة الإضافة لواتساب:</b>\n` +
    `1. اضغط على الملف واختر <b>فتح بواسطة / Open With -> Sticker Maker US</b>.\n` +
    `2. اضغط على <b>إضافة إلى WhatsApp</b> لإضافة الحزمة فوراً!`
  );
}

async function sendPart(job: PackJob, partPath: string, caption: string): Promise<void> {
  const buffer = await fs.readFile(partPath);
  const form = new FormData();
  form.append('chat_id', String(job.chatId));
  form.append(
    'document',
    new Blob([new Uint8Array(buffer)], { type: 'application/octet-stream' }),
    path.basename(partPath)
  );
  form.append('caption', caption);
  form.append('parse_mode', 'HTML');
  if (job.replyToMessageId) {
    form.append(
      'reply_parameters',
      JSON.stringify({ message_id: job.replyToMessageId, allow_sending_without_reply: true })
    );
  }
  const res = await fetch(`https://api.telegram.org/bot${config.botToken}/sendDocument`, {
    method: 'POST',
    body: form as any,
    signal: AbortSignal.timeout(30000)
  });
  const text = await res.text();
  console.log(`📤 [packjob] part bytes=${buffer.length} status=${res.status} ${text.slice(0, 120)}`);
  if (!res.ok) throw new Error(`sendDocument failed (${res.status})`);
}

/** تحويل استكر واحد من الحزمة إلى webp، مع الرجوع إلى المعاينة عند الفشل */
async function convertOne(
  sticker: any,
  index: number,
  stickersDir: string,
  convertedDir: string
): Promise<string | null> {
  let type: StickerType = 'static';
  let ext = '.webp';
  if (sticker.is_video) {
    type = 'video';
    ext = '.webm';
  } else if (sticker.is_animated) {
    type = 'animated';
    ext = '.tgs';
  }
  const rawPath = path.join(stickersDir, `stk_${index}${ext}`);
  const convPath = path.join(convertedDir, `stk_${index + 1}.webp`);
  const thumb = sticker.thumbnail || sticker.thumb;

  if (type === 'animated' && !tgsEngine.isAvailable() && thumb?.file_id) {
    try {
      await download(await getFileUrl(thumb.file_id), path.join(stickersDir, `thumb_${index}.webp`));
      await convertStaticSticker(path.join(stickersDir, `thumb_${index}.webp`), convPath);
      return convPath;
    } catch (_) {}
  }

  try {
    await download(await getFileUrl(sticker.file_id), rawPath);
    await convertSticker(rawPath, convPath, type);
    return convPath;
  } catch (err: any) {
    console.warn(`⚠️ [packjob] تحويل الاستكر ${index + 1} فشل: ${err?.message || err}`);
    if (thumb?.file_id) {
      try {
        const thumbRaw = path.join(stickersDir, `thumb_fallback_${index}.webp`);
        await download(await getFileUrl(thumb.file_id), thumbRaw);
        await convertStaticSticker(thumbRaw, convPath);
        return convPath;
      } catch (_) {}
    }
    return null;
  }
}

/**
 * تنفيذ دفعة واحدة: يحوّل ما يستطيع خلال المهلة، يرسل أجزاءها، ويحدّث حالة المهمة.
 * يعيد { done, job } حيث done=true عند اكتمال الحزمة كلها.
 */
export async function runPackChunk(job: PackJob): Promise<{ done: boolean; job: PackJob }> {
  const started = Date.now();
  const set = await tg('getStickerSet', { name: job.packName });
  const stickers: any[] = set.stickers || [];
  const total = stickers.length;
  if (total === 0) throw new Error('الحزمة فارغة');
  job.total = total;
  job.title = set.title || job.title;

  const sessionDir = path.join(config.tempDir, `packjob_${job.id}_${job.offset}`);
  const stickersDir = path.join(sessionDir, 'stickers');
  const convertedDir = path.join(sessionDir, 'converted');
  await ensureDir(stickersDir);
  await ensureDir(convertedDir);

  const remaining = total - job.offset;
  const batch = Math.min(PACK_CHUNK, remaining);
  const isVideoPack = stickers.some((s) => s.is_video);
  const isAnimatedPack = stickers.some((s) => s.is_animated);
  const CONCURRENCY = Math.min(isVideoPack || isAnimatedPack ? 4 : 12, batch);

  const results: (string | null)[] = new Array(batch).fill(null);
  let handedOut = 0;
  let finished = 0;
  const totalParts = Math.ceil(total / STICKERS_PER_PART);
  let partsSent = 0;

  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (handedOut < batch) {
      if (Date.now() - started > CHUNK_BUDGET_MS) break;
      const local = handedOut++;
      const globalIndex = job.offset + local;
      results[local] = await convertOne(stickers[globalIndex], globalIndex, stickersDir, convertedDir);
      finished++;
      if (finished % 5 === 0 || finished === batch) {
        await editStatus(
          job,
          `⏳ جاري التحويل (${job.offset + finished}/${total})...\n` +
            `[${'█'.repeat(Math.round(((job.offset + finished) / total) * 10))}${'░'.repeat(10 - Math.round(((job.offset + finished) / total) * 10))}]`
        );
      }
    }
  });
  await Promise.all(workers);

  const validPaths = results.filter(Boolean) as string[];
  const processed = handedOut;

  if (validPaths.length > 0) {
    await editStatus(job, `🗜️ جاري تجميع الأجزاء (${job.offset + processed}/${total})...`);
    const packaged = await packageStickers({
      title: `@stickermakerusbot`,
      author: `@stickermakerusbot`,
      stickerPaths: validPaths,
      outputDir: sessionDir
    });
    for (const part of packaged.parts) {
      const partNumber = job.partIndex + partsSent + 1;
      const stats = await fs.stat(part.wastickersPath);
      await sendPart(job, part.wastickersPath, partCaption(job, part, partNumber, totalParts, stats.size));
      partsSent++;
    }
  }

  await removeDir(sessionDir).catch(() => {});

  const newOffset = job.offset + processed;
  const done = newOffset >= total || processed === 0;
  job.offset = newOffset;
  job.partIndex += partsSent;
  await saveJob(job);

  console.log(
    `📦 [packjob] job=${job.id} offset=${job.offset}/${total} parts=${partsSent} done=${done} in ${Date.now() - started}ms`
  );

  if (done) {
    await editStatus(
      job,
      `✅ <b>تم تحويل الحزمة كاملة.</b>\n` +
        `• <b>الاستكرات:</b> ${job.offset} من ${total}\n` +
        `• <b>عدد الأجزاء المرسلة:</b> ${job.partIndex}`
    ).catch(() => {});
  }

  return { done, job };
}
