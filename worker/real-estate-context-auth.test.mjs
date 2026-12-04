import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { DatabaseSync } from "node:sqlite";
import catalogTsv from "../scripts/catalog_tsv.cjs";
import { createCatalogIndex, createPhotosByElieWorker } from "./checkout-worker.mjs";
import deployedWorker, { realEstateMediaAllowed } from "./deployed-worker.mjs";
import { createD1LifecycleDenyStore, summarizeLifecycleManifest } from "./lifecycle-deny-store.mjs";
import { createMemoryStore } from "./memory-store.mjs";
import { createRealEstateAuth } from "./real-estate-auth.mjs";
import { PRIVATE_REAL_ESTATE_MEDIA_IDS, REAL_ESTATE_CLIENT_CONTEXTS } from "./real-estate-contexts.generated.mjs";
import { createRealEstateDeliverables } from "./real-estate-deliverables.mjs";
import { signRealEstateContextPayload, signRealEstateMediaUrl, verifyRealEstateMediaCapability } from "./real-estate-media-capability.mjs";

const REPO_ROOT = new URL("..", import.meta.url).pathname;
const SECRET = "test-re-session-secret-0123456789";
const NOW = () => new Date("2026-12-04T12:00:00.000Z");

const loadCatalog = () => {
  const w = catalogTsv.loadCatalogWindow(REPO_ROOT);
  return createCatalogIndex({
    collections: w.photosByElieData, resolutions: w.photosByElieResolutions,
    frameOptions: w.photosByElieFrameOptions, videoPriceTiers: w.photosByElieVideoPriceTiers,
    storefrontPolicy: w.photosByElieStorefrontPolicy,
  });
};

const createFakeR2 = (initial = {}) => {
  const values = new Map(Object.entries(initial).map(([key, value]) => [key, {
    body: value.body instanceof Uint8Array ? value.body : new Uint8Array(value.body),
    httpMetadata: value.httpMetadata || {}, customMetadata: value.customMetadata || {},
  }]));
  return {
    head: async (k) => (values.has(k) ? { httpMetadata: values.get(k).httpMetadata, customMetadata: values.get(k).customMetadata, size: values.get(k).body.byteLength } : null),
    get: async (k) => {
      const v = values.get(k);
      if (!v) return null;
      return { httpMetadata: v.httpMetadata, customMetadata: v.customMetadata, size: v.body.byteLength, body: v.body,
        arrayBuffer: async () => v.body.buffer.slice(v.body.byteOffset, v.body.byteOffset + v.body.byteLength) };
    },
    put: async (k, body, opts = {}) => {
      const bytes = body instanceof Uint8Array ? body : new Uint8Array(await new Response(body).arrayBuffer());
      values.set(k, { body: bytes, httpMetadata: opts.httpMetadata || {}, customMetadata: opts.customMetadata || {} });
      return { key: k, size: bytes.byteLength };
    },
  };
};

class TestD1 {
  constructor() {
    this.sqlite = new DatabaseSync(":memory:");
    this.sqlite.exec(fs.readFileSync(new URL("../migrations/0012_lifecycle_deny_plane.sql", import.meta.url), "utf8"));
  }
  prepare(sql) {
    const db = this.sqlite;
    const stmt = (vals = []) => ({
      bind: (...next) => stmt(next), first: () => db.prepare(sql).get(...vals) || null,
      all: () => ({ success: true, results: db.prepare(sql).all(...vals) }),
      run: () => ({ success: true, meta: { changes: Number(db.prepare(sql).run(...vals).changes) } }),
    });
    return stmt();
  }
  batch(stmts) {
    this.sqlite.exec("BEGIN IMMEDIATE");
    try { const r = stmts.map((s) => s.run()); this.sqlite.exec("COMMIT"); return r; }
    catch (err) { this.sqlite.exec("ROLLBACK"); throw err; }
  }
}

const makeLifecycleDb = async (bindings) => {
  const database = new TestD1();
  const store = createD1LifecycleDenyStore({ database });
  const members = bindings.map(([id, objectKey]) => ({ canonicalAssetId: `asset:${id}`, canonicalMediaId: id, bindings: [{ bucket: "public", objectKey }] }));
  await store.seedVisibleBatch({ seedId: "re-test-seed", items: members });
  await store.activate({ activationId: "re-test-act", ...await summarizeLifecycleManifest(members) });
  return database;
};

const makeWorkerHarness = () => {
  const store = createMemoryStore();
  const galleries = [
    { key: "corine-real-estate", username: "Corine", accessCode: "LaConcha" },
    { key: "Elie-gallery", username: "Elie", accessCode: "ElieCode" },
    { key: "agnes-la-concha-common", username: "Agnes", accessCode: "AgnesCode" },
  ];
  const realEstateAuth = createRealEstateAuth({ galleries, sessionSecret: SECRET, now: NOW });
  const realEstateDeliverables = createRealEstateDeliverables({
    privateBucket: createFakeR2(), store, galleries, now: NOW, assertAssetsAllowed: async () => true,
  });
  const googleUsers = {
    "corine@example.com": { email: "corine@example.com", realEstateClients: ["corine-real-estate"] },
    "stranger@example.com": { email: "stranger@example.com", realEstateClients: [] },
  };
  const worker = createPhotosByElieWorker({
    catalog: loadCatalog(), store, allowUnsettledMock: true, realEstateAuth, realEstateDeliverables,
    googleOAuthAuth: { optionalSession: async (req) => (req.headers.get("x-test-google-email")
      ? { email: req.headers.get("x-test-google-email"), provider: "google", expiresAt: "2026-12-05T12:00:00.000Z", sessionSeconds: 3600 } : null) },
    accessUserRegistry: { getUser: async (email) => googleUsers[email] || null, listSharedFixturesForUser: async () => [] },
    realEstateMediaSecret: SECRET, authAllowedReturnOrigins: ["https://photos-by-elie.com"], now: NOW,
  });
  return { worker, realEstateDeliverables };
};

test("generated Worker RE contexts and media IDs cover agnes, corine, and elie", () => {
  assert.deepEqual(Object.keys(REAL_ESTATE_CLIENT_CONTEXTS).sort(), ["agnes", "corine", "elie"]);
  assert.equal(REAL_ESTATE_CLIENT_CONTEXTS.agnes.photos.length, 14);
  assert.equal(REAL_ESTATE_CLIENT_CONTEXTS.corine.photos.length, 121);
  assert.equal(REAL_ESTATE_CLIENT_CONTEXTS.elie.photos.length, 221);
  assert.equal(REAL_ESTATE_CLIENT_CONTEXTS.corine.gallery.photos.length, 121);
  assert.equal(PRIVATE_REAL_ESTATE_MEDIA_IDS.length, 356);
  assert.equal(new Set(PRIVATE_REAL_ESTATE_MEDIA_IDS).size, 356);
  assert.equal(PRIVATE_REAL_ESTATE_MEDIA_IDS.includes("001-2c062c2b99"), true);
});

test("HMAC media capability helper signs, verifies, and rejects invalid/expired/tampered URLs", async () => {
  const exp = Math.floor(NOW().getTime() / 1000) + 3600;
  const raw = "https://download.photos-by-elie.com/media/expo/001-2c062c2b99_1800.jpg";
  const signed = await signRealEstateMediaUrl(raw, { secret: SECRET, objectKey: "expo/001-2c062c2b99_1800.jpg", expiresAtSeconds: exp });
  assert.equal(await verifyRealEstateMediaCapability(signed, { secret: SECRET, objectKey: "expo/001-2c062c2b99_1800.jpg", now: NOW }), true);
  assert.equal(await verifyRealEstateMediaCapability(raw, { secret: SECRET, now: NOW }), false);
  assert.equal(await verifyRealEstateMediaCapability(signed.replace(`reExp=${exp}`, "reExp=0"), { secret: SECRET, now: NOW }), false);
  assert.equal(await verifyRealEstateMediaCapability(signed.replace(`reExp=${exp}`, "reExp=bad"), { secret: SECRET, now: NOW }), false);
  assert.equal(await verifyRealEstateMediaCapability(signed, { secret: SECRET, now: () => new Date((exp + 1) * 1000) }), false);
  assert.equal(await verifyRealEstateMediaCapability(signed.replace(/reSig=[0-9a-f]/, (m) => (m === "reSig=0" ? "reSig=1" : "reSig=0")), { secret: SECRET, now: NOW }), false);
  assert.equal(await verifyRealEstateMediaCapability(signed, { secret: SECRET, objectKey: "expo/001-2c062c2b99_900.jpg", now: NOW }), false);

  const signedCorine = await signRealEstateContextPayload(REAL_ESTATE_CLIENT_CONTEXTS.corine, { secret: SECRET, now: NOW });
  assert.equal(REAL_ESTATE_CLIENT_CONTEXTS.corine.photos[0].imageSrc.includes("reSig="), false);
  for (const photo of [signedCorine.photos[0], signedCorine.gallery.photos[0]]) {
    for (const url of [photo.gallerySrc, photo.imageSrc, photo.cloudPdfSource.imageUrl, photo.media.publicPreview.galleryUrl, photo.media.publicPreview.detailUrl]) {
      const parsed = new URL(url);
      assert.equal(Boolean(parsed.searchParams.get("reExp") && parsed.searchParams.get("reSig")), true);
    }
  }
  const signedElie = await signRealEstateContextPayload(REAL_ESTATE_CLIENT_CONTEXTS.elie, { secret: SECRET, now: NOW });
  assert.equal(signedElie.photos[0].media.publicPreview.detailUrl.includes("reSig="), false);
});

test("GET /real-estate/login-meta exposes only client and galleryKey without leakage", async () => {
  const { worker } = makeWorkerHarness();
  for (const [client, galleryKey] of [["agnes", "agnes-la-concha-common"], ["corine", "corine-real-estate"], ["elie", "Elie-gallery"]]) {
    const res = await worker.fetch(new Request(`https://worker.test/real-estate/login-meta?client=${client}`, {
      headers: { origin: "https://photos-by-elie.com" },
    }));
    assert.equal(res.status, 200);
    assert.match(res.headers.get("cache-control") || "", /private,\s*no-store/);
    const body = await res.json();
    assert.deepEqual(Object.keys(body).sort(), ["client", "galleryKey"]);
    assert.deepEqual(body, { client, galleryKey });
    assert.equal(/La Concha|Apt|Carlsbad|001-/i.test(JSON.stringify(body)), false);
  }
  assert.equal((await worker.fetch(new Request("https://worker.test/real-estate/login-meta?client=unknown"))).status, 404);
});

test("GET /real-estate/context gates behind RE session, authorized Google Access, or cloud-render token", async () => {
  const { worker, realEstateDeliverables } = makeWorkerHarness();
  const originHeaders = { origin: "https://photos-by-elie.com" };

  assert.equal((await worker.fetch(new Request("https://worker.test/real-estate/context?client=corine", { headers: originHeaders }))).status, 401);
  assert.equal((await worker.fetch(new Request("https://worker.test/real-estate/context?client=corine", {
    headers: { ...originHeaders, "x-test-google-email": "stranger@example.com" },
  }))).status, 401);

  const loginRes = await worker.fetch(new Request("https://worker.test/real-estate/login", {
    method: "POST",
    headers: { "content-type": "application/json", ...originHeaders },
    body: JSON.stringify({ galleryKey: "corine-real-estate", username: "Corine", accessCode: "LaConcha" }),
  }));
  assert.equal(loginRes.status, 200);
  const cookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];
  assert.equal((await worker.fetch(new Request("https://worker.test/real-estate/context?client=elie", { headers: { ...originHeaders, cookie } }))).status, 401);

  const okCookieRes = await worker.fetch(new Request("https://worker.test/real-estate/context?client=corine", { headers: { ...originHeaders, cookie } }));
  assert.equal(okCookieRes.status, 200);
  const okCookieBody = await okCookieRes.json();
  assert.equal(okCookieBody.galleryKey, "corine-real-estate");
  assert.match(okCookieBody.context.photos[0].imageSrc, /reSig=[0-9a-f]{64}/);

  assert.equal((await worker.fetch(new Request("https://worker.test/real-estate/context?client=corine", {
    headers: { ...originHeaders, "x-test-google-email": "corine@example.com" },
  }))).status, 200);

  const session = { galleryKey: "corine-real-estate", username: "Corine" };
  const queued = await realEstateDeliverables.submitAssemblyJob({
    galleryKey: "corine-real-estate", realEstateSession: session, formats: ["pdf"],
    batch: { batchId: "b1", projects: [{ projectId: "p1", projectTitle: "Apt", items: [{ photoId: "001-2c062c2b99", title: "01" }] }] },
  });
  const renderAccess = await realEstateDeliverables.beginCloudAssemblyRender({ galleryKey: "corine-real-estate", jobId: queued.job.id });
  assert.equal((await worker.fetch(new Request(`https://worker.test/real-estate/context?client=corine&jobId=${queued.job.id}&token=wrong`))).status, 401);
  const okRenderRes = await worker.fetch(new Request(`https://worker.test/real-estate/context?client=corine&cloudRenderJob=${queued.job.id}&cloudRenderToken=${renderAccess.renderToken}`));
  assert.equal(okRenderRes.status, 200);
  assert.match((await okRenderRes.json()).context.photos[0].cloudPdfSource.imageUrl, /reSig=/);
});

test("deployed-worker /media/ gates private RE media behind valid capability while keeping public catalog open", async () => {
  const privateKey = "expo/001-2c062c2b99_1800.jpg";
  const privateThumbKey = "expo/001-2c062c2b99_900.jpg";
  const publicKey = "expo/001-f4d06882f9_900.jpg";
  const env = {
    REAL_ESTATE_SESSION_SECRET: SECRET,
    PUBLIC_MEDIA: createFakeR2({
      [privateKey]: { body: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), httpMetadata: { contentType: "image/jpeg" } },
      [publicKey]: { body: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), httpMetadata: { contentType: "image/jpeg" } },
    }),
    ACCESS_DB: await makeLifecycleDb([["001-2c062c2b99", privateKey], ["001-f4d06882f9", publicKey]]),
  };

  assert.equal((await deployedWorker.fetch(new Request(`https://worker.test/media/${privateKey}`), env)).status, 403);
  assert.equal((await deployedWorker.fetch(new Request(`https://worker.test/media/${privateKey}`), { ...env, REAL_ESTATE_SESSION_SECRET: "" })).status, 403);
  const signed1800 = await signRealEstateMediaUrl(`https://worker.test/media/${privateKey}`, {
    secret: SECRET, objectKey: privateKey, expiresAtSeconds: Math.floor(Date.now() / 1000) + 3600,
  });
  const signed900 = await signRealEstateMediaUrl(`https://worker.test/media/${privateThumbKey}`, {
    secret: SECRET, objectKey: privateThumbKey, expiresAtSeconds: Math.floor(Date.now() / 1000) + 3600,
  });
  assert.equal((await deployedWorker.fetch(new Request(signed1800), env)).status, 200);
  assert.equal((await deployedWorker.fetch(new Request(signed1800.replace(/reSig=[0-9a-f]/, (m) => (m === "reSig=0" ? "reSig=1" : "reSig=0"))), env)).status, 403);
  assert.equal((await deployedWorker.fetch(new Request(`https://worker.test/media/${privateKey}${new URL(signed900).search}`), env)).status, 403);
  assert.equal(await realEstateMediaAllowed(new Request(`https://worker.test/media/${privateKey}?reExp=1&reSig=deadbeef`), env, privateKey), false);
  assert.equal((await deployedWorker.fetch(new Request(`https://worker.test/media/${publicKey}`), env)).status, 200);
});

test("real-estate.js loads remote signed context on non-localhost without requesting static app-context.js", async () => {
  const { worker } = makeWorkerHarness();
  const makeEl = () => {
    const classes = new Set();
    const listeners = new Map();
    return {
      innerHTML: "", textContent: "", value: "", type: "password", hidden: false, dataset: {}, style: {}, open: false, checked: false,
      classList: { toggle: (k, f) => (f === undefined ? (classes.has(k) ? classes.delete(k) : classes.add(k)) : (f ? classes.add(k) : classes.delete(k))), add: (...xs) => xs.forEach((x) => classes.add(x)), remove: (...xs) => xs.forEach((x) => classes.delete(x)), contains: (k) => classes.has(k) },
      setAttribute: () => {}, getAttribute: () => "", querySelector: () => null, querySelectorAll: () => [],
      addEventListener: (ev, fn) => { listeners.set(ev, [...(listeners.get(ev) || []), fn]); },
      dispatchEvent: (ev) => { for (const fn of listeners.get(ev.type) || []) fn(ev); },
      focus: () => {},
    };
  };
  const els = new Map([
    "[data-re-login-form]", "[data-re-login-name]", "[data-re-login-code]", "[data-re-login-status]",
    "[data-re-grid]", "[data-re-albums]", "[data-re-draft-list]", "[data-re-deliverables-list]",
    "[data-re-total]", "[data-re-video-total]", "[data-re-album-total]", "[data-re-selected-total]", "[data-re-status]",
  ].map((s) => [s, makeEl()]));
  const app = Object.assign(makeEl(), { querySelector: (sel) => els.get(sel) || null, querySelectorAll: () => [] });
  const scriptLoads = [];
  const fetchedUrls = [];
  let storedCookie = "";
  const store = () => { const m = new Map(); return { getItem: (k) => m.get(k) || null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
  const localStorage = store();
  const sessionStorage = store();
  const windowObj = {
    location: new URL("https://photos-by-elie.com/real-estate.html?client=corine"),
    history: { state: null, replaceState: () => {} },
    localStorage, sessionStorage,
    photosByElieMediaConfig: { publicBaseUrl: "https://download.photos-by-elie.com/media", authWorkerBaseUrl: "https://auth.photos-by-elie.com" },
    setTimeout: () => 1, clearTimeout: () => {}, scrollTo: () => {}, addEventListener: () => {},
  };
  const sandbox = {
    URL, URLSearchParams, localStorage, sessionStorage, window: windowObj, globalThis: windowObj, console: { log: () => {}, warn: () => {}, error: () => {} },
    document: {
      cookie: "", documentElement: makeEl(), body: makeEl(), head: { append: (node) => scriptLoads.push(node.src) },
      createElement: () => makeEl(), querySelector: (sel) => (sel === "[data-real-estate-app]" ? app : els.get(sel) || null),
      querySelectorAll: () => [], addEventListener: () => {},
    },
    fetch: async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;
      fetchedUrls.push({ url, credentials: init.credentials });
      const parsed = new URL(url, "https://photos-by-elie.com");
      if (parsed.origin === "https://auth.photos-by-elie.com") {
        const res = await worker.fetch(new Request(`https://worker.test${parsed.pathname}${parsed.search}`, {
          method: init.method || "GET",
          headers: { origin: "https://photos-by-elie.com", ...(init.headers || {}), ...(storedCookie ? { cookie: storedCookie } : {}) },
          body: init.body,
        }));
        const setCookie = res.headers.get("set-cookie");
        if (setCookie) storedCookie = setCookie.split(";")[0];
        return res;
      }
      return new Response(JSON.stringify({ tracks: [] }), { status: 200, headers: { "content-type": "application/json" } });
    },
  };
  windowObj.window = windowObj;
  vm.runInNewContext(fs.readFileSync(new URL("../real-estate.js", import.meta.url), "utf8"), sandbox, { filename: "real-estate.js" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(scriptLoads.length, 0);
  assert.equal(app.classList.contains("is-locked"), true);

  els.get("[data-re-login-name]").value = "Corine";
  els.get("[data-re-login-code]").value = "LaConcha";
  els.get("[data-re-login-form]").dispatchEvent({ type: "submit", preventDefault: () => {} });
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.equal(app.classList.contains("is-locked"), false);
  assert.equal(fetchedUrls.some((row) => row.url === "https://auth.photos-by-elie.com/real-estate/context?client=corine" && row.credentials === "include"), true);
  assert.match(els.get("[data-re-grid]").innerHTML, /<img[^>]+src="https:\/\/download\.photos-by-elie\.com\/media\/expo\/001-[^"]+\?reExp=\d+&amp;reSig=[0-9a-f]{64}"/);
});
