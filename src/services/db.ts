import fs from 'fs';
import path from 'path';

export interface BotUser {
  id: number;
  username?: string;
  firstName: string;
  lastName?: string;
  joinedAt: string;
  lastActive: string;
  isBlocked?: boolean;
  conversions?: number;
}

// تخزين دائم على Redis (Upstash عبر Vercel KV) — يبقى بعد كل نشر
const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
const USERS_KEY = 'stickerbot:users';

class UserDatabase {
  private users: Map<number, BotUser> = new Map();
  private dbPath: string;
  private saveTimeout: NodeJS.Timeout | null = null;

  private lastSyncTime = 0;

  private hydrated = false;
  private hydrating: Promise<void> | null = null;
  private pending: Promise<any>[] = [];

  constructor() {
    const dataDir = process.env.VERCEL ? '/tmp/data' : path.resolve(process.cwd(), 'data');
    try {
      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
      }
    } catch (e: any) {
      console.warn('⚠️ تعذر إنشاء مجلد data:', e.message);
    }
    this.dbPath = path.join(dataDir, 'users.json');
    this.load();
  }

  private load() {
    // 1. قراءة الملف الأصلي المضمن في الكود (حتى على Vercel Serverless)
    const seedPath = path.resolve(process.cwd(), 'data/users.json');
    if (fs.existsSync(seedPath)) {
      try {
        const raw = fs.readFileSync(seedPath, 'utf8');
        const list: BotUser[] = JSON.parse(raw);
        for (const u of list) {
          this.users.set(u.id, u);
        }
      } catch (e: any) {
        console.warn('تعذر قراءة seed users.json:', e.message);
      }
    }

    // 2. دمج أي مستخدمين مسجلين سابقاً في مسار التشغيل الحالي
    if (this.dbPath !== seedPath && fs.existsSync(this.dbPath)) {
      try {
        const raw = fs.readFileSync(this.dbPath, 'utf8');
        const list: BotUser[] = JSON.parse(raw);
        for (const u of list) {
          this.users.set(u.id, u);
        }
      } catch (e: any) {
        console.error('❌ خطأ في قراءة ملف users.json:', e.message);
      }
    }

    console.log(`📦 تم تحميل ${this.users.size} مستخدم من الملف المحلي.`);
  }

  /** هل التخزين الدائم مفعّل؟ */
  public get storageMode(): string {
    return REDIS_URL && REDIS_TOKEN ? 'redis' : 'file';
  }

  /** أمر واحد إلى Redis عبر REST (Upstash) */
  private async redis(command: any[]): Promise<any> {
    if (!REDIS_URL || !REDIS_TOKEN) return null;
    try {
      const res = await fetch(REDIS_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${REDIS_TOKEN}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(command)
      });
      const json: any = await res.json();
      if (json && json.error) {
        console.warn('⚠️ Redis:', json.error);
        return null;
      }
      return json ? json.result : null;
    } catch (e: any) {
      console.warn('⚠️ Redis غير متاح:', e.message);
      return null;
    }
  }

  /**
   * تحميل المستخدمين من Redis مرة واحدة لكل تشغيل.
   * إذا كانت قاعدة Redis فارغة نرفع إليها المستخدمين الموجودين في الملف (ترحيل أول مرة).
   */
  public async hydrate(): Promise<void> {
    if (this.hydrated) return;
    if (this.hydrating) return this.hydrating;

    this.hydrating = (async () => {
      if (!REDIS_URL || !REDIS_TOKEN) {
        this.hydrated = true;
        return;
      }

      const tH = Date.now();
      console.log(`🔌 [db] hydrate: Redis HGETALL… (mode=${this.storageMode})`);
      const flat = await this.redis(['HGETALL', USERS_KEY]);
      console.log(`🔌 [db] hydrate: HGETALL returned in ${Date.now() - tH}ms`);
      if (Array.isArray(flat) && flat.length > 0) {
        let loaded = 0;
        for (let i = 0; i < flat.length; i += 2) {
          try {
            const u: BotUser = JSON.parse(flat[i + 1]);
            if (u && u.id) {
              this.users.set(u.id, u);
              loaded++;
            }
          } catch (_) {}
        }
        console.log(`☁️ تم تحميل ${loaded} مستخدم من Redis.`);
      } else {
        // ترحيل أول مرة: رفع محتوى users.json إلى Redis
        const seed = Array.from(this.users.values());
        if (seed.length > 0) {
          const cmd: any[] = ['HSET', USERS_KEY];
          for (const u of seed) {
            cmd.push(String(u.id), JSON.stringify(u));
          }
          await this.redis(cmd);
          console.log(`☁️ تم ترحيل ${seed.length} مستخدم إلى Redis.`);
        } else {
          console.log('☁️ قاعدة Redis فارغة ولا يوجد مستخدمون للترحيل.');
        }
      }

      this.hydrated = true;
    })();

    try {
      await this.hydrating;
    } finally {
      this.hydrating = null;
    }
  }

  /** حفظ مستخدم واحد في Redis (يُنفَّذ مع flush قبل انتهاء الطلب) */
  public persistUser(user: BotUser): void {
    if (!REDIS_URL || !REDIS_TOKEN) return;
    this.pending.push(
      this.redis(['HSET', USERS_KEY, String(user.id), JSON.stringify(user)]).catch(() => null)
    );
  }

  /** انتظار كل عمليات الحفظ المعلّقة */
  public async flush(): Promise<void> {
    if (this.pending.length === 0) return;
    const jobs = this.pending;
    this.pending = [];
    const tF = Date.now();
    await Promise.allSettled(jobs);
    console.log(`💾 [db] flush: ${jobs.length} write(s) in ${Date.now() - tF}ms`);
  }

  private scheduleSave() {
    if (this.saveTimeout) return;
    this.saveTimeout = setTimeout(() => {
      this.saveImmediate();
      this.saveTimeout = null;
    }, 1000);
  }

  public saveImmediate() {
    try {
      const list = Array.from(this.users.values());
      const tempPath = `${this.dbPath}.tmp`;
      fs.writeFileSync(tempPath, JSON.stringify(list, null, 2), 'utf8');
      fs.renameSync(tempPath, this.dbPath);

      // محاولة حفظ نسخة محلية أيضاً في بيئة التطوير إن كانت قابلة للكتابة
      const seedPath = path.resolve(process.cwd(), 'data/users.json');
      if (this.dbPath !== seedPath) {
        try {
          fs.writeFileSync(seedPath, JSON.stringify(list, null, 2), 'utf8');
        } catch {}
      }
    } catch (e: any) {
      console.error('❌ خطأ في حفظ users.json:', e.message);
    }
  }

  /**
   * استعادة ومزامنة المستخدمين من النسخة السحابية المحفوظة في تليجرام تلقائياً
   * (سحابة تليجرام هي المصدر النهائي المعتمد لحالة الحظر والنشاط)
   */
  public async syncFromTelegram(telegram: any, adminId: number, force = false): Promise<void> {
    const now = Date.now();
    // تخطي الطلبات المتكررة إذا تمت المزامنة حديثاً خلال آخر 5 ثوانٍ، ما لم يكن استدعاء إجباري
    if (!force && this.lastSyncTime && (now - this.lastSyncTime < 5000)) {
      return;
    }

    try {
      const chat = await telegram.getChat(adminId);
      const pinned = chat.pinned_message;
      if (!pinned) return;

      let jsonStr: string | null = null;
      if (pinned.text && pinned.text.startsWith('#BOT_USERS_DB')) {
        jsonStr = pinned.text.replace('#BOT_USERS_DB\n', '').trim();
        // إزالة التثبيت وحذف رسالة قاعدة البيانات القديمة من محادثة الأدمن بهدوء
        telegram.unpinChatMessage(adminId, pinned.message_id).catch(() => {});
        telegram.deleteMessage(adminId, pinned.message_id).catch(() => {});
      }

      if (jsonStr) {
        const list: BotUser[] = JSON.parse(jsonStr);
        let updatedCount = 0;
        for (const u of list) {
          const existing = this.users.get(u.id);
          if (!existing) {
            this.users.set(u.id, {
              id: u.id,
              username: u.username,
              firstName: u.firstName || 'مستخدم',
              lastName: u.lastName,
              joinedAt: u.joinedAt || new Date().toISOString(),
              lastActive: u.lastActive || new Date().toISOString(),
              isBlocked: !!u.isBlocked,
              conversions: u.conversions || 0
            });
            updatedCount++;
          } else {
            // تحديث حالة الحظر وبيانات المستخدم إجبارياً من النسخة السحابية
            if (existing.isBlocked !== !!u.isBlocked) {
              console.log(`🔄 تحديث حالة الحظر للمستخدم ${u.id}: من ${existing.isBlocked} إلى ${!!u.isBlocked}`);
              existing.isBlocked = !!u.isBlocked;
              updatedCount++;
            }
            if (u.firstName) existing.firstName = u.firstName;
            if (u.lastName) existing.lastName = u.lastName;
            if (u.username) existing.username = u.username;
            if (u.lastActive && new Date(u.lastActive) > new Date(existing.lastActive)) {
              existing.lastActive = u.lastActive;
            }
          }
        }

        this.lastSyncTime = Date.now();
        if (updatedCount > 0) {
          console.log(`☁️ تمت مزامنة وتحديث ${updatedCount} مستخدم! (الإجمالي: ${this.users.size})`);
          this.saveImmediate();
          for (const u of this.users.values()) this.persistUser(u);
        }
      }
    } catch (e: any) {
      console.warn('⚠️ تعذر مزامنة المستخدمين:', e.message);
    }
  }

  /**
   * حفظ بيانات المستخدمين محلياً بدون إرسال أو تثبيت رسائل في محادثة الأدمن
   */
  public async syncToTelegram(telegram: any, adminId: number): Promise<boolean> {
    try {
      this.lastSyncTime = Date.now();
      this.saveImmediate();
      await this.flush();
      return true;
    } catch (e: any) {
      console.warn('⚠️ فشل حفظ بيانات المستخدمين:', e.message);
      return false;
    }
  }

  /**
   * تسجيل المستخدم وتحديث نشاطه، مع إرجاع هل هو مستخدم جديد لأول مرة
   */
  public recordUser(data: {
    id: number;
    username?: string;
    firstName: string;
    lastName?: string;
  }): { isNew: boolean; totalCount: number; user: BotUser } {
    const now = new Date().toISOString();
    let user = this.users.get(data.id);
    let isNew = false;

    if (!user) {
      isNew = true;
      user = {
        id: data.id,
        username: data.username,
        firstName: data.firstName || 'مستخدم',
        lastName: data.lastName,
        joinedAt: now,
        lastActive: now,
        isBlocked: false,
        conversions: 0
      };
      this.users.set(data.id, user);
      this.saveImmediate(); // حفظ فوري للمستخدمين الجدد
      this.persistUser(user);
    } else {
      // تحديث البيانات وآخر ظهور
      user.firstName = data.firstName || user.firstName;
      user.lastName = data.lastName;
      user.username = data.username;
      user.lastActive = now;
      if (typeof user.conversions !== 'number') user.conversions = 0;
      this.scheduleSave();
      this.persistUser(user);
    }

    return {
      isNew,
      totalCount: this.users.size,
      user
    };
  }

  /** زيادة عدّاد التحويلات الناجحة لمستخدم */
  public incrementConversions(id: number): number {
    const u = this.users.get(id);
    if (!u) return 0;
    u.conversions = (u.conversions || 0) + 1;
    this.persistUser(u);
    return u.conversions;
  }

  public getUser(id: number): BotUser | undefined {
    return this.users.get(id);
  }

  public getAllUsers(): BotUser[] {
    return Array.from(this.users.values());
  }

  public getActiveUsers(): BotUser[] {
    return Array.from(this.users.values()).filter(u => !u.isBlocked);
  }

  public isUserBlocked(id: number): boolean {
    return this.users.get(id)?.isBlocked === true;
  }

  public blockUser(id: number): boolean {
    const u = this.users.get(id);
    if (u) {
      u.isBlocked = true;
      this.saveImmediate();
      this.persistUser(u);
      return true;
    }
    return false;
  }

  public unblockUser(id: number): boolean {
    const u = this.users.get(id);
    if (u) {
      u.isBlocked = false;
      this.saveImmediate();
      this.persistUser(u);
      return true;
    }
    return false;
  }

  public getStats() {
    const all = Array.from(this.users.values());
    const totalUsers = all.length;
    const blockedUsers = all.filter(u => u.isBlocked).length;

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const activeToday = all.filter(u => new Date(u.lastActive) >= todayStart).length;
    const newToday = all.filter(u => new Date(u.joinedAt) >= todayStart).length;
    const totalConversions = all.reduce((sum, u) => sum + (u.conversions || 0), 0);

    return {
      totalUsers,
      blockedUsers,
      activeToday,
      newToday,
      totalConversions
    };
  }

  public getDbFilePath(): string {
    return this.dbPath;
  }
}

export const db = new UserDatabase();
