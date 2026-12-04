import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import catalogTsv from "./catalog_tsv.cjs";
import { checkWorkerCatalogParity } from "./check_worker_catalog_parity.mjs";
import * as liveWorkerCatalog from "../worker/photos-catalog.generated.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(repoRoot, "scripts", "check_worker_catalog_parity.mjs");

function serializeWorkerCatalog({
  collections,
  storefrontPolicy,
  resolutions,
  frameOptions,
  videoPriceTiers,
}) {
  return [
    `export const collections = ${JSON.stringify(collections, null, 2)};`,
    `export const storefrontPolicy = ${JSON.stringify(storefrontPolicy, null, 2)};`,
    `export const resolutions = ${JSON.stringify(resolutions, null, 2)};`,
    `export const frameOptions = ${JSON.stringify(frameOptions, null, 2)};`,
    `export const videoPriceTiers = ${JSON.stringify(videoPriceTiers, null, 2)};`,
    "",
  ].join("\n");
}

function cloneCollectionsWithOmissions(collections, omittedIds) {
  const drop = new Set(omittedIds);
  return Object.fromEntries(
    Object.entries(collections).map(([key, collection]) => [
      key,
      {
        ...collection,
        photos: (collection.photos || []).filter((photo) => !drop.has(photo.id)),
      },
    ]),
  );
}

test("repository Worker checkout catalog matches all 6,407 public SQLite media items", async () => {
  const summary = await checkWorkerCatalogParity(repoRoot);
  assert.equal(summary.ok, true);
  assert.equal(summary.sqliteNonRetiredMedia, 6407);
  assert.equal(summary.workerMedia, 6407);

  const workerIds = new Set(
    Object.values(liveWorkerCatalog.collections || {}).flatMap((collection) =>
      (collection.photos || []).map((photo) => photo.id),
    ),
  );
  assert.equal(workerIds.size, 6407);
  assert.equal(workerIds.has("0mx6nbk-c474812571-edbc4cdbc6d92b0e83d5c5089"), true);
});

test("detects missing SQLite photo IDs via real SQLite loader and CLI exit status", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pbe-worker-parity-"));
  try {
    for (const rel of [
      "assets/catalog/photosbyelie.sqlite",
      "assets/catalog/product-pricing.json",
      "catalog-sqlite.js",
    ]) {
      const dest = path.join(tempRoot, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(repoRoot, rel), dest);
    }

    const missingIds = [
      "0mx6nbk-c474812571-edbc4cdbc6d92b0e83d5c5089",
      "20160714-1357-07255-pano-735b2de8ed",
    ];
    const workerDir = path.join(tempRoot, "worker");
    fs.mkdirSync(workerDir, { recursive: true });
    fs.writeFileSync(
      path.join(workerDir, "photos-catalog.generated.mjs"),
      serializeWorkerCatalog({
        collections: cloneCollectionsWithOmissions(liveWorkerCatalog.collections, missingIds),
        storefrontPolicy: liveWorkerCatalog.storefrontPolicy,
        resolutions: liveWorkerCatalog.resolutions,
        frameOptions: liveWorkerCatalog.frameOptions,
        videoPriceTiers: liveWorkerCatalog.videoPriceTiers,
      }),
    );

    await assert.rejects(
      () => checkWorkerCatalogParity(tempRoot),
      (error) => {
        for (const id of missingIds) {
          assert.match(error.message, new RegExp(id));
        }
        assert.match(error.message, /Missing 2 non-retired SQLite media ID\(s\)/);
        return true;
      },
    );

    assert.throws(
      () => execFileSync(process.execPath, [cliPath, tempRoot], { encoding: "utf8", stdio: "pipe" }),
      (error) => {
        assert.notEqual(error.status, 0);
        for (const id of missingIds) {
          assert.match(error.stderr, new RegExp(id));
        }
        return true;
      },
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("enforces non-retired video parity while filtering retired collections, origins, and media types", async () => {
  const basePricing = catalogTsv.loadProductCatalog(repoRoot);
  const pricingAllMediaActive = {
    ...basePricing,
    storefrontPolicy: {
      retiredCollectionKeys: ["ai"],
      retiredSourceOrigins: ["ai"],
      retiredMediaTypes: [],
    },
  };
  const bundleWithVideoAndRetired = {
    data: {
      france: {
        title: "France",
        photos: [
          { id: "cam-photo-1", sourceOrigin: "camera", media: { type: "photo" } },
          { id: "cam-video-1", sourceOrigin: "camera", media: { type: "video" } },
          { id: "ai-origin-leak", sourceOrigin: "ai", media: { type: "photo" } },
        ],
      },
      ai: {
        title: "AI",
        photos: [{ id: "ai-col-1", sourceOrigin: "ai", media: { type: "photo" } }],
      },
    },
    productCatalog: {
      resolutions: basePricing.resolutions,
      frameOptions: basePricing.frameOptions,
    },
  };

  await assert.rejects(
    () =>
      checkWorkerCatalogParity(repoRoot, {
        bundle: bundleWithVideoAndRetired,
        expectedPricing: pricingAllMediaActive,
        workerCatalog: {
          collections: {
            france: {
              title: "France",
              photos: [{ id: "cam-photo-1", sourceOrigin: "camera", media: { type: "photo" } }],
            },
          },
          storefrontPolicy: pricingAllMediaActive.storefrontPolicy,
          resolutions: pricingAllMediaActive.resolutions,
          frameOptions: pricingAllMediaActive.frameOptions,
          videoPriceTiers: pricingAllMediaActive.videoPriceTiers,
        },
      }),
    /cam-video-1/,
  );

  const summary = await checkWorkerCatalogParity(repoRoot, {
    bundle: bundleWithVideoAndRetired,
    expectedPricing: pricingAllMediaActive,
    workerCatalog: {
      collections: {
        france: {
          title: "France",
          photos: [
            { id: "cam-photo-1", sourceOrigin: "camera", media: { type: "photo" } },
            { id: "cam-video-1", sourceOrigin: "camera", media: { type: "video" } },
          ],
        },
      },
      storefrontPolicy: pricingAllMediaActive.storefrontPolicy,
      resolutions: pricingAllMediaActive.resolutions,
      frameOptions: pricingAllMediaActive.frameOptions,
      videoPriceTiers: pricingAllMediaActive.videoPriceTiers,
    },
  });
  assert.equal(summary.sqliteNonRetiredMedia, 2);
  assert.equal(summary.workerMedia, 2);

  await assert.rejects(
    () =>
      checkWorkerCatalogParity(repoRoot, {
        bundle: bundleWithVideoAndRetired,
        expectedPricing: basePricing,
        workerCatalog: {
          collections: {
            france: {
              title: "France",
              photos: [
                { id: "cam-photo-1", sourceOrigin: "camera", media: { type: "photo" } },
                { id: "cam-video-1", sourceOrigin: "camera", media: { type: "video" } },
              ],
            },
          },
          storefrontPolicy: basePricing.storefrontPolicy,
          resolutions: basePricing.resolutions,
          frameOptions: basePricing.frameOptions,
          videoPriceTiers: basePricing.videoPriceTiers,
        },
      }),
    /Retired media present[\s\S]*cam-video-1/,
  );
});

test("detects product, frame, and storefrontPolicy drift", async () => {
  const basePricing = catalogTsv.loadProductCatalog(repoRoot);
  const minimalBundle = {
    data: {
      france: {
        title: "France",
        photos: [{ id: "cam-photo-1", sourceOrigin: "camera", media: { type: "photo" } }],
      },
    },
    productCatalog: {
      resolutions: basePricing.resolutions,
      frameOptions: basePricing.frameOptions,
    },
  };
  const baseWorkerCatalog = {
    collections: minimalBundle.data,
    storefrontPolicy: basePricing.storefrontPolicy,
    resolutions: basePricing.resolutions,
    frameOptions: basePricing.frameOptions,
    videoPriceTiers: basePricing.videoPriceTiers,
  };

  await assert.rejects(
    () =>
      checkWorkerCatalogParity(repoRoot, {
        bundle: minimalBundle,
        expectedPricing: basePricing,
        workerCatalog: {
          ...baseWorkerCatalog,
          resolutions: basePricing.resolutions.map((item, idx) =>
            idx === 0 ? { ...item, price: item.price + 1 } : item,
          ),
        },
      }),
    /Worker resolutions differ/,
  );

  await assert.rejects(
    () =>
      checkWorkerCatalogParity(repoRoot, {
        bundle: minimalBundle,
        expectedPricing: basePricing,
        workerCatalog: {
          ...baseWorkerCatalog,
          frameOptions: basePricing.frameOptions.map((item) =>
            item.id === "white" ? { ...item, prices: { ...item.prices, "print-12x16": 999 } } : item,
          ),
        },
      }),
    /Worker frameOptions differ/,
  );

  await assert.rejects(
    () =>
      checkWorkerCatalogParity(repoRoot, {
        bundle: minimalBundle,
        expectedPricing: basePricing,
        workerCatalog: {
          ...baseWorkerCatalog,
          storefrontPolicy: { ...basePricing.storefrontPolicy, retiredMediaTypes: [] },
        },
      }),
    /Worker storefrontPolicy differs/,
  );
});
