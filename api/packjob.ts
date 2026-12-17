import { loadJob, runPackChunk, dropJob, saveJob, startPackJob } from '../src/services/pack-batch.js';

/**
 * تنفيذ دفعة واحدة من تحويل حزمة استكرات، ثم استدعاء الدفعة التالية.
 *
 * السبب: مهلة دالة Vercel هي 60 ثانية. كل استدعاء هنا يحوّل ما يستطيع خلال
 * المهلة ويرسل أجزاءه، ثم يستدعي نفسه ليكمل من حيث توقف بمهلة جديدة، فتتحول
 * الحزمة كاملة مهما كان عدد استكراتها.
 *
 * GET /api/packjob?k=<ADMIN_ID>&job=<jobId>
 */
export default async function handler(req: any, res: any) {
  const expected = process.env.ADMIN_ID || '682572594';
  const k = String((req.query && req.query.k) || '');
  if (k !== expected) return res.status(403).json({ ok: false, error: 'forbidden' });

  const jobId = String((req.query && req.query.job) || '');
  if (!jobId) return res.status(400).json({ ok: false, error: 'missing job' });

  const job = await loadJob(jobId);
  if (!job) return res.status(200).json({ ok: true, done: true, note: 'job not found' });

  // نرد فوراً حتى لا ينتظر المتصل، والعمل يكمل في الخلفية داخل مهلة الدالة
  res.status(200).json({ ok: true, accepted: true, offset: job.offset, total: job.total });

  const work = (async () => {
    try {
      const { done } = await runPackChunk(job);
      if (!done) await startPackJob(jobId);
    } catch (e: any) {
      console.error(`❌ [packjob] ${jobId}:`, e?.message || e);
      job.errors = (job.errors || 0) + 1;
      await saveJob(job).catch(() => {});
      if (job.errors <= 2) {
        await startPackJob(jobId);
      } else {
        await dropJob(jobId);
        console.error(`❌ [packjob] ${jobId} توقف بعد ${job.errors} محاولات فاشلة`);
      }
    }
  })();

  const vercelFunctions: any = await import('@vercel/functions').catch(() => null);
  if (vercelFunctions && typeof vercelFunctions.waitUntil === 'function') {
    vercelFunctions.waitUntil(work);
  } else {
    await work;
  }
}
