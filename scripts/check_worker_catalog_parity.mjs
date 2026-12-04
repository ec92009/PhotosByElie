#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import catalogTsv from "./catalog_tsv.cjs";

const defaultRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let importSequence = 0;

const normalizeSet = (values) =>
  new Set(
    (Array.isArray(values) ? values : [])
      .map((value) => String(value || "").trim().toLowerCase())
      .filter(Boolean),
  );

const photoMediaTypeFor = (photo) =>
  String(photo?.media?.type || photo?.type || "photo").trim().toLowerCase();

const photoOriginFor = (photo, collectionKey) => {
  const origin = String(photo?.sourceOrigin || photo?.origin || "").trim().toLowerCase();
  if (origin) return origin;
  if (String(photo?.pricingTier || "").trim().toLowerCase() === "ai") return "ai";
  return String(collectionKey || "").trim().toLowerCase() === "ai" ? "ai" : "camera";
};

async function loadWorkerCatalogModule(resolvedRoot) {
  const workerCatalogPath = path.join(resolvedRoot, "worker", "photos-catalog.generated.mjs");
  if (!fs.existsSync(workerCatalogPath)) {
    throw new Error(`Missing Worker catalog file: ${workerCatalogPath}`);
  }
  const stat = fs.statSync(workerCatalogPath);
  const cacheBust = `${stat.mtimeMs}-${Date.now()}-${++importSequence}`;
  return import(`${pathToFileURL(workerCatalogPath).href}?v=${cacheBust}`);
}

function assertCatalogConfigurationParity(workerCatalog, expectedPricing, sqliteProductCatalog) {
  assert.deepEqual(
    workerCatalog.storefrontPolicy,
    expectedPricing.storefrontPolicy,
    "Worker storefrontPolicy differs from assets/catalog/product-pricing.json",
  );
  assert.deepEqual(
    workerCatalog.resolutions,
    expectedPricing.resolutions,
    "Worker resolutions differ from assets/catalog/product-pricing.json",
  );
  assert.deepEqual(
    workerCatalog.frameOptions,
    expectedPricing.frameOptions,
    "Worker frameOptions differ from assets/catalog/product-pricing.json",
  );
  assert.deepEqual(
    workerCatalog.videoPriceTiers,
    expectedPricing.videoPriceTiers,
    "Worker videoPriceTiers differ from assets/catalog/product-pricing.json",
  );

  if (!sqliteProductCatalog) return;

  const sqliteResolutions = sqliteProductCatalog.resolutions || [];
  const workerResolutions = workerCatalog.resolutions || [];
  assert.equal(
    workerResolutions.length,
    sqliteResolutions.length,
    "Worker resolutions count differs from public SQLite products",
  );
  for (const option of sqliteResolutions) {
    const actual = workerResolutions.find((item) => item.id === option.id);
    assert.ok(actual, `Worker catalog missing public SQLite product ${option.id}`);
    for (const field of ["type", "price", "prices", "minMegapixels"]) {
      assert.deepEqual(
        actual[field],
        option[field],
        `Worker product ${option.id} ${field} differs from public SQLite`,
      );
    }
  }

  const sqliteFrames = sqliteProductCatalog.frameOptions || [];
  const workerFrames = workerCatalog.frameOptions || [];
  assert.equal(
    workerFrames.length,
    sqliteFrames.length,
    "Worker frameOptions count differs from public SQLite frames",
  );
  for (const frame of sqliteFrames) {
    const actual = workerFrames.find((item) => item.id === frame.id);
    assert.ok(actual, `Worker catalog missing public SQLite frame ${frame.id}`);
    for (const field of ["label", "price", "prices"]) {
      assert.deepEqual(
        actual[field],
        frame[field],
        `Worker frame ${frame.id} ${field} differs from public SQLite`,
      );
    }
  }
}

/** Verify Worker checkout catalog matches non-retired public SQLite media and commerce policy. */
export async function checkWorkerCatalogParity(repoRoot = defaultRepoRoot, overrides = {}) {
  const resolvedRoot = path.resolve(repoRoot || defaultRepoRoot);
  const bundle = overrides.bundle ?? catalogTsv.loadCatalogBundleFromSqlite(resolvedRoot);
  if (!bundle) {
    throw new Error(
      `Could not load SQLite catalog bundle from ${resolvedRoot} (requires assets/catalog/photosbyelie.sqlite and catalog-sqlite.js)`,
    );
  }
  const expectedPricing = overrides.expectedPricing ?? catalogTsv.loadProductCatalog(resolvedRoot);
  const workerCatalog = overrides.workerCatalog ?? (await loadWorkerCatalogModule(resolvedRoot));

  assertCatalogConfigurationParity(workerCatalog, expectedPricing, bundle.productCatalog);

  const policy = expectedPricing.storefrontPolicy || {};
  const retiredCollectionKeys = normalizeSet(policy.retiredCollectionKeys);
  const retiredSourceOrigins = normalizeSet(policy.retiredSourceOrigins);
  const retiredMediaTypes = normalizeSet(policy.retiredMediaTypes);

  const expectedById = new Map();
  for (const [collectionKey, collection] of Object.entries(bundle.data || {})) {
    if (retiredCollectionKeys.has(String(collectionKey).trim().toLowerCase())) continue;
    for (const photo of Array.isArray(collection?.photos) ? collection.photos : []) {
      const mediaType = photoMediaTypeFor(photo);
      if (retiredMediaTypes.has(mediaType)) continue;
      if (retiredSourceOrigins.has(photoOriginFor(photo, collectionKey))) continue;
      const id = String(photo?.id || "").trim();
      if (!id) {
        throw new Error(`SQLite catalog collection "${collectionKey}" contains a media item without an id`);
      }
      if (expectedById.has(id)) {
        throw new Error(`SQLite catalog contains duplicate non-retired media id: ${id}`);
      }
      expectedById.set(id, { collectionKey, mediaType });
    }
  }
  if (expectedById.size === 0) {
    throw new Error("SQLite catalog contains zero non-retired public media items");
  }

  const workerCollections = workerCatalog.collections || {};
  const workerById = new Map();
  const leakedRetiredCollections = [];
  const leakedRetiredMedia = [];
  for (const [collectionKey, collection] of Object.entries(workerCollections)) {
    const isRetiredCollection = retiredCollectionKeys.has(String(collectionKey).trim().toLowerCase());
    if (isRetiredCollection) {
      leakedRetiredCollections.push(collectionKey);
    }
    for (const photo of Array.isArray(collection?.photos) ? collection.photos : []) {
      const id = String(photo?.id || "").trim();
      if (!id) {
        throw new Error(`Worker catalog collection "${collectionKey}" contains a media item without an id`);
      }
      if (workerById.has(id)) {
        throw new Error(`Worker catalog contains duplicate media id: ${id}`);
      }
      const mediaType = photoMediaTypeFor(photo);
      const origin = photoOriginFor(photo, collectionKey);
      if (isRetiredCollection || retiredMediaTypes.has(mediaType) || retiredSourceOrigins.has(origin)) {
        leakedRetiredMedia.push(`${id} (collection=${collectionKey}, type=${mediaType}, origin=${origin})`);
      }
      workerById.set(id, { collectionKey, mediaType });
    }
  }

  const missingIds = [...expectedById.keys()].filter((id) => !workerById.has(id)).sort();
  const unexpectedIds = [...workerById.keys()].filter((id) => !expectedById.has(id)).sort();
  const collectionMismatches = [...expectedById.entries()]
    .filter(([id, meta]) => workerById.has(id) && workerById.get(id).collectionKey !== meta.collectionKey)
    .map(([id, meta]) => `${id} (sqlite=${meta.collectionKey}, worker=${workerById.get(id).collectionKey})`)
    .sort();

  const failures = [];
  if (missingIds.length) {
    failures.push(
      `Missing ${missingIds.length} non-retired SQLite media ID(s) in worker/photos-catalog.generated.mjs: ${missingIds.join(", ")}`,
    );
  }
  if (unexpectedIds.length) {
    failures.push(
      `Unexpected ${unexpectedIds.length} extra media ID(s) in worker/photos-catalog.generated.mjs: ${unexpectedIds.join(", ")}`,
    );
  }
  if (collectionMismatches.length) {
    failures.push(
      `Collection mismatch for ${collectionMismatches.length} media ID(s): ${collectionMismatches.join(", ")}`,
    );
  }
  if (leakedRetiredCollections.length) {
    failures.push(
      `Retired collection(s) present in worker/photos-catalog.generated.mjs: ${leakedRetiredCollections.sort().join(", ")}`,
    );
  }
  if (leakedRetiredMedia.length) {
    failures.push(
      `Retired media present in worker/photos-catalog.generated.mjs: ${leakedRetiredMedia.sort().join(", ")}`,
    );
  }
  if (failures.length) {
    throw new Error(`${failures.join(" | ")}. Regenerate with: node scripts/write_worker_catalog.mjs`);
  }

  return {
    ok: true,
    sqliteNonRetiredMedia: expectedById.size,
    workerMedia: workerById.size,
    collections: Object.keys(workerCollections).length,
    resolutions: (workerCatalog.resolutions || []).length,
    frameOptions: (workerCatalog.frameOptions || []).length,
  };
}

const isCli = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  checkWorkerCatalogParity(process.argv[2] || defaultRepoRoot)
    .then((summary) => {
      console.log(JSON.stringify(summary));
    })
    .catch((error) => {
      console.error(error?.message || String(error));
      process.exit(1);
    });
}
