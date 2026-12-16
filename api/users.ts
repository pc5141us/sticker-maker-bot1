/**
 * قائمة مستخدمي البوت (بيانات تليجرام العامة فقط: id, username, الاسم).
 * GET /api/users?k=<ADMIN_ID>
 */
const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
const USERS_KEY = 'stickerbot:users';

export default async function handler(req: any, res: any) {
  const expected = process.env.ADMIN_ID || '682572594';
  const k = String((req.query && req.query.k) || '');
  if (k !== expected) return res.status(403).json({ ok: false, error: 'forbidden' });
  if (!REDIS_URL || !REDIS_TOKEN) return res.status(500).json({ ok: false, error: 'no redis configured' });
  try {
    const r = await fetch(REDIS_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${REDIS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(['HGETALL', USERS_KEY])
    });
    const j: any = await r.json();
    const flat = j && j.result;
    if (!Array.isArray(flat)) return res.status(200).json({ ok: true, count: 0, users: [] });
    const users: any[] = [];
    for (let i = 0; i < flat.length; i += 2) {
      try {
        const u = JSON.parse(flat[i + 1]);
        users.push({
          id: u.id,
          username: u.username || null,
          firstName: u.firstName || null,
          lastName: u.lastName || null,
          joinedAt: u.joinedAt || null,
          lastActive: u.lastActive || null,
          isBlocked: !!u.isBlocked
        });
      } catch (_) {}
    }
    users.sort((a, b) => String(a.joinedAt || '').localeCompare(String(b.joinedAt || '')));
    return res.status(200).json({ ok: true, count: users.length, users });
  } catch (e: any) {
    return res.status(500).json({ ok: false, error: String((e && e.message) || e) });
  }
}
