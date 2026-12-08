import 'dotenv/config';
import express from 'express';
import type { Request, Response } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type } from '@google/genai';
import * as webpushModule from 'web-push';

const webpush =
  (webpushModule as unknown as { default?: typeof webpushModule }).default ?? webpushModule;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 3000;
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_BASE64_LENGTH = 9_500_000; // ~7MB binary image
const MAX_PUSH_RECIPIENTS = 1000;

// Web Push VAPID setup: prefer configured server-side env secrets; fall back safely to ephemeral keys
const envVapidPublic = (process.env.VAPID_PUBLIC_KEY || '').trim();
const envVapidPrivate = (process.env.VAPID_PRIVATE_KEY || '').trim();
const rawSubject = (process.env.VAPID_SUBJECT || 'mailto:notifications@wisaal.app').trim();
const vapidSubject =
  rawSubject.startsWith('mailto:') || rawSubject.startsWith('https://')
    ? rawSubject
    : 'mailto:notifications@wisaal.app';

let hasPersistentVapid = Boolean(envVapidPublic && envVapidPrivate);
let activeVapidKeys = hasPersistentVapid
  ? { publicKey: envVapidPublic, privateKey: envVapidPrivate }
  : webpush.generateVAPIDKeys();

try {
  webpush.setVapidDetails(vapidSubject, activeVapidKeys.publicKey, activeVapidKeys.privateKey);
} catch (err) {
  console.warn('Invalid VAPID configuration in environment; falling back to ephemeral VAPID keys:', err);
  hasPersistentVapid = false;
  activeVapidKeys = webpush.generateVAPIDKeys();
  webpush.setVapidDetails('mailto:notifications@wisaal.app', activeVapidKeys.publicKey, activeVapidKeys.privateKey);
}

const ALLOWED_PUSH_EXACT_HOSTS = new Set([
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
  'push.services.mozilla.com',
  'web.push.apple.com',
  'notify.windows.com',
]);

function isAllowedPushEndpoint(rawEndpoint: string): boolean {
  if (typeof rawEndpoint !== 'string' || rawEndpoint.length < 24 || rawEndpoint.length > 1000) {
    return false;
  }
  try {
    const parsed = new URL(rawEndpoint);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password || parsed.port) return false;
    const host = parsed.hostname.toLowerCase();
    // Block loopback, IP literals, and private network hostnames
    if (
      host === 'localhost' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^\d{1,3}(\.\d{1,3}){3}$/.test(host) ||
      host.includes(':')
    ) {
      return false;
    }
    if (ALLOWED_PUSH_EXACT_HOSTS.has(host)) return true;
    if (/^[a-z0-9-]+\.push\.apple\.com$/.test(host)) return true;
    if (/^[a-z0-9-]+\.notify\.windows\.com$/.test(host)) return true;
    return false;
  } catch {
    return false;
  }
}

const BASE64_KEY_REGEX = /^[A-Za-z0-9_\-+/=]+$/;
const SAFE_RELATIVE_URL_REGEX = /^\/(\?(stage|pass)=[a-zA-Z0-9_\-]+)?$/;

interface FirebaseAppletConfig {
  apiKey?: string;
  projectId?: string;
  firestoreDatabaseId?: string;
}

function loadFirebaseConfig(): FirebaseAppletConfig {
  try {
    const raw = fs.readFileSync(path.resolve(__dirname, 'firebase-applet-config.json'), 'utf8');
    return JSON.parse(raw) as FirebaseAppletConfig;
  } catch {
    return {};
  }
}

const firebaseCfg = loadFirebaseConfig();
const PRIMARY_ADMIN_EMAIL = (process.env.PRIMARY_ADMIN_EMAIL || 'waadpc90@gmail.com')
  .trim()
  .toLowerCase();

const SAFE_DOC_ID_REGEX = /^[a-zA-Z0-9_\-]{1,128}$/;

interface RateBucket {
  timestamps: number[];
}

const rateLimitStore = new Map<string, RateBucket>();

function checkRateLimit(key: string, maxRequests: number, windowMs: number): boolean {
  const now = Date.now();
  const cutoff = now - windowMs;
  const bucket = rateLimitStore.get(key) || { timestamps: [] };
  bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);
  if (bucket.timestamps.length >= maxRequests) {
    rateLimitStore.set(key, bucket);
    return false;
  }
  bucket.timestamps.push(now);
  rateLimitStore.set(key, bucket);
  if (rateLimitStore.size > 5000) {
    for (const [k, b] of rateLimitStore.entries()) {
      if (b.timestamps.length === 0 || b.timestamps[b.timestamps.length - 1] <= cutoff) {
        rateLimitStore.delete(k);
      }
    }
  }
  return true;
}

function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim().slice(0, 64);
  }
  return (req.socket?.remoteAddress || 'unknown').slice(0, 64);
}

function sanitizePromptField(raw: string, maxLen: number): string {
  return raw
    .replace(/[\r\n\t\x00-\x1F\x7F]+/g, ' ')
    .replace(/["`<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

let cachedFirebaseCerts: Record<string, string> | null = null;
let cachedFirebaseCertsExpiresAt = 0;

async function getFirebasePublicCerts(forceRefresh = false): Promise<Record<string, string>> {
  const now = Date.now();
  if (!forceRefresh && cachedFirebaseCerts && now < cachedFirebaseCertsExpiresAt) {
    return cachedFirebaseCerts;
  }
  const resp = await fetch(FIREBASE_CERTS_URL, { method: 'GET' });
  if (!resp.ok) {
    if (cachedFirebaseCerts) return cachedFirebaseCerts;
    throw new Error('Failed to fetch Firebase public certificates');
  }
  const certs = (await resp.json()) as Record<string, string>;
  const cacheControl = resp.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const maxAgeSec = maxAgeMatch ? Math.min(86400, Math.max(60, Number(maxAgeMatch[1]))) : 3600;
  cachedFirebaseCerts = certs;
  cachedFirebaseCertsExpiresAt = now + maxAgeSec * 1000;
  return certs;
}

async function verifyFirebaseBearerToken(
  req: Request
): Promise<{ uid: string; email: string; idToken: string } | null> {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  const idToken = header.slice('Bearer '.length).trim();
  if (!idToken || idToken.length > 4096) return null;

  const projectId = firebaseCfg.projectId;
  if (!projectId) return null;

  try {
    const parts = idToken.split('.');
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts;

    const decodedHeader = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as {
      alg?: unknown;
      kid?: unknown;
    };
    if (decodedHeader.alg !== 'RS256' || typeof decodedHeader.kid !== 'string' || !decodedHeader.kid) {
      return null;
    }

    let certs = await getFirebasePublicCerts(false);
    let certPem = certs[decodedHeader.kid];
    if (!certPem) {
      certs = await getFirebasePublicCerts(true);
      certPem = certs[decodedHeader.kid];
    }
    if (!certPem) return null;

    const signatureValid = crypto.verify(
      'RSA-SHA256',
      Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'),
      certPem,
      Buffer.from(sigB64, 'base64url')
    );
    if (!signatureValid) return null;

    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      aud?: unknown;
      iss?: unknown;
      sub?: unknown;
      exp?: unknown;
      iat?: unknown;
      auth_time?: unknown;
      email?: unknown;
      email_verified?: unknown;
    };

    const nowSec = Math.floor(Date.now() / 1000);
    if (payload.aud !== projectId) return null;
    if (payload.iss !== `https://securetoken.google.com/${projectId}`) return null;
    if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 128) return null;
    if (typeof payload.exp !== 'number' || payload.exp <= nowSec) return null;
    if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) return null;
    if (typeof payload.auth_time === 'number' && payload.auth_time > nowSec + 300) return null;
    if (payload.email_verified !== true) return null;

    const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
    return { uid: payload.sub, email, idToken };
  } catch {
    return null;
  }
}

async function fetchFirestoreDocWithUserToken(
  docPath: string,
  idToken: string
): Promise<{ exists: boolean; fields?: Record<string, { stringValue?: string }> }> {
  const projectId = firebaseCfg.projectId;
  const databaseId = firebaseCfg.firestoreDatabaseId || '(default)';
  if (!projectId) return { exists: false };
  try {
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/${docPath}`;
    const resp = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (!resp.ok) return { exists: false };
    const json = (await resp.json()) as { fields?: Record<string, { stringValue?: string }> };
    return { exists: true, fields: json.fields };
  } catch {
    return { exists: false };
  }
}

async function firestoreDocExistsWithUserToken(
  docPath: string,
  idToken: string
): Promise<boolean> {
  const res = await fetchFirestoreDocWithUserToken(docPath, idToken);
  return res.exists;
}

async function verifyStaffMembershipWithExistingSchool(
  email: string,
  idToken: string
): Promise<boolean> {
  if (!email) return false;
  const staffRes = await fetchFirestoreDocWithUserToken(
    `staffMembers/${encodeURIComponent(email)}`,
    idToken
  );
  if (!staffRes.exists) return false;
  const staffSchoolId = staffRes.fields?.schoolId?.stringValue || '';
  if (!SAFE_DOC_ID_REGEX.test(staffSchoolId)) return false;
  return firestoreDocExistsWithUserToken(
    `schools/${encodeURIComponent(staffSchoolId)}`,
    idToken
  );
}

async function verifyAuthorizedSchoolAdmin(
  req: Request
): Promise<{ ok: true; uid: string; email: string } | { ok: false; status: 401 | 403; error: string }> {
  const caller = await verifyFirebaseBearerToken(req);
  if (!caller) {
    return {
      ok: false,
      status: 401,
      error: 'يرجى تسجيل الدخول بحساب إدارة موثق أولاً.',
    };
  }

  if (caller.email === PRIMARY_ADMIN_EMAIL) {
    return { ok: true, uid: caller.uid, email: caller.email };
  }

  const checks: Array<Promise<boolean>> = [
    firestoreDocExistsWithUserToken(`schools/${encodeURIComponent(caller.uid)}`, caller.idToken),
    firestoreDocExistsWithUserToken(`admins/${encodeURIComponent(caller.uid)}`, caller.idToken),
  ];
  if (caller.email) {
    checks.push(verifyStaffMembershipWithExistingSchool(caller.email, caller.idToken));
  }

  const results = await Promise.all(checks);
  if (results.some(Boolean)) {
    return { ok: true, uid: caller.uid, email: caller.email };
  }

  return {
    ok: false,
    status: 403,
    error: 'هذا الحساب غير مصرح له باستخدام خدمات الإدارة.',
  };
}

interface SectionStudentInput {
  id: string;
  fullName: string;
  studentCode: string;
}

interface ExtractedGradeRow {
  extractedName: string;
  matchedStudentId: string;
  score: number | null;
  note: string;
  confidence: 'high' | 'medium' | 'low';
}

function getAiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '10mb' }));

  // Baseline HTTP security headers (iframe-compatible; strict-origin keeps URL tokens private while supporting API key referrer restrictions)
  app.use((_req: Request, res: Response, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=(), payment=()');
    next();
  });

  const devLocalOrigins =
    process.env.NODE_ENV !== 'production'
      ? ['http://localhost:3000', 'http://localhost:5173']
      : [];

  const allowedOrigins = new Set(
    [
      'https://waadpc90-ctrl.github.io',
      ...devLocalOrigins,
      ...(process.env.ALLOWED_ORIGIN ? process.env.ALLOWED_ORIGIN.split(',') : []),
    ]
      .map((o) => o.trim())
      .filter(Boolean)
  );

  app.use('/api', (req: Request, res: Response, next) => {
    res.setHeader('Cache-Control', 'no-store');
    const origin = req.headers.origin;
    if (origin && allowedOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    }
    if (req.method === 'OPTIONS') {
      res.sendStatus(204);
      return;
    }
    next();
  });

  app.post('/api/extract-grades', async (req: Request, res: Response) => {
    // 1. Verify authenticated AND authorized school admin/staff
    const authResult = await verifyAuthorizedSchoolAdmin(req);
    if (!authResult.ok) {
      res.status(authResult.status).json({ error: authResult.error });
      return;
    }

    if (!checkRateLimit(`ai:${authResult.uid}`, 20, 10 * 60 * 1000)) {
      res.status(429).json({
        error: 'تم تجاوز الحد المسموح من طلبات قراءة الصور. يرجى الانتظار قليلاً ثم المحاولة.',
      });
      return;
    }

    // 2. Validate inputs strictly
    const body = req.body as {
      imageBase64?: unknown;
      mimeType?: unknown;
      subject?: unknown;
      maxScore?: unknown;
      sectionStudents?: unknown;
    };

    if (typeof body.imageBase64 !== 'string' || body.imageBase64.length < 32 || body.imageBase64.length > MAX_BASE64_LENGTH) {
      res.status(400).json({ error: 'الصورة المرفوعة غير صالحة أو يتجاوز حجمها الحد المسموح.' });
      return;
    }

    if (typeof body.mimeType !== 'string' || !ALLOWED_MIME_TYPES.has(body.mimeType)) {
      res.status(400).json({ error: 'صيغة الصورة غير مدعومة. يرجى رفع صورة JPG أو PNG أو WebP.' });
      return;
    }

    const subject = typeof body.subject === 'string' ? sanitizePromptField(body.subject, 80) : '';
    const maxScoreNum = typeof body.maxScore === 'number' && Number.isFinite(body.maxScore)
      ? Math.max(1, Math.min(1000, body.maxScore))
      : 100;

    const rawStudents = Array.isArray(body.sectionStudents) ? body.sectionStudents.slice(0, 80) : [];
    const sectionStudents: SectionStudentInput[] = rawStudents
      .filter(
        (s): s is SectionStudentInput =>
          typeof s === 'object' &&
          s !== null &&
          typeof (s as SectionStudentInput).id === 'string' &&
          typeof (s as SectionStudentInput).fullName === 'string'
      )
      .map((s) => ({
        id: sanitizePromptField(s.id, 128),
        fullName: sanitizePromptField(s.fullName, 100),
        studentCode: typeof s.studentCode === 'string' ? sanitizePromptField(s.studentCode, 32) : '',
      }));

    const validStudentIds = new Set(sectionStudents.map((s) => s.id));

    const ai = getAiClient();
    if (!ai) {
      res.status(503).json({
        error: 'خدمة تحليل الصور غير مفعّلة حالياً على الخادم. يرجى التأكد من إعداد مفتاح Gemini في الإعدادات.',
      });
      return;
    }

    try {
      const rosterLines = sectionStudents
        .map((s, idx) => `${idx + 1}. id="${s.id}" | name="${s.fullName}" | code="${s.studentCode}"`)
        .join('\n');

      const promptText = [
        'أنت خبير دقيق في قراءة كشوف الدرجات المدرسية العربية (المطبوعة أو المكتوبة بخط اليد).',
        'استخرج أسماء جميع الطلاب ودرجاتهم من صورة كشف الدرجات المرفقة.',
        `المادة المتوقعة: ${subject || 'غير محددة'} — الدرجة العظمى المتوقعة: ${maxScoreNum}.`,
        'إذا ظهرت المادة أو الدرجة العظمى بوضوح في ترويسة الورقة فأعدها في detectedSubject و detectedMaxScore.',
        'قائمة طلاب الشعبة المسجلين في النظام:',
        rosterLines || '(لا يوجد طلاب مسجلون حالياً)',
        'التعليمات الصارمة:',
        '1. حوّل جميع الأرقام العربية الشرقية (٠١٢٣٤٥٦٧٨٩) إلى أرقام رقمية قياسية (0-9).',
        '2. طابق كل اسم مستخرج من الصورة مع أقرب طالب في قائمة الشعبة وأعد معرّفه الدقيق في matchedStudentId، وإذا لم يطابق أياً منهم فأعد سلسلة فارغة "".',
        '3. إذا كانت الدرجة مكتوبة ككسر مثل 18/20 فاستخرج البسط (18) كقيمة score.',
        '4. إذا كُتب أمام الطالب غائب أو لم يمتحن فاجعل score يساوي null واكتب "غائب عن الاختبار" في note.',
        '5. حدد مستوى الثقة confidence بـ high أو medium أو low.',
      ].join('\n');

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: body.mimeType,
                data: body.imageBase64,
              },
            },
            { text: promptText },
          ],
        },
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              detectedSubject: {
                type: Type.STRING,
                description: 'Subject name if written in sheet header, otherwise empty string.',
              },
              detectedMaxScore: {
                type: Type.NUMBER,
                description: 'Max score if explicitly visible on sheet, otherwise 0.',
              },
              rows: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    extractedName: { type: Type.STRING },
                    matchedStudentId: { type: Type.STRING },
                    score: { type: Type.NUMBER, nullable: true },
                    note: { type: Type.STRING },
                    confidence: { type: Type.STRING, enum: ['high', 'medium', 'low'] },
                  },
                  required: ['extractedName', 'matchedStudentId', 'note', 'confidence'],
                },
              },
            },
            required: ['detectedSubject', 'detectedMaxScore', 'rows'],
          },
        },
      });

      const rawText = (response.text ?? '{}').trim();
      const parsed = JSON.parse(rawText) as {
        detectedSubject?: unknown;
        detectedMaxScore?: unknown;
        rows?: unknown[];
      };

      const cleanRows: ExtractedGradeRow[] = Array.isArray(parsed.rows)
        ? parsed.rows.slice(0, 80).map((item) => {
            const r = item as Record<string, unknown>;
            const rawId = typeof r.matchedStudentId === 'string' ? r.matchedStudentId.trim() : '';
            const rawScore = typeof r.score === 'number' && Number.isFinite(r.score) ? r.score : null;
            const conf =
              r.confidence === 'high' || r.confidence === 'medium' || r.confidence === 'low'
                ? r.confidence
                : 'medium';
            return {
              extractedName: typeof r.extractedName === 'string' ? r.extractedName.trim().slice(0, 100) : '',
              matchedStudentId: validStudentIds.has(rawId) ? rawId : '',
              score: rawScore !== null ? Math.max(0, Math.min(1000, Math.round(rawScore * 10) / 10)) : null,
              note: typeof r.note === 'string' ? r.note.trim().slice(0, 200) : '',
              confidence: conf,
            };
          })
        : [];

      res.json({
        detectedSubject:
          typeof parsed.detectedSubject === 'string' ? parsed.detectedSubject.trim().slice(0, 80) : '',
        detectedMaxScore:
          typeof parsed.detectedMaxScore === 'number' && parsed.detectedMaxScore >= 1 && parsed.detectedMaxScore <= 1000
            ? parsed.detectedMaxScore
            : 0,
        rows: cleanRows,
      });
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      console.error('Extract grades error:', errMsg);
      if (errMsg.includes('429') || errMsg.includes('RESOURCE_EXHAUSTED')) {
        res.status(429).json({
          error: 'تم تجاوز حد الطلبات المؤقت لخدمة قراءة الصور. يرجى المحاولة بعد قليل.',
        });
        return;
      }
      if (errMsg.includes('403') || errMsg.includes('API_KEY_INVALID') || errMsg.includes('400')) {
        res.status(400).json({
          error: 'تعذر قراءة الصورة عبر خدمة التحليل. يرجى التحقق من جودة الصورة أو مفتاح API في الإعدادات.',
        });
        return;
      }
      res.status(500).json({ error: 'حدث خطأ أثناء قراءة صورة كشف الدرجات. حاول بصورة أوضح.' });
    }
  });

  app.post('/api/extract-attendance', async (req: Request, res: Response) => {
    const authResult = await verifyAuthorizedSchoolAdmin(req);
    if (!authResult.ok) {
      res.status(authResult.status).json({ error: authResult.error });
      return;
    }

    if (!checkRateLimit(`ai:${authResult.uid}`, 20, 10 * 60 * 1000)) {
      res.status(429).json({
        error: 'تم تجاوز الحد المسموح من طلبات قراءة الصور. يرجى الانتظار قليلاً ثم المحاولة.',
      });
      return;
    }

    const body = req.body as {
      imageBase64?: unknown;
      mimeType?: unknown;
      sectionStudents?: unknown;
    };

    if (
      typeof body.imageBase64 !== 'string' ||
      body.imageBase64.length < 32 ||
      body.imageBase64.length > MAX_BASE64_LENGTH
    ) {
      res.status(400).json({ error: 'الصورة غير صالحة أو يتجاوز حجمها الحد المسموح.' });
      return;
    }

    if (typeof body.mimeType !== 'string' || !ALLOWED_MIME_TYPES.has(body.mimeType)) {
      res.status(400).json({ error: 'اختر صورة بصيغة JPG أو PNG أو WebP.' });
      return;
    }

    const rawStudents = Array.isArray(body.sectionStudents) ? body.sectionStudents.slice(0, 80) : [];
    const sectionStudents: SectionStudentInput[] = rawStudents
      .filter(
        (s): s is SectionStudentInput =>
          typeof s === 'object' &&
          s !== null &&
          typeof (s as SectionStudentInput).id === 'string' &&
          typeof (s as SectionStudentInput).fullName === 'string'
      )
      .map((s) => ({
        id: sanitizePromptField(s.id, 128),
        fullName: sanitizePromptField(s.fullName, 100),
        studentCode: typeof s.studentCode === 'string' ? sanitizePromptField(s.studentCode, 32) : '',
      }));

    const validStudentIds = new Set(sectionStudents.map((s) => s.id));

    const ai = getAiClient();
    if (!ai) {
      res.status(503).json({
        error: 'خدمة تحليل الصور غير مفعّلة حالياً على الخادم.',
      });
      return;
    }

    try {
      const rosterLines = sectionStudents
        .map((s, idx) => `${idx + 1}. id="${s.id}" | name="${s.fullName}" | code="${s.studentCode}"`)
        .join('\n');

      const promptText = [
        'أنت خبير دقيق في قراءة أوراق وكشوف الحضور والغياب المدرسية العربية (المطبوعة أو المكتوبة بخط اليد).',
        'استخرج أسماء الطلاب وحالة حضور كل طالب من الصورة المرفقة.',
        'قائمة طلاب الشعبة المسجلين في النظام:',
        rosterLines || '(لا يوجد طلاب مسجلون حالياً)',
        'التعليمات الصارمة:',
        '1. إذا كانت الورقة تحتوي قائمة بأسماء الغائبين فقط (ورقة غيابات) بدون عمود حالة، فاجعل status لكل اسم مذكور "absent" ما لم يُكتب بجانبه متأخر ("late") أو مجاز/بعذر ("excused").',
        '2. إذا كانت الورقة جدول حضور كامل، فاستخرج الحالة بدقة: غ / × / غائب = "absent"، ت / م / متأخر = "late"، ع / مجاز / إجازة / بعذر = "excused"، ✓ / ح / حاضر = "present".',
        '3. طابق كل اسم مستخرج مع أقرب طالب في قائمة الشعبة وأعد معرّفه الدقيق في matchedStudentId، وإذا لم يطابق أياً منهم فأعد "".',
        '4. إذا ظهر تاريخ واضح في ترويسة الورقة فأعده بصيغة YYYY-MM-DD في detectedDate (حوّل الأرقام العربية ٠-٩ إلى 0-9)، وإلا أعد "".',
        '5. ضع أي ملاحظة مكتوبة بجانب الاسم (مثل سبب الغياب أو وقت التأخر) في note، وإلا أعد "".',
        '6. حدد مستوى الثقة confidence بـ high أو medium أو low.',
      ].join('\n');

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: body.mimeType,
                data: body.imageBase64,
              },
            },
            { text: promptText },
          ],
        },
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              detectedDate: {
                type: Type.STRING,
                description: 'Date in YYYY-MM-DD format if clearly visible, otherwise empty string.',
              },
              rows: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    extractedName: { type: Type.STRING },
                    matchedStudentId: { type: Type.STRING },
                    status: {
                      type: Type.STRING,
                      enum: ['present', 'absent', 'late', 'excused'],
                    },
                    note: { type: Type.STRING },
                    confidence: { type: Type.STRING, enum: ['high', 'medium', 'low'] },
                  },
                  required: ['extractedName', 'matchedStudentId', 'status', 'note', 'confidence'],
                },
              },
            },
            required: ['detectedDate', 'rows'],
          },
        },
      });

      const rawText = (response.text ?? '{}').trim();
      const parsed = JSON.parse(rawText) as {
        detectedDate?: unknown;
        rows?: unknown[];
      };

      const rawDate = typeof parsed.detectedDate === 'string' ? parsed.detectedDate.trim() : '';
      const detectedDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : '';

      const cleanRows = Array.isArray(parsed.rows)
        ? parsed.rows.slice(0, 80).map((item) => {
            const r = item as Record<string, unknown>;
            const rawId = typeof r.matchedStudentId === 'string' ? r.matchedStudentId.trim() : '';
            const status =
              r.status === 'present' ||
              r.status === 'absent' ||
              r.status === 'late' ||
              r.status === 'excused'
                ? r.status
                : 'absent';
            const conf =
              r.confidence === 'high' || r.confidence === 'medium' || r.confidence === 'low'
                ? r.confidence
                : 'medium';
            return {
              extractedName:
                typeof r.extractedName === 'string' ? r.extractedName.trim().slice(0, 100) : '',
              matchedStudentId: validStudentIds.has(rawId) ? rawId : '',
              status,
              note: typeof r.note === 'string' ? r.note.trim().slice(0, 200) : '',
              confidence: conf,
            };
          })
        : [];

      res.json({
        detectedDate,
        rows: cleanRows,
      });
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      console.error('Extract attendance error:', errMsg);
      if (errMsg.includes('429') || errMsg.includes('RESOURCE_EXHAUSTED')) {
        res.status(429).json({
          error: 'تم تجاوز حد الطلبات المؤقت. يرجى المحاولة بعد قليل.',
        });
        return;
      }
      if (errMsg.includes('403') || errMsg.includes('API_KEY_INVALID') || errMsg.includes('400')) {
        res.status(400).json({
          error: 'تعذر قراءة الصورة. تحقق من جودة الصورة أو إعدادات الخدمة.',
        });
        return;
      }
      res.status(500).json({ error: 'تعذر قراءة ورقة الغياب. حاول بصورة أوضح.' });
    }
  });

  app.post('/api/extract-students', async (req: Request, res: Response) => {
    const authResult = await verifyAuthorizedSchoolAdmin(req);
    if (!authResult.ok) {
      res.status(authResult.status).json({ error: authResult.error });
      return;
    }

    if (!checkRateLimit(`ai:${authResult.uid}`, 20, 10 * 60 * 1000)) {
      res.status(429).json({
        error: 'تم تجاوز الحد المسموح من طلبات قراءة الصور. يرجى الانتظار قليلاً ثم المحاولة.',
      });
      return;
    }

    const body = req.body as {
      imageBase64?: unknown;
      mimeType?: unknown;
    };

    if (
      typeof body.imageBase64 !== 'string' ||
      body.imageBase64.length < 32 ||
      body.imageBase64.length > MAX_BASE64_LENGTH
    ) {
      res.status(400).json({ error: 'الصورة غير صالحة أو يتجاوز حجمها الحد المسموح.' });
      return;
    }

    if (typeof body.mimeType !== 'string' || !ALLOWED_MIME_TYPES.has(body.mimeType)) {
      res.status(400).json({ error: 'اختر صورة بصيغة JPG أو PNG أو WebP.' });
      return;
    }

    const ai = getAiClient();
    if (!ai) {
      res.status(503).json({
        error: 'خدمة تحليل الصور غير مفعّلة حالياً على الخادم.',
      });
      return;
    }

    try {
      const promptText = [
        'أنت خبير دقيق في قراءة كشوف وقوائم أسماء الطلاب المدرسية العربية (المطبوعة أو المكتوبة بخط اليد أو لقطات شاشة إكسل).',
        'استخرج أسماء الطلاب العربية فقط بالترتيب وتجاهل تماماً كل النصوص الأخرى.',
        'التعليمات الصارمة:',
        '1. أعد في fullName اسم الطالب العربي الكامل فقط (ثنائي أو ثلاثي أو رباعي) بحروف عربية نظيفة بدون أي أرقام أو رموز أو علامات ترقيم أو حروف إنجليزية.',
        '2. تجاهل تماماً: أرقام التسلسل، عناوين الأعمدة (مثل التسلسل/الاسم/الملاحظات/الدرجة)، اسم المدرسة، اسم المرحلة، الشعبة، المادة، التواريخ، الدرجات، التواقيع، وأسماء المعلمين.',
        '3. اترك studentCode و parentName و parentPhone فارغة "" ما لم تكن ضرورية؛ الأولوية القصوى لاستخراج أسماء الطلاب العربية النظيفة فقط.',
      ].join('\n');

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: body.mimeType,
                data: body.imageBase64,
              },
            },
            { text: promptText },
          ],
        },
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              rows: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    fullName: { type: Type.STRING },
                    studentCode: { type: Type.STRING },
                    parentName: { type: Type.STRING },
                    parentPhone: { type: Type.STRING },
                  },
                  required: ['fullName', 'studentCode', 'parentName', 'parentPhone'],
                },
              },
            },
            required: ['rows'],
          },
        },
      });

      const rawText = (response.text ?? '{}').trim();
      const parsed = JSON.parse(rawText) as { rows?: unknown[] };

      const cleanRows = Array.isArray(parsed.rows)
        ? parsed.rows
            .slice(0, 150)
            .map((item) => {
              const r = (item ?? {}) as Record<string, unknown>;
              const rawName = typeof r.fullName === 'string' ? r.fullName.normalize('NFKC') : '';
              const fullName = rawName
                .replace(/[^\u0621-\u063A\u0641-\u064A\s]/g, ' ')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 100);
              return { fullName, studentCode: '', parentName: '', parentPhone: '' };
            })
            .filter((r) => r.fullName.split(' ').filter((w) => w.length >= 2).length >= 2)
        : [];

      res.json({ rows: cleanRows });
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      console.error('Extract students error:', errMsg);
      if (errMsg.includes('429') || errMsg.includes('RESOURCE_EXHAUSTED')) {
        res.status(429).json({
          error: 'تم تجاوز حد الطلبات المؤقت. يرجى المحاولة بعد قليل.',
        });
        return;
      }
      if (errMsg.includes('403') || errMsg.includes('API_KEY_INVALID') || errMsg.includes('400')) {
        res.status(400).json({
          error: 'تعذر قراءة الصورة. تحقق من جودة الصورة أو إعدادات الخدمة.',
        });
        return;
      }
      res.status(500).json({ error: 'تعذر استخراج أسماء الطلاب من الصورة. حاول بصورة أوضح.' });
    }
  });

  // Public VAPID key for parent browsers to subscribe to external OS Web Push notifications
  app.get('/api/push/public-key', (req: Request, res: Response) => {
    if (!checkRateLimit(`vapid:${getClientIp(req)}`, 60, 60 * 1000)) {
      res.status(429).json({ error: 'تم تجاوز حد الطلبات المؤقت.' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      publicKey: activeVapidKeys.publicKey,
      persistentVapid: hasPersistentVapid,
    });
  });

  // Authenticated school-only Web Push external notification relay
  app.post('/api/push/send', async (req: Request, res: Response) => {
    const authResult = await verifyAuthorizedSchoolAdmin(req);
    if (!authResult.ok) {
      res.status(authResult.status).json({ error: authResult.error });
      return;
    }

    if (!checkRateLimit(`push:${authResult.uid}`, 30, 10 * 60 * 1000)) {
      res.status(429).json({
        error: 'تم تجاوز الحد المسموح لإرسال الإشعارات الخارجية مؤقتاً.',
      });
      return;
    }

    const body = req.body as {
      title?: unknown;
      body?: unknown;
      url?: unknown;
      tag?: unknown;
      requireInteraction?: unknown;
      subscriptions?: unknown;
    };

    const title = typeof body.title === 'string' ? body.title.trim().slice(0, 140) : '';
    const messageBody = typeof body.body === 'string' ? body.body.trim().slice(0, 500) : '';
    if (!title || !messageBody) {
      res.status(400).json({ error: 'عنوان الإشعار ونص الرسالة مطلوبان.' });
      return;
    }

    const rawUrl = typeof body.url === 'string' ? body.url.trim() : '/';
    const safeUrl = SAFE_RELATIVE_URL_REGEX.test(rawUrl) ? rawUrl : '/';
    const rawTag = typeof body.tag === 'string' ? body.tag.trim().slice(0, 64) : 'wisaal-alert';
    const safeTag = /^[a-zA-Z0-9_\-]+$/.test(rawTag) ? rawTag : 'wisaal-alert';
    const requireInteraction = Boolean(body.requireInteraction);

    if (!Array.isArray(body.subscriptions) || body.subscriptions.length === 0) {
      res.json({ sent: 0, failed: 0, expiredEndpoints: [] });
      return;
    }

    const validSubs: Array<{ endpoint: string; keys: { p256dh: string; auth: string } }> = [];
    const seenEndpoints = new Set<string>();

    for (const raw of body.subscriptions.slice(0, MAX_PUSH_RECIPIENTS)) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as { endpoint?: unknown; p256dh?: unknown; auth?: unknown };
      if (
        typeof item.endpoint !== 'string' ||
        typeof item.p256dh !== 'string' ||
        typeof item.auth !== 'string'
      ) {
        continue;
      }
      if (!isAllowedPushEndpoint(item.endpoint)) continue;
      if (
        item.p256dh.length < 16 ||
        item.p256dh.length > 200 ||
        !BASE64_KEY_REGEX.test(item.p256dh)
      ) {
        continue;
      }
      if (item.auth.length < 8 || item.auth.length > 100 || !BASE64_KEY_REGEX.test(item.auth)) {
        continue;
      }
      if (seenEndpoints.has(item.endpoint)) continue;
      seenEndpoints.add(item.endpoint);
      validSubs.push({
        endpoint: item.endpoint,
        keys: { p256dh: item.p256dh, auth: item.auth },
      });
    }

    if (validSubs.length === 0) {
      res.json({ sent: 0, failed: 0, expiredEndpoints: [] });
      return;
    }

    const payloadJson = JSON.stringify({
      title,
      body: messageBody,
      url: safeUrl,
      tag: safeTag,
      requireInteraction,
    });

    let sent = 0;
    let failed = 0;
    const expiredEndpoints: string[] = [];

    const CHUNK_SIZE = 25;
    for (let i = 0; i < validSubs.length; i += CHUNK_SIZE) {
      const chunk = validSubs.slice(i, i + CHUNK_SIZE);
      const results = await Promise.allSettled(
        chunk.map((sub) =>
          webpush.sendNotification(sub, payloadJson, {
            TTL: 86400,
            urgency: requireInteraction ? 'high' : 'normal',
          })
        )
      );

      results.forEach((outcome, idx) => {
        if (outcome.status === 'fulfilled') {
          sent += 1;
        } else {
          failed += 1;
          const errObj = outcome.reason as { statusCode?: number } | undefined;
          if (errObj?.statusCode === 404 || errObj?.statusCode === 410) {
            expiredEndpoints.push(chunk[idx].endpoint);
          }
        }
      });
    }

    res.json({ sent, failed, expiredEndpoints });
  });

  // Always serve PWA manifest & service worker fresh so app name/icon updates propagate immediately
  app.use((req, res, next) => {
    if (req.path.endsWith('/manifest.webmanifest') || req.path.endsWith('/sw.js')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
    next();
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Wisaal server listening on http://0.0.0.0:${PORT}`);
    if (!hasPersistentVapid) {
      console.warn(
        '[Wisaal Push] Running with ephemeral VAPID keys. Set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY in .env so parent Web Push subscriptions survive server restarts.'
      );
    }
  });
}

void startServer();
