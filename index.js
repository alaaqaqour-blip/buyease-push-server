import express from "express";
import admin from "firebase-admin";
import { Expo } from "expo-server-sdk";
import Typesense from "typesense";
import fs from "fs";
import path from "path";
import dotenv from "dotenv";

dotenv.config();

// =========================
// Load service account (ENV first, then file)
// =========================
let serviceAccount = null;

if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  try {
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  } catch {
    throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON");
  }
} else {
  const serviceAccountPathEnv =
    process.env.FIREBASE_SERVICE_ACCOUNT_PATH || "./serviceAccountKey.json";
  const serviceAccountPath = path.resolve(process.cwd(), serviceAccountPathEnv);

  if (!fs.existsSync(serviceAccountPath)) {
    throw new Error(
      `Service account file not found: ${serviceAccountPath}\n` +
        `Put your serviceAccountKey.json inside push-server folder OR set FIREBASE_SERVICE_ACCOUNT_JSON in env`
    );
  }

  try {
    serviceAccount = JSON.parse(fs.readFileSync(serviceAccountPath, "utf8"));
  } catch {
    throw new Error("Failed to read/parse serviceAccountKey.json (invalid JSON).");
  }
}

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

const db = admin.firestore();
const expo = new Expo();
const app = express();

// =========================
// Typesense
// =========================
const TYPESENSE_COLLECTION = process.env.TYPESENSE_COLLECTION || "products";

const typesense = new Typesense.Client({
  nodes: [
    {
      host: process.env.TYPESENSE_HOST,
      port: Number(process.env.TYPESENSE_PORT || 443),
      protocol: process.env.TYPESENSE_PROTOCOL || "https",
    },
  ],
  apiKey: process.env.TYPESENSE_ADMIN_API_KEY,
  connectionTimeoutSeconds: 10,
});

// =========================
// Helpers
// =========================
function toNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function tokenCandidates(doc) {
  const d = doc || {};
  const out = [];
  const add = (t) => {
    if (typeof t === "string" && t.trim().length > 20 && !out.includes(t.trim())) out.push(t.trim());
  };
  add(d.expoToken);
  if (d.tokenType === "expo") add(d.token);
  add(d.deviceToken);
  add(d.fcmToken);
  if (d.tokenType === "fcm") add(d.token);
  add(d.token);
  return out;
}

function pickBestToken(doc) {
  return tokenCandidates(doc)[0] || null;
}

function isExpoToken(t) {
  if (typeof t !== "string") return false;
  const token = t.trim();
  return token.startsWith("ExponentPushToken[") || token.startsWith("ExpoPushToken[");
}

function unique(arr) {
  return [...new Set((arr || []).filter(Boolean))];
}

function pushDeviceDocId(uid, deviceId) {
  const safeUid = safeString(uid).trim();
  const safeDeviceId = safeString(deviceId).trim();
  return safeDeviceId ? `${safeUid}_${safeDeviceId}` : safeUid;
}

function isTokenNotRegisteredErrorCode(codeOrMessage) {
  const value = safeString(codeOrMessage).toLowerCase();
  return (
    value.includes("notregistered") ||
    value.includes("not-registered") ||
    value.includes("device_not_registered") ||
    value.includes("devicenotregistered") ||
    value.includes("registration-token-not-registered")
  );
}

async function deletePushTokenEverywhere(token) {
  const safeToken = safeString(token).trim();
  if (!safeToken) return 0;

  const fields = ["token", "expoToken", "deviceToken", "fcmToken"];
  const refs = new Map();

  for (const field of fields) {
    try {
      const snap = await db.collection("pushTokens").where(field, "==", safeToken).get();
      snap.docs.forEach((doc) => refs.set(doc.ref.path, doc.ref));
    } catch (e) {
      console.error("deletePushTokenEverywhere query error:", { field, error: String(e?.message || e) });
    }
  }

  let deleted = 0;
  const batch = db.batch();
  for (const ref of refs.values()) {
    batch.delete(ref);
    deleted += 1;
  }
  if (deleted) await batch.commit();
  return deleted;
}

async function cleanupOldGuestTokens(maxAgeDays = 21, limit = 80) {
  try {
    const cutoffMs = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    const snap = await db.collection("pushTokens").where("role", "==", "guest").limit(limit).get();
    const batch = db.batch();
    let deleted = 0;

    for (const doc of snap.docs) {
      const data = doc.data() || {};
      const updatedAt = parseAnyTimestamp(data.updatedAt) || parseAnyTimestamp(data.createdAt);
      if (updatedAt && updatedAt < cutoffMs) {
        batch.delete(doc.ref);
        deleted += 1;
      }
    }

    if (deleted) await batch.commit();
    if (deleted) console.log("cleanupOldGuestTokens", { deleted });
    return deleted;
  } catch (e) {
    console.error("cleanupOldGuestTokens error:", e);
    return 0;
  }
}

const RECENT_NOTIFICATION_TTL_MS = 15000;
const recentNotificationMap = new Map();

function shouldSkipRecentNotification(kind, key) {
  const cacheKey = `${kind}::${safeString(key)}`;
  const now = Date.now();
  const prev = recentNotificationMap.get(cacheKey) || 0;
  if (now - prev < RECENT_NOTIFICATION_TTL_MS) return true;
  for (const [k, ts] of recentNotificationMap.entries()) {
    if (now - ts > RECENT_NOTIFICATION_TTL_MS) recentNotificationMap.delete(k);
  }
  return false;
}

function markRecentNotification(kind, key) {
  recentNotificationMap.set(`${kind}::${safeString(key)}`, Date.now());
}


function uniqueRecipients(arr) {
  const seen = new Set();
  const out = [];
  for (const item of arr || []) {
    const uid = safeString(item?.uid).trim();
    const token = safeString(item?.token).trim();
    if (!uid || !token) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    out.push({
      uid,
      token,
      fallbackToken: safeString(item?.fallbackToken).trim() || undefined,
      platform: safeString(item?.platform).trim().toLowerCase() || undefined,
      role: safeString(item?.role).trim().toLowerCase() || undefined,
      storeId: safeString(item?.storeId).trim() || undefined,
      deviceId: safeString(item?.deviceId).trim() || undefined,
    });
  }
  return out;
}

function exclusiveRecipients(groups, order = []) {
  const takenTokens = new Set();
  const takenUids = new Set();
  const result = {};
  for (const key of order) {
    const items = uniqueRecipients(groups?.[key] || []);
    const filtered = [];
    for (const item of items) {
      if (takenUids.has(item.uid) || takenTokens.has(item.token)) continue;
      filtered.push(item);
      takenUids.add(item.uid);
      takenTokens.add(item.token);
    }
    result[key] = filtered;
  }
  for (const [key, value] of Object.entries(groups || {})) {
    if (result[key]) continue;
    result[key] = uniqueRecipients(value || []);
  }
  return result;
}

function docsToRecipients(docs, role, storeId) {
  return uniqueRecipients(
    (docs || []).map((doc) => {
      const data = doc.data() || {};
      const candidates = tokenCandidates(data);
      return {
        uid: safeString(data.uid).trim() || doc.id,
        fallbackToken: candidates[1] || undefined,
        platform: data.platform || undefined,
        token: pickBestToken(data),
        role,
        storeId: storeId || data.ownerStoreId || data.storeId || undefined,
        deviceId: data.deviceId || undefined,
      };
    })
  );
}

function truthy(value) {
  return value !== undefined && value !== null && value !== "";
}

function safeString(value) {
  return typeof value === "string" ? value : truthy(value) ? String(value) : "";
}


function normalizeStatusKey(value) {
  const raw = safeString(value).trim().toLowerCase();
  if (!raw) return "";

  const compact = raw
    .replace(/[\u064B-\u065F\u0670]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/[\s-]+/g, "_");

  if (["بالطريق", "في_الطريق", "عالطريق", "on_the_way", "onway", "out_for_delivery", "out_for_deliver"].includes(compact)) {
    return "on_the_way";
  }

  if (["قيد_التحضير", "تحضير", "preparing", "accepted", "approved", "confirmed", "processing"].includes(compact)) {
    return "preparing";
  }

  if (["تم_التسليم", "delivered", "completed", "done"].includes(compact)) {
    return "delivered";
  }

  if (["ملغي", "تم_الالغاء", "cancelled", "canceled", "rejected"].includes(compact)) {
    return "cancelled";
  }

  if (["new", "new_order", "جديد"].includes(compact)) {
    return "new_order";
  }

  return compact;
}

function getRouteHintForNotification(type, data = {}) {
  const safeType = safeString(type).trim().toLowerCase();
  const statusKey = normalizeStatusKey(data?.statusKey || data?.status || data?.newStatus);

  if (["driver_moved", "driver_tracking", "tracking_update", "driver_location_update"].includes(safeType)) {
    return "tracking";
  }

  if (safeType === "status_change") {
    return statusKey === "on_the_way" ? "tracking" : "order_details";
  }

  if (["new_order", "driver_accepted", "checkout_summary"].includes(safeType)) {
    return "order_details";
  }

  if (safeType === "broadcast") {
    return "notification_popup";
  }

  return "notifications";
}

function parseAppVersionConfig(input) {
  const raw = safeString(input).trim();
  const versionNameMatch = raw.match(/\d+(?:\.\d+)+/);
  const versionName = versionNameMatch?.[0] || raw.replace(/^[^\d]+|[^\d.]+$/g, "").trim() || raw;

  const bracketMatch = raw.match(/[\(\[]\s*(\d+)\s*[\)\]]/);
  if (bracketMatch) {
    return {
      raw,
      versionName,
      versionCode: Number(bracketMatch[1]) || null,
    };
  }

  const codeMatch = raw.match(/(?:code|build|versioncode)\s*[:=#-]?\s*(\d+)/i);
  if (codeMatch) {
    return {
      raw,
      versionName,
      versionCode: Number(codeMatch[1]) || null,
    };
  }

  return {
    raw,
    versionName,
    versionCode: null,
  };
}

function normalizeSearchText(value) {
  return String(value ?? "")
    .toLowerCase()
    .trim()
    .replace(/[\u064B-\u065F\u0670]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/[^\w\s\u0600-\u06FF]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildSearchText(product) {
  return normalizeSearchText([
    product?.name,
    product?.description,
    product?.desc,
    product?.barcode,
    Array.isArray(product?.keywords) ? product.keywords.join(" ") : "",
  ].join(" "));
}

function normalizeProductDoc(product) {
  const p = product || {};
  const id = safeString(p.id || p.productId || p.docId).trim();
  if (!id) return null;

  const storeId = safeString(p.storeId).trim();
  const name = safeString(p.name || p.title || p.productName).trim();
  const description =
    p.description != null
      ? safeString(p.description).trim()
      : safeString(p.desc).trim();
  const sectionId = truthy(p.sectionId) ? safeString(p.sectionId).trim() : undefined;
  const barcode = truthy(p.barcode)
    ? safeString(p.barcode).trim()
    : truthy(p.sku)
    ? safeString(p.sku).trim()
    : undefined;
  const keywords = Array.isArray(p.keywords)
    ? p.keywords.map((x) => safeString(x).trim()).filter(Boolean)
    : Array.isArray(p.tags)
    ? p.tags.map((x) => safeString(x).trim()).filter(Boolean)
    : [];
  const category = safeString(p.category || p.section || p.sectionName).trim() || undefined;
  const unit = safeString(p.unit).trim() || undefined;
  const imageUrl = safeString(p.imageUrl || p.image || p.photoUrl).trim() || undefined;
  const price = Number.isFinite(Number(p.price ?? p.salePrice ?? p.unitPrice))
    ? Number(p.price ?? p.salePrice ?? p.unitPrice)
    : undefined;
  const isActive = typeof p.isActive === "boolean" ? p.isActive : p.isHidden ? false : true;
  const isAvailable = typeof p.isAvailable === "boolean" ? p.isAvailable : p.inStock === undefined ? true : !!p.inStock;

  return {
    id,
    storeId,
    sectionId,
    name,
    __searchText: buildSearchText(p),
    description: description || undefined,
    keywords: keywords.length ? keywords : undefined,
    barcode,
    category,
    price,
    isAvailable,
    isActive,
    unit,
    imageUrl,
  };
}

async function verifyFirebaseToken(req, res, next) {
  try {
    const auth = req.headers.authorization || "";
    const match = auth.match(/^Bearer\s+(.+)$/i);

    if (!match) {
      console.warn("auth failure", { reason: "missing_bearer", path: req.path, method: req.method });
      return res.status(401).json({ ok: false, error: "Missing Bearer token" });
    }

    const decoded = await admin.auth().verifyIdToken(match[1]);
    const userDoc = await db.collection("users").doc(decoded.uid).get();

    if (!userDoc.exists) {
      console.warn("auth failure", { reason: "profile_not_found", uid: decoded.uid, path: req.path });
      return res.status(403).json({ ok: false, error: "User profile not found" });
    }

    req.authUser = {
      uid: decoded.uid,
      email: decoded.email || "",
      ...(userDoc.data() || {}),
    };

    next();
  } catch (e) {
    console.warn("auth failure", {
      reason: "invalid_token",
      code: e?.code || undefined,
      message: String(e?.message || e),
      path: req.path,
    });
    return res.status(401).json({ ok: false, error: "Invalid token" });
  }
}

function ensureAdminOrOwner(req, res, next) {
  const role = req.authUser?.role;
  if (role === "admin" || role === "owner") return next();
  return res.status(403).json({ ok: false, error: "Only admin or owner allowed" });
}

function ensureAdminOnly(req, res, next) {
  const role = req.authUser?.role;
  if (role === "admin") return next();
  return res.status(403).json({ ok: false, error: "Only admin allowed" });
}

function ensureOwnerScope(req, res, next) {
  const role = req.authUser?.role;
  if (role === "admin") return next();

  const ownerStoreId = safeString(req.authUser?.ownerStoreId);
  const products = Array.isArray(req.body?.products) ? req.body.products : [];
  const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
  const storeId = safeString(req.body?.storeId);

  if (role !== "owner") {
    return res.status(403).json({ ok: false, error: "Only admin or owner allowed" });
  }

  if (!ownerStoreId) {
    return res.status(403).json({ ok: false, error: "Owner store not linked" });
  }

  if (products.length) {
    const bad = products.find((p) => safeString(p?.storeId) !== ownerStoreId);
    if (bad) {
      return res.status(403).json({ ok: false, error: "Owner can only sync own store products" });
    }
  }

  if (ids.length && storeId && storeId !== ownerStoreId) {
    return res.status(403).json({ ok: false, error: "Owner can only delete own store products" });
  }

  if (!products.length && !ids.length) {
    return res.status(400).json({ ok: false, error: "No products or ids provided" });
  }

  next();
}

function computeItemsTotal(order) {
  if (order && order.itemsTotal != null) return toNumber(order.itemsTotal);

  const lines = Array.isArray(order?.lines) ? order.lines : [];
  return lines.reduce((sum, l) => {
    const price = toNumber(l?.price);
    const qty =
      l?.qty != null ? toNumber(l.qty) :
      l?.weightKg != null ? toNumber(l.weightKg) :
      l?.kg != null ? toNumber(l.kg) :
      l?.quantity != null ? toNumber(l.quantity) : 1;

    return sum + price * qty;
  }, 0);
}

function computeDeliveryFee(order) {
  if (order && order.deliveryFee != null) return toNumber(order.deliveryFee);
  return 15;
}

function computeGrandTotal(order) {
  const delivery = computeDeliveryFee(order);

  if (order && order.total != null && order.deliveryFee != null) {
    return toNumber(order.total);
  }

  const itemsTotal = computeItemsTotal(order);
  return itemsTotal + delivery;
}

function getStoreLabel(order) {
  return order?.storeName || order?.storeTitle || order?.storeLabel || order?.storeId || "-";
}

function getLineNames(order, maxItems = 4) {
  const lines = Array.isArray(order?.lines) ? order.lines : [];
  const names = lines.map((l) => String(l?.name || "").trim()).filter(Boolean);
  if (!names.length) return "-";
  return names.slice(0, maxItems).join("، ") + (names.length > maxItems ? "..." : "");
}

function buildCustomerSummaryFromOrders(orders) {
  const list = Array.isArray(orders) ? orders.filter(Boolean) : [];
  const storeNames = unique(
    list
      .map((order) => getStoreLabel(order))
      .map((x) => safeString(x).trim())
      .filter(Boolean)
  );
  const productNames = unique(
    list.flatMap((order) => {
      const lines = Array.isArray(order?.lines) ? order.lines : [];
      return lines.map((line) => safeString(line?.name).trim()).filter(Boolean);
    })
  );

  return {
    storeLabel: storeNames.slice(0, 2).join("، ") + (storeNames.length > 2 ? "..." : "") || "المتجر",
    lineNames: productNames.slice(0, 6).join("، ") + (productNames.length > 6 ? "..." : "") || "-",
  };
}

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.use(express.json({ limit: "10mb" }));

app.get("/health", (_req, res) => {
  res.json({ ok: true, message: "Push server is running" });
});

app.get("/app/version", (_req, res) => {
  try {
    const latestVersionRaw = String(process.env.APP_LATEST_VERSION || "").trim();
    const parsedVersion = parseAppVersionConfig(latestVersionRaw);
    const playStoreUrl = String(process.env.APP_STORE_URL || "").trim();
    const message = String(process.env.APP_UPDATE_MESSAGE || "").trim();
    const forceUpdateRaw = String(process.env.APP_FORCE_UPDATE || "false").trim().toLowerCase();
    const forceUpdate = ["1", "true", "yes", "on"].includes(forceUpdateRaw);

    return res.json({
      ok: true,
      latestVersion: parsedVersion.versionName || latestVersionRaw,
      latestVersionName: parsedVersion.versionName || latestVersionRaw,
      latestVersionCode: parsedVersion.versionCode,
      rawLatestVersion: latestVersionRaw,
      forceUpdate,
      playStoreUrl,
      message,
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

app.get("/typesense/health", async (_req, res) => {
  try {
    const health = await typesense.health.retrieve();
    return res.json({ ok: true, health });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

app.post("/push/register-guest", async (req, res) => {
  try {
    const installationId = safeString(req.body?.installationId).trim();
    const deviceId = safeString(req.body?.deviceId).trim() || installationId;
    const expoToken = safeString(req.body?.expoToken || req.body?.token).trim();
    const deviceToken = safeString(req.body?.deviceToken).trim();
    const platform = safeString(req.body?.platform).trim() || "android";

    if (!installationId) {
      return res.status(400).json({ ok: false, error: "installationId required" });
    }

    if (!expoToken && !deviceToken) {
      return res.status(400).json({ ok: false, error: "expoToken or deviceToken required" });
    }

    const docId = installationId.startsWith("guest_") ? installationId : `guest_${installationId}`;
    const token = expoToken || deviceToken;
    const tokenType = expoToken ? "expo" : "fcm";

    await db.collection("pushTokens").doc(docId).set(
      {
        uid: docId,
        role: "guest",
        token,
        tokenType,
        expoToken: expoToken || null,
        deviceToken: deviceToken || null,
        platform,
        deviceId,
        guest: true,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    cleanupOldGuestTokens().catch(() => {});
    return res.json({ ok: true, uid: docId, deviceId });
  } catch (e) {
    console.error("register guest push error:", e);
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

app.post("/push/register-user", verifyFirebaseToken, async (req, res) => {
  try {
    const authUid = safeString(req.authUser?.uid).trim();
    const requestedUid = safeString(req.body?.uid).trim() || authUid;
    const deviceId = safeString(req.body?.deviceId).trim();
    const installationId = safeString(req.body?.installationId).trim();
    const expoToken = safeString(req.body?.expoToken || req.body?.token).trim();
    const deviceToken = safeString(req.body?.deviceToken).trim();
    const deviceType = safeString(req.body?.deviceType).trim();
    const platform = safeString(req.body?.platform).trim() || "android";

    if (!authUid || requestedUid !== authUid) {
      return res.status(403).json({ ok: false, error: "Cannot register token for another user" });
    }
    if (!deviceId) {
      return res.status(400).json({ ok: false, error: "deviceId required" });
    }
    if (!expoToken && !deviceToken) {
      return res.status(400).json({ ok: false, error: "expoToken or deviceToken required" });
    }

    const role = safeString(req.body?.role || req.authUser?.role || "customer").trim() || "customer";
    const ownerStoreId = safeString(req.body?.ownerStoreId || req.body?.storeId || req.authUser?.ownerStoreId).trim() || null;
    const token = expoToken || deviceToken;
    const tokenType = expoToken ? "expo" : "fcm";
    const deviceDocId = pushDeviceDocId(authUid, deviceId);

    const payload = {
      token,
      tokenType,
      expoToken: expoToken || null,
      deviceToken: deviceToken || null,
      fcmToken: deviceType === "fcm" ? deviceToken || null : null,
      deviceType: deviceType || null,
      uid: authUid,
      role,
      ownerStoreId,
      storeId: ownerStoreId,
      platform,
      deviceId,
      guest: false,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    await db.collection("pushTokens").doc(deviceDocId).set(payload, { merge: true });
    await db.collection("pushTokens").doc(authUid).set({ ...payload, primary: true }, { merge: true });

    await db.collection("users").doc(authUid).collection("sessions").doc(deviceId).set(
      {
        uid: authUid,
        deviceId,
        platform,
        role,
        ownerStoreId,
        expoToken: expoToken || null,
        deviceToken: deviceToken || null,
        lastSeenAt: admin.firestore.FieldValue.serverTimestamp(),
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        active: true,
      },
      { merge: true }
    );

    const deleteRefs = [];
    if (installationId) {
      const guestDocId = installationId.startsWith("guest_") ? installationId : `guest_${installationId}`;
      deleteRefs.push(db.collection("pushTokens").doc(guestDocId));
    }

    try {
      const guestSnap = await db.collection("pushTokens").where("role", "==", "guest").where("deviceId", "==", deviceId).get();
      guestSnap.docs.forEach((doc) => deleteRefs.push(doc.ref));
    } catch (e) {
      console.error("register-user guest cleanup query error:", e);
    }

    if (deleteRefs.length) {
      const batch = db.batch();
      const seen = new Set();
      for (const ref of deleteRefs) {
        if (seen.has(ref.path)) continue;
        seen.add(ref.path);
        batch.delete(ref);
      }
      await batch.commit();
    }

    cleanupOldGuestTokens().catch(() => {});
    return res.json({ ok: true, uid: authUid, deviceId, pushTokenDocId: deviceDocId });
  } catch (e) {
    console.error("register user push error:", e);
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

app.post("/sessions/logout-other-devices", verifyFirebaseToken, async (req, res) => {
  try {
    const uid = safeString(req.authUser?.uid).trim();
    const currentDeviceId = safeString(req.body?.deviceId).trim();
    if (!uid || !currentDeviceId) {
      return res.status(400).json({ ok: false, error: "deviceId required" });
    }

    let deletedSessions = 0;
    let deletedPushTokens = 0;

    const sessionsSnap = await db.collection("users").doc(uid).collection("sessions").get();
    let batch = db.batch();
    for (const doc of sessionsSnap.docs) {
      if (doc.id === currentDeviceId) continue;
      batch.delete(doc.ref);
      deletedSessions += 1;
    }
    if (deletedSessions) await batch.commit();

    const pushSnap = await db.collection("pushTokens").where("uid", "==", uid).get();
    batch = db.batch();
    for (const doc of pushSnap.docs) {
      const data = doc.data() || {};
      const docDeviceId = safeString(data.deviceId).trim();
      if (doc.id === uid || docDeviceId === currentDeviceId) continue;
      batch.delete(doc.ref);
      deletedPushTokens += 1;
    }
    if (deletedPushTokens) await batch.commit();

    return res.json({ ok: true, deletedSessions, deletedPushTokens, keptDeviceId: currentDeviceId });
  } catch (e) {
    console.error("logout other devices error:", e);
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

app.post("/sessions/logout-current-device", verifyFirebaseToken, async (req, res) => {
  try {
    const uid = safeString(req.authUser?.uid).trim();
    const deviceId = safeString(req.body?.deviceId).trim();
    if (!uid || !deviceId) {
      return res.status(400).json({ ok: false, error: "deviceId required" });
    }

    let deletedPushTokens = 0;
    const batch = db.batch();
    batch.delete(db.collection("users").doc(uid).collection("sessions").doc(deviceId));
    batch.delete(db.collection("pushTokens").doc(pushDeviceDocId(uid, deviceId)));
    deletedPushTokens += 1;

    const legacyRef = db.collection("pushTokens").doc(uid);
    const legacyDoc = await legacyRef.get();
    if (legacyDoc.exists && safeString(legacyDoc.data()?.deviceId).trim() === deviceId) {
      batch.delete(legacyRef);
      deletedPushTokens += 1;
    }

    await batch.commit();
    return res.json({ ok: true, deletedPushTokens });
  } catch (e) {
    console.error("logout current device error:", e);
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});


async function sendPush(tokens, title, body, data = {}) {
  const cleanTokens = unique(tokens).map((t) => safeString(t).trim()).filter((t) => t.length > 20);
  const expoTokens = cleanTokens.filter((t) => isExpoToken(t));
  const fcmTokens = cleanTokens.filter((t) => t && !isExpoToken(t));
  const notificationType = String(data?.type || "");
  const channelId = ["new_order", "status_change", "driver_accepted", "checkout_summary"].includes(notificationType)
    ? "orders"
    : "default";

  const summary = { attempted: cleanTokens.length, expoOk: 0, expoError: 0, fcmOk: 0, fcmError: 0, invalid: 0, deadTokens: [] };
  console.log("sendPush routing", {
    total: cleanTokens.length,
    expo: expoTokens.length,
    fcm: fcmTokens.length,
    type: notificationType,
  });

  if (expoTokens.length) {
    const messages = [];
    for (const token of expoTokens) {
      if (!Expo.isExpoPushToken(token)) {
        summary.invalid += 1;
        console.warn("Invalid Expo token skipped", { tokenStart: token.slice(0, 24), type: notificationType });
        continue;
      }
      messages.push({
        to: token,
        sound: "default",
        title,
        body,
        data,
        priority: "high",
        channelId,
      });
    }

    if (messages.length) {
      const chunks = expo.chunkPushNotifications(messages);
      const ticketIds = [];
      const ticketToken = new Map();
      for (const chunk of chunks) {
        try {
          const tickets = await expo.sendPushNotificationsAsync(chunk);
          console.log("Expo push tickets", tickets);
          (tickets || []).forEach((ticket, idx) => {
            const token = chunk[idx]?.to;
            if (ticket?.status === "ok" && ticket?.id) {
              ticketIds.push(ticket.id);
              if (token) ticketToken.set(ticket.id, token);
              summary.expoOk += 1;
            }
            if (ticket?.status === "error") {
              summary.expoError += 1;
              console.error("Expo push ticket error", ticket);
              if (token && isTokenNotRegisteredErrorCode(ticket?.details?.error || ticket?.message)) {
                summary.deadTokens.push(token);
                deletePushTokenEverywhere(token).catch((e) => console.error("prune dead Expo token error:", e));
              }
            }
          });
        } catch (e) {
          summary.expoError += chunk.length;
          console.error("Expo push send error:", e);
        }
      }

      if (ticketIds.length) {
        setTimeout(async () => {
          try {
            for (const receiptIdChunk of expo.chunkPushNotificationReceiptIds(ticketIds)) {
              const receipts = await expo.getPushNotificationReceiptsAsync(receiptIdChunk);
              console.log("Expo push receipts", receipts);
              const errors = Object.entries(receipts || {})
                .filter(([, receipt]) => receipt?.status === "error")
                .map(([id, receipt]) => ({ id, ...receipt }));
              if (errors.length) {
                console.error("Expo push receipt errors:", errors);
                for (const error of errors) {
                  if (isTokenNotRegisteredErrorCode(error?.details?.error || error?.message)) {
                    const deadToken = ticketToken.get(error.id);
                    if (deadToken) {
                      const deleted = await deletePushTokenEverywhere(deadToken);
                      console.log("Removed dead Expo token", { tokenStart: deadToken.slice(0, 24), deleted });
                    }
                  }
                }
              }
            }
          } catch (e) {
            console.error("Expo receipt check error:", e);
          }
        }, 5000);
      }
    }
  }

  if (fcmTokens.length) {
    try {
      const dataStr = Object.fromEntries(
        Object.entries(data || {}).map(([k, v]) => [
          k,
          typeof v === "string" ? v : JSON.stringify(v),
        ])
      );

      const response = await admin.messaging().sendEachForMulticast({
        tokens: fcmTokens,
        notification: { title, body },
        data: dataStr,
        android: {
          priority: "high",
          notification: { channelId },
        },
      });

      summary.fcmOk += response.successCount;
      summary.fcmError += response.failureCount;
      console.log("FCM push result", {
        success: response.successCount,
        failure: response.failureCount,
      });

      const errors = [];
      response.responses.forEach((r, index) => {
        if (!r.success) {
          errors.push({
            tokenStart: fcmTokens[index]?.slice(0, 24),
            index,
            code: r.error?.code,
            message: r.error?.message,
          });
        }
      });
      if (errors.length) {
        console.error("FCM push response errors:", errors);
        for (const error of errors) {
          if (isTokenNotRegisteredErrorCode(error.code || error.message)) {
            const badToken = fcmTokens[error.index];
            deletePushTokenEverywhere(badToken).then((deleted) => {
              if (deleted) console.log("Removed stale FCM token", { tokenStart: badToken?.slice(0, 24), deleted });
            }).catch((e) => console.error("remove stale FCM token error:", e));
          }
        }
      }
    } catch (e) {
      summary.fcmError += fcmTokens.length;
      console.error("FCM push send error:", e);
    }
  }
  return summary;
}


async function sendToRecipient(recipient, title, body, data = {}) {
  const payload = {
    ...data,
    statusKey: normalizeStatusKey(data?.statusKey || data?.status || data?.newStatus),
    routeHint: data?.routeHint || getRouteHintForNotification(data?.type, data),
    audience: recipient.role || data?.audience || "",
    recipientRole: recipient.role || data?.recipientRole || "",
    recipientUid: recipient.uid,
    recipientStoreId: recipient.storeId || data?.recipientStoreId || "",
  };
  const isIos = recipient.platform === "ios";
  const usable = (t) => t && !(isIos && !isExpoToken(t)); // never FCM an APNs-only token
  if (!usable(recipient.token)) {
    console.warn("skip non-Expo iOS token (APNs via FCM would fail)", { uid: recipient.uid });
    if (usable(recipient.fallbackToken)) return sendPush([recipient.fallbackToken], title, body, payload);
    return { attempted: 0, expoOk: 0, expoError: 0, fcmOk: 0, fcmError: 0, invalid: 1, deadTokens: [], skippedIosApns: 1 };
  }
  const first = await sendPush([recipient.token], title, body, payload);
  const delivered = (first?.expoOk || 0) + (first?.fcmOk || 0);
  if (!delivered && usable(recipient.fallbackToken) && recipient.fallbackToken !== recipient.token) {
    console.log("fallback token attempt", { uid: recipient.uid });
    const second = await sendPush([recipient.fallbackToken], title, body, payload);
    return {
      attempted: (first?.attempted || 0) + (second?.attempted || 0),
      expoOk: (first?.expoOk || 0) + (second?.expoOk || 0),
      expoError: (first?.expoError || 0) + (second?.expoError || 0),
      fcmOk: (first?.fcmOk || 0) + (second?.fcmOk || 0),
      fcmError: (first?.fcmError || 0) + (second?.fcmError || 0),
      invalid: (first?.invalid || 0) + (second?.invalid || 0),
      deadTokens: [...(first?.deadTokens || []), ...(second?.deadTokens || [])],
      fallbackUsed: true,
    };
  }
  return first;
}

function mergeSummaries(list) {
  const out = { attempted: 0, expoOk: 0, expoError: 0, fcmOk: 0, fcmError: 0, invalid: 0, delivered: 0, failed: 0 };
  for (const x of list || []) {
    if (!x) continue;
    out.attempted += x.attempted || 0;
    out.expoOk += x.expoOk || 0;
    out.expoError += x.expoError || 0;
    out.fcmOk += x.fcmOk || 0;
    out.fcmError += x.fcmError || 0;
    out.invalid += x.invalid || 0;
  }
  out.delivered = out.expoOk + out.fcmOk;
  out.failed = out.expoError + out.fcmError + out.invalid;
  return out;
}

async function sendPushRecipients(recipients, title, body, data = {}) {
  const list = uniqueRecipients(recipients || []);
  const settled = await Promise.allSettled(list.map((r) => sendToRecipient(r, title, body, data)));
  return mergeSummaries(settled.map((x) => (x.status === "fulfilled" ? x.value : null)));
}

async function saveNotificationForRecipient(recipient, title, body, data = {}) {
  const uid = safeString(recipient?.uid).trim();
  if (!uid || safeString(recipient?.role).trim().toLowerCase() === "guest") return null;

  const payload = {
    ...data,
    statusKey: normalizeStatusKey(data?.statusKey || data?.status || data?.newStatus),
    routeHint: data?.routeHint || getRouteHintForNotification(data?.type, data),
    audience: recipient?.role || data?.audience || "",
    recipientRole: recipient?.role || data?.recipientRole || "",
    recipientUid: uid,
    recipientStoreId: recipient?.storeId || data?.recipientStoreId || "",
  };

  const ref = db.collection("users").doc(uid).collection("notifications").doc();
  await ref.set({
    id: ref.id,
    title: String(title || "إشعار جديد"),
    body: String(body || ""),
    data: payload,
    type: String(payload?.type || "general"),
    orderId: payload?.orderId ? String(payload.orderId) : null,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    openedAt: null,
    source: "server",
  }, { merge: true });

  return ref.id;
}

async function sendPushRecipientsWithInbox(recipients, title, body, data = {}) {
  const list = uniqueRecipients(recipients || []);
  const settled = await Promise.allSettled(
    list.map(async (recipient) => {
      const notificationId = await saveNotificationForRecipient(recipient, title, body, data).catch((e) => {
        console.error("saveNotificationForRecipient error:", e);
        return null;
      });
      return sendToRecipient(recipient, title, body, {
        ...data,
        notificationId: notificationId || safeString(data?.notificationId || ""),
        storeInInbox: true,
      });
    })
  );
  return mergeSummaries(settled.map((x) => (x.status === "fulfilled" ? x.value : null)));
}

async function getUserPushRecipients(uid, role, storeId) {
  const safeUid = safeString(uid).trim();
  if (!safeUid) return [];

  const docs = [];
  try {
    const legacyDoc = await db.collection("pushTokens").doc(safeUid).get();
    if (legacyDoc.exists) docs.push(legacyDoc);
  } catch (e) {
    console.error("getUserPushRecipients legacy error:", e);
  }

  try {
    const snap = await db.collection("pushTokens").where("uid", "==", safeUid).get();
    for (const doc of snap.docs) {
      if (!docs.find((x) => x.id === doc.id)) docs.push(doc);
    }
  } catch (e) {
    console.error("getUserPushRecipients query error:", e);
  }

  return docsToRecipients(docs, role, storeId);
}

async function getTokensForOrder(orderDoc) {
  const order = orderDoc.data();
  const storeId = order?.storeId;
  const customerUid = order?.customerUid;
  const driverUid = order?.driverUid;

  const adminsSnap = await db.collection("pushTokens").where("role", "==", "admin").get();
  const adminRecipients = docsToRecipients(adminsSnap.docs, "admin");

  const storeIds = unique([
    storeId,
    ...(Array.isArray(order?.storeIds) ? order.storeIds : []),
  ].map((x) => safeString(x).trim()).filter(Boolean));
  let ownerRecipients = [];
  for (const sid of storeIds) {
    const ownersSnap = await db
      .collection("pushTokens")
      .where("role", "==", "owner")
      .where("ownerStoreId", "==", sid)
      .get();
    let found = docsToRecipients(ownersSnap.docs, "owner", sid);
    if (!found.length) {
      const ownersByStoreSnap = await db
        .collection("pushTokens")
        .where("role", "==", "owner")
        .where("storeId", "==", sid)
        .get();
      found = docsToRecipients(ownersByStoreSnap.docs, "owner", sid);
    }
    ownerRecipients = uniqueRecipients([...ownerRecipients, ...found]);
  }
  // Also honour explicit ownerUid on the order, if present.
  if (order?.ownerUid) {
    const byUid = await getUserPushRecipients(order.ownerUid, "owner", storeId);
    ownerRecipients = uniqueRecipients([...ownerRecipients, ...byUid]);
  }

  const driversSnap = await db.collection("pushTokens").where("role", "==", "driver").get();
  const driverRecipients = docsToRecipients(driversSnap.docs, "driver");

  let assignedDriverRecipients = [];
  if (driverUid) {
    assignedDriverRecipients = await getUserPushRecipients(driverUid, "driver");
  }

  let customerRecipients = [];
  if (customerUid) {
    customerRecipients = await getUserPushRecipients(customerUid, "customer");
  }

  return {
    adminRecipients,
    ownerRecipients,
    driverRecipients,
    assignedDriverRecipients,
    customerRecipients,
    order,
  };
}

app.post(
  "/typesense/sync-store",
  verifyFirebaseToken,
  ensureAdminOrOwner,
  async (req, res) => {
    try {
      const { storeId } = req.body || {};
      const safeStoreId = safeString(storeId).trim();

      if (!safeStoreId) {
        return res.status(400).json({ ok: false, error: "storeId required" });
      }

      if (req.authUser?.role === "owner") {
        const ownerStoreId = safeString(req.authUser?.ownerStoreId).trim();
        if (!ownerStoreId) {
          return res.status(403).json({ ok: false, error: "Owner store not linked" });
        }
        if (ownerStoreId !== safeStoreId) {
          return res.status(403).json({ ok: false, error: "Owner can only sync own store products" });
        }
      }

      const storeProductsRef = db.collection("stores").doc(safeStoreId).collection("products");
      let snap = await storeProductsRef.get();

      if (snap.empty) {
        snap = await db.collection("products").where("storeId", "==", safeStoreId).get();
      }

      if (snap.empty) {
        return res.json({ ok: true, message: "No products found", count: 0, storeId: safeStoreId });
      }

      const docs = snap.docs
        .map((d) => normalizeProductDoc({ id: d.id, storeId: safeStoreId, ...d.data() }))
        .filter(Boolean);

      if (!docs.length) {
        return res.json({ ok: true, message: "No valid products found", count: 0, storeId: safeStoreId });
      }

      const result = await typesense
        .collections(TYPESENSE_COLLECTION)
        .documents()
        .import(docs, { action: "upsert", dirty_values: "coerce_or_reject" });

      return res.json({
        ok: true,
        storeId: safeStoreId,
        count: docs.length,
        result,
      });
    } catch (e) {
      console.error("sync-store error:", e);
      return res.status(500).json({ ok: false, error: String(e?.message || e) });
    }
  }
);

app.post(
  "/typesense/products/delete-batch",
  verifyFirebaseToken,
  ensureAdminOrOwner,
  ensureOwnerScope,
  async (req, res) => {
    try {
      const ids = Array.isArray(req.body?.ids)
        ? req.body.ids.map((x) => safeString(x)).filter(Boolean)
        : [];

      if (!ids.length) {
        return res.status(400).json({ ok: false, error: "No ids provided" });
      }

      const results = [];
      for (const id of ids) {
        try {
          const deleted = await typesense.collections(TYPESENSE_COLLECTION).documents(id).delete();
          results.push({ id, ok: true, deleted });
        } catch (e) {
          results.push({ id, ok: false, error: String(e?.message || e) });
        }
      }

      return res.json({ ok: true, count: ids.length, results });
    } catch (e) {
      console.error("/typesense/products/delete-batch error:", e);
      return res.status(500).json({ ok: false, error: String(e?.message || e) });
    }
  }
);

const NOTIFY_CLAIM_TTL_MS = 10 * 60 * 1000; // same as Firebase trigger

async function claimNewOrderNotification(orderId) {
  const ref = db.collection("orders").doc(String(orderId));
  return db.runTransaction(async (tx) => {
    const fresh = await tx.get(ref);
    if (!fresh.exists) return { claimed: false, reason: "order_not_found" };
    const d = fresh.data() || {};
    if (d.notifiedNewOrderAt) return { claimed: false, reason: "already_notified" };
    const claimAt = d.notifiedNewOrderClaimAt?.toMillis?.() || 0;
    if (claimAt && Date.now() - claimAt < NOTIFY_CLAIM_TTL_MS) {
      return { claimed: false, reason: "already_claimed" };
    }
    tx.update(ref, {
      notifiedNewOrderClaimAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return { claimed: true };
  });
}

async function finishNewOrderNotification(orderId, ok) {
  const ref = db.collection("orders").doc(String(orderId));
  if (ok) {
    await ref.update({
      notifiedNewOrderAt: admin.firestore.FieldValue.serverTimestamp(),
      notifiedNewOrderClaimAt: admin.firestore.FieldValue.delete(),
    });
  } else {
    await ref.update({
      notifiedNewOrderClaimAt: admin.firestore.FieldValue.delete(),
    }).catch(() => {});
  }
}

app.post("/notify/new-order", verifyFirebaseToken, async (req, res) => {
  let claimedOrderId = null;
  try {
    const {
      orderId,
      deliveryFee: deliveryFeeFromClient,
      itemsTotal: itemsTotalFromClient,
      grandTotal: grandTotalFromClient,
    } = req.body || {};

    if (!orderId) {
      return res.status(400).json({ ok: false, error: "orderId required" });
    }

    if (shouldSkipRecentNotification('new_order', orderId)) {
      return res.json({ ok: true, skipped: true, reason: 'duplicate_new_order' });
    }

    const claim = await claimNewOrderNotification(orderId);
    if (!claim.claimed) {
      console.log("/notify/new-order skipped", { orderId, reason: claim.reason });
      return res.json({ ok: true, skipped: true, reason: claim.reason });
    }
    claimedOrderId = orderId;

    const orderDoc = await db.collection("orders").doc(orderId).get();
    if (!orderDoc.exists) {
      return res.status(404).json({ ok: false, error: "order not found" });
    }

    const orderData = orderDoc.data() || {};
    const requesterUid = safeString(req.authUser?.uid);
    const requesterRole = safeString(req.authUser?.role);
    const orderCustomerUid = safeString(orderData.customerUid || orderData.customer?.uid);

    if (requesterRole === "customer" && requesterUid && orderCustomerUid && requesterUid !== orderCustomerUid) {
      return res.status(403).json({ ok: false, error: "Customer can only notify for own order" });
    }

    const { adminRecipients, ownerRecipients, driverRecipients, customerRecipients, order } = await getTokensForOrder(orderDoc);

    const customer = order?.customer || {};
    const storeLabel = getStoreLabel(order);
    const lineNames = getLineNames(order);

    const itemsTotal =
      itemsTotalFromClient != null ? toNumber(itemsTotalFromClient) : computeItemsTotal(order);
    const deliveryFee =
      deliveryFeeFromClient != null ? toNumber(deliveryFeeFromClient) : computeDeliveryFee(order);
    const grandTotal =
      grandTotalFromClient != null ? toNumber(grandTotalFromClient) : itemsTotal + deliveryFee;

    const orderLabel = order?.orderNo || "#" + orderId;

    const titleOwner = `🛒 طلب جديد ${orderLabel}`;
    const bodyOwner =
      `الزبون: ${customer.fullName || "زبون"} | الهاتف: ${customer.phone || "-"} | ` +
      `الأصناف: ${lineNames}`;

    const titleAdmin = `🛎️ طلب جديد ${orderLabel}`;
    const bodyAdmin =
      `المتجر: ${storeLabel} | الزبون: ${customer.fullName || "زبون"} | الهاتف: ${customer.phone || "-"} | ` +
      `الأصناف: ${lineNames}`;

    const titleDriver = `🚚 طلب جديد متاح`;
    const bodyDriver =
      `المتجر: ${storeLabel} | الزبون: ${customer.fullName || "زبون"} | العنوان: ${customer.address || "-"} | ` +
      `الإجمالي: ${grandTotal.toFixed(2)}₪`;

    const titleCustomer = `✅ تم استلام طلبك ${orderLabel}`;
    const bodyCustomer =
      `المتجر: ${storeLabel} | الأصناف: ${lineNames} | ` +
      `الإجمالي: ${grandTotal.toFixed(2)}₪`;

    console.log("/notify/new-order", { orderId, admin: adminRecipients.length, owner: ownerRecipients.length, driver: driverRecipients.length, customer: customerRecipients.length });
    const groupJobs = [
      ["admin", adminRecipients, titleAdmin, bodyAdmin],
      ["owner", ownerRecipients, titleOwner, bodyOwner],
      ["customer", customerRecipients, titleCustomer, bodyCustomer],
      ["driver", driverRecipients, titleDriver, bodyDriver],
    ];
    const settled = await Promise.allSettled(
      groupJobs.map(([, recipients, title, body]) =>
        sendPushRecipientsWithInbox(recipients, title, body, { type: "new_order", orderId, routeHint: "order_details" })
      )
    );
    const delivery = {};
    groupJobs.forEach(([name], i) => {
      delivery[name] = settled[i].status === "fulfilled"
        ? settled[i].value
        : { attempted: 0, delivered: 0, failed: 1, error: String(settled[i].reason?.message || settled[i].reason) };
    });
    console.log("/notify/new-order delivery", { orderId, delivery });

    await finishNewOrderNotification(orderId, true);
    claimedOrderId = null;
    markRecentNotification('new_order', orderId);

    return res.json({
      ok: true,
      counts: {
        admin: adminRecipients.length,
        owner: ownerRecipients.length,
        driver: driverRecipients.length,
        customer: customerRecipients.length,
      },
      delivery,
    });
  } catch (e) {
    if (claimedOrderId) await finishNewOrderNotification(claimedOrderId, false);
    console.error("/notify/new-order error", { error: String(e?.message || e) });
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

app.post("/notify/customer-checkout-summary", verifyFirebaseToken, async (req, res) => {
  try {
    const {
      customerUid,
      orderIds = [],
      itemsTotal,
      deliveryFee,
      grandTotal,
      storesCount,
    } = req.body || {};

    if (!customerUid) {
      return res.status(400).json({ ok: false, error: "customerUid required" });
    }

    const requesterUid = safeString(req.authUser?.uid);
    const requesterRole = safeString(req.authUser?.role);
    if (requesterRole === "customer" && requesterUid !== safeString(customerUid)) {
      return res.status(403).json({ ok: false, error: "Customer can only notify own checkout summary" });
    }

    const checkoutKey = `${customerUid}::${Array.isArray(orderIds) ? orderIds.join(',') : ''}`;
    if (shouldSkipRecentNotification('checkout_summary', checkoutKey)) {
      return res.json({ ok: true, skipped: true, reason: 'duplicate_checkout_summary' });
    }

    const customerDoc = await db.collection("pushTokens").doc(customerUid).get();
    if (!customerDoc.exists) {
      return res.status(404).json({ ok: false, error: "customer push token not found" });
    }

    const token = pickBestToken(customerDoc.data());
    console.log("/notify/customer-checkout-summary", { customerUid, hasToken: !!token });
    if (!token) {
      return res.status(404).json({ ok: false, error: "customer token missing" });
    }

    const safeItemsTotal = toNumber(itemsTotal);
    const safeDeliveryFee = deliveryFee != null ? toNumber(deliveryFee) : 15;
    const safeGrandTotal =
      grandTotal != null ? toNumber(grandTotal) : safeItemsTotal + safeDeliveryFee;

    const count = toNumber(storesCount) || (Array.isArray(orderIds) ? orderIds.length : 1);

    let orders = [];
    if (Array.isArray(orderIds) && orderIds.length) {
      const docs = await Promise.all(orderIds.map((id) => db.collection("orders").doc(String(id)).get().catch(() => null)));
      orders = docs.filter((doc) => doc?.exists).map((doc) => doc.data() || {});
    }

    const summary = buildCustomerSummaryFromOrders(orders);
    const title = count > 1 ? "✅ تم استلام طلباتك" : "✅ تم استلام طلبك";
    const body =
      `الأصناف: ${summary.lineNames} | ` +
      `قيمة المنتجات: ${safeItemsTotal.toFixed(2)}₪ | ` +
      `أجرة التوصيل: ${safeDeliveryFee.toFixed(2)}₪ | ` +
      `الإجمالي: ${safeGrandTotal.toFixed(2)}₪`;

    await sendPush([token], title, body, {
      type: "checkout_summary",
      audience: "customer",
      recipientRole: "customer",
      recipientUid: customerUid,
      customerUid,
      orderIds,
      orderId: orderIds?.[0] ? String(orderIds[0]) : "",
      storeLabel: summary.storeLabel,
      lineNames: summary.lineNames,
      itemsTotal: String(safeItemsTotal),
      deliveryFee: String(safeDeliveryFee),
      grandTotal: String(safeGrandTotal),
      routeHint: "order_details",
    });

    markRecentNotification('checkout_summary', checkoutKey);
    return res.json({ ok: true, sent: 1 });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

app.post("/notify/status-change", verifyFirebaseToken, async (req, res) => {
  try {
    const { orderId, status, newStatus } = req.body || {};
    const finalStatus = status || newStatus;

    if (!orderId || !finalStatus) {
      return res.status(400).json({ ok: false, error: "orderId + status required" });
    }

    if (shouldSkipRecentNotification('status_change', `${orderId}::${finalStatus}`)) {
      return res.json({ ok: true, skipped: true, reason: 'duplicate_status_change' });
    }

    const orderDoc = await db.collection("orders").doc(orderId).get();
    if (!orderDoc.exists) {
      return res.status(404).json({ ok: false, error: "order not found" });
    }

    const { adminRecipients, ownerRecipients, customerRecipients, assignedDriverRecipients, order } =
      await getTokensForOrder(orderDoc);

    const storeLabel = getStoreLabel(order);
    const orderLabel = order?.orderNo || "#" + orderId;

    console.log("/notify/status-change", { orderId, admin: adminRecipients.length, owner: ownerRecipients.length, customer: customerRecipients.length, driver: assignedDriverRecipients.length, status: finalStatus });
    await sendPushRecipientsWithInbox(customerRecipients, "🔄 تحديث على طلبك", `طلبك ${orderLabel} من ${storeLabel} أصبح: ${finalStatus}`, {
      type: "status_change",
      orderId,
      status: finalStatus,
      statusKey: normalizeStatusKey(finalStatus),
      routeHint: getRouteHintForNotification("status_change", { status: finalStatus }),
    });
    await sendPushRecipientsWithInbox(ownerRecipients, "🏪 تحديث حالة طلب المتجر", `الطلب ${orderLabel} في ${storeLabel} أصبح: ${finalStatus}`, {
      type: "status_change",
      orderId,
      status: finalStatus,
      statusKey: normalizeStatusKey(finalStatus),
      routeHint: getRouteHintForNotification("status_change", { status: finalStatus }),
    });
    await sendPushRecipientsWithInbox(adminRecipients, "🧑‍💼 تحديث حالة طلب", `الطلب ${orderLabel} | المتجر: ${storeLabel} | الحالة: ${finalStatus}`, {
      type: "status_change",
      orderId,
      status: finalStatus,
      statusKey: normalizeStatusKey(finalStatus),
      routeHint: getRouteHintForNotification("status_change", { status: finalStatus }),
    });
    await sendPushRecipientsWithInbox(assignedDriverRecipients, "🚚 تحديث حالة الطلب المكلف به", `الطلب ${orderLabel} | الحالة الجديدة: ${finalStatus}`, {
      type: "status_change",
      orderId,
      status: finalStatus,
      statusKey: normalizeStatusKey(finalStatus),
      routeHint: getRouteHintForNotification("status_change", { status: finalStatus }),
    });

    markRecentNotification('status_change', `${orderId}::${finalStatus}`);
    return res.json({
      ok: true,
      counts: {
        admin: adminRecipients.length,
        owner: ownerRecipients.length,
        customer: customerRecipients.length,
        driver: assignedDriverRecipients.length,
      },
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

app.post("/notify/driver-accepted", verifyFirebaseToken, async (req, res) => {
  try {
    const { orderId, driverUid } = req.body || {};

    if (!orderId) {
      return res.status(400).json({ ok: false, error: "orderId required" });
    }

    const requesterUid = safeString(req.authUser?.uid);
    const requesterRole = safeString(req.authUser?.role);
    const effectiveDriverUid = safeString(driverUid || requesterUid);

    if (requesterRole === "driver" && effectiveDriverUid !== requesterUid) {
      return res.status(403).json({ ok: false, error: "Driver can only notify using own uid" });
    }

    const orderDoc = await db.collection("orders").doc(orderId).get();
    if (!orderDoc.exists) {
      return res.status(404).json({ ok: false, error: "order not found" });
    }

    const { adminRecipients, ownerRecipients, customerRecipients, order } = await getTokensForOrder(orderDoc);

    let driverName = "السائق";
    if (effectiveDriverUid) {
      try {
        const driverUserDoc = await db.collection("users").doc(effectiveDriverUid).get();
        if (driverUserDoc.exists) {
          const d = driverUserDoc.data() || {};
          driverName = d.displayName || d.fullName || d.name || driverName;
        }
      } catch {}
    }

    const title = "🚚 تم استلام الطلب من السائق";
    const body = `الطلب: ${order?.orderNo || "#" + orderId} | السائق: ${driverName}`;

    await sendPushRecipients(customerRecipients, "🚚 السائق استلم طلبك", `طلبك ${order?.orderNo || "#" + orderId} استلمه ${driverName}`, {
      type: "driver_accepted",
      orderId,
      driverUid: effectiveDriverUid || "",
      routeHint: "order_details",
    });
    await sendPushRecipients(ownerRecipients, "🏪 تم استلام الطلب من السائق", `الطلب ${order?.orderNo || "#" + orderId} استلمه ${driverName}`, {
      type: "driver_accepted",
      orderId,
      driverUid: effectiveDriverUid || "",
      routeHint: "order_details",
    });
    await sendPushRecipients(adminRecipients, "🧑‍💼 السائق استلم الطلب", `الطلب ${order?.orderNo || "#" + orderId} استلمه ${driverName}`, {
      type: "driver_accepted",
      orderId,
      driverUid: effectiveDriverUid || "",
      routeHint: "order_details",
    });

    return res.json({
      ok: true,
      counts: {
        admin: adminRecipients.length,
        owner: ownerRecipients.length,
        customer: customerRecipients.length,
      },
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

function normalizeBroadcastRole(input) {
  const value = safeString(input).trim().toLowerCase();
  if (!value || value === "all" || value === "users" || value === "everyone") return "all";
  if (["customer", "customers"].includes(value)) return "customer";
  if (["owner", "owners", "store_owner", "store-owners"].includes(value)) return "owner";
  if (["driver", "drivers"].includes(value)) return "driver";
  if (["admin", "admins", "administrator", "administrators"].includes(value)) return "admin";
  return value;
}

async function handleBroadcastNotification(req, res) {
  try {
    const { title, body, role, target } = req.body || {};
    const finalRole = normalizeBroadcastRole(role || target || "all");

    if (!title || !body) {
      return res.status(400).json({ ok: false, error: "title + body required" });
    }

    let snap;
    if (finalRole === "all") {
      snap = await db.collection("pushTokens").get();
    } else {
      snap = await db.collection("pushTokens").where("role", "==", finalRole).get();
    }

    const recipients = uniqueRecipients(
      snap.docs.map((d) => ({
        uid: d.id,
        token: pickBestToken(d.data()),
        role: safeString(d.data()?.role || finalRole || ""),
        storeId: safeString(d.data()?.ownerStoreId || d.data()?.storeId || ""),
      })).filter((item) => item.token)
    );

    await sendPushRecipientsWithInbox(recipients, title, body, {
      type: "broadcast",
      role: finalRole,
    });

    return res.json({ ok: true, sent: recipients.length, role: finalRole });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
}

app.post("/notify/broadcast", verifyFirebaseToken, ensureAdminOnly, handleBroadcastNotification);
app.post("/notify/all", verifyFirebaseToken, ensureAdminOnly, handleBroadcastNotification);
app.post("/notify-all", verifyFirebaseToken, ensureAdminOnly, handleBroadcastNotification);

const port = Number(process.env.PORT || 3000);

function parseAnyTimestamp(value) {
  if (!value) return 0;
  if (typeof value?.toMillis === "function") {
    try { return value.toMillis(); } catch {}
  }
  if (typeof value?.toDate === "function") {
    try { return value.toDate().getTime(); } catch {}
  }
  if (typeof value?.seconds === "number") return value.seconds * 1000;
  if (typeof value?._seconds === "number") return value._seconds * 1000;
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

app.post("/orders/delete-by-customer", verifyFirebaseToken, async (req, res) => {
  try {
    const { orderId, customerUid, createdAt: clientCreatedAt, updatedAt: clientUpdatedAt } = req.body || {};
    const authUid = safeString(req.authUser?.uid);

    if (!authUid) {
      return res.status(401).json({ ok: false, error: "Unauthorized" });
    }

    if (!orderId || !customerUid) {
      return res.status(400).json({ ok: false, error: "orderId + customerUid required" });
    }

    if (String(customerUid) !== authUid) {
      return res.status(403).json({ ok: false, error: "رمز الدخول لا يخص هذا المستخدم" });
    }

    const orderRef = db.collection("orders").doc(String(orderId));
    const orderDoc = await orderRef.get();
    if (!orderDoc.exists) {
      return res.status(404).json({ ok: false, error: "order not found" });
    }

    const order = orderDoc.data() || {};
    if (String(order.customerUid || "") !== String(customerUid)) {
      return res.status(403).json({ ok: false, error: "ليس لديك صلاحية حذف هذا الطلب" });
    }

    const status = String(order.status || "").trim();
    if (["مُسلّم", "مسلم", "ملغي", "delivered", "completed", "cancelled"].includes(status)) {
      return res.status(400).json({ ok: false, error: "لا يمكن حذف هذا الطلب بعد الآن" });
    }

    const createdAtMs = parseAnyTimestamp(order.createdAt) || parseAnyTimestamp(clientCreatedAt) || parseAnyTimestamp(order.updatedAt) || parseAnyTimestamp(clientUpdatedAt) || parseAnyTimestamp(orderDoc.createTime) || parseAnyTimestamp(orderDoc.updateTime);

    if (!createdAtMs) {
      return res.status(400).json({ ok: false, error: "تعذر التحقق من وقت الطلب" });
    }

    const elapsedMs = Date.now() - createdAtMs;
    if (elapsedMs < 0) {
      return res.status(400).json({ ok: false, error: "وقت الطلب غير صالح" });
    }
    if (elapsedMs > 3 * 60 * 1000) {
      return res.status(400).json({ ok: false, error: "انتهت مهلة حذف الطلب بعد 3 دقائق" });
    }

    await orderRef.delete();
    return res.json({ ok: true, deleted: true, orderId: String(orderId) });
  } catch (e) {
    console.error("/orders/delete-by-customer error:", e);
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});
app.listen(port, "0.0.0.0", () => {
  console.log("Push server running on port", port);
});