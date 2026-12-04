const MEDIA_ORIGIN = "https://download.photos-by-elie.com";
const MEDIA_PATH_PREFIX = "/media/";
const DEFAULT_TTL_SECONDS = 4 * 60 * 60;
const textEncoder = new TextEncoder();

const timingSafeEqual = (left, right) => {
  const a = String(left || "");
  const b = String(right || "");
  let diff = a.length ^ b.length;
  const max = Math.max(a.length, b.length);
  for (let index = 0; index < max; index += 1) {
    diff |= (a.charCodeAt(index) || 0) ^ (b.charCodeAt(index) || 0);
  }
  return diff === 0;
};

const toHex = (buffer) => [...new Uint8Array(buffer)]
  .map((byte) => byte.toString(16).padStart(2, "0"))
  .join("");

const importHmacKey = async (secret) => {
  const cleanSecret = String(secret || "").trim();
  if (!cleanSecret) throw new Error("Real-estate media capability requires a non-empty secret.");
  return crypto.subtle.importKey(
    "raw",
    textEncoder.encode(cleanSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
};

const signDigestHex = async (key, objectKey, expiresAtSeconds) => {
  const message = `re-media:v1:${objectKey}:${expiresAtSeconds}`;
  const signature = await crypto.subtle.sign("HMAC", key, textEncoder.encode(message));
  return toHex(signature);
};

const pathObjectKey = (url, { requireMediaOrigin = false } = {}) => {
  if (requireMediaOrigin && url.origin !== MEDIA_ORIGIN) return "";
  if (!url.pathname.startsWith(MEDIA_PATH_PREFIX)) return "";
  try {
    return decodeURIComponent(url.pathname.slice(MEDIA_PATH_PREFIX.length)).replace(/^\/+/, "");
  } catch {
    return "";
  }
};

export const signRealEstateMediaUrl = async (rawUrl, { secret, objectKey = "", expiresAtSeconds, hmacKey = null } = {}) => {
  const exp = Math.floor(Number(expiresAtSeconds));
  if (!Number.isSafeInteger(exp) || exp <= 0) {
    throw new Error("signRealEstateMediaUrl requires a positive integer expiresAtSeconds.");
  }
  const url = rawUrl instanceof URL ? new URL(rawUrl.href) : new URL(String(rawUrl || ""));
  const cleanKey = String(objectKey || pathObjectKey(url)).replace(/^\/+/, "");
  if (!cleanKey) {
    throw new Error("signRealEstateMediaUrl requires a media objectKey.");
  }
  const key = hmacKey || await importHmacKey(secret);
  const sig = await signDigestHex(key, cleanKey, exp);
  url.searchParams.set("reExp", String(exp));
  url.searchParams.set("reSig", sig);
  return url.toString();
};

export const verifyRealEstateMediaCapability = async (requestUrl, { secret, objectKey = "", now = () => new Date() } = {}) => {
  const cleanSecret = String(secret || "").trim();
  if (!cleanSecret) return false;
  let url;
  try {
    url = requestUrl instanceof URL ? requestUrl : new URL(String(requestUrl || ""));
  } catch {
    return false;
  }
  const cleanKey = String(objectKey || pathObjectKey(url)).replace(/^\/+/, "");
  if (!cleanKey) return false;
  const rawExp = url.searchParams.get("reExp") || "";
  const rawSig = url.searchParams.get("reSig") || "";
  if (!/^[1-9]\d*$/.test(rawExp) || !rawSig) return false;
  const exp = Number(rawExp);
  const nowSeconds = Math.floor(now().getTime() / 1000);
  if (!Number.isSafeInteger(exp) || !Number.isFinite(nowSeconds) || exp <= nowSeconds) return false;
  const key = await importHmacKey(cleanSecret);
  const expectedSig = await signDigestHex(key, cleanKey, exp);
  return timingSafeEqual(expectedSig, rawSig);
};

export const signRealEstateContextPayload = async (
  payload,
  { secret, ttlSeconds = DEFAULT_TTL_SECONDS, now = () => new Date() } = {}
) => {
  const key = await importHmacKey(secret);
  if (!payload || typeof payload !== "object") return payload;
  const ttl = Math.max(1, Math.floor(Number(ttlSeconds) || DEFAULT_TTL_SECONDS));
  const expiresAtSeconds = Math.floor(now().getTime() / 1000) + ttl;
  const cloned = structuredClone(payload);
  const signedCache = new Map();
  const seenPhotos = new WeakSet();

  const maybeSign = async (rawValue) => {
    if (typeof rawValue !== "string" || !rawValue.startsWith(`${MEDIA_ORIGIN}${MEDIA_PATH_PREFIX}`)) {
      return rawValue;
    }
    if (signedCache.has(rawValue)) return signedCache.get(rawValue);
    let url;
    try {
      url = new URL(rawValue);
    } catch {
      return rawValue;
    }
    const cleanKey = pathObjectKey(url, { requireMediaOrigin: true });
    if (!cleanKey) return rawValue;
    const signed = await signRealEstateMediaUrl(url, {
      hmacKey: key,
      objectKey: cleanKey,
      expiresAtSeconds,
    });
    signedCache.set(rawValue, signed);
    return signed;
  };

  const signPhoto = async (photo) => {
    if (!photo || typeof photo !== "object" || seenPhotos.has(photo)) return;
    seenPhotos.add(photo);
    if (typeof photo.gallerySrc === "string") photo.gallerySrc = await maybeSign(photo.gallerySrc);
    if (typeof photo.imageSrc === "string") photo.imageSrc = await maybeSign(photo.imageSrc);
    if (photo.cloudPdfSource && typeof photo.cloudPdfSource.imageUrl === "string") {
      photo.cloudPdfSource.imageUrl = await maybeSign(photo.cloudPdfSource.imageUrl);
    }
    const preview = photo.media?.publicPreview;
    if (preview && typeof preview === "object") {
      for (const field of Object.keys(preview)) {
        if (field.endsWith("Url") && typeof preview[field] === "string") {
          preview[field] = await maybeSign(preview[field]);
        }
      }
    }
  };

  for (const photo of Array.isArray(cloned.photos) ? cloned.photos : []) {
    await signPhoto(photo);
  }
  for (const photo of Array.isArray(cloned.gallery?.photos) ? cloned.gallery.photos : []) {
    await signPhoto(photo);
  }
  return cloned;
};
