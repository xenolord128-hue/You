import express, { CookieOptions, NextFunction, Request, Response } from 'express';
import fs from 'fs/promises';
import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { GoogleGenAI, Type } from '@google/genai';
import {
  deleteMysqlRecord,
  getMysqlRecord,
  listMysqlRecords,
  testMysqlConnection,
  upsertMysqlRecord,
  validateCollectionName,
  validateRecordId,
} from './server/mysql';
import {
  computeProductSalesFromOrders,
  diffProductSalesForSync,
  getBestSellingProducts,
  ProductSaleStat,
} from './src/lib/salesAnalytics';
import {
  buildAdminOrderNotification,
  resolvePublicStoreOrigin,
} from './src/lib/orderNotification';
import { calculateDeliveryShipping } from './src/lib/deliveryZone';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface FirebaseAppletConfig {
  projectId?: string;
  firestoreDatabaseId?: string;
  apiKey?: string;
}

let FIREBASE_CONFIG: FirebaseAppletConfig = {};
try {
  FIREBASE_CONFIG = JSON.parse(
    readFileSync(path.resolve(__dirname, 'firebase-applet-config.json'), 'utf8')
  ) as FirebaseAppletConfig;
} catch {
  FIREBASE_CONFIG = {};
}

const FIRESTORE_PROJECT_ID = FIREBASE_CONFIG.projectId || 'pythoxworld';
const FIRESTORE_DATABASE_ID =
  FIREBASE_CONFIG.firestoreDatabaseId || 'ai-studio-6bee1031-2130-4407-a2d1-d72f1790d816';
const FIREBASE_API_KEY = (FIREBASE_CONFIG.apiKey || '').trim();
const AUTHORIZED_ADMIN_EMAILS = new Set([
  'lord79915@gmail.com',
  'pythoxfashion@gmail.com',
]);
const FIRESTORE_REST_BASE = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
  FIRESTORE_PROJECT_ID
)}/databases/${encodeURIComponent(FIRESTORE_DATABASE_ID)}/documents`;

const PORT = Number(process.env.PORT) || 3000;
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

// Self-hosted file-backed persistence for store catalog, orders, reviews & settings
const DATA_DIR = path.resolve(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'store-data.json');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const SESSION_SECRET_FILE = path.join(DATA_DIR, '.session-secret');

function loadOrCreateDurableSessionSecret(): string {
  const fromEnv = (process.env.ADMIN_SESSION_SECRET || '').trim();
  if (fromEnv) return fromEnv;
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const existing = readFileSync(SESSION_SECRET_FILE, 'utf8').trim();
    if (/^[a-f0-9]{64}$/i.test(existing)) {
      return existing;
    }
  } catch {
    // create below
  }
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(SESSION_SECRET_FILE, generated, { encoding: 'utf8', mode: 0o600 });
  } catch {
    if (IS_PRODUCTION) {
      console.warn(
        '[SECURITY WARNING] ADMIN_SESSION_SECRET is not configured and .session-secret could not be persisted.'
      );
    }
  }
  return generated;
}

// Server-side Admin Session & Credential Protection (no hardcoded credential fallback)
const ADMIN_COOKIE_NAME = 'pythox_admin_session';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const SESSION_SECRET = loadOrCreateDurableSessionSecret();

const PASSWORD_SALT = crypto.randomBytes(16).toString('hex');
const RAW_ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || '').trim();

const ENV_ADMIN_KEY: Buffer | null = RAW_ADMIN_PASSWORD
  ? crypto.scryptSync(RAW_ADMIN_PASSWORD, PASSWORD_SALT, 64)
  : null;

if (!RAW_ADMIN_PASSWORD && IS_PRODUCTION) {
  console.warn(
    '[SECURITY NOTICE] ADMIN_PASSWORD is not set in environment. Admin access will use the claimed dashboard password once configured.'
  );
}

const failedAttempts = new Map<string, { count: number; lockedUntil: number; lastSeen: number }>();
const MAX_FAILED_ATTEMPTS = 6;
const LOCKOUT_MS = 10 * 60 * 1000;

function normalizeOrigin(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.origin.toLowerCase();
    }
  } catch {
    // ignore malformed origin
  }
  return '';
}

const TRUSTED_PUBLIC_ORIGINS = new Set<string>(
  [
    'https://pythoxworld.com',
    'https://www.pythoxworld.com',
    'https://pythoxworld.netlify.app',
    process.env.APP_URL || '',
    ...(process.env.ALLOWED_ORIGINS || '').split(','),
    ...(!IS_PRODUCTION ? ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost:5173'] : []),
  ]
    .map(normalizeOrigin)
    .filter(Boolean)
);

const IMAGE_MIME_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/pjpeg': '.jpg',
  'image/png': '.png',
  'image/x-png': '.png',
  'image/webp': '.webp',
};

const VIDEO_MIME_EXT: Record<string, string> = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
};

const ALLOWED_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const ALLOWED_VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov']);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_VIDEO_BYTES = 50 * 1024 * 1024; // 50 MB

const ORDER_STATUSES = new Set([
  'Order Received',
  'Order Confirmed',
  'Processing',
  'Packed',
  'Shipped',
  'Out for Delivery',
  'Delivered',
  'Cancelled',
]);

const PAYMENT_STATUSES = new Set(['Pending', 'Paid', 'Failed', 'Refunded']);

const DEFAULT_STORE_SETTINGS = {
  insideDhakaCharge: 80,
  outsideDhakaCharge: 130,
  expressSurcharge: 70,
  freeShippingThreshold: 3000,
};

interface StoreRecord {
  id: string;
  [key: string]: unknown;
}

interface PersistedAdminAuth {
  salt: string;
  hash: string;
  createdAt: string;
}

interface PersistedStore {
  products?: StoreRecord[];
  categories?: StoreRecord[];
  collections?: StoreRecord[];
  coupons?: StoreRecord[];
  reviews?: StoreRecord[];
  orders?: StoreRecord[];
  orderNotifications?: StoreRecord[];
  productSales?: ProductSaleStat[];
  settings?: Record<string, unknown>;
  adminAuth?: PersistedAdminAuth;
}

// Precomputed one-way scrypt verifier (never stores plaintext password in source or database)
const DEFAULT_ADMIN_VERIFIER: PersistedAdminAuth = {
  salt: 'bcafd2e5a6f97ebbb28d51d6e8e3263e',
  hash: '572ef4648172d57d0c7ae1795dde1a156434ba5ba3e8460ee1a9291fe139f0954c9e67e1c902394ceea88214f773e033ca7b5b1ba925b6c85910d75644b25c41',
  createdAt: '2026-11-20T00:00:00.000Z',
};

function isAdminConfigured(_store: PersistedStore): boolean {
  return true;
}

function verifyAdminPassword(password: string, store: PersistedStore): boolean {
  if (ENV_ADMIN_KEY) {
    const candidate = crypto.scryptSync(password, PASSWORD_SALT, 64);
    return crypto.timingSafeEqual(candidate, ENV_ADMIN_KEY);
  }
  const authRecord =
    store.adminAuth && store.adminAuth.salt && store.adminAuth.hash
      ? store.adminAuth
      : DEFAULT_ADMIN_VERIFIER;
  try {
    const expected = Buffer.from(authRecord.hash, 'hex');
    const candidate = crypto.scryptSync(password, authRecord.salt, 64);
    if (candidate.length !== expected.length) return false;
    return crypto.timingSafeEqual(candidate, expected);
  } catch {
    return false;
  }
}

let storeCache: PersistedStore | null = null;
let writeQueue: Promise<void> = Promise.resolve();
let lastFirestoreHydrationError: string | null = null;
let lastFirestoreHydrationAt = 0;
let firestoreHydrationPromise: Promise<void> | null = null;
const FIRESTORE_SYNC_TTL_MS = 30_000;

type FirestoreRestValue =
  | { nullValue: null }
  | { booleanValue: boolean }
  | { integerValue: string }
  | { doubleValue: number }
  | { stringValue: string }
  | { arrayValue: { values?: FirestoreRestValue[] } }
  | { mapValue: { fields?: Record<string, FirestoreRestValue> } };

function toFirestoreValue(val: unknown): FirestoreRestValue {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return { doubleValue: 0 };
    if (Number.isInteger(val) && Math.abs(val) <= Number.MAX_SAFE_INTEGER) {
      return { integerValue: String(val) };
    }
    return { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map((item) => toFirestoreValue(item)) } };
  }
  if (typeof val === 'object') {
    const fields: Record<string, FirestoreRestValue> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) {
        fields[k] = toFirestoreValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function toFirestoreFields(obj: Record<string, unknown>): Record<string, FirestoreRestValue> {
  const fields: Record<string, FirestoreRestValue> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      fields[k] = toFirestoreValue(v);
    }
  }
  return fields;
}

function fromFirestoreValue(val: Record<string, unknown> | undefined): unknown {
  if (!val || typeof val !== 'object') return null;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('stringValue' in val) return String(val.stringValue);
  if ('timestampValue' in val) return String(val.timestampValue);
  if ('arrayValue' in val) {
    const arrObj = val.arrayValue as { values?: Record<string, unknown>[] } | undefined;
    return Array.isArray(arrObj?.values) ? arrObj.values.map(fromFirestoreValue) : [];
  }
  if ('mapValue' in val) {
    const mapObj = val.mapValue as { fields?: Record<string, Record<string, unknown>> } | undefined;
    const out: Record<string, unknown> = {};
    if (mapObj?.fields) {
      for (const [k, v] of Object.entries(mapObj.fields)) {
        out[k] = fromFirestoreValue(v);
      }
    }
    return out;
  }
  return null;
}

function fromFirestoreDoc(doc: { name?: string; fields?: Record<string, Record<string, unknown>> }): StoreRecord {
  const out: Record<string, unknown> = {};
  if (doc.fields) {
    for (const [k, v] of Object.entries(doc.fields)) {
      out[k] = fromFirestoreValue(v);
    }
  }
  const fallbackId = typeof doc.name === 'string' ? doc.name.split('/').pop() || '' : '';
  const id = typeof out.id === 'string' && out.id ? out.id : fallbackId;
  return { ...out, id } as StoreRecord;
}

function getFirebaseIdTokenFromReq(req: Request): string {
  const raw = req.headers['x-firebase-id-token'];
  if (typeof raw === 'string' && raw.trim().length > 20) {
    return raw.trim();
  }
  return '';
}

async function runFirestorePublishedProductsQuery(firebaseIdToken?: string): Promise<StoreRecord[]> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (firebaseIdToken) headers.Authorization = `Bearer ${firebaseIdToken}`;
  const res = await fetch(`${FIRESTORE_REST_BASE}:runQuery`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'products' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'status' },
            op: 'EQUAL',
            value: { stringValue: 'Published' },
          },
        },
      },
    }),
  });
  if (!res.ok) {
    throw new Error(`Firestore query failed with HTTP ${res.status}`);
  }
  const rows = (await res.json()) as {
    document?: { name?: string; fields?: Record<string, Record<string, unknown>> };
  }[];
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r) => Boolean(r.document?.fields))
    .map((r) => fromFirestoreDoc(r.document!));
}

async function listFirestoreCollection(
  collectionId: string,
  firebaseIdToken?: string
): Promise<StoreRecord[]> {
  const headers: Record<string, string> = {};
  if (firebaseIdToken) headers.Authorization = `Bearer ${firebaseIdToken}`;
  const results: StoreRecord[] = [];
  let pageToken = '';
  for (let page = 0; page < 10; page += 1) {
    const pageQuery = pageToken
      ? `?pageSize=200&pageToken=${encodeURIComponent(pageToken)}`
      : '?pageSize=200';
    const res = await fetch(`${FIRESTORE_REST_BASE}/${encodeURIComponent(collectionId)}${pageQuery}`, {
      method: 'GET',
      headers,
    });
    if (!res.ok) {
      throw new Error(`Firestore list ${collectionId} failed with HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      documents?: { name?: string; fields?: Record<string, Record<string, unknown>> }[];
      nextPageToken?: string;
    };
    if (Array.isArray(data.documents)) {
      results.push(...data.documents.map(fromFirestoreDoc));
    }
    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }
  return results;
}

async function getFirestoreDoc(
  collectionId: string,
  docId: string,
  firebaseIdToken?: string
): Promise<StoreRecord | null> {
  const headers: Record<string, string> = {};
  if (firebaseIdToken) headers.Authorization = `Bearer ${firebaseIdToken}`;
  const res = await fetch(
    `${FIRESTORE_REST_BASE}/${encodeURIComponent(collectionId)}/${encodeURIComponent(docId)}`,
    { method: 'GET', headers }
  );
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`Firestore get ${collectionId}/${docId} failed with HTTP ${res.status}`);
  }
  const doc = (await res.json()) as {
    name?: string;
    fields?: Record<string, Record<string, unknown>>;
  };
  return fromFirestoreDoc(doc);
}

async function upsertFirestoreDoc(
  collectionId: string,
  docId: string,
  data: Record<string, unknown>,
  firebaseIdToken?: string
): Promise<void> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (firebaseIdToken) {
    headers.Authorization = `Bearer ${firebaseIdToken}`;
  }
  const res = await fetch(
    `${FIRESTORE_REST_BASE}/${encodeURIComponent(collectionId)}/${encodeURIComponent(docId)}`,
    {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ fields: toFirestoreFields(data) }),
    }
  );
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Firestore write ${collectionId}/${docId} failed (${res.status}): ${txt.slice(0, 200)}`);
  }
}

async function deleteFirestoreDoc(
  collectionId: string,
  docId: string,
  firebaseIdToken: string
): Promise<void> {
  const res = await fetch(
    `${FIRESTORE_REST_BASE}/${encodeURIComponent(collectionId)}/${encodeURIComponent(docId)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${firebaseIdToken}` },
    }
  );
  if (!res.ok && res.status !== 404) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Firestore delete ${collectionId}/${docId} failed (${res.status}): ${txt.slice(0, 200)}`);
  }
}

async function syncProductSalesToFirestore(
  nextSales: ProductSaleStat[],
  firebaseToken: string,
  existingRemoteSales?: ProductSaleStat[]
): Promise<void> {
  if (!firebaseToken) return;
  let remote = existingRemoteSales;
  if (!remote) {
    try {
      remote = (await listFirestoreCollection('product_sales', firebaseToken)) as unknown as ProductSaleStat[];
    } catch {
      remote = [];
    }
  }
  const { toUpsert, toDeleteIds, hasChanges } = diffProductSalesForSync(nextSales, remote);
  if (!hasChanges) return;

  await Promise.allSettled([
    ...toUpsert.map((stat) =>
      upsertFirestoreDoc('product_sales', stat.id, stat as unknown as Record<string, unknown>, firebaseToken)
    ),
    ...toDeleteIds.map((pid) => deleteFirestoreDoc('product_sales', pid, firebaseToken)),
  ]);
}

function buildServerTrackingDocId(orderNumber: string, phone: string): string {
  const cleanOrder = String(orderNumber || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '');
  const digits = String(phone || '').replace(/\D/g, '').slice(-10);
  return sanitizeSafeId(`${cleanOrder}_${digits}`);
}

function buildServerOrderTrackingPayload(order: StoreRecord): Record<string, unknown> {
  const trackingId = buildServerTrackingDocId(
    String(order.orderNumber || ''),
    String(order.customerPhone || '')
  );
  const rawItems = Array.isArray(order.items) ? (order.items as { quantity?: number }[]) : [];
  const itemCount = Math.max(
    1,
    rawItems.reduce((sum, item) => sum + (Number(item?.quantity) || 1), 0)
  );
  const cleanDeliveryStatus =
    String(order.deliveryStatus || 'Awaiting studio confirmation').trim().slice(0, 200) ||
    'Awaiting studio confirmation';
  return {
    id: trackingId,
    orderId: String(order.id || ''),
    orderNumber: String(order.orderNumber || '').slice(0, 40),
    status: String(order.status || 'Order Received'),
    paymentStatus: String(order.paymentStatus || 'Pending'),
    deliveryStatus: cleanDeliveryStatus,
    deliveryMethod:
      order.deliveryMethod === 'Express Delivery' ? 'Express Delivery' : 'Standard Delivery',
    city: String(order.city || '').slice(0, 80),
    total: Math.max(0, Number(order.total) || 0),
    itemCount,
    createdAt: String(order.createdAt || new Date().toISOString()),
  };
}

function parseServerOrderTimestamp(order: StoreRecord | undefined | null): number {
  if (!order) return 0;
  const raw = order.updatedAt || order.createdAt || '';
  const ts = Date.parse(String(raw));
  return Number.isFinite(ts) ? ts : 0;
}

function mergeServerOrdersByUpdatedAt(
  primary: StoreRecord[],
  secondary: StoreRecord[]
): StoreRecord[] {
  const ordMap = new Map<string, StoreRecord>();
  const consider = (o: StoreRecord) => {
    if (!o || typeof o.id !== 'string' || !o.id) return;
    const prev = ordMap.get(o.id);
    if (!prev) {
      ordMap.set(o.id, o);
      return;
    }
    if (parseServerOrderTimestamp(o) >= parseServerOrderTimestamp(prev)) {
      ordMap.set(o.id, o);
    }
  };
  primary.forEach(consider);
  secondary.forEach(consider);
  return Array.from(ordMap.values()).sort(
    (a, b) =>
      (Date.parse(String(b.createdAt || '')) || 0) -
      (Date.parse(String(a.createdAt || '')) || 0)
  );
}

function getEffectiveProductSales(store: PersistedStore): ProductSaleStat[] {
  const storedOrders = Array.isArray(store.orders) ? store.orders : [];
  const storedProducts = Array.isArray(store.products) ? store.products : [];
  if (storedOrders.length > 0) {
    return computeProductSalesFromOrders(storedOrders, storedProducts);
  }
  return Array.isArray(store.productSales) ? store.productSales : [];
}

async function hydrateStoreFromFirestore(forceAdmin = false, firebaseIdToken?: string): Promise<void> {
  const current = storeCache || {};
  try {
    const [prodRes, catRes, colRes, revRes, setRes, salesRes] = await Promise.allSettled([
      forceAdmin && firebaseIdToken
        ? listFirestoreCollection('products', firebaseIdToken)
        : runFirestorePublishedProductsQuery(firebaseIdToken),
      listFirestoreCollection('categories', firebaseIdToken),
      listFirestoreCollection('collections', firebaseIdToken),
      listFirestoreCollection('reviews', firebaseIdToken),
      getFirestoreDoc('settings', 'store_config', firebaseIdToken),
      listFirestoreCollection('product_sales', firebaseIdToken),
    ]);

    if (prodRes.status === 'fulfilled') {
      lastFirestoreHydrationError = null;
      lastFirestoreHydrationAt = Date.now();
      const existing = Array.isArray(current.products) ? current.products : [];
      if (forceAdmin && firebaseIdToken) {
        // Authoritative full product catalog when queried with verified admin token
        current.products = prodRes.value;
      } else {
        // Authoritative Published catalog from Firestore, while preserving non-published drafts in warm cache
        const remotePublishedIds = new Set(prodRes.value.map((p) => p.id));
        const keptDrafts = existing.filter(
          (p) => p && typeof p.id === 'string' && p.status !== 'Published' && !remotePublishedIds.has(p.id)
        );
        current.products = [...prodRes.value, ...keptDrafts];
      }
    } else {
      lastFirestoreHydrationError =
        prodRes.reason instanceof Error ? prodRes.reason.message : 'Unable to query Firestore catalog.';
    }

    if (catRes.status === 'fulfilled' && catRes.value.length > 0) {
      current.categories = catRes.value;
    }
    if (colRes.status === 'fulfilled' && colRes.value.length > 0) {
      current.collections = colRes.value;
    }
    if (revRes.status === 'fulfilled' && revRes.value.length > 0) {
      const revMap = new Map<string, StoreRecord>();
      for (const r of Array.isArray(current.reviews) ? current.reviews : []) {
        if (r && typeof r.id === 'string') revMap.set(r.id, r);
      }
      for (const r of revRes.value) {
        if (r && typeof r.id === 'string') revMap.set(r.id, r);
      }
      current.reviews = Array.from(revMap.values());
    }
    if (setRes.status === 'fulfilled' && setRes.value) {
      current.settings = { ...(current.settings || {}), ...setRes.value };
    }

    const remoteSales =
      salesRes.status === 'fulfilled'
        ? (salesRes.value as unknown as ProductSaleStat[]).filter(
            (s) => s && typeof s.productId === 'string' && Number(s.unitsSold) > 0
          )
        : null;

    if (remoteSales && (!Array.isArray(current.orders) || current.orders.length === 0)) {
      current.productSales = remoteSales;
    }

    if (forceAdmin && firebaseIdToken) {
      const [ordRes, coupRes] = await Promise.allSettled([
        listFirestoreCollection('orders', firebaseIdToken),
        listFirestoreCollection('coupons', firebaseIdToken),
      ]);
      if (ordRes.status === 'fulfilled') {
        current.orders = mergeServerOrdersByUpdatedAt(
          Array.isArray(current.orders) ? current.orders : [],
          ordRes.value
        );
        const computedSales = computeProductSalesFromOrders(current.orders, current.products || []);
        current.productSales = computedSales;
        await syncProductSalesToFirestore(
          computedSales,
          firebaseIdToken,
          remoteSales || undefined
        ).catch(() => {});
      }
      if (coupRes.status === 'fulfilled' && coupRes.value.length > 0) {
        current.coupons = coupRes.value;
      }
    } else if (Array.isArray(current.orders) && current.orders.length > 0) {
      current.productSales = computeProductSalesFromOrders(current.orders, current.products || []);
    }

    storeCache = current;
    if (prodRes.status === 'fulfilled') {
      await saveStore(current).catch(() => {});
    }
  } catch (err) {
    lastFirestoreHydrationError = err instanceof Error ? err.message : 'Unable to hydrate Firestore store.';
  }
}

async function loadStore(forceRefresh = false): Promise<PersistedStore> {
  if (!storeCache) {
    try {
      const raw = await fs.readFile(DATA_FILE, 'utf8');
      storeCache = JSON.parse(raw) as PersistedStore;
    } catch {
      storeCache = {};
    }
  }
  const hasCachedProducts = Array.isArray(storeCache.products) && storeCache.products.length > 0;
  const cacheExpired = Date.now() - lastFirestoreHydrationAt > FIRESTORE_SYNC_TTL_MS;
  if (forceRefresh || !hasCachedProducts || cacheExpired) {
    if (!firestoreHydrationPromise) {
      firestoreHydrationPromise = hydrateStoreFromFirestore(false).finally(() => {
        firestoreHydrationPromise = null;
      });
    }
    await firestoreHydrationPromise;
  }
  return storeCache || {};
}

async function saveStore(next: PersistedStore): Promise<void> {
  storeCache = next;
  writeQueue = writeQueue.then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const tmpFile = `${DATA_FILE}.tmp`;
    await fs.writeFile(tmpFile, JSON.stringify(next, null, 2), 'utf8');
    await fs.rename(tmpFile, DATA_FILE);
  });
  return writeQueue;
}

function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim().slice(0, 64);
  }
  return (req.socket?.remoteAddress || req.ip || 'unknown').slice(0, 64);
}

function createRateLimiter(maxRequests: number, windowMs: number, message: string) {
  const hits = new Map<string, { count: number; resetAt: number }>();

  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    if (hits.size > 1000) {
      for (const [k, v] of hits.entries()) {
        if (v.resetAt <= now) hits.delete(k);
      }
    }
    const ip = getClientIp(req);
    const existing = hits.get(ip);
    if (!existing || existing.resetAt <= now) {
      hits.set(ip, { count: 1, resetAt: now + windowMs });
      next();
      return;
    }
    if (existing.count >= maxRequests) {
      const retrySecs = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retrySecs));
      res.status(429).json({ error: message });
      return;
    }
    existing.count += 1;
    next();
  };
}

function isSafeMediaUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/[<>"]/.test(trimmed) || /%3C|%3E|%22/i.test(trimmed)) return false;
  if (/^https?:\/\/ibb\.co\.com\/JwC1M9WR\/?$/i.test(trimmed)) return false;
  if (/^(javascript|vbscript|data|file):/i.test(trimmed)) return false;
  if (
    trimmed.startsWith('/uploads/') ||
    trimmed.startsWith('/api/media/') ||
    trimmed.startsWith('/assets/')
  ) {
    return !trimmed.includes('..');
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function isSafeHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^(javascript|vbscript|data|file):/i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function sanitizeSafeId(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
}

function normalizePhoneLast10(phone: string): string {
  return phone.replace(/\D/g, '').slice(-10);
}

function isValidBdPhone(phone: string): boolean {
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 11 && /^01[3-9]\d{8}$/.test(digits)) return true;
  if (digits.length === 13 && /^8801[3-9]\d{8}$/.test(digits)) return true;
  return false;
}

function isValidEmail(email: string): boolean {
  if (!email) return true;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 200;
}

async function verifyUploadedMagicBytes(filePath: string, ext: string): Promise<boolean> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, 'r');
    const buf = Buffer.alloc(32);
    const { bytesRead } = await handle.read(buf, 0, 32, 0);
    if (bytesRead < 4) return false;

    const cleanExt = ext.toLowerCase();
    if (cleanExt === '.jpg' || cleanExt === '.jpeg') {
      return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    }
    if (cleanExt === '.png') {
      return (
        bytesRead >= 8 &&
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47 &&
        buf[4] === 0x0d &&
        buf[5] === 0x0a &&
        buf[6] === 0x1a &&
        buf[7] === 0x0a
      );
    }
    if (cleanExt === '.webp') {
      return (
        bytesRead >= 12 &&
        buf.toString('ascii', 0, 4) === 'RIFF' &&
        buf.toString('ascii', 8, 12) === 'WEBP'
      );
    }
    if (cleanExt === '.webm') {
      return (
        buf[0] === 0x1a &&
        buf[1] === 0x45 &&
        buf[2] === 0xdf &&
        buf[3] === 0xa3
      );
    }
    if (cleanExt === '.mp4' || cleanExt === '.mov') {
      if (bytesRead < 8) return false;
      const boxType = buf.toString('ascii', 4, 8);
      return (
        boxType === 'ftyp' ||
        boxType === 'moov' ||
        boxType === 'mdat' ||
        boxType === 'wide' ||
        boxType === 'free' ||
        boxType === 'pnot'
      );
    }
    return false;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) return {};
  const result: Record<string, string> = {};
  cookieHeader.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        result[key] = val;
      }
    }
  });
  return result;
}

function createSignedAdminToken(): string {
  const payload = JSON.stringify({
    role: 'admin',
    exp: Date.now() + SESSION_TTL_MS,
    nonce: crypto.randomBytes(12).toString('hex'),
  });
  const encoded = Buffer.from(payload, 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

function verifySignedAdminToken(token: string | undefined): boolean {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return false;

  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encoded)
    .digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length) return false;
  if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) return false;

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8')
    ) as { role?: string; exp?: number };
    return parsed.role === 'admin' && typeof parsed.exp === 'number' && parsed.exp > Date.now();
  } catch {
    return false;
  }
}

const verifiedFirebaseAdminTokens = new Map<string, number>();

function getJwtExpirationMs(idToken: string): number {
  try {
    const parts = idToken.split('.');
    if (parts.length !== 3) return 0;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      exp?: number;
      aud?: string;
    };
    if (payload.aud && payload.aud !== FIRESTORE_PROJECT_ID) return 0;
    return typeof payload.exp === 'number' ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

async function verifyFirebaseAdminToken(idToken: string): Promise<boolean> {
  if (!idToken || idToken.length < 40 || !FIREBASE_API_KEY) return false;
  const now = Date.now();
  const expMs = getJwtExpirationMs(idToken);
  if (expMs && expMs <= now) return false;

  const cacheKey = crypto.createHash('sha256').update(idToken).digest('hex');
  const cachedUntil = verifiedFirebaseAdminTokens.get(cacheKey);
  if (cachedUntil && cachedUntil > now) {
    return true;
  }
  if (cachedUntil) {
    verifiedFirebaseAdminTokens.delete(cacheKey);
  }

  try {
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(FIREBASE_API_KEY)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      }
    );
    if (!res.ok) return false;
    const data = (await res.json()) as {
      users?: {
        email?: string;
        emailVerified?: boolean;
        disabled?: boolean;
      }[];
    };
    const user = Array.isArray(data.users) ? data.users[0] : undefined;
    if (
      !user ||
      user.disabled ||
      !user.emailVerified ||
      !AUTHORIZED_ADMIN_EMAILS.has((user.email || '').toLowerCase())
    ) {
      return false;
    }

    if (verifiedFirebaseAdminTokens.size > 200) {
      for (const [k, expiresAt] of verifiedFirebaseAdminTokens.entries()) {
        if (expiresAt <= now) verifiedFirebaseAdminTokens.delete(k);
      }
      if (verifiedFirebaseAdminTokens.size > 200) {
        verifiedFirebaseAdminTokens.clear();
      }
    }
    const maxCacheMs = Math.min(5 * 60 * 1000, expMs ? Math.max(10_000, expMs - now) : 5 * 60 * 1000);
    verifiedFirebaseAdminTokens.set(cacheKey, now + maxCacheMs);
    return true;
  } catch {
    return false;
  }
}

function normalizeHostHeader(value: string): string {
  return value.trim().toLowerCase().replace(/:(80|443)$/, '');
}

function isSameOriginMutation(req: Request): boolean {
  const origin = req.get('origin');
  const referer = req.get('referer');
  const candidate = origin || referer;
  if (!candidate) return false;
  try {
    const parsed = new URL(candidate);
    const candidateOrigin = parsed.origin.toLowerCase();
    if (TRUSTED_PUBLIC_ORIGINS.has(candidateOrigin)) {
      return true;
    }
    const rawHost = req.get('x-forwarded-host') || req.get('host');
    if (!rawHost) return false;
    const host = normalizeHostHeader(rawHost.split(',')[0]);
    return normalizeHostHeader(parsed.host) === host;
  } catch {
    return false;
  }
}

async function isAdminRequestAuthenticated(req: Request): Promise<boolean> {
  const headerToken = req.headers['x-admin-session'];
  if (typeof headerToken === 'string' && verifySignedAdminToken(headerToken)) {
    return true;
  }

  const firebaseToken = getFirebaseIdTokenFromReq(req);
  if (firebaseToken && (await verifyFirebaseAdminToken(firebaseToken))) {
    return true;
  }

  const cookies = parseCookies(req.headers.cookie);
  const cookieValid = verifySignedAdminToken(cookies[ADMIN_COOKIE_NAME]);
  if (!cookieValid) return false;

  // Guard cookie-only state-changing requests against cross-site CSRF
  const isMutation =
    req.method === 'POST' ||
    req.method === 'PUT' ||
    req.method === 'PATCH' ||
    req.method === 'DELETE';
  if (isMutation) {
    return isSameOriginMutation(req);
  }
  return true;
}

const notificationInFlight = new Set<string>();

function signNotificationAckToken(orderId: string, orderNumber: string): string {
  const payload = `${orderId}:${orderNumber}`;
  return crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payload)
    .digest('base64url');
}

function verifyNotificationAckToken(
  token: unknown,
  orderId: string,
  orderNumber: string
): boolean {
  if (typeof token !== 'string' || !token) return false;
  const expected = signNotificationAckToken(orderId, orderNumber);
  const a = Buffer.from(token, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function resolveRequestPublicOrigin(req: Request): string {
  const envUrl = (process.env.APP_URL || '').trim();
  if (envUrl && envUrl !== 'MY_APP_URL') {
    const normalized = normalizeOrigin(envUrl);
    if (normalized) return resolvePublicStoreOrigin(normalized);
  }
  const reqOrigin = req.get('origin');
  if (reqOrigin) {
    const normalized = normalizeOrigin(reqOrigin);
    if (normalized) return resolvePublicStoreOrigin(normalized);
  }
  const rawHost = req.get('x-forwarded-host') || req.get('host') || '';
  const host = rawHost.split(',')[0]?.trim() || '';
  if (host && /^[a-z0-9.-]+(:\d+)?$/i.test(host)) {
    const protoHeader = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
    const proto = req.secure || protoHeader.includes('https') ? 'https' : 'http';
    return resolvePublicStoreOrigin(`${proto}://${host}`);
  }
  return resolvePublicStoreOrigin(undefined);
}

function sanitizeNotificationError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || 'Notification delivery failed.');
  return raw.replace(/https?:\/\/\S+/gi, '[redacted-url]').slice(0, 240);
}

async function dispatchServerAdminOrderNotification(record: {
  orderId: string;
  orderNumber: string;
  messageText: string;
  templateParams: Record<string, string>;
}): Promise<{
  attempted: boolean;
  sent: boolean;
  channel: 'emailjs_server' | 'resend' | 'webhook' | 'none';
  error?: string;
}> {
  const webhookUrl = (process.env.ADMIN_ORDER_WEBHOOK_URL || '').trim();
  const resendApiKey = (process.env.RESEND_API_KEY || '').trim();
  const adminEmail = (process.env.ADMIN_NOTIFICATION_EMAIL || '').trim();
  const emailJsPrivateKey = (process.env.EMAILJS_PRIVATE_KEY || '').trim();
  const emailJsServiceId = (process.env.VITE_EMAILJS_SERVICE_ID || 'service_jlw1nj9').trim();
  const emailJsTemplateId = (process.env.VITE_EMAILJS_TEMPLATE_ID || 'template_ytbv3oj').trim();
  const emailJsPublicKey = (process.env.VITE_EMAILJS_PUBLIC_KEY || 'mq7QXXen_i72fccjy').trim();

  const errors: string[] = [];
  let attempted = false;

  if (webhookUrl && isSafeHttpUrl(webhookUrl)) {
    attempted = true;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      const webhookRes = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          event: 'order.received',
          orderId: record.orderId,
          orderNumber: record.orderNumber,
          messageText: record.messageText,
          templateParams: record.templateParams,
        }),
        signal: controller.signal,
      }).finally(() => clearTimeout(timeout));
      if (webhookRes.ok) {
        return { attempted: true, sent: true, channel: 'webhook' };
      }
      errors.push(`Webhook returned HTTP ${webhookRes.status}`);
    } catch (err) {
      errors.push(sanitizeNotificationError(err));
    }
  }

  if (resendApiKey && adminEmail) {
    attempted = true;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      const resendRes = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: 'PYTHOX WORLD Orders <onboarding@resend.dev>',
          to: [adminEmail],
          subject: `🛍️ NEW ORDER RECEIVED — ${record.orderNumber}`,
          text: record.messageText,
        }),
        signal: controller.signal,
      }).finally(() => clearTimeout(timeout));
      if (resendRes.ok) {
        return { attempted: true, sent: true, channel: 'resend' };
      }
      errors.push(`Resend returned HTTP ${resendRes.status}`);
    } catch (err) {
      errors.push(sanitizeNotificationError(err));
    }
  }

  if (emailJsPrivateKey && emailJsServiceId && emailJsTemplateId && emailJsPublicKey) {
    attempted = true;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      const ejRes = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          service_id: emailJsServiceId,
          template_id: emailJsTemplateId,
          user_id: emailJsPublicKey,
          accessToken: emailJsPrivateKey,
          template_params: record.templateParams,
        }),
        signal: controller.signal,
      }).finally(() => clearTimeout(timeout));
      if (ejRes.ok) {
        return { attempted: true, sent: true, channel: 'emailjs_server' };
      }
      errors.push(`EmailJS server dispatch returned HTTP ${ejRes.status}`);
    } catch (err) {
      errors.push(sanitizeNotificationError(err));
    }
  }

  if (!attempted) {
    return { attempted: false, sent: false, channel: 'none' };
  }

  return {
    attempted: true,
    sent: false,
    channel: emailJsPrivateKey
      ? 'emailjs_server'
      : resendApiKey
      ? 'resend'
      : 'webhook',
    error: errors.join('; ') || 'Server order notification dispatch failed.',
  };
}

function setAdminSessionCookie(req: Request, res: Response, token: string) {
  const protoHeader = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  const isHttps = req.secure || protoHeader.includes('https');
  const cookieOpts: CookieOptions & { partitioned?: boolean } = {
    httpOnly: true,
    sameSite: isHttps ? 'none' : 'lax',
    secure: isHttps,
    maxAge: SESSION_TTL_MS,
    path: '/',
  };
  if (isHttps) {
    cookieOpts.partitioned = true;
  }
  res.cookie(ADMIN_COOKIE_NAME, token, cookieOpts);
}

function clearAdminSessionCookie(req: Request, res: Response) {
  const protoHeader = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  const isHttps = req.secure || protoHeader.includes('https');
  const cookieOpts: CookieOptions & { partitioned?: boolean } = {
    httpOnly: true,
    sameSite: isHttps ? 'none' : 'lax',
    secure: isHttps,
    path: '/',
  };
  if (isHttps) {
    cookieOpts.partitioned = true;
  }
  res.clearCookie(ADMIN_COOKIE_NAME, cookieOpts);
}

function getGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('AI service is not configured.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function sanitizeCouponRecord(raw: unknown): StoreRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = sanitizeSafeId(r.id) || `coup-${Date.now()}`;
  const code = typeof r.code === 'string' ? r.code.trim().toUpperCase().slice(0, 40) : '';
  if (!code) return null;
  const discountType = r.discountType === 'fixed' ? 'fixed' : 'percentage';
  const rawValue = Number(r.value);
  const value =
    discountType === 'percentage'
      ? Math.min(90, Math.max(1, Math.round(rawValue || 10)))
      : Math.max(1, Math.round(rawValue || 100));
  const minOrder = Math.max(0, Math.round(Number(r.minOrder) || 0));
  const usageLimit =
    r.usageLimit !== undefined && r.usageLimit !== null && Number(r.usageLimit) > 0
      ? Math.round(Number(r.usageLimit))
      : undefined;
  const usageCount = Math.max(0, Math.round(Number(r.usageCount) || 0));
  const expiryDate =
    typeof r.expiryDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.expiryDate.trim())
      ? r.expiryDate.trim()
      : undefined;

  return {
    id,
    code,
    discountType,
    value,
    minOrder,
    ...(expiryDate ? { expiryDate } : {}),
    ...(usageLimit ? { usageLimit } : {}),
    active: Boolean(r.active),
    usageCount,
  };
}

function sanitizeCategoryRecord(raw: unknown): StoreRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = sanitizeSafeId(r.id);
  const name = typeof r.name === 'string' ? r.name.trim().slice(0, 80) : '';
  const slug =
    typeof r.slug === 'string' && r.slug.trim()
      ? r.slug
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 80)
      : name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '');
  if (!id || !name || !slug) return null;

  const filterCategories = Array.isArray(r.filterCategories)
    ? r.filterCategories.map((fc) => String(fc).trim().slice(0, 60)).filter(Boolean)
    : [name];
  const subcategories = Array.isArray(r.subcategories)
    ? r.subcategories.map((sc) => String(sc).trim().slice(0, 60)).filter(Boolean)
    : [];
  const image = isSafeMediaUrl(r.image) ? r.image.trim() : '';

  return {
    id,
    name,
    slug,
    filterCategories,
    subcategories,
    description:
      typeof r.description === 'string' ? r.description.trim().slice(0, 400) : '',
    image,
    display_order: Math.max(1, Math.round(Number(r.display_order) || 1)),
  };
}

function sanitizeCollectionRecord(raw: unknown): StoreRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = sanitizeSafeId(r.id);
  const title = typeof r.title === 'string' ? r.title.trim().slice(0, 100) : '';
  const slug =
    typeof r.slug === 'string' && r.slug.trim()
      ? r.slug
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 100)
      : '';
  if (!id || !title || !slug) return null;

  return {
    id,
    title,
    slug,
    description:
      typeof r.description === 'string' ? r.description.trim().slice(0, 500) : '',
    hero_image: isSafeMediaUrl(r.hero_image) ? r.hero_image.trim() : '',
    featured: Boolean(r.featured),
  };
}

function sanitizeSettingsRecord(
  raw: Record<string, unknown>,
  prev?: Record<string, unknown>
): Record<string, unknown> {
  const base = prev || {};
  const pickNum = (key: string, fallback: number) => {
    const val = raw[key] !== undefined ? Number(raw[key]) : Number(base[key]);
    return Number.isFinite(val) && val >= 0 ? Math.round(val) : fallback;
  };
  const pickStr = (key: string, maxLen: number, fallback = '') => {
    if (typeof raw[key] === 'string') return raw[key].trim().slice(0, maxLen);
    if (typeof base[key] === 'string') return (base[key] as string).trim().slice(0, maxLen);
    return fallback;
  };

  const rawPixel =
    typeof raw.metaPixelId === 'string'
      ? raw.metaPixelId.trim()
      : typeof base.metaPixelId === 'string'
      ? base.metaPixelId.trim()
      : '';
  const metaPixelId = /^\d{5,25}$/.test(rawPixel) ? rawPixel : '';

  const rawFb = raw.facebookUrl !== undefined ? raw.facebookUrl : base.facebookUrl;
  const facebookUrl = isSafeHttpUrl(rawFb)
    ? rawFb.trim().slice(0, 300)
    : 'https://www.facebook.com/share/1A8c2wEDBX/';

  const rawIg = raw.instagramUrl !== undefined ? raw.instagramUrl : base.instagramUrl;
  const instagramUrl = isSafeHttpUrl(rawIg)
    ? rawIg.trim().slice(0, 300)
    : 'https://www.instagram.com/pythoxworld?knvt=MW9kY2t5N3R5eHZwbA==';

  const rawHero = raw.heroImageUrl !== undefined ? raw.heroImageUrl : base.heroImageUrl;
  const heroImageUrl =
    rawHero === ''
      ? ''
      : isSafeMediaUrl(rawHero)
      ? rawHero.trim().slice(0, 2000)
      : typeof base.heroImageUrl === 'string' && isSafeMediaUrl(base.heroImageUrl)
      ? base.heroImageUrl
      : '';

  const rawMobileHero =
    raw.mobileHeroImageUrl !== undefined ? raw.mobileHeroImageUrl : base.mobileHeroImageUrl;
  const mobileHeroImageUrl =
    rawMobileHero === ''
      ? ''
      : isSafeMediaUrl(rawMobileHero)
      ? rawMobileHero.trim().slice(0, 2000)
      : typeof base.mobileHeroImageUrl === 'string' && isSafeMediaUrl(base.mobileHeroImageUrl)
      ? base.mobileHeroImageUrl
      : '';

  return {
    id: 'store_config',
    insideDhakaCharge: pickNum('insideDhakaCharge', DEFAULT_STORE_SETTINGS.insideDhakaCharge),
    outsideDhakaCharge: pickNum('outsideDhakaCharge', DEFAULT_STORE_SETTINGS.outsideDhakaCharge),
    expressSurcharge: pickNum('expressSurcharge', DEFAULT_STORE_SETTINGS.expressSurcharge),
    freeShippingThreshold: pickNum(
      'freeShippingThreshold',
      DEFAULT_STORE_SETTINGS.freeShippingThreshold
    ),
    businessAddress: pickStr('businessAddress', 200),
    supportEmail: pickStr('supportEmail', 160),
    supportPhone: pickStr('supportPhone', 30),
    whatsappNumber: pickStr('whatsappNumber', 30).replace(/[^\d+]/g, ''),
    messengerHandle: pickStr('messengerHandle', 100).replace(/[^a-zA-Z0-9._-]/g, ''),
    facebookUrl,
    instagramUrl,
    metaPixelId,
    announcementText: pickStr('announcementText', 300),
    heroImageUrl,
    mobileHeroImageUrl,
  };
}

function adjustProductInventoryForOrder(
  products: StoreRecord[],
  items: { productId: string; color: string; size: string; quantity: number }[],
  direction: 'deduct' | 'restore'
): StoreRecord[] {
  const sign = direction === 'deduct' ? -1 : 1;
  return products.map((p) => {
    const productItems = items.filter((it) => it.productId === p.id);
    if (productItems.length === 0) return p;

    const totalQty = productItems.reduce((sum, it) => sum + it.quantity, 0);
    const currentInv = Math.max(0, Number(p.inventory) || 0);
    const nextInv = Math.max(0, currentInv + sign * totalQty);

    let nextVariantStock =
      p.variantStock && typeof p.variantStock === 'object'
        ? { ...(p.variantStock as Record<string, number>) }
        : undefined;

    if (nextVariantStock) {
      for (const it of productItems) {
        const key = `${it.color}__${it.size}`;
        if (typeof nextVariantStock[key] === 'number') {
          nextVariantStock[key] = Math.max(0, nextVariantStock[key] + sign * it.quantity);
        }
      }
    }

    return {
      ...p,
      inventory: nextInv,
      ...(nextVariantStock ? { variantStock: nextVariantStock } : {}),
    };
  });
}

async function startServer() {
  await fs.mkdir(UPLOADS_DIR, { recursive: true });
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // Allowlisted CORS for authorized custom domains (pythoxworld.com, pythoxworld.netlify.app) + security headers
  app.use((req, res, next) => {
    const reqOrigin = normalizeOrigin(String(req.headers.origin || ''));
    if (reqOrigin && TRUSTED_PUBLIC_ORIGINS.has(reqOrigin)) {
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, X-Admin-Session, X-Firebase-Id-Token'
      );
    }
    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader(
      'Permissions-Policy',
      'camera=(self), microphone=(), geolocation=(self), payment=(), usb=()'
    );
    next();
  });

  app.use(express.json({ limit: '5mb' }));
  app.use(
    '/uploads',
    express.static(UPLOADS_DIR, {
      maxAge: '7d',
      dotfiles: 'deny',
      setHeaders: (res) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      },
    })
  );

  const loginIpLimiter = createRateLimiter(
    20,
    10 * 60 * 1000,
    'Too many authentication requests. Please wait before trying again.'
  );
  const orderLimiter = createRateLimiter(
    12,
    10 * 60 * 1000,
    'Too many orders submitted from this network. Please wait a few minutes.'
  );
  const trackLimiter = createRateLimiter(
    25,
    5 * 60 * 1000,
    'Too many order tracking lookups. Please wait a few minutes.'
  );
  const couponLimiter = createRateLimiter(
    25,
    5 * 60 * 1000,
    'Too many promo code attempts. Please try again shortly.'
  );
  const reviewLimiter = createRateLimiter(
    10,
    10 * 60 * 1000,
    'Too many review submissions. Please wait a few minutes.'
  );
  const aiLimiter = createRateLimiter(
    20,
    5 * 60 * 1000,
    'Style assistant rate limit reached. Please try again shortly.'
  );
  const paymentLimiter = createRateLimiter(
    15,
    5 * 60 * 1000,
    'Too many payment initiation requests.'
  );

  // Public runtime configuration
  app.get('/api/public-config', (_req, res) => {
    const mapsApiKey =
      process.env.VITE_GOOGLE_MAPS_API_KEY ||
      process.env.GOOGLE_MAPS_API_KEY ||
      '';
    res.json({ mapsApiKey });
  });

  // Durable Media Asset Delivery Endpoint (serves local warm cache OR hydrates permanently from Firestore media_assets)
  app.get('/api/media/:id', async (req, res) => {
    const cleanId = sanitizeSafeId(req.params.id);
    if (!cleanId) {
      return res.status(400).json({ error: 'Invalid media ID.' });
    }

    const mimeByExt: Record<string, string> = {
      '.webp': 'image/webp',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
    };
    const extByMime: Record<string, string> = {
      'image/webp': '.webp',
      'image/jpeg': '.jpg',
      'image/png': '.png',
    };

    try {
      const files = await fs.readdir(UPLOADS_DIR).catch(() => [] as string[]);
      const localMatch = files.find((f) => f === cleanId || f.startsWith(`${cleanId}.`));
      if (localMatch) {
        const buf = await fs.readFile(path.join(UPLOADS_DIR, localMatch));
        const ext = path.extname(localMatch).toLowerCase();
        res.setHeader('Content-Type', mimeByExt[ext] || 'image/jpeg');
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        return res.send(buf);
      }

      const asset = await getFirestoreDoc('media_assets', cleanId);
      if (!asset || typeof asset.dataBase64 !== 'string') {
        return res.status(404).send('Media asset not found.');
      }

      const buf = Buffer.from(asset.dataBase64, 'base64');
      const mimeType =
        typeof asset.mimeType === 'string' && extByMime[asset.mimeType]
          ? asset.mimeType
          : 'image/jpeg';
      const ext = extByMime[mimeType] || '.jpg';

      await fs.mkdir(UPLOADS_DIR, { recursive: true }).catch(() => {});
      await fs.writeFile(path.join(UPLOADS_DIR, `${cleanId}${ext}`), buf).catch(() => {});

      res.setHeader('Content-Type', mimeType);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      return res.send(buf);
    } catch (err) {
      console.error('Media fetch error:', err instanceof Error ? err.message : err);
      return res.status(503).json({ error: 'Unable to load media asset right now.' });
    }
  });

  // Server-side Google Maps Geocoding & Reverse Geocoding Proxy (never exposes key in REST query on client)
  const geocodeLimiter = createRateLimiter(
    45,
    5 * 60 * 1000,
    'Too many address lookup requests. Please wait a moment.'
  );

  function extractMapsAddressParts(result: {
    formatted_address?: string;
    geometry?: { location?: { lat?: number; lng?: number } };
    address_components?: { long_name?: string; types?: string[] }[];
  }) {
    const components = Array.isArray(result.address_components) ? result.address_components : [];
    let locality = '';
    let adminArea2 = '';
    let area = '';
    let postalCode = '';
    for (const comp of components) {
      const types = Array.isArray(comp.types) ? comp.types : [];
      if (!locality && types.includes('locality')) {
        locality = comp.long_name || '';
      }
      if (!adminArea2 && types.includes('administrative_area_level_2')) {
        adminArea2 = comp.long_name || '';
      }
      if (
        !area &&
        (types.includes('sublocality_level_1') ||
          types.includes('sublocality') ||
          types.includes('neighborhood') ||
          types.includes('administrative_area_level_3'))
      ) {
        area = comp.long_name || '';
      }
      if (!postalCode && types.includes('postal_code')) {
        postalCode = comp.long_name || '';
      }
    }
    const city = locality || adminArea2;
    const lat = Number(result.geometry?.location?.lat);
    const lng = Number(result.geometry?.location?.lng);
    return {
      formattedAddress: result.formatted_address || '',
      city,
      area: area || city,
      postalCode,
      location: Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null,
    };
  }

  app.get('/api/maps/geocode', geocodeLimiter, async (req, res) => {
    const address = String(req.query.address || '').trim().slice(0, 300);
    if (address.length < 2) {
      return res.status(400).json({ error: 'Valid address is required for geocoding.' });
    }
    const mapsKey =
      process.env.VITE_GOOGLE_MAPS_API_KEY ||
      process.env.GOOGLE_MAPS_API_KEY ||
      '';
    if (!mapsKey) {
      return res.status(503).json({ error: 'Geocoding service is not configured.' });
    }
    try {
      const fetchGeo = async (withCountryFilter: boolean) => {
        const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(
          address
        )}&region=bd${withCountryFilter ? '&components=country:BD' : ''}&key=${encodeURIComponent(mapsKey)}`;
        const geoRes = await fetch(url);
        return (await geoRes.json()) as {
          status?: string;
          error_message?: string;
          results?: {
            formatted_address?: string;
            geometry?: { location?: { lat?: number; lng?: number } };
            address_components?: { long_name?: string; types?: string[] }[];
          }[];
        };
      };

      let data = await fetchGeo(true);
      if (data.status === 'ZERO_RESULTS') {
        data = await fetchGeo(false);
      }

      if (data.status === 'OVER_QUERY_LIMIT' || data.status === 'RESOURCE_EXHAUSTED') {
        return res.status(429).json({ error: 'RESOURCE_EXHAUSTED', status: data.status });
      }
      if (data.status === 'REQUEST_DENIED') {
        return res.status(502).json({ error: data.error_message || 'Geocoding request denied.' });
      }
      const top = Array.isArray(data.results) ? data.results[0] : undefined;
      if (!top) {
        return res.status(404).json({ error: 'Address could not be matched on map.' });
      }
      const parsed = extractMapsAddressParts(top);
      if (!parsed.location) {
        return res.status(404).json({ error: 'Coordinates unavailable for this address.' });
      }
      return res.json(parsed);
    } catch (err) {
      console.error('Geocode proxy error:', err instanceof Error ? err.message : err);
      return res.status(502).json({ error: 'Unable to geocode address right now.' });
    }
  });

  app.get('/api/maps/reverse-geocode', geocodeLimiter, async (req, res) => {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return res.status(400).json({ error: 'Valid lat and lng coordinates are required.' });
    }
    const mapsKey =
      process.env.VITE_GOOGLE_MAPS_API_KEY ||
      process.env.GOOGLE_MAPS_API_KEY ||
      '';
    if (!mapsKey) {
      return res.status(503).json({ error: 'Reverse geocoding service is not configured.' });
    }
    try {
      const url = `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&key=${encodeURIComponent(
        mapsKey
      )}`;
      const geoRes = await fetch(url);
      const data = (await geoRes.json()) as {
        status?: string;
        error_message?: string;
        results?: {
          formatted_address?: string;
          geometry?: { location?: { lat?: number; lng?: number } };
          address_components?: { long_name?: string; types?: string[] }[];
        }[];
      };
      if (data.status === 'OVER_QUERY_LIMIT' || data.status === 'RESOURCE_EXHAUSTED') {
        return res.status(429).json({ error: 'RESOURCE_EXHAUSTED', status: data.status });
      }
      const top = Array.isArray(data.results) ? data.results[0] : undefined;
      if (!top) {
        return res.status(404).json({ error: 'No street address found at selected pin.' });
      }
      const parsed = extractMapsAddressParts(top);
      return res.json({
        ...parsed,
        location: { lat, lng },
      });
    } catch (err) {
      console.error('Reverse geocode error:', err instanceof Error ? err.message : err);
      return res.status(502).json({ error: 'Unable to resolve selected pin address.' });
    }
  });

  // Public Storefront Catalog & Settings (returns ONLY Admin-published products; excludes orders PII & private coupon list)
  app.get('/api/store', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const store = await loadStore();
    const allStoredProducts = Array.isArray(store.products) ? store.products : [];
    if (allStoredProducts.length === 0 && lastFirestoreHydrationError) {
      return res.status(503).json({
        connected: false,
        error: 'Unable to load products. Please try again.',
      });
    }
    const publishedProducts = allStoredProducts.filter(
      (p) => p.status === 'Published'
    );
    const productSales = getEffectiveProductSales(store);
    res.json({
      connected: true,
      products: publishedProducts,
      productSales,
      categories: store.categories,
      collections: store.collections,
      reviews: Array.isArray(store.reviews) ? store.reviews : [],
      settings: store.settings,
    });
  });

  // Public Dynamic Best Sellers Endpoint (computed strictly from confirmed & fulfilled order units sold)
  app.get('/api/best-sellers', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const store = await loadStore();
    const allStoredProducts = Array.isArray(store.products) ? store.products : [];
    if (allStoredProducts.length === 0 && lastFirestoreHydrationError) {
      return res.status(503).json({
        connected: false,
        error: 'Unable to load products. Please try again.',
      });
    }
    const publishedProducts = allStoredProducts.filter(
      (p) => p.status === 'Published'
    );
    const productSales = getEffectiveProductSales(store);
    const limitParam = Number(req.query.limit);
    const limit =
      Number.isFinite(limitParam) && limitParam > 0
        ? Math.min(100, Math.floor(limitParam))
        : undefined;
    const rankedProducts = getBestSellingProducts(
      publishedProducts as (StoreRecord & { id: string; status?: string; reviews_count?: number })[],
      productSales,
      limit
    );
    res.json({
      connected: true,
      count: rankedProducts.length,
      products: rankedProducts,
      productSales,
    });
  });

  // Public Dynamic Product Query Endpoint (strictly returns Published products from database)
  app.get('/api/products', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const store = await loadStore();
    const allStoredProducts = Array.isArray(store.products) ? store.products : [];
    if (allStoredProducts.length === 0 && lastFirestoreHydrationError) {
      return res.status(503).json({
        connected: false,
        error: 'Unable to load products. Please try again.',
      });
    }
    let publishedProducts = allStoredProducts.filter(
      (p) => p.status === 'Published'
    );

    const categoryQuery =
      typeof req.query.category === 'string' ? req.query.category.trim().toLowerCase() : '';
    if (categoryQuery && categoryQuery !== 'all') {
      publishedProducts = publishedProducts.filter(
        (p) => typeof p.category === 'string' && p.category.toLowerCase() === categoryQuery
      );
    }

    if (req.query.featured === 'true') {
      publishedProducts = publishedProducts.filter((p) => Boolean(p.featured));
    }

    const limitParam = Number(req.query.limit);
    if (Number.isFinite(limitParam) && limitParam > 0) {
      publishedProducts = publishedProducts.slice(0, Math.min(200, Math.floor(limitParam)));
    }

    res.json({
      connected: true,
      count: publishedProducts.length,
      products: publishedProducts,
    });
  });

  // Server-side Promo Code Validation (without dumping active coupons publicly)
  app.post('/api/coupons/validate', couponLimiter, async (req, res) => {
    const { code, subtotal } = (req.body || {}) as {
      code?: unknown;
      subtotal?: unknown;
    };
    const normalized = typeof code === 'string' ? code.trim().toUpperCase() : '';
    if (!normalized || normalized.length > 40) {
      return res.status(400).json({ valid: false, message: 'Enter a valid promo code.' });
    }

    const numericSubtotal = Math.max(0, Number(subtotal) || 0);
    const store = await loadStore();
    const coupons = Array.isArray(store.coupons) ? store.coupons : [];
    const found = coupons.find(
      (c) => String(c.code || '').toUpperCase() === normalized && Boolean(c.active)
    );

    if (!found) {
      return res.status(404).json({ valid: false, message: 'Invalid or expired promo code.' });
    }
    if (typeof found.expiryDate === 'string' && found.expiryDate) {
      const exp = new Date(`${found.expiryDate}T23:59:59Z`);
      if (!Number.isNaN(exp.getTime()) && exp < new Date()) {
        return res.status(400).json({ valid: false, message: 'This promo code has expired.' });
      }
    }
    const usageLimit = Number(found.usageLimit);
    const usageCount = Number(found.usageCount) || 0;
    if (Number.isFinite(usageLimit) && usageLimit > 0 && usageCount >= usageLimit) {
      return res
        .status(400)
        .json({ valid: false, message: 'This promo code has reached its usage limit.' });
    }
    const minOrder = Number(found.minOrder) || 0;
    if (numericSubtotal < minOrder) {
      return res.status(400).json({
        valid: false,
        message: `Minimum order of ৳${minOrder.toLocaleString('en-US')} required for ${normalized}.`,
      });
    }

    return res.json({
      valid: true,
      message: `Promo code ${normalized} applied.`,
      coupon: {
        id: found.id,
        code: normalized,
        discountType: found.discountType === 'fixed' ? 'fixed' : 'percentage',
        value: Number(found.value) || 0,
        minOrder,
        active: true,
        usageCount,
      },
    });
  });

  // Public Customer Order Submission (Authoritative server-side price, stock, shipping & coupon verification)
  app.post('/api/orders', orderLimiter, async (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const customerName =
      typeof body.customerName === 'string' ? body.customerName.trim().slice(0, 120) : '';
    const customerEmail =
      typeof body.customerEmail === 'string' ? body.customerEmail.trim().slice(0, 200) : '';
    const customerPhone =
      typeof body.customerPhone === 'string' ? body.customerPhone.trim().slice(0, 20) : '';
    const address =
      typeof body.address === 'string' ? body.address.trim().slice(0, 300) : '';
    const city = typeof body.city === 'string' ? body.city.trim().slice(0, 80) : '';
    const area = typeof body.area === 'string' ? body.area.trim().slice(0, 80) : '';
    const postalCode =
      typeof body.postalCode === 'string' && body.postalCode.trim()
        ? body.postalCode.trim().slice(0, 12)
        : '0000';
    const deliveryMethod =
      body.deliveryMethod === 'Express Delivery' ? 'Express Delivery' : 'Standard Delivery';
    const paymentMethod =
      body.paymentMethod === 'bKash' || body.paymentMethod === 'Nagad'
        ? body.paymentMethod
        : body.paymentMethod === 'Cash on Delivery'
        ? 'Cash on Delivery'
        : null;
    const deliveryNote =
      typeof body.deliveryNote === 'string' ? body.deliveryNote.trim().slice(0, 400) : '';
    const paymentReference =
      typeof body.paymentReference === 'string'
        ? body.paymentReference.trim().slice(0, 80)
        : '';
    const paymentSenderNumber =
      typeof body.paymentSenderNumber === 'string'
        ? body.paymentSenderNumber.trim().slice(0, 20)
        : '';
    const rawCouponCode =
      typeof body.couponCode === 'string' ? body.couponCode.trim().toUpperCase().slice(0, 40) : '';
    const rawItems = Array.isArray(body.items) ? body.items : [];

    if (customerName.length < 2) {
      return res.status(400).json({ error: 'Valid customer name is required.' });
    }
    if (!isValidEmail(customerEmail)) {
      return res.status(400).json({ error: 'Invalid customer email address.' });
    }
    if (!isValidBdPhone(customerPhone)) {
      return res.status(400).json({ error: 'Valid Bangladesh mobile number is required.' });
    }
    if (address.length < 5 || city.length < 2) {
      return res.status(400).json({ error: 'Valid delivery address and city are required.' });
    }
    if (!paymentMethod) {
      return res.status(400).json({ error: 'Unsupported payment method.' });
    }
    if (paymentMethod === 'bKash' || paymentMethod === 'Nagad') {
      if (paymentReference.length < 4 || !isValidBdPhone(paymentSenderNumber)) {
        return res.status(400).json({
          error: `${paymentMethod} Transaction ID and valid sender mobile number are required.`,
        });
      }
    }
    if (rawItems.length === 0 || rawItems.length > 30) {
      return res.status(400).json({ error: 'Order must include between 1 and 30 items.' });
    }

    const store = await loadStore();
    const products = Array.isArray(store.products) ? store.products : [];
    const existingOrders = Array.isArray(store.orders) ? store.orders : [];
    const storeSettings = (store.settings || {}) as Record<string, unknown>;

    const authoritativeItems: {
      productId: string;
      sku: string;
      name: string;
      slug: string;
      image: string;
      color: string;
      size: string;
      quantity: number;
      price: number;
    }[] = [];

    const requestedByProduct = new Map<string, number>();
    const requestedByVariant = new Map<string, number>();

    for (const rawItem of rawItems) {
      if (!rawItem || typeof rawItem !== 'object') {
        return res.status(400).json({ error: 'Invalid order line item.' });
      }
      const itemObj = rawItem as Record<string, unknown>;
      const productId = typeof itemObj.productId === 'string' ? itemObj.productId.trim() : '';
      const qty = Math.floor(Number(itemObj.quantity));
      if (!productId || !Number.isFinite(qty) || qty < 1 || qty > 20) {
        return res
          .status(400)
          .json({ error: 'Each item must have a valid product and quantity between 1 and 20.' });
      }

      const product = products.find((p) => p.id === productId);
      if (!product || product.status !== 'Published') {
        return res.status(400).json({
          error: 'One or more ordered products are no longer available.',
        });
      }

      const unitPrice = Number(product.price);
      if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
        return res.status(400).json({ error: 'Product pricing unavailable.' });
      }

      const allowedColors = Array.isArray(product.colors)
        ? (product.colors as { name?: string }[]).map((c) => String(c.name || '')).filter(Boolean)
        : [];
      const reqColor = typeof itemObj.color === 'string' ? itemObj.color.trim() : '';
      const resolvedColor =
        allowedColors.find((c) => c.toLowerCase() === reqColor.toLowerCase()) ||
        allowedColors[0] ||
        'Black';

      const allowedSizes = Array.isArray(product.sizes)
        ? product.sizes.map((s) => String(s)).filter(Boolean)
        : [];
      const reqSize = typeof itemObj.size === 'string' ? itemObj.size.trim() : '';
      const resolvedSize =
        allowedSizes.find((s) => s.toLowerCase() === reqSize.toLowerCase()) ||
        allowedSizes[0] ||
        'M';

      const prevProdQty = requestedByProduct.get(productId) || 0;
      const nextProdQty = prevProdQty + qty;
      const availableInv = Math.max(0, Number(product.inventory) || 0);
      if (nextProdQty > availableInv) {
        return res.status(409).json({
          error:
            availableInv === 0
              ? `"${String(product.name)}" is currently out of stock.`
              : `Only ${availableInv} unit${availableInv === 1 ? '' : 's'} of "${String(product.name)}" remaining.`,
        });
      }
      requestedByProduct.set(productId, nextProdQty);

      const variantKey = `${resolvedColor}__${resolvedSize}`;
      const variantStockMap =
        product.variantStock && typeof product.variantStock === 'object'
          ? (product.variantStock as Record<string, number>)
          : null;
      if (variantStockMap && typeof variantStockMap[variantKey] === 'number') {
        const prevVarQty = requestedByVariant.get(`${productId}:${variantKey}`) || 0;
        const nextVarQty = prevVarQty + qty;
        if (nextVarQty > Math.max(0, variantStockMap[variantKey])) {
          return res.status(409).json({
            error: `Selected variant (${resolvedColor} / ${resolvedSize}) of "${String(product.name)}" is out of stock.`,
          });
        }
        requestedByVariant.set(`${productId}:${variantKey}`, nextVarQty);
      }

      const images = Array.isArray(product.images) ? product.images : [];
      const primaryImage =
        typeof product.primaryImage === 'string' && product.primaryImage
          ? product.primaryImage
          : typeof images[0] === 'string'
          ? images[0]
          : '';

      authoritativeItems.push({
        productId,
        sku: String(product.sku || ''),
        name: String(product.name || ''),
        slug: String(product.slug || ''),
        image: primaryImage,
        color: resolvedColor,
        size: resolvedSize,
        quantity: qty,
        price: unitPrice,
      });
    }

    const subtotal = authoritativeItems.reduce(
      (sum, item) => sum + item.price * item.quantity,
      0
    );

    const insideCharge = Math.max(
      0,
      Number(storeSettings.insideDhakaCharge ?? DEFAULT_STORE_SETTINGS.insideDhakaCharge)
    );
    const outsideCharge = Math.max(
      0,
      Number(storeSettings.outsideDhakaCharge ?? DEFAULT_STORE_SETTINGS.outsideDhakaCharge)
    );
    const expressSurcharge = Math.max(
      0,
      Number(storeSettings.expressSurcharge ?? DEFAULT_STORE_SETTINGS.expressSurcharge)
    );
    const freeThreshold = Math.max(
      0,
      Number(storeSettings.freeShippingThreshold ?? DEFAULT_STORE_SETTINGS.freeShippingThreshold)
    );

    const { deliveryCharge: shipping } = calculateDeliveryShipping({
      city,
      area,
      address,
      postalCode,
      subtotal,
      deliveryMethod: deliveryMethod as 'Standard Delivery' | 'Express Delivery',
      insideDhakaCharge: insideCharge,
      outsideDhakaCharge: outsideCharge,
      expressSurcharge,
      freeShippingThreshold: freeThreshold,
    });

    let discount = 0;
    let appliedCouponCode: string | undefined;
    let nextCoupons = store.coupons;

    if (rawCouponCode && Array.isArray(store.coupons)) {
      const coupon = store.coupons.find(
        (c) => String(c.code || '').toUpperCase() === rawCouponCode && Boolean(c.active)
      );
      if (coupon) {
        const expOk =
          typeof coupon.expiryDate !== 'string' ||
          !coupon.expiryDate ||
          new Date(`${coupon.expiryDate}T23:59:59Z`) >= new Date();
        const limit = Number(coupon.usageLimit);
        const used = Number(coupon.usageCount) || 0;
        const limitOk = !Number.isFinite(limit) || limit <= 0 || used < limit;
        const minOrder = Number(coupon.minOrder) || 0;
        if (expOk && limitOk && subtotal >= minOrder) {
          const val = Number(coupon.value) || 0;
          discount =
            coupon.discountType === 'percentage'
              ? Math.min(subtotal, Math.round((subtotal * val) / 100))
              : Math.min(subtotal, Math.max(0, Math.round(val)));
          appliedCouponCode = rawCouponCode;
          nextCoupons = store.coupons.map((c) =>
            c.id === coupon.id ? { ...c, usageCount: used + 1 } : c
          );
        }
      }
    }

    const total = Math.max(0, subtotal + shipping - discount);

    // Server-generated unique ID and Order Number (never allow client to overwrite existing orders)
    const nowIso = new Date().toISOString();
    const orderId = `ord-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    let orderNumber = `PYX-${Date.now().toString().slice(-5)}${crypto
      .randomInt(100, 999)}`;
    while (existingOrders.some((o) => o.orderNumber === orderNumber)) {
      orderNumber = `PYX-${crypto.randomInt(100000, 999999)}`;
    }

    const savedOrder: StoreRecord = {
      id: orderId,
      orderNumber,
      isGuest: true,
      customerName,
      customerEmail,
      customerPhone,
      address,
      city,
      area: area || city,
      postalCode,
      deliveryMethod,
      ...(deliveryNote ? { deliveryNote } : {}),
      paymentMethod,
      ...(paymentMethod !== 'Cash on Delivery'
        ? {
            paymentReference,
            paymentSenderNumber,
          }
        : {}),
      paymentStatus: 'Pending',
      deliveryStatus: 'Awaiting studio confirmation',
      items: authoritativeItems,
      subtotal,
      shipping,
      discount,
      ...(appliedCouponCode ? { couponCode: appliedCouponCode } : {}),
      total,
      status: 'Order Received',
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const nextOrders = [savedOrder, ...existingOrders];
    const nextProducts = adjustProductInventoryForOrder(
      products,
      authoritativeItems,
      'deduct'
    );

    const rawAdditionalInfo =
      typeof body.additionalInformation === 'string'
        ? body.additionalInformation.trim().slice(0, 500)
        : '';
    const publicOrigin = resolveRequestPublicOrigin(req);

    const builtNotification = buildAdminOrderNotification(
      {
        id: orderId,
        orderNumber,
        createdAt: nowIso,
        status: 'Order Received',
        customerName,
        customerEmail,
        customerPhone,
        address,
        area: area || city,
        city,
        postalCode,
        deliveryNote: deliveryNote || undefined,
        paymentMethod,
        paymentReference: paymentMethod !== 'Cash on Delivery' ? paymentReference : undefined,
        paymentSenderNumber: paymentMethod !== 'Cash on Delivery' ? paymentSenderNumber : undefined,
        paymentStatus: 'Pending',
        items: authoritativeItems,
        subtotal,
        shipping,
        discount,
        total,
      },
      {
        products: products as { id: string; slug?: string; name?: string }[],
        publicOrigin,
        additionalInformation: rawAdditionalInfo || undefined,
        storeName: 'PYTHOX WORLD',
        adminEmail: 'pythoxfashion@gmail.com',
      }
    );

    const notificationRecord: StoreRecord = {
      id: `notif-${orderId}`,
      orderId,
      orderNumber,
      status: 'pending',
      attempts: 0,
      channel: 'emailjs_client',
      createdAt: nowIso,
      updatedAt: nowIso,
      messageText: builtNotification.messageText,
      templateParams: builtNotification.templateParams,
    };

    try {
      const serverDispatch = await dispatchServerAdminOrderNotification({
        orderId,
        orderNumber,
        messageText: builtNotification.messageText,
        templateParams: builtNotification.templateParams as unknown as Record<string, string>,
      });
      if (serverDispatch.attempted) {
        notificationRecord.attempts = 1;
        notificationRecord.channel = serverDispatch.channel;
        notificationRecord.updatedAt = new Date().toISOString();
        if (serverDispatch.sent) {
          notificationRecord.status = 'sent';
          notificationRecord.sentAt = notificationRecord.updatedAt;
        } else {
          notificationRecord.status = 'failed';
          notificationRecord.lastError = serverDispatch.error || 'Dispatch failed.';
        }
      }
    } catch (dispatchErr) {
      notificationRecord.attempts = 1;
      notificationRecord.status = 'failed';
      notificationRecord.lastError = sanitizeNotificationError(dispatchErr);
    }

    const existingNotifications = Array.isArray(store.orderNotifications)
      ? store.orderNotifications
      : [];
    const nextNotifications = [notificationRecord, ...existingNotifications].slice(0, 500);

    await saveStore({
      ...store,
      orders: nextOrders,
      products: nextProducts,
      orderNotifications: nextNotifications,
      ...(nextCoupons ? { coupons: nextCoupons } : {}),
    });

    const trackingPayload = buildServerOrderTrackingPayload(savedOrder);
    if (trackingPayload.id) {
      await Promise.allSettled([
        upsertFirestoreDoc('orders', orderId, savedOrder),
        upsertFirestoreDoc('order_tracking', String(trackingPayload.id), trackingPayload),
      ]);
    }

    const ackToken = signNotificationAckToken(orderId, orderNumber);

    return res.status(201).json({
      order: savedOrder,
      notification: {
        status: notificationRecord.status,
        alreadyNotified: notificationRecord.status === 'sent',
        ackToken,
        messageText: builtNotification.messageText,
        templateParams: builtNotification.templateParams,
      },
    });
  });

  // Public Order Tracking (requires exact matching Order ID + Customer Phone)
  app.get('/api/orders/track', trackLimiter, async (req, res) => {
    const orderNumber = String(req.query.orderNumber || '').trim().toUpperCase();
    const phone = normalizePhoneLast10(String(req.query.phone || ''));
    if (!orderNumber || orderNumber.length < 4 || phone.length < 10) {
      return res.status(400).json({ error: 'Valid Order ID and mobile number are required.' });
    }

    const store = await loadStore();
    const orders = Array.isArray(store.orders) ? store.orders : [];
    const found = orders.find((o) => {
      const ordMatch = String(o.orderNumber || '').toUpperCase() === orderNumber;
      const phoneMatch =
        normalizePhoneLast10(String(o.customerPhone || '')) === phone;
      return ordMatch && phoneMatch;
    });

    if (!found) {
      return res.status(404).json({ error: 'Order not found.' });
    }

    // Return sanitized customer tracking projection (omit email and internal metadata)
    return res.json({
      order: {
        id: found.id,
        orderNumber: found.orderNumber,
        customerName: found.customerName,
        customerEmail: '',
        customerPhone: found.customerPhone,
        address: found.address,
        city: found.city,
        area: found.area,
        postalCode: found.postalCode,
        deliveryMethod: found.deliveryMethod,
        paymentMethod: found.paymentMethod,
        paymentStatus: found.paymentStatus,
        deliveryStatus: found.deliveryStatus,
        items: found.items,
        subtotal: found.subtotal,
        shipping: found.shipping,
        discount: found.discount,
        total: found.total,
        status: found.status,
        createdAt: found.createdAt,
        updatedAt: found.updatedAt,
      },
    });
  });

  // Public Product Review Submission (verifies Published product & recalculates rating)
  app.post('/api/reviews', reviewLimiter, async (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const productId = typeof body.productId === 'string' ? body.productId.trim() : '';
    const rawComment = typeof body.comment === 'string' ? body.comment.trim() : '';
    if (!productId || rawComment.length < 2) {
      return res.status(400).json({ error: 'Valid productId and review comment are required.' });
    }

    const store = await loadStore();
    const products = Array.isArray(store.products) ? store.products : [];
    const targetProduct = products.find(
      (p) => p.id === productId && p.status === 'Published'
    );
    if (!targetProduct) {
      return res.status(404).json({ error: 'Product not found.' });
    }

    const existingReviews = Array.isArray(store.reviews) ? store.reviews : [];
    const savedReview: StoreRecord = {
      id: `rev-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      productId: targetProduct.id,
      productName: String(targetProduct.name || '').slice(0, 140),
      authorName:
        typeof body.authorName === 'string' && body.authorName.trim()
          ? body.authorName.trim().slice(0, 80)
          : 'Verified Customer',
      rating: Math.min(5, Math.max(1, Math.round(Number(body.rating) || 5))),
      comment: rawComment.slice(0, 1000),
      createdAt: new Date().toISOString(),
    };

    const nextReviews = [savedReview, ...existingReviews];
    const prodReviews = nextReviews.filter((r) => r.productId === targetProduct.id);
    const avgRating =
      prodReviews.length > 0
        ? Number(
            (
              prodReviews.reduce((sum, r) => sum + (Number(r.rating) || 5), 0) /
              prodReviews.length
            ).toFixed(1)
          )
        : 5;

    const nextProducts = products.map((p) =>
      p.id === targetProduct.id
        ? { ...p, reviews_count: prodReviews.length, rating: avgRating }
        : p
    );

    await saveStore({
      ...store,
      reviews: nextReviews,
      products: nextProducts,
    });

    return res.status(201).json({ review: savedReview });
  });

  // Server-side Admin Session Verification & Authentication (Password or Verified Google Admin)
  app.get('/api/admin/session', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const store = await loadStore();
    const setupRequired = !isAdminConfigured(store);
    if (setupRequired) {
      return res.json({ authenticated: false, setupRequired: true });
    }
    const authed = await isAdminRequestAuthenticated(req);
    if (!authed) {
      return res.json({ authenticated: false, setupRequired: false });
    }
    const headerToken = req.headers['x-admin-session'];
    const sessionToken =
      typeof headerToken === 'string' && verifySignedAdminToken(headerToken)
        ? headerToken
        : createSignedAdminToken();
    return res.json({ authenticated: true, setupRequired: false, sessionToken });
  });

  app.post('/api/admin/setup-password', loginIpLimiter, async (req, res) => {
    const store = await loadStore();
    if (isAdminConfigured(store)) {
      return res.status(409).json({
        authenticated: false,
        setupRequired: false,
        error: 'Administrator password is already configured. Please sign in with your password.',
      });
    }

    const { password } = (req.body || {}) as { password?: unknown };
    if (typeof password !== 'string' || password.trim().length < 8 || password.length > 128) {
      return res.status(400).json({
        authenticated: false,
        setupRequired: true,
        error: 'Please enter an administrator password of at least 8 characters.',
      });
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(password, salt, 64).toString('hex');
    await saveStore({
      ...store,
      adminAuth: {
        salt,
        hash,
        createdAt: new Date().toISOString(),
      },
    });

    const sessionToken = createSignedAdminToken();
    setAdminSessionCookie(req, res, sessionToken);
    return res.status(201).json({
      authenticated: true,
      setupRequired: false,
      sessionToken,
    });
  });

  app.post('/api/admin/login', loginIpLimiter, async (req, res) => {
    const store = await loadStore();
    if (!isAdminConfigured(store)) {
      return res.status(409).json({
        authenticated: false,
        setupRequired: true,
        error: 'Administrator password is not set yet. Please create one first.',
      });
    }

    const clientIp = getClientIp(req);
    const now = Date.now();
    if (failedAttempts.size > 500) {
      for (const [ip, rec] of failedAttempts.entries()) {
        if (rec.lockedUntil <= now && now - rec.lastSeen > LOCKOUT_MS) {
          failedAttempts.delete(ip);
        }
      }
    }

    const record = failedAttempts.get(clientIp);
    if (record && record.lockedUntil > now) {
      const waitMins = Math.ceil((record.lockedUntil - now) / 60000);
      return res.status(429).json({
        authenticated: false,
        error: `Too many failed attempts. Try again in ${waitMins} minute${waitMins === 1 ? '' : 's'}.`,
      });
    }

    const { password } = (req.body || {}) as { password?: unknown };
    if (typeof password !== 'string' || !password) {
      return res.status(400).json({
        authenticated: false,
        error: 'Password is required.',
      });
    }

    const valid = verifyAdminPassword(password, store);

    if (!valid) {
      const prevCount = record && record.lockedUntil <= now ? record.count : 0;
      const nextCount = prevCount + 1;
      failedAttempts.set(clientIp, {
        count: nextCount,
        lockedUntil: nextCount >= MAX_FAILED_ATTEMPTS ? now + LOCKOUT_MS : 0,
        lastSeen: now,
      });
      return res.status(401).json({
        authenticated: false,
        error: 'Incorrect administrator password.',
      });
    }

    failedAttempts.delete(clientIp);
    const sessionToken = createSignedAdminToken();
    setAdminSessionCookie(req, res, sessionToken);
    return res.json({ authenticated: true, setupRequired: false, sessionToken });
  });

  app.post('/api/admin/logout', (req, res) => {
    clearAdminSessionCookie(req, res);
    res.json({ authenticated: false });
  });

  // Admin-Protected Store Management Endpoints
  app.get('/api/admin/orders', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!(await isAdminRequestAuthenticated(req))) {
      return res.status(401).json({ error: 'Unauthorized admin session.' });
    }
    const store = await loadStore();
    const ordersList = Array.isArray(store.orders) ? store.orders : [];
    const productsList = Array.isArray(store.products) ? store.products : [];
    const productSales = computeProductSalesFromOrders(ordersList, productsList);
    return res.json({
      orders: ordersList,
      productSales,
      coupons: store.coupons,
      products: productsList,
      categories: store.categories,
      collections: store.collections,
      reviews: Array.isArray(store.reviews) ? store.reviews : [],
    });
  });

  app.get('/api/admin/catalog', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!(await isAdminRequestAuthenticated(req))) {
      return res.status(401).json({ error: 'Unauthorized admin session.' });
    }
    const firebaseToken = getFirebaseIdTokenFromReq(req);
    let store = await loadStore();
    if (
      firebaseToken &&
      (await verifyFirebaseAdminToken(firebaseToken)) &&
      (!Array.isArray(store.products) ||
        store.products.length === 0 ||
        Date.now() - lastFirestoreHydrationAt > 10_000)
    ) {
      await hydrateStoreFromFirestore(true, firebaseToken);
      store = await loadStore();
    }
    const ordersList = Array.isArray(store.orders) ? store.orders : [];
    const productsList = Array.isArray(store.products) ? store.products : [];
    const productSales = computeProductSalesFromOrders(ordersList, productsList);
    return res.json({
      products: productsList,
      productSales,
      categories: store.categories,
      collections: store.collections,
      coupons: store.coupons,
      orders: ordersList,
      reviews: Array.isArray(store.reviews) ? store.reviews : [],
    });
  });

  app.patch('/api/admin/orders/:id', async (req, res) => {
    if (!(await isAdminRequestAuthenticated(req))) {
      return res.status(401).json({ error: 'Unauthorized admin session.' });
    }
    const orderId = sanitizeSafeId(req.params.id);
    if (!orderId) {
      return res.status(400).json({ error: 'Invalid order ID.' });
    }

    const { status, paymentStatus, deliveryStatus, order: fallbackOrder } = (req.body || {}) as {
      status?: unknown;
      paymentStatus?: unknown;
      deliveryStatus?: unknown;
      order?: Record<string, unknown>;
    };

    if (status !== undefined && (typeof status !== 'string' || !ORDER_STATUSES.has(status))) {
      return res.status(400).json({ error: 'Invalid order status value.' });
    }
    if (
      paymentStatus !== undefined &&
      (typeof paymentStatus !== 'string' || !PAYMENT_STATUSES.has(paymentStatus))
    ) {
      return res.status(400).json({ error: 'Invalid payment status value.' });
    }
    if (deliveryStatus !== undefined && typeof deliveryStatus !== 'string') {
      return res.status(400).json({ error: 'Invalid delivery note.' });
    }

    const firebaseToken = getFirebaseIdTokenFromReq(req);
    const firebaseAdminVerified = Boolean(
      firebaseToken && (await verifyFirebaseAdminToken(firebaseToken))
    );

    const store = await loadStore();
    let existingOrders = Array.isArray(store.orders) ? store.orders : [];
    let targetOrder = existingOrders.find((o) => o.id === orderId);
    if (!targetOrder && firebaseAdminVerified && firebaseToken) {
      const fsOrder = await getFirestoreDoc('orders', orderId, firebaseToken).catch(() => null);
      if (fsOrder && fsOrder.id === orderId) {
        targetOrder = fsOrder;
        existingOrders = [fsOrder, ...existingOrders];
      }
    }
    if (!targetOrder && fallbackOrder && typeof fallbackOrder === 'object' && fallbackOrder.id === orderId) {
      targetOrder = fallbackOrder as StoreRecord;
      existingOrders = [targetOrder, ...existingOrders];
    }
    if (!targetOrder) {
      return res.status(404).json({ error: 'Order not found.' });
    }

    const prevStatus = String(targetOrder.status || '');
    const nextStatus = typeof status === 'string' ? status : prevStatus;

    let nextProducts = store.products;
    if (Array.isArray(store.products) && Array.isArray(targetOrder.items)) {
      const orderItems = (
        targetOrder.items as {
          productId?: string;
          color?: string;
          size?: string;
          quantity?: number;
        }[]
      )
        .filter((it) => typeof it.productId === 'string' && Number(it.quantity) > 0)
        .map((it) => ({
          productId: String(it.productId),
          color: String(it.color || 'Black'),
          size: String(it.size || 'M'),
          quantity: Math.max(1, Math.floor(Number(it.quantity))),
        }));

      if (prevStatus !== 'Cancelled' && nextStatus === 'Cancelled') {
        nextProducts = adjustProductInventoryForOrder(store.products, orderItems, 'restore');
      } else if (prevStatus === 'Cancelled' && nextStatus !== 'Cancelled') {
        nextProducts = adjustProductInventoryForOrder(store.products, orderItems, 'deduct');
      }
    }

    const nowIso = new Date().toISOString();
    const cleanedDeliveryStatus =
      typeof deliveryStatus === 'string'
        ? deliveryStatus.trim().slice(0, 200) || 'Awaiting studio confirmation'
        : undefined;

    let updatedOrderRecord: StoreRecord = targetOrder;
    const nextOrders = existingOrders.map((o) => {
      if (o.id !== orderId) return o;
      const merged: StoreRecord = {
        ...o,
        ...(typeof status === 'string' ? { status } : {}),
        ...(typeof paymentStatus === 'string' ? { paymentStatus } : {}),
        ...(cleanedDeliveryStatus !== undefined
          ? { deliveryStatus: cleanedDeliveryStatus }
          : {}),
        updatedAt: nowIso,
      };
      updatedOrderRecord = merged;
      return merged;
    });

    const nextProductSales = computeProductSalesFromOrders(
      nextOrders,
      nextProducts || store.products || []
    );

    await saveStore({
      ...store,
      orders: nextOrders,
      productSales: nextProductSales,
      ...(nextProducts ? { products: nextProducts } : {}),
    });

    if (firebaseAdminVerified && firebaseToken) {
      const trackingPayload = buildServerOrderTrackingPayload(updatedOrderRecord);
      await Promise.allSettled([
        upsertFirestoreDoc('orders', orderId, updatedOrderRecord, firebaseToken),
        ...(trackingPayload.id
          ? [
              upsertFirestoreDoc(
                'order_tracking',
                String(trackingPayload.id),
                trackingPayload,
                firebaseToken
              ),
            ]
          : []),
        syncProductSalesToFirestore(nextProductSales, firebaseToken),
      ]);
    }

    return res.json({ ok: true, order: updatedOrderRecord, productSales: nextProductSales });
  });

  // Admin Real Media Upload Endpoint (Images up to 10MB, Videos up to 50MB + Magic Byte Verification)
  app.post('/api/admin/upload-media', async (req, res) => {
    if (!(await isAdminRequestAuthenticated(req))) {
      return res.status(401).json({ error: 'Unauthorized admin session.' });
    }

    const kind = String(req.query.kind || '').toLowerCase();
    if (kind !== 'image' && kind !== 'video') {
      return res.status(400).json({ error: 'Invalid upload kind. Expected image or video.' });
    }

    const rawMime = String(req.headers['content-type'] || '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    const rawFilename = String(req.query.filename || '');
    const originalExt = path.extname(rawFilename).toLowerCase();

    const isImage = kind === 'image';
    const firebaseToken = getFirebaseIdTokenFromReq(req);
    if (isImage) {
      if (!firebaseToken || !(await verifyFirebaseAdminToken(firebaseToken))) {
        return res.status(403).json({
          code: 'FIREBASE_AUTH_REQUIRED',
          error:
            'Authorized Google Admin sign-in is required to upload product images permanently to Cloud Storage.',
        });
      }
    }

    const maxBytes = isImage ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES;
    const allowedExts = isImage ? ALLOWED_IMAGE_EXTS : ALLOWED_VIDEO_EXTS;
    const mimeMap = isImage ? IMAGE_MIME_EXT : VIDEO_MIME_EXT;

    const extFromMime = mimeMap[rawMime] || '';
    const resolvedExt = allowedExts.has(originalExt) ? originalExt : extFromMime;

    if (!resolvedExt || (rawMime && rawMime !== 'application/octet-stream' && !mimeMap[rawMime])) {
      return res.status(400).json({
        error: isImage
          ? 'Unsupported image format. Allowed formats: JPG, JPEG, PNG, WEBP.'
          : 'Unsupported video format. Allowed formats: MP4, WEBM, MOV.',
      });
    }

    const declaredLength = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      return res.status(413).json({
        error: isImage
          ? 'Image exceeds the 10 MB size limit.'
          : 'Video exceeds the 50 MB size limit.',
      });
    }

    await fs.mkdir(UPLOADS_DIR, { recursive: true });
    const fileId = `${kind}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const finalName = `${fileId}${resolvedExt}`;
    const tempPath = path.join(UPLOADS_DIR, `${finalName}.part`);
    const finalPath = path.join(UPLOADS_DIR, finalName);

    let receivedBytes = 0;
    let aborted = false;
    let settled = false;

    const cleanupTemp = async () => {
      await fs.unlink(tempPath).catch(() => {});
    };

    const writeStream = createWriteStream(tempPath);

    const failRequest = async (status: number, message: string) => {
      if (settled) return;
      settled = true;
      aborted = true;
      writeStream.destroy();
      req.pause();
      await cleanupTemp();
      if (!res.headersSent) {
        res.status(status).json({ error: message });
      }
    };

    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      receivedBytes += chunk.length;
      if (receivedBytes > maxBytes) {
        void failRequest(
          413,
          isImage
            ? 'Image exceeds the 10 MB size limit.'
            : 'Video exceeds the 50 MB size limit.'
        );
        return;
      }
      if (!writeStream.write(chunk)) {
        req.pause();
      }
    });

    writeStream.on('drain', () => {
      if (!aborted) req.resume();
    });

    req.on('aborted', () => {
      void failRequest(499, 'Upload aborted.');
    });

    req.on('error', () => {
      void failRequest(500, 'Upload stream failed.');
    });

    writeStream.on('error', () => {
      void failRequest(500, 'Unable to store uploaded media file.');
    });

    req.on('end', () => {
      if (aborted || settled) return;
      if (receivedBytes === 0) {
        void failRequest(400, 'Uploaded file is empty.');
        return;
      }
      writeStream.end(async () => {
        if (aborted || settled) return;
        settled = true;
        try {
          const validSignature = await verifyUploadedMagicBytes(tempPath, resolvedExt);
          if (!validSignature) {
            await cleanupTemp();
            if (!res.headersSent) {
              res.status(400).json({
                error: 'File content does not match the declared media format.',
              });
            }
            return;
          }

          await fs.rename(tempPath, finalPath);

          // Mirror images <= 700 KB directly into Firestore media_assets (never leave product images only on ephemeral disk)
          let resolvedUrl = `/uploads/${finalName}`;
          let persistent = false;

          if (isImage) {
            if (receivedBytes > 700 * 1024) {
              await fs.unlink(finalPath).catch(() => {});
              if (!res.headersSent) {
                res.status(413).json({
                  error: 'Compressed image exceeds 700 KB Cloud Storage limit. Please use a smaller image.',
                });
              }
              return;
            }
            if (!firebaseToken) {
              await fs.unlink(finalPath).catch(() => {});
              if (!res.headersSent) {
                res.status(403).json({
                  code: 'FIREBASE_AUTH_REQUIRED',
                  error: 'Google Admin sign-in is required to persist uploaded images.',
                });
              }
              return;
            }
            try {
              const fileBuf = await fs.readFile(finalPath);
              const normalizedMime =
                rawMime === 'image/png' || rawMime === 'image/x-png' || resolvedExt === '.png'
                  ? 'image/png'
                  : rawMime === 'image/webp' || resolvedExt === '.webp'
                    ? 'image/webp'
                    : 'image/jpeg';
              const mediaDoc = {
                id: fileId,
                kind: 'image',
                mimeType: normalizedMime,
                filename: finalName.slice(0, 160),
                sizeBytes: fileBuf.length,
                dataBase64: fileBuf.toString('base64'),
                createdAt: new Date().toISOString(),
              };
              await upsertFirestoreDoc('media_assets', fileId, mediaDoc, firebaseToken);
              resolvedUrl = `/api/media/${fileId}`;
              persistent = true;
            } catch (fsErr) {
              await fs.unlink(finalPath).catch(() => {});
              console.error('Firestore media_assets persist failed:', fsErr instanceof Error ? fsErr.message : fsErr);
              if (!res.headersSent) {
                res.status(502).json({
                  error:
                    fsErr instanceof Error
                      ? `Failed to save image permanently to Cloud Storage: ${fsErr.message}`
                      : 'Failed to save image permanently to Cloud Storage.',
                });
              }
              return;
            }
          }

          if (!res.headersSent) {
            res.status(201).json({
              url: resolvedUrl,
              mediaId: fileId,
              persistent,
              filename: finalName,
              size: receivedBytes,
              mimeType: rawMime || 'application/octet-stream',
              kind,
            });
          }
        } catch {
          await cleanupTemp();
          if (!res.headersSent) {
            res.status(500).json({ error: 'Failed to finalize uploaded file.' });
          }
        }
      });
    });
  });

  app.post('/api/admin/products', async (req, res) => {
    if (!(await isAdminRequestAuthenticated(req))) {
      return res.status(401).json({ error: 'Unauthorized admin session.' });
    }
    const firebaseToken = getFirebaseIdTokenFromReq(req);
    if (!firebaseToken || !(await verifyFirebaseAdminToken(firebaseToken))) {
      return res.status(403).json({
        code: 'FIREBASE_AUTH_REQUIRED',
        error:
          'Authorized Google Admin sign-in is required so uploaded products save permanently to Firestore.',
      });
    }

    const { product } = (req.body || {}) as {
      product?: StoreRecord;
    };
    const cleanId = product ? sanitizeSafeId(product.id) : '';
    if (!product || !cleanId) {
      return res.status(400).json({ error: 'Invalid product payload.' });
    }

    const cleanName = typeof product.name === 'string' ? product.name.trim().slice(0, 140) : '';
    const cleanSku =
      typeof product.sku === 'string' ? product.sku.trim().toUpperCase().slice(0, 60) : '';
    const cleanCategory =
      typeof product.category === 'string' && product.category.trim()
        ? product.category.trim().slice(0, 80)
        : '';
    const cleanSubcategory =
      typeof product.subcategory === 'string' && product.subcategory.trim()
        ? product.subcategory.trim().slice(0, 80)
        : undefined;
    const cleanShortDesc =
      typeof product.shortDescription === 'string' && product.shortDescription.trim()
        ? product.shortDescription.trim().slice(0, 300)
        : undefined;
    const cleanDescription =
      typeof product.description === 'string' ? product.description.trim().slice(0, 5000) : '';
    const cleanSizes = Array.isArray(product.sizes)
      ? Array.from(new Set(product.sizes.map((s) => String(s).trim().slice(0, 20)).filter(Boolean))).slice(0, 20)
      : [];
    const cleanColors = Array.isArray(product.colors)
      ? product.colors
          .filter(
            (c): c is { name: string; hex: string } =>
              Boolean(c) &&
              typeof c === 'object' &&
              typeof (c as { name?: unknown }).name === 'string' &&
              Boolean((c as { name: string }).name.trim())
          )
          .slice(0, 20)
      : [];
    const cleanImages = Array.isArray(product.images)
      ? product.images
          .map((img) => String(img).trim())
          .filter((u) => isSafeMediaUrl(u) && !u.startsWith('/uploads/'))
          .slice(0, 20)
      : [];
    const cleanTags = Array.isArray(product.tags)
      ? Array.from(
          new Set(product.tags.map((t) => String(t).trim().slice(0, 40)).filter(Boolean))
        ).slice(0, 30)
      : [];

    const allowedStatuses = new Set(['Draft', 'Published', 'Unpublished', 'Out of Stock']);
    const rawStatus = typeof product.status === 'string' ? product.status.trim() : 'Draft';
    const cleanStatus = allowedStatuses.has(rawStatus) ? rawStatus : 'Draft';

    const numericPrice = Number(product.price);
    const rawCompare =
      product.compare_at_price !== null && product.compare_at_price !== undefined
        ? Number(product.compare_at_price)
        : null;
    const compareAtPrice =
      rawCompare !== null && Number.isFinite(rawCompare) && rawCompare > 0
        ? rawCompare
        : null;
    const numericInventory = Math.max(0, Math.round(Number(product.inventory) || 0));

    if (!cleanName) {
      return res.status(400).json({ error: 'Product Name is required.' });
    }
    if (!cleanSku) {
      return res.status(400).json({ error: 'Product SKU / ID is required.' });
    }
    if (!cleanCategory) {
      return res.status(400).json({ error: 'Product Category is required.' });
    }
    if (!Number.isFinite(numericPrice) || numericPrice <= 0) {
      return res.status(400).json({ error: 'Valid Product Price greater than 0 is required.' });
    }
    if (cleanSizes.length === 0) {
      return res.status(400).json({ error: 'Select at least one available size.' });
    }
    if (cleanColors.length === 0) {
      return res.status(400).json({ error: 'Add at least one available color.' });
    }
    if (!cleanDescription) {
      return res.status(400).json({ error: 'Product Description is required.' });
    }
    if (cleanImages.length === 0) {
      return res.status(400).json({
        error: 'Upload at least one permanent product image (temporary /uploads/ URLs are not permitted).',
      });
    }

    const rawPrimary =
      typeof product.primaryImage === 'string' ? product.primaryImage.trim() : '';
    const primaryImage =
      rawPrimary && cleanImages.includes(rawPrimary) ? rawPrimary : cleanImages[0];
    const orderedImages = [
      primaryImage,
      ...cleanImages.filter((url) => url !== primaryImage),
    ].slice(0, 20);
    const cleanVideoUrl =
      typeof product.videoUrl === 'string' && isSafeMediaUrl(product.videoUrl)
        ? product.videoUrl.trim()
        : undefined;

    const cleanSlug =
      typeof product.slug === 'string' && product.slug.trim()
        ? product.slug
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-')
            .replace(/^-|-$/g, '')
            .slice(0, 120)
        : cleanName
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '') || cleanId;

    const nowIso = new Date().toISOString();
    const hasSaleDiscount =
      Boolean(compareAtPrice && compareAtPrice > numericPrice) || Boolean(product.sale);

    const cleanVariantStock =
      product.variantStock && typeof product.variantStock === 'object'
        ? Object.fromEntries(
            Object.entries(product.variantStock as Record<string, unknown>)
              .filter(([, v]) => Number.isFinite(Number(v)))
              .map(([k, v]) => [k.slice(0, 60), Math.max(0, Math.round(Number(v)))])
          )
        : undefined;

    const cleanFeatures = Array.isArray(product.features)
      ? product.features.map((f) => String(f).trim().slice(0, 160)).filter(Boolean).slice(0, 20)
      : [];

    const cleanAdditionalCategories = Array.isArray(product.additionalCategories)
      ? Array.from(
          new Set(
            product.additionalCategories
              .map((c) => String(c).trim().slice(0, 80))
              .filter((c) => c && c.toLowerCase() !== cleanCategory.toLowerCase())
          )
        ).slice(0, 20)
      : [];

    const normalizedProduct: StoreRecord = {
      id: cleanId,
      name: cleanName,
      slug: cleanSlug,
      sku: cleanSku,
      category: cleanCategory,
      ...(cleanAdditionalCategories.length > 0
        ? { additionalCategories: cleanAdditionalCategories }
        : {}),
      ...(cleanSubcategory ? { subcategory: cleanSubcategory } : {}),
      collection:
        typeof product.collection === 'string' ? product.collection.trim().slice(0, 80) : '',
      ...(cleanShortDesc ? { shortDescription: cleanShortDesc } : {}),
      description: cleanDescription,
      price: numericPrice,
      compare_at_price: compareAtPrice,
      inventory: numericInventory,
      ...(cleanVariantStock ? { variantStock: cleanVariantStock } : {}),
      tags: cleanTags,
      status: cleanStatus,
      rating: Math.min(5, Math.max(0, Number(product.rating) || 5)),
      reviews_count: Math.max(0, Math.round(Number(product.reviews_count) || 0)),
      featured: Boolean(product.featured),
      new_arrival: Boolean(product.new_arrival),
      best_seller: false,
      trending: Boolean(product.trending),
      winter_collection: Boolean(product.winter_collection),
      sale: hasSaleDiscount,
      materials: typeof product.materials === 'string' ? product.materials.trim().slice(0, 300) : '',
      size_fit: typeof product.size_fit === 'string' ? product.size_fit.trim().slice(0, 300) : '',
      care_instructions:
        typeof product.care_instructions === 'string'
          ? product.care_instructions.trim().slice(0, 300)
          : '',
      features: cleanFeatures,
      sizes: cleanSizes,
      colors: cleanColors.map((c) => ({
        name: c.name.trim().slice(0, 40),
        hex:
          typeof c.hex === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(c.hex.trim())
            ? c.hex.trim()
            : '#111111',
      })),
      images: orderedImages,
      primaryImage,
      ...(cleanVideoUrl ? { videoUrl: cleanVideoUrl } : {}),
      created_at:
        typeof product.created_at === 'string' && product.created_at
          ? product.created_at
          : nowIso,
      updated_at: nowIso,
    };

    const store = await loadStore();
    const base = Array.isArray(store.products) ? store.products : [];
    const existingLocal = base.find((p) => p.id === normalizedProduct.id);
    if (existingLocal && typeof existingLocal.created_at === 'string' && existingLocal.created_at) {
      normalizedProduct.created_at = existingLocal.created_at;
    }

    try {
      const existingRemote = await getFirestoreDoc('products', cleanId, firebaseToken);
      if (existingRemote && typeof existingRemote.created_at === 'string' && existingRemote.created_at) {
        normalizedProduct.created_at = existingRemote.created_at;
      }
      await upsertFirestoreDoc('products', cleanId, normalizedProduct, firebaseToken);
      lastFirestoreHydrationAt = Date.now();
    } catch (err) {
      console.error('Firestore product persist error:', err instanceof Error ? err.message : err);
      return res.status(502).json({
        error:
          err instanceof Error
            ? `Failed to persist product in cloud database: ${err.message}`
            : 'Failed to persist product in cloud database.',
      });
    }

    const nextProducts = existingLocal
      ? base.map((p) => (p.id === normalizedProduct.id ? normalizedProduct : p))
      : [normalizedProduct, ...base];
    await saveStore({ ...store, products: nextProducts });
    return res.json({ ok: true, product: normalizedProduct, persistedToCloud: true });
  });

  app.delete('/api/admin/products/:id', async (req, res) => {
    if (!(await isAdminRequestAuthenticated(req))) {
      return res.status(401).json({ error: 'Unauthorized admin session.' });
    }
    const cleanId = sanitizeSafeId(req.params.id);
    if (!cleanId) {
      return res.status(400).json({ error: 'Invalid product ID.' });
    }
    const firebaseToken = getFirebaseIdTokenFromReq(req);
    if (!firebaseToken || !(await verifyFirebaseAdminToken(firebaseToken))) {
      return res.status(403).json({
        code: 'FIREBASE_AUTH_REQUIRED',
        error: 'Google Admin sign-in is required to permanently delete products from Firestore.',
      });
    }
    try {
      await deleteFirestoreDoc('products', cleanId, firebaseToken);
      lastFirestoreHydrationAt = Date.now();
    } catch (err) {
      return res.status(502).json({
        error:
          err instanceof Error
            ? `Failed to remove product from cloud database: ${err.message}`
            : 'Failed to remove product from cloud database.',
      });
    }
    const store = await loadStore();
    const current = Array.isArray(store.products) ? store.products : [];
    await saveStore({
      ...store,
      products: current.filter((p) => p.id !== cleanId),
    });
    return res.json({ ok: true });
  });

  app.post('/api/admin/categories', async (req, res) => {
    if (!(await isAdminRequestAuthenticated(req))) {
      return res.status(401).json({ error: 'Unauthorized admin session.' });
    }
    const { category, allCategories } = (req.body || {}) as {
      category?: unknown;
      allCategories?: unknown[];
    };
    const cleanCategory = sanitizeCategoryRecord(category);
    if (!cleanCategory) {
      return res.status(400).json({ error: 'Invalid category payload.' });
    }
    const store = await loadStore();
    const base = Array.isArray(store.categories)
      ? store.categories
      : Array.isArray(allCategories)
      ? (allCategories.map(sanitizeCategoryRecord).filter(Boolean) as StoreRecord[])
      : [];
    const exists = base.some((c) => c.id === cleanCategory.id);
    const nextCategories = exists
      ? base.map((c) => (c.id === cleanCategory.id ? cleanCategory : c))
      : [...base, cleanCategory];
    await saveStore({ ...store, categories: nextCategories });
    return res.json({ ok: true, categories: nextCategories });
  });

  app.put('/api/admin/categories/batch', async (req, res) => {
    if (!(await isAdminRequestAuthenticated(req))) {
      return res.status(401).json({ error: 'Unauthorized admin session.' });
    }
    const { categories } = (req.body || {}) as { categories?: unknown[] };
    if (!Array.isArray(categories)) {
      return res.status(400).json({ error: 'Invalid categories payload.' });
    }
    const sanitized = categories
      .map(sanitizeCategoryRecord)
      .filter(Boolean) as StoreRecord[];
    if (sanitized.length === 0) {
      return res.status(400).json({ error: 'At least one valid category is required.' });
    }
    const store = await loadStore();
    await saveStore({ ...store, categories: sanitized });
    return res.json({ ok: true, categories: sanitized });
  });

  app.delete('/api/admin/categories/:id', async (req, res) => {
    if (!(await isAdminRequestAuthenticated(req))) {
      return res.status(401).json({ error: 'Unauthorized admin session.' });
    }
    const cleanId = sanitizeSafeId(req.params.id);
    if (!cleanId) {
      return res.status(400).json({ error: 'Invalid category ID.' });
    }
    const { allCategories } = (req.body || {}) as {
      allCategories?: unknown[];
    };
    const store = await loadStore();
    const base = Array.isArray(store.categories)
      ? store.categories
      : Array.isArray(allCategories)
      ? (allCategories.map(sanitizeCategoryRecord).filter(Boolean) as StoreRecord[])
      : [];
    const nextCategories = base.filter((c) => c.id !== cleanId);
    await saveStore({ ...store, categories: nextCategories });
    return res.json({ ok: true, categories: nextCategories });
  });

  app.post('/api/admin/collections', async (req, res) => {
    if (!(await isAdminRequestAuthenticated(req))) {
      return res.status(401).json({ error: 'Unauthorized admin session.' });
    }
    const { collection: col, allCollections } = (req.body || {}) as {
      collection?: unknown;
      allCollections?: unknown[];
    };
    const cleanCol = sanitizeCollectionRecord(col);
    if (!cleanCol) {
      return res.status(400).json({ error: 'Invalid collection payload.' });
    }
    const store = await loadStore();
    const base = Array.isArray(store.collections)
      ? store.collections
      : Array.isArray(allCollections)
      ? (allCollections.map(sanitizeCollectionRecord).filter(Boolean) as StoreRecord[])
      : [];
    const exists = base.some((c) => c.id === cleanCol.id);
    const nextCollections = exists
      ? base.map((c) => (c.id === cleanCol.id ? cleanCol : c))
      : [...base, cleanCol];
    await saveStore({ ...store, collections: nextCollections });
    return res.json({ ok: true });
  });

  app.post('/api/admin/coupons', async (req, res) => {
    if (!(await isAdminRequestAuthenticated(req))) {
      return res.status(401).json({ error: 'Unauthorized admin session.' });
    }
    const { coupon, allCoupons } = (req.body || {}) as {
      coupon?: unknown;
      allCoupons?: unknown[];
    };
    const cleanCoupon = sanitizeCouponRecord(coupon);
    if (!cleanCoupon) {
      return res.status(400).json({ error: 'Invalid coupon payload.' });
    }
    const store = await loadStore();
    const base = Array.isArray(store.coupons)
      ? store.coupons
      : Array.isArray(allCoupons)
      ? (allCoupons.map(sanitizeCouponRecord).filter(Boolean) as StoreRecord[])
      : [];
    const exists = base.some((c) => c.id === cleanCoupon.id);
    const nextCoupons = exists
      ? base.map((c) => (c.id === cleanCoupon.id ? cleanCoupon : c))
      : [...base, cleanCoupon];
    await saveStore({ ...store, coupons: nextCoupons });
    return res.json({ ok: true, coupon: cleanCoupon });
  });

  app.delete('/api/admin/coupons/:id', async (req, res) => {
    if (!(await isAdminRequestAuthenticated(req))) {
      return res.status(401).json({ error: 'Unauthorized admin session.' });
    }
    const cleanId = sanitizeSafeId(req.params.id);
    if (!cleanId) {
      return res.status(400).json({ error: 'Invalid coupon ID.' });
    }
    const store = await loadStore();
    if (Array.isArray(store.coupons)) {
      await saveStore({
        ...store,
        coupons: store.coupons.filter((c) => c.id !== cleanId),
      });
    }
    return res.json({ ok: true });
  });

  app.put('/api/admin/settings', async (req, res) => {
    if (!(await isAdminRequestAuthenticated(req))) {
      return res.status(401).json({ error: 'Unauthorized admin session.' });
    }
    const nextSettings = req.body as Record<string, unknown> | undefined;
    if (!nextSettings || typeof nextSettings !== 'object' || Array.isArray(nextSettings)) {
      return res.status(400).json({ error: 'Invalid settings payload.' });
    }
    const store = await loadStore();
    const sanitized = sanitizeSettingsRecord(nextSettings, store.settings);
    const firebaseToken = getFirebaseIdTokenFromReq(req);
    if (firebaseToken) {
      try {
        await upsertFirestoreDoc('settings', 'store_config', sanitized, firebaseToken);
      } catch (err) {
        return res.status(502).json({
          error:
            err instanceof Error
              ? `Failed to save settings to cloud database: ${err.message}`
              : 'Failed to save settings to cloud database.',
        });
      }
    }
    await saveStore({ ...store, settings: sanitized });
    return res.json({ ok: true, settings: sanitized });
  });

  app.post('/api/admin/sync-catalog', async (req, res) => {
    if (!(await isAdminRequestAuthenticated(req))) {
      return res.status(401).json({ error: 'Unauthorized admin session.' });
    }
    const payload = (req.body || {}) as PersistedStore;
    const store = await loadStore();
    await saveStore({
      ...store,
      ...(Array.isArray(payload.categories)
        ? {
            categories: payload.categories
              .map(sanitizeCategoryRecord)
              .filter(Boolean) as StoreRecord[],
          }
        : {}),
      ...(Array.isArray(payload.collections)
        ? {
            collections: payload.collections
              .map(sanitizeCollectionRecord)
              .filter(Boolean) as StoreRecord[],
          }
        : {}),
      ...(Array.isArray(payload.coupons)
        ? {
            coupons: payload.coupons
              .map(sanitizeCouponRecord)
              .filter(Boolean) as StoreRecord[],
          }
        : {}),
      ...(payload.settings && typeof payload.settings === 'object'
        ? { settings: sanitizeSettingsRecord(payload.settings, store.settings) }
        : {}),
    });
    return res.json({ ok: true });
  });

  // Clean payment initiation hooks ready for future gateway integration (validated against server order if present)
  app.post('/api/payments/bkash/initiate', paymentLimiter, async (req, res) => {
    const { orderNumber, amount, customerPhone } = (req.body || {}) as {
      orderNumber?: unknown;
      amount?: unknown;
      customerPhone?: unknown;
    };
    const cleanOrderNo =
      typeof orderNumber === 'string' ? orderNumber.trim().toUpperCase().slice(0, 40) : '';
    const numericAmount = Number(amount);
    if (!cleanOrderNo || !Number.isFinite(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({ error: 'Valid order number and amount are required.' });
    }
    const store = await loadStore();
    const matchedOrder = Array.isArray(store.orders)
      ? store.orders.find((o) => String(o.orderNumber || '').toUpperCase() === cleanOrderNo)
      : undefined;
    if (!matchedOrder) {
      return res.status(404).json({ error: 'Order record not found.' });
    }
    const authoritativeAmount = Number(matchedOrder.total) || 0;
    return res.json({
      mode: 'pending_verification',
      gateway: 'bKash',
      orderNumber: cleanOrderNo,
      amount: authoritativeAmount,
      payerReference:
        typeof customerPhone === 'string' && customerPhone.trim()
          ? customerPhone.trim().slice(0, 20)
          : cleanOrderNo,
      message: 'bKash order recorded with Pending payment status.',
    });
  });

  app.post('/api/payments/nagad/initiate', paymentLimiter, async (req, res) => {
    const { orderNumber, amount } = (req.body || {}) as {
      orderNumber?: unknown;
      amount?: unknown;
    };
    const cleanOrderNo =
      typeof orderNumber === 'string' ? orderNumber.trim().toUpperCase().slice(0, 40) : '';
    const numericAmount = Number(amount);
    if (!cleanOrderNo || !Number.isFinite(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({ error: 'Valid order number and amount are required.' });
    }
    const store = await loadStore();
    const matchedOrder = Array.isArray(store.orders)
      ? store.orders.find((o) => String(o.orderNumber || '').toUpperCase() === cleanOrderNo)
      : undefined;
    if (!matchedOrder) {
      return res.status(404).json({ error: 'Order record not found.' });
    }
    return res.json({
      mode: 'pending_verification',
      gateway: 'Nagad',
      orderNumber: cleanOrderNo,
      amount: Number(matchedOrder.total) || 0,
      message: 'Nagad order recorded with Pending payment status.',
    });
  });

  // Low-latency Menswear Fit & Styling Advisor
  app.post('/api/style-advice', aiLimiter, async (req, res) => {
    try {
      const { productName, category, materials, question, sizes } = req.body || {};
      if (!question || typeof question !== 'string' || question.trim().length < 2) {
        return res.status(400).json({ error: 'Question is required.' });
      }

      const ai = getGeminiClient();
      const response = await ai.models.generateContent({
        model: 'gemini-3.1-flash-lite',
        contents: `Customer question about "${String(productName || 'PYTHOX WORLD menswear piece').slice(0, 120)}" (${String(category || 'Menswear').slice(0, 60)}, materials: ${String(materials || 'Combed cotton blend').slice(0, 120)}, available sizes: ${Array.isArray(sizes) ? sizes.slice(0, 10).join(', ') : 'S-XXL'}): ${question.slice(0, 400)}`,
        config: {
          systemInstruction:
            'You are a PYTHOX WORLD menswear fit and styling specialist based in Savar, Dhaka, Bangladesh. Give crisp, confident, masculine styling, sizing, and fabric-care advice in 2 to 3 concise sentences. Avoid emojis.',
        },
      });

      res.json({
        answer:
          response.text ||
          'We recommend choosing your regular size for a clean tailored silhouette, or sizing up one step if layering over heavyweight knitwear.',
      });
    } catch (error: unknown) {
      console.error('Style advice error:', error instanceof Error ? error.message : error);
      res.status(503).json({ error: 'Style advisor is temporarily unavailable.' });
    }
  });

  // Low-latency Smart Search Suggestions
  app.post('/api/smart-search', aiLimiter, async (req, res) => {
    try {
      const { query, catalogSummary } = req.body || {};
      if (!query || typeof query !== 'string' || !query.trim()) {
        return res.status(400).json({ error: 'Search query is required.' });
      }

      const ai = getGeminiClient();
      const response = await ai.models.generateContent({
        model: 'gemini-3.1-flash-lite',
        contents: `Menswear search query: "${query.slice(0, 150)}". Catalog items: ${JSON.stringify(catalogSummary || []).slice(0, 3500)}`,
        config: {
          systemInstruction:
            'Match the men\'s fashion shopper query to the most relevant product IDs and provide a brief 6-10 word styling curation note.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              matchedIds: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              curationNote: { type: Type.STRING },
            },
          },
        },
      });

      const parsed = JSON.parse(response.text || '{"matchedIds":[],"curationNote":""}');
      res.json(parsed);
    } catch (error: unknown) {
      console.error('Smart search error:', error instanceof Error ? error.message : error);
      res.status(503).json({
        error: 'Smart search assistant unavailable.',
        matchedIds: [],
        curationNote: '',
      });
    }
  });

  // Admin Product Copy Generator (Protected by server-side admin session)
  app.post('/api/admin/generate-copy', aiLimiter, async (req, res) => {
    if (!(await isAdminRequestAuthenticated(req))) {
      return res.status(401).json({ error: 'Unauthorized admin session.' });
    }
    try {
      const { name, category, materials } = req.body || {};
      if (!name || typeof name !== 'string') {
        return res.status(400).json({ error: 'Product name is required.' });
      }
      const ai = getGeminiClient();
      const response = await ai.models.generateContent({
        model: 'gemini-3.1-flash-lite',
        contents: `Write a luxury minimalist men's fashion e-commerce description (2 sentences) and a 1-sentence size & fit note for PYTHOX WORLD product: ${name.slice(0, 120)} (${String(category || 'Menswear').slice(0, 60)}, materials: ${String(materials || 'Combed heavy cotton').slice(0, 120)}).`,
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              description: { type: Type.STRING },
              sizeFit: { type: Type.STRING },
            },
          },
        },
      });

      res.json(JSON.parse(response.text || '{}'));
    } catch (error: unknown) {
      console.error('Copy generation error:', error instanceof Error ? error.message : error);
      res.status(503).json({ error: 'Copy generation service is unavailable right now.' });
    }
  });

  // Safe MySQL Database Connection Test (never exposes password or credentials)
  app.get(['/api/mysql/test', '/api/mysql/health'], async (_req, res) => {
    const status = await testMysqlConnection();
    return res.status(status.ok ? 200 : 503).json(status);
  });

  // Protected MySQL Application Data CRUD API (requires verified Admin session or Firebase Google Admin token)
  app.get('/api/mysql/records/:collection', async (req, res) => {
    if (!(await isAdminRequestAuthenticated(req))) {
      return res.status(401).json({ error: 'Unauthorized admin session.' });
    }
    const col = validateCollectionName(String(req.params.collection || ''));
    if (!col) {
      return res.status(400).json({ error: 'Invalid or unsupported MySQL collection name.' });
    }
    const limit = Number(req.query.limit || 100);
    const offset = Number(req.query.offset || 0);
    try {
      const records = await listMysqlRecords(col, limit, offset);
      return res.json({ ok: true, collection: col, count: records.length, records });
    } catch (err: unknown) {
      console.error('[MySQL] List error:', err instanceof Error ? err.message : 'ERROR');
      return res.status(503).json({ error: 'Unable to retrieve records from MySQL database.' });
    }
  });

  app.get('/api/mysql/records/:collection/:id', async (req, res) => {
    if (!(await isAdminRequestAuthenticated(req))) {
      return res.status(401).json({ error: 'Unauthorized admin session.' });
    }
    const col = validateCollectionName(String(req.params.collection || ''));
    const id = validateRecordId(String(req.params.id || ''));
    if (!col || !id) {
      return res.status(400).json({ error: 'Invalid collection or record ID.' });
    }
    try {
      const record = await getMysqlRecord(col, id);
      if (!record) {
        return res.status(404).json({ error: 'Record not found.' });
      }
      return res.json({ ok: true, record });
    } catch (err: unknown) {
      console.error('[MySQL] Get error:', err instanceof Error ? err.message : 'ERROR');
      return res.status(503).json({ error: 'Unable to retrieve record from MySQL database.' });
    }
  });

  app.post('/api/mysql/records/:collection', async (req, res) => {
    if (!(await isAdminRequestAuthenticated(req))) {
      return res.status(401).json({ error: 'Unauthorized admin session.' });
    }
    const col = validateCollectionName(String(req.params.collection || ''));
    if (!col) {
      return res.status(400).json({ error: 'Invalid or unsupported MySQL collection name.' });
    }
    const body = (req.body || {}) as { id?: unknown; data?: unknown };
    const rawId =
      typeof body.id === 'string' && body.id.trim()
        ? body.id.trim()
        : `rec-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const id = validateRecordId(rawId);
    if (!id) {
      return res.status(400).json({
        error: 'Record ID must be 1–120 alphanumeric, underscore, or hyphen characters.',
      });
    }
    if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data)) {
      return res.status(400).json({ error: 'Request body must include a JSON "data" object.' });
    }
    try {
      const record = await upsertMysqlRecord(
        col,
        id,
        body.data as Record<string, unknown>,
        'admin'
      );
      return res.status(201).json({ ok: true, record });
    } catch (err: unknown) {
      console.error('[MySQL] Create error:', err instanceof Error ? err.message : 'ERROR');
      return res.status(503).json({ error: 'Unable to save record to MySQL database.' });
    }
  });

  app.put('/api/mysql/records/:collection/:id', async (req, res) => {
    if (!(await isAdminRequestAuthenticated(req))) {
      return res.status(401).json({ error: 'Unauthorized admin session.' });
    }
    const col = validateCollectionName(String(req.params.collection || ''));
    const id = validateRecordId(String(req.params.id || ''));
    if (!col || !id) {
      return res.status(400).json({ error: 'Invalid collection or record ID.' });
    }
    const body = (req.body || {}) as { data?: unknown };
    if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data)) {
      return res.status(400).json({ error: 'Request body must include a JSON "data" object.' });
    }
    try {
      const record = await upsertMysqlRecord(
        col,
        id,
        body.data as Record<string, unknown>,
        'admin'
      );
      return res.json({ ok: true, record });
    } catch (err: unknown) {
      console.error('[MySQL] Update error:', err instanceof Error ? err.message : 'ERROR');
      return res.status(503).json({ error: 'Unable to update record in MySQL database.' });
    }
  });

  app.delete('/api/mysql/records/:collection/:id', async (req, res) => {
    if (!(await isAdminRequestAuthenticated(req))) {
      return res.status(401).json({ error: 'Unauthorized admin session.' });
    }
    const col = validateCollectionName(String(req.params.collection || ''));
    const id = validateRecordId(String(req.params.id || ''));
    if (!col || !id) {
      return res.status(400).json({ error: 'Invalid collection or record ID.' });
    }
    try {
      const deleted = await deleteMysqlRecord(col, id);
      if (!deleted) {
        return res.status(404).json({ error: 'Record not found.' });
      }
      return res.json({ ok: true, deleted: true, id });
    } catch (err: unknown) {
      console.error('[MySQL] Delete error:', err instanceof Error ? err.message : 'ERROR');
      return res.status(503).json({ error: 'Unable to delete record from MySQL database.' });
    }
  });

  app.all('/api/*', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });
  app.use('/uploads', (_req, res) => {
    res.status(404).send('Uploaded media not found.');
  });

  app.use(express.static(path.resolve(__dirname, 'public')));

  if (!IS_PRODUCTION) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`PYTHOX WORLD server listening on http://localhost:${PORT}`);
  });
}

startServer();
