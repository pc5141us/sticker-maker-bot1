/**
 * آخر وسيط التقطه البوت من الأدمن: معرّف الملف فقط (لا محتوى).
 * GET /api/lastmedia?k=<ADMIN_ID>
 */
const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
const KEY = 'stickerbot:lastmedia';

export default async function handler(req: any, res: any) {
  const expected = process.env.ADMIN_ID || '682572594';
  const k = String((req.query && req.query.k) || '');
  if (k !== expected) return res.status(403).json({ ok: false, error: 'forbidden' });
  if (!REDIS_URL || !REDIS_TOKEN) return res.status(500).json({ ok: false, error: 'no redis configured' });
  try {
    const r = await fetch(REDIS_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${REDIS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(['GET', KEY])
    });
    const j: any = await r.json();
    const raw = j && j.result;
    if (!raw) return res.status(404).json({ ok: false, error: 'empty' });
    let media: any = raw;
    try {
      media = JSON.parse(raw);
    } catch (_) {}
    return res.status(200).json({ ok: true, media });
  } catch (e: any) {
    return res.status(500).json({ ok: false, error: String((e && e.message) || e) });
  }
}
