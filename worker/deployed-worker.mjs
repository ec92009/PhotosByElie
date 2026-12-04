import { createCatalogIndex, createPhotosByElieWorker } from "./checkout-worker.mjs";
import { createD1AccessUserRegistry, createKvAccessUserRegistry } from "./access-user-registry.mjs";
import { createAnalyticsStore } from "./analytics-store.mjs";
import { campaignVideoResponse, isCampaignVideoRequest } from "./campaign-video-hosting.mjs";
import { CATALOG_AUTHORITY_PATH, createPublicCatalogAuthorityApi } from "./public-catalog-authority-api.mjs";
import { createCloudflareImagesRenderer } from "./cloudflare-images-renderer.mjs";
import { createCloudflareMediaVideoTranscoder } from "./cloudflare-media-video-transcoder.mjs";
import { createKvStore } from "./kv-store.mjs";
import { createD1LifecycleDenyStore } from "./lifecycle-deny-store.mjs";
import { createD1OrderEmailIndex } from "./order-email-index.mjs";
import { createRequestRateLimiter } from "./request-rate-limiter.mjs";
import { createMockStripeClient } from "./mock-stripe.mjs";
import { isNonRevocablePublicAsset } from "./non-revocable-public-assets.mjs";
import { createD1GoogleOAuthTransactionStore } from "./google-oauth-transaction-store.mjs";
import { createGoogleOAuthAuth } from "./google-oauth-auth.mjs";
import { createKvOwnerActionStore } from "./owner-action-store.mjs";
import { createKvOwnerDeviceAuthStore } from "./owner-device-auth-store.mjs";
import { createD1OwnerEnrollmentHandoffStore } from "./owner-enrollment-handoff-store.mjs";
import { createOwnerConnectorAuth } from "./owner-connector-auth.mjs";
import { createOwnerAccessAuth } from "./owner-access-auth.mjs";
import { createRealEstateAuth } from "./real-estate-auth.mjs";
import { createRealEstateDeliverables } from "./real-estate-deliverables.mjs";
import { canonicalRealEstateGalleryKey } from "./real-estate-gallery-key.mjs";
import { createRealEstateOriginals } from "./real-estate-originals.mjs";
import { createR2ZipDelivery } from "./r2-zip-delivery.mjs";
import { createResendEmailClient } from "./resend-email-client.mjs";
import { createD1NewsletterStore, handleNewsletterRequest, isNewsletterRequest } from "./newsletter.mjs";
import { createD1SidecarStateStore } from "./sidecar-state-store.mjs";
import { createStripeClient } from "./stripe-client.mjs";
import { collections, frameOptions, resolutions, storefrontPolicy, videoPriceTiers } from "./photos-catalog.generated.mjs";
import { PRIVATE_REAL_ESTATE_MEDIA_IDS, REAL_ESTATE_CLIENT_CONTEXTS } from "./real-estate-contexts.generated.mjs";
import { REAL_ESTATE_GALLERY_RELEASES } from "./real-estate-gallery-releases.generated.mjs";
import { verifyRealEstateMediaCapability } from "./real-estate-media-capability.mjs";

const catalog = createCatalogIndex({ collections, resolutions, frameOptions, videoPriceTiers, storefrontPolicy });

const releasedRealEstatePhotoIds = new Set(
  Object.values(REAL_ESTATE_GALLERY_RELEASES || {})
    .flatMap((release) => (Array.isArray(release?.allowedPhotoIds) ? release.allowedPhotoIds : []))
    .map((id) => String(id || "").trim())
    .filter(Boolean),
);

const isPublicStorefrontOnlyPhoto = (mediaId) => {
  const entry = catalog.photos.get(mediaId);
  if (!entry) return false;
  if (releasedRealEstatePhotoIds.has(mediaId)) return false;
  if (/^RE\s+\d{4}\b/i.test(String(entry.photo?.title || "").trim())) return false;
  return true;
};

const privateRealEstateOnlyIds = new Set(
  [...PRIVATE_REAL_ESTATE_MEDIA_IDS, ...releasedRealEstatePhotoIds]
    .map((id) => String(id || "").trim())
    .filter((id) => id && !isPublicStorefrontOnlyPhoto(id)),
);

const expoMediaIdForKey = (key) => {
  const match = /^expo\/([^/]+)\.[A-Za-z0-9]+$/i.exec(String(key || ""));
  if (!match) return "";
  return match[1].replace(/_(?:900|1800)$/i, "");
};

export const realEstateMediaAllowed = async (request, env = {}, key = "") => {
  const url = request instanceof URL ? request : new URL(request.url);
  const resolvedKey = key || decodeURIComponent(url.pathname.replace(/^\/media\/?/, "")).replace(/^\/+/, "");
  const mediaId = expoMediaIdForKey(resolvedKey);
  if (!mediaId || !privateRealEstateOnlyIds.has(mediaId)) return true;
  const secret = String(env?.REAL_ESTATE_SESSION_SECRET || "").trim();
  if (!secret) return false;
  return verifyRealEstateMediaCapability(url, { secret, objectKey: resolvedKey });
};

const requiredBinding = (env, key) => {
  if (!env?.[key]) throw new Error(`Missing Worker binding: ${key}`);
  return env[key];
};

const positiveInt = (value, fallback) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
};

const daysToSeconds = (value, fallbackDays) => positiveInt(value, fallbackDays) * 24 * 60 * 60;

const enabledFlag = (value, defaultValue = true) => {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (!normalized) return defaultValue;
  return !["0", "false", "no", "off"].includes(normalized);
};

export const realEstateClientContextFor = (gallery = {}) => {
  const candidates = [gallery.clientContext, gallery.customer, gallery.username, gallery.key]
    .map((value) => String(value || "").trim().toLowerCase());
  if (candidates.some((value) => value.includes("corine"))) return "corine";
  if (candidates.some((value) => value.includes("agnes"))) return "agnes";
  return "elie";
};

const checkoutDiscountCodesFor = (env = {}) => {
  const rawJson = String(env.CHECKOUT_DISCOUNT_CODES_JSON || "").trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (Array.isArray(parsed)) return parsed;
      if (Array.isArray(parsed.codes)) return parsed.codes;
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // Invalid discount JSON should fail closed by returning no active codes.
      return [];
    }
  }
  const code = String(env.CHECKOUT_REHEARSAL_DISCOUNT_CODE || "").trim();
  if (!code) return [];
  return [{
    code,
    type: "target_total",
    targetTotalAmount: positiveInt(env.CHECKOUT_REHEARSAL_TARGET_AMOUNT, 50),
    label: "Owner live rehearsal",
  }];
};

const ownerAccessAuthFor = (env = {}) => {
  if (!env.ACCESS_TEAM_NAME || !env.ACCESS_AUD) return null;
  return createOwnerAccessAuth({
    teamName: env.ACCESS_TEAM_NAME,
    audience: env.ACCESS_AUD,
    allowedEmails: env.ACCESS_LOGIN_EMAIL_ALLOWLIST || "",
  });
};

const googleOAuthAuthFor = (env = {}) => {
  if (!env.GOOGLE_OAUTH_CLIENT_ID || !env.GOOGLE_OAUTH_CLIENT_SECRET || !env.GOOGLE_OAUTH_SESSION_SECRET) return null;
  return createGoogleOAuthAuth({
    transactionStore: env.ACCESS_DB ? createD1GoogleOAuthTransactionStore({ database: env.ACCESS_DB }) : null,
    clientId: env.GOOGLE_OAUTH_CLIENT_ID,
    clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET,
    sessionSecret: env.GOOGLE_OAUTH_SESSION_SECRET,
    sessionSeconds: positiveInt(env.GOOGLE_OAUTH_SESSION_SECONDS, 7 * 24 * 60 * 60),
  });
};

const authAllowedReturnOriginsFor = (_env = {}, publicSiteUrl = "") => [publicSiteUrl];

const accessUserRegistryFor = (env = {}) => env.ACCESS_DB
  ? createD1AccessUserRegistry({ database: env.ACCESS_DB })
  : createKvAccessUserRegistry({
    namespace: env.ACCESS_USERS_KV || requiredBinding(env, "ORDERS_KV"),
    prefix: env.KV_PREFIX || "pbe",
  });

const ownerConnectorAuthFor = (env = {}) => {
  const raw = String(env.OWNER_CONNECTOR_TOKENS_JSON || "").trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return createOwnerConnectorAuth({ credentials: parsed });
  } catch {
    return null;
  }
};

const cleanRealEstateGallery = (gallery = {}) => {
  const key = String(gallery.key || "").trim();
  if (!key) return null;
  return {
    key,
    username: String(gallery.username || gallery.customer || "").trim(),
    accessCode: String(gallery.accessCode || gallery.password || "").trim(),
    accessCodeHash: String(gallery.accessCodeHash || "").trim().toLowerCase(),
    accessCodeSalt: String(gallery.accessCodeSalt || "").trim(),
    privateMasterPrefix: String(gallery.privateMasterPrefix || `real-estate/${key}/masters`).replace(/^\/+|\/+$/g, ""),
    email: String(gallery.email || gallery.clientEmail || "").trim(),
    customer: String(gallery.customer || gallery.username || "").trim(),
    propertyTitle: String(gallery.propertyTitle || gallery.property || "").trim(),
    maxItems: Number(gallery.maxItems || 300) || 300,
    privateMasterLayout: String(gallery.privateMasterLayout || "nested").trim().toLowerCase(),
    allowedPhotoIds: Array.isArray(gallery.allowedPhotoIds)
      ? [...new Set(gallery.allowedPhotoIds.map((value) => String(value || "").trim()).filter(Boolean))]
      : [],
  };
};

const withVerifiedRealEstateRelease = (gallery) => {
  const release = REAL_ESTATE_GALLERY_RELEASES[
    canonicalRealEstateGalleryKey(gallery?.key).toLowerCase()
  ];
  if (!release) return gallery;
  return cleanRealEstateGallery({ ...gallery, ...release });
};

const AGNES_COMMON_GALLERY_KEY = "agnes-la-concha-common";

const withScopedRealEstateGalleries = (galleries = []) => {
  if (galleries.some((gallery) => gallery.key === AGNES_COMMON_GALLERY_KEY)) return galleries;
  const source = galleries.find((gallery) => gallery.key === "Corine-gallery")
    || galleries.find((gallery) => gallery.key === "corine-real-estate");
  if (!source) return galleries;
  return [
    ...galleries,
    {
      ...source,
      key: AGNES_COMMON_GALLERY_KEY,
      username: "Agnes",
      customer: "Agnes",
      email: "",
      accessCode: "",
      accessCodeHash: "",
      accessCodeSalt: "",
      propertyTitle: "La Concha / Common",
      maxItems: 14,
      privateMasterLayout: "nested",
      allowedPhotoIds: [],
    },
  ];
};

export const realEstateGalleriesFor = (env = {}) => {
  const rawJson = String(env.REAL_ESTATE_GALLERIES_JSON || "").trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      const source = Array.isArray(parsed) ? parsed : Array.isArray(parsed.galleries) ? parsed.galleries : [];
      const galleries = source.map(cleanRealEstateGallery).filter((gallery) => gallery?.username);
      if (galleries.length) return withScopedRealEstateGalleries(galleries).map(withVerifiedRealEstateRelease);
    } catch {
      // Fall through to the legacy single-gallery environment variables.
    }
  }
  const legacy = cleanRealEstateGallery({
    key: "corine-real-estate",
    username: env.REAL_ESTATE_CORINE_USERNAME || "",
    accessCode: env.REAL_ESTATE_CORINE_ACCESS_CODE || "",
    privateMasterPrefix: env.REAL_ESTATE_CORINE_PRIVATE_MASTER_PREFIX || "real-estate/corine-real-estate/masters",
  });
  return legacy?.username ? withScopedRealEstateGalleries([legacy]).map(withVerifiedRealEstateRelease) : [];
};

export const realEstateDeliverablesFor = (env = {}, { assemblyDispatcher = null } = {}) => {
  const lifecycleDenyStore = createD1LifecycleDenyStore({
    database: requiredBinding(env, "ACCESS_DB"),
  });
  return createRealEstateDeliverables({
    privateBucket: requiredBinding(env, "PRIVATE_MEDIA"),
    galleries: realEstateGalleriesFor(env),
    emailClient: null,
    publicSiteUrl: String(env.PUBLIC_SITE_URL || "https://photos-by-elie.com").replace(/\/+$/, ""),
    assemblyDispatcher,
    videoTranscoder: createCloudflareMediaVideoTranscoder({ media: env.MEDIA }),
    assertAssetsAllowed: (mediaIds, context, expectedFence) => lifecycleDenyStore.assertAllowed(mediaIds, context, expectedFence),
  });
};

const mediaHeaders = (object = null, extraHeaders = {}) => ({
  "access-control-allow-origin": "*",
  "accept-ranges": "bytes",
  "cache-control": "private, no-store, max-age=0",
  "cdn-cache-control": "no-store",
  "content-type": object?.httpMetadata?.contentType || "image/jpeg",
  ...extraHeaders,
});

const BACKSTAGE_ROOT_PREFIX = "/backstage/";
const BACKSTAGE_RELEASE_PREFIX = `${BACKSTAGE_ROOT_PREFIX}releases/`;
const BACKSTAGE_IMMUTABLE_ARCHIVE = /^PhotosByElie-Backstage-v[0-9]+(?:\.[0-9]+)*-build-[0-9]+\.zip$/;

const backstageReleaseName = (pathname) => {
  if (!pathname.startsWith(BACKSTAGE_RELEASE_PREFIX)) return null;
  const name = pathname.slice(BACKSTAGE_RELEASE_PREFIX.length);
  if (name === "latest.json" || BACKSTAGE_IMMUTABLE_ARCHIVE.test(name)) return name;
  return null;
};

export const backstageReleaseResponse = async (request, env = {}) => {
  const headers = {
    "access-control-allow-origin": "*",
    "x-content-type-options": "nosniff",
  };
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { ...headers, allow: "GET, HEAD", "cache-control": "no-store" },
    });
  }

  const name = backstageReleaseName(new URL(request.url).pathname);
  if (!name) {
    return new Response("Release not found", {
      status: 404,
      headers: { ...headers, "cache-control": "no-store" },
    });
  }

  const bucket = env.PUBLIC_MEDIA;
  if (!bucket || (typeof bucket.get !== "function" && typeof bucket.head !== "function")) {
    return new Response("Release service unavailable", {
      status: 503,
      headers: { ...headers, "cache-control": "no-store" },
    });
  }

  const key = `backstage/releases/${name}`;
  let object = null;
  try {
    object = request.method === "HEAD" && typeof bucket.head === "function"
      ? await bucket.head(key)
      : await bucket.get(key);
  } catch {
    return new Response("Release service unavailable", {
      status: 503,
      headers: { ...headers, "cache-control": "no-store" },
    });
  }
  if (!object) {
    return new Response("Release not found", {
      status: 404,
      headers: { ...headers, "cache-control": "no-store" },
    });
  }

  const isManifest = name === "latest.json";
  const size = Number(object.size);
  const responseHeaders = {
    ...headers,
    "content-type": isManifest ? "application/json; charset=utf-8" : "application/zip",
    "cache-control": isManifest
      ? "public, max-age=60, must-revalidate"
      : "public, max-age=31536000, immutable",
  };
  if (Number.isSafeInteger(size) && size >= 0) responseHeaders["content-length"] = String(size);
  if (!isManifest) {
    responseHeaders["content-disposition"] = `attachment; filename="${name}"`;
  }

  return new Response(request.method === "HEAD" ? null : object.body, { headers: responseHeaders });
};

const parseSingleByteRange = (rangeHeader, size) => {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader || "").trim());
  if (!match || !Number.isFinite(size) || size < 1) return null;

  const [, startRaw, endRaw] = match;
  if (!startRaw && !endRaw) return null;

  if (!startRaw) {
    const suffixLength = Number(endRaw);
    if (!Number.isSafeInteger(suffixLength) || suffixLength < 1) return null;
    const length = Math.min(suffixLength, size);
    const start = size - length;
    return { offset: start, length, start, end: size - 1 };
  }

  const start = Number(startRaw);
  const requestedEnd = endRaw ? Number(endRaw) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd) || start >= size || requestedEnd < start) {
    return null;
  }

  const end = Math.min(requestedEnd, size - 1);
  return { offset: start, length: end - start + 1, start, end };
};

const publicMediaResponse = async (request, env) => {
  const unavailableHeaders = () => mediaHeaders(null, { "content-type": "text/plain; charset=utf-8" });
  const lifecycleUnavailable = (error) => new Response("Media unavailable", {
    status: error?.code === "asset_lifecycle_denied" ? 410 : 503,
    headers: unavailableHeaders(),
  });
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", {
      status: 405,
      headers: unavailableHeaders(),
    });
  }

  const url = new URL(request.url);
  let key = "";
  try {
    key = decodeURIComponent(url.pathname.replace(/^\/media\/?/, "")).replace(/^\/+/, "");
  } catch {
    return new Response("Malformed media key", {
      status: 400,
      headers: unavailableHeaders(),
    });
  }
  if (!key) {
    return new Response("Missing media key", {
      status: 400,
      headers: unavailableHeaders(),
    });
  }

  if (!(await realEstateMediaAllowed(request, env, key))) {
    return new Response("Real-estate login is required", {
      status: 403,
      headers: unavailableHeaders(),
    });
  }

  if (key.startsWith("assets/music/") && !isNonRevocablePublicAsset(key)) {
    return new Response("Media not found", {
      status: 404,
      headers: unavailableHeaders(),
    });
  }
  let assertObjectAllowed = null;
  if (!isNonRevocablePublicAsset(key)) {
    try {
      const lifecycleDenyStore = createD1LifecycleDenyStore({
        database: requiredBinding(env, "ACCESS_DB"),
      });
      assertObjectAllowed = () => lifecycleDenyStore.assertObjectAllowed({
        bucket: "public",
        objectKey: key,
        context: `media:${request.method.toLowerCase()}`,
      });
      await assertObjectAllowed();
    } catch (error) {
      return lifecycleUnavailable(error);
    }
  }

  const bucket = requiredBinding(env, "PUBLIC_MEDIA");
  const rangeHeader = request.headers.get("range");
  const needsHead = Boolean(rangeHeader) || request.method === "HEAD";
  const metadata = needsHead && typeof bucket.head === "function" ? await bucket.head(key) : null;

  if (rangeHeader) {
    if (!metadata) {
      return new Response("Media not found", {
        status: 404,
        headers: unavailableHeaders(),
      });
    }
    if (assertObjectAllowed) {
      try {
        await assertObjectAllowed();
      } catch (error) {
        return lifecycleUnavailable(error);
      }
    }

    const size = Number(metadata.size);
    const range = parseSingleByteRange(rangeHeader, size);
    if (!range) {
      return new Response("Requested range not satisfiable", {
        status: 416,
        headers: mediaHeaders(metadata, {
          "content-range": Number.isFinite(size) ? `bytes */${size}` : "bytes */*",
        }),
      });
    }

    const object = request.method === "HEAD" ? metadata : await bucket.get(key, { range: { offset: range.offset, length: range.length } });
    if (!object) {
      return new Response("Media not found", {
        status: 404,
        headers: unavailableHeaders(),
      });
    }
    if (assertObjectAllowed) {
      try {
        await assertObjectAllowed();
      } catch (error) {
        return lifecycleUnavailable(error);
      }
    }

    return new Response(request.method === "HEAD" ? null : object.body, {
      status: 206,
      headers: mediaHeaders(object, {
        "content-length": String(range.length),
        "content-range": `bytes ${range.start}-${range.end}/${size}`,
      }),
    });
  }

  const object = request.method === "HEAD"
    ? metadata || await bucket.get(key)
    : await bucket.get(key);
  if (!object) {
    return new Response("Media not found", {
      status: 404,
      headers: unavailableHeaders(),
    });
  }
  if (assertObjectAllowed) {
    try {
      await assertObjectAllowed();
    } catch (error) {
      return lifecycleUnavailable(error);
    }
  }

  return new Response(request.method === "HEAD" ? null : object.body, {
    headers: mediaHeaders(object),
  });
};

export default {
  fetch(request, env = {}) {
    const url = new URL(request.url);
    if (url.pathname === CATALOG_AUTHORITY_PATH || url.pathname.startsWith(`${CATALOG_AUTHORITY_PATH}/`)) {
      return createPublicCatalogAuthorityApi({ database: env.ACCESS_DB, connectorAuth: ownerConnectorAuthFor(env),
        enabled: env.PUBLIC_CATALOG_AUTHORITY_ENABLED === "true" }).fetch(request);
    }
    if (isCampaignVideoRequest(url.pathname)) {
      return campaignVideoResponse(request, env, { connectorAuth: ownerConnectorAuthFor(env) });
    }
    if (url.pathname.startsWith(BACKSTAGE_ROOT_PREFIX)) {
      return backstageReleaseResponse(request, env);
    }
    if (url.pathname.startsWith("/media/")) {
      return publicMediaResponse(request, env);
    }
    if (isNewsletterRequest(url.pathname)) {
      const publicSiteUrl = env.PUBLIC_SITE_URL || "https://photos-by-elie.com";
      const newsletterEmailClient = env.RESEND_API_KEY && env.ORDER_EMAIL_FROM
        ? createResendEmailClient({
          apiKey: env.RESEND_API_KEY,
          from: env.ORDER_EMAIL_FROM,
          replyTo: env.ORDER_EMAIL_REPLY_TO || "",
        })
        : null;
      return handleNewsletterRequest(request, {
        store: env.ACCESS_DB ? createD1NewsletterStore({ database: env.ACCESS_DB }) : null,
        emailClient: newsletterEmailClient,
        rateLimitKv: env.ORDERS_KV || null,
        kvPrefix: env.KV_PREFIX || "pbe",
        publicSiteUrl,
        workerPublicUrl: url.origin || env.WORKER_PUBLIC_URL,
        ownerAuth: ownerAccessAuthFor(env),
        connectorAuth: ownerConnectorAuthFor(env),
      });
    }

    const publicSiteUrl = env.PUBLIC_SITE_URL || "https://photos-by-elie.com";
    if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/") {
      return Response.redirect(`${publicSiteUrl.replace(/\/+$/, "")}/?account=1`, 302);
    }

    const workerPublicUrl = env.WORKER_PUBLIC_URL || url.origin;
    const downloadTokenTtlSeconds = daysToSeconds(env.DOWNLOAD_TOKEN_TTL_DAYS, 30);
    const downloadTokenMaxDownloads = positiveInt(env.DOWNLOAD_TOKEN_MAX_DOWNLOADS, 100);
    const realStripeEnabled = Boolean(env.STRIPE_SECRET_KEY);
    const stripe = realStripeEnabled
      ? createStripeClient({
        secretKey: env.STRIPE_SECRET_KEY,
        webhookSecret: env.STRIPE_WEBHOOK_SECRET,
        statementDescriptorSuffix: env.STRIPE_STATEMENT_DESCRIPTOR_SUFFIX || "DOWNLOAD",
        apiVersion: env.STRIPE_API_VERSION,
      })
      : createMockStripeClient({
        checkoutBaseUrl: env.MOCK_STRIPE_CHECKOUT_BASE_URL || `${publicSiteUrl}/order.html?mockStripeSession=`,
        webhookSecret: env.MOCK_STRIPE_WEBHOOK_SECRET || "mock_whsec_photosbyelie",
      });
    const store = createKvStore({
      namespace: requiredBinding(env, "ORDERS_KV"),
      prefix: env.KV_PREFIX || "pbe",
      checkoutSessionTtlSeconds: daysToSeconds(env.CHECKOUT_SESSION_TTL_DAYS, 90),
      downloadTtlSeconds: downloadTokenTtlSeconds + (24 * 60 * 60),
    });
    const analytics = enabledFlag(env.ANALYTICS_ENABLED, true)
      ? createAnalyticsStore({
        namespace: env.ANALYTICS_KV || requiredBinding(env, "ORDERS_KV"),
        prefix: env.KV_PREFIX || "pbe",
        ttlSeconds: daysToSeconds(env.ANALYTICS_RETENTION_DAYS, 400),
        persistEvents: enabledFlag(env.ANALYTICS_PERSIST_EVENTS, false),
      })
      : null;
    const privateBucket = requiredBinding(env, "PRIVATE_MEDIA");
    const realEstateGalleries = realEstateGalleriesFor(env);
    const accessUserRegistry = accessUserRegistryFor(env);
    const emailClient = env.RESEND_API_KEY && env.ORDER_EMAIL_FROM
      ? createResendEmailClient({
        apiKey: env.RESEND_API_KEY,
        from: env.ORDER_EMAIL_FROM,
        replyTo: env.ORDER_EMAIL_REPLY_TO || "",
      })
      : null;
    const lifecycleDenyStore = createD1LifecycleDenyStore({
      database: requiredBinding(env, "ACCESS_DB"),
    });
    const worker = createPhotosByElieWorker({
      catalog,
      store,
      orderEmailIndex: env.ACCESS_DB ? createD1OrderEmailIndex({ database: env.ACCESS_DB }) : null,
      rateLimiter: createRequestRateLimiter({
        kv: env.ORDERS_KV || null,
        prefix: `${env.KV_PREFIX || "pbe"}:ratelimit`,
      }),
      stripe,
      delivery: createR2ZipDelivery({
        privateBucket,
        deliveryBucket: env.DELIVERY_MEDIA || privateBucket,
        renderer: createCloudflareImagesRenderer({
          images: env.IMAGES,
        }),
        assertAssetsAllowed: (mediaIds, context, expectedFence) => lifecycleDenyStore.assertAllowed(mediaIds, context, expectedFence),
      }),
      realEstateOriginals: createRealEstateOriginals({
        privateBucket,
        store,
        galleries: realEstateGalleries,
        emailClient,
        downloadBaseUrl: workerPublicUrl,
        assertAssetsAllowed: (mediaIds, context, expectedFence) => lifecycleDenyStore.assertAllowed(mediaIds, context, expectedFence),
      }),
      realEstateClientContexts: REAL_ESTATE_CLIENT_CONTEXTS,
      realEstateMediaSecret: env.REAL_ESTATE_SESSION_SECRET || "",
      realEstateAuth: realEstateGalleries.length && env.REAL_ESTATE_SESSION_SECRET ? createRealEstateAuth({
        galleries: realEstateGalleries,
        credentialStore: accessUserRegistry,
        sessionSecret: env.REAL_ESTATE_SESSION_SECRET,
        sessionSeconds: positiveInt(env.REAL_ESTATE_SESSION_SECONDS, 2 * 60 * 60),
      }) : null,
      realEstateDeliverables: createRealEstateDeliverables({
        privateBucket,
        store,
        galleries: realEstateGalleries,
        emailClient,
        publicSiteUrl,
        downloadBaseUrl: workerPublicUrl,
        deliveryLinkTtlSeconds: downloadTokenTtlSeconds,
        deliveryLinkMaxDownloads: downloadTokenMaxDownloads,
        assemblyDispatcher: env.REAL_ESTATE_RENDER_WORKFLOW ? {
          dispatch: ({ galleryKey, jobId }) => env.REAL_ESTATE_RENDER_WORKFLOW.create({
            id: jobId,
            params: { galleryKey, jobId },
          }),
        } : null,
        videoTranscoder: createCloudflareMediaVideoTranscoder({ media: env.MEDIA }),
        assertAssetsAllowed: (mediaIds, context) => lifecycleDenyStore.assertAllowed(mediaIds, context),
      }),
      googleOAuthAuth: googleOAuthAuthFor(env),
      accessAuth: ownerAccessAuthFor(env),
      accessUserRegistry,
      lifecycleDenyStore,
      accessAdminEmail: env.ACCESS_ADMIN_EMAIL || "ec92009@gmail.com",
      ownerActionStore: createKvOwnerActionStore({
        namespace: env.OWNER_ACTIONS_KV || requiredBinding(env, "ORDERS_KV"),
        prefix: env.KV_PREFIX || "pbe",
      }),
      ownerDeviceAuthStore: createKvOwnerDeviceAuthStore({
        namespace: env.OWNER_ACTIONS_KV || requiredBinding(env, "ORDERS_KV"),
        prefix: env.KV_PREFIX || "pbe",
      }),
      ownerEnrollmentHandoffStore: env.ACCESS_DB
        ? createD1OwnerEnrollmentHandoffStore({ database: env.ACCESS_DB })
        : null,
      sidecarStateStore: env.ACCESS_DB ? createD1SidecarStateStore({
        database: env.ACCESS_DB,
      }) : undefined,
      ownerConnectorAuth: ownerConnectorAuthFor(env),
      authAllowedReturnOrigins: authAllowedReturnOriginsFor(env, publicSiteUrl),
      ordersUrl: `${publicSiteUrl}/order.html`,
      downloadBaseUrl: workerPublicUrl,
      emailClient,
      includeDirectDownloadLinks: enabledFlag(env.ORDER_EMAIL_INCLUDE_DIRECT_DOWNLOAD_LINKS, true),
      successUrl: `${publicSiteUrl}/order.html?id={ORDER_ID}&session_id={CHECKOUT_SESSION_ID}&checkout=success`,
      cancelUrl: `${publicSiteUrl}/basket.html?checkout=cancelled`,
      mockStripeEnabled: !realStripeEnabled && env.MOCK_STRIPE_ENABLED !== "false",
      downloadTokenTtlSeconds,
      downloadTokenMaxDownloads,
      discountCodes: checkoutDiscountCodesFor(env),
      analytics,
    });
    return worker.fetch(request);
  },
};
