import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildScopedContext } from "./build_scoped_real_estate_context.mjs";

const makePhoto = (albumSlug, index) => ({
  id: `re-${albumSlug}-${String(index + 1).padStart(2, "0")}`,
  albumSlug,
  gallerySrc: `previews/${albumSlug}-${index + 1}_900.jpg`,
  imageSrc: `previews/${albumSlug}-${index + 1}_1800.jpg`,
  metadata: [{ label: "Client", value: "Corine" }],
  realEstate: { customer: "Corine", sourceBytes: 1024 },
  media: {
    type: "photo",
    publicPreview: {
      galleryUrl: `previews/${albumSlug}-${index + 1}_900.jpg`,
      detailUrl: `previews/${albumSlug}-${index + 1}_1800.jpg`,
    },
  },
  cloudPdfSource: {
    imageUrl: `previews/${albumSlug}-${index + 1}_1800.jpg`,
  },
});

test("buildScopedContext isolates the requested album and storage namespace", (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pbe-scoped-re-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const photos = [
    ...Array.from({ length: 14 }, (_, index) => makePhoto("common", index)),
    ...Array.from({ length: 2 }, (_, index) => makePhoto("apt-8a5", index)),
  ];
  const payload = {
    albums: [
      { slug: "common", title: "Common", displayTitle: "Common", photoCount: 14, sortIndex: 1 },
      { slug: "apt-8a5", title: "Apt 8A5", displayTitle: "Apt 8A5", photoCount: 2, sortIndex: 2 },
    ],
    gallery: {
      key: "corine-source",
      title: "Corine Source",
      photos,
    },
    photos,
    cloudPdfWorkflow: {
      projectStoreKey: "photosbyelie-real-estate-projects-corine-source",
      selectionStoreKey: "photosbyelie-real-estate-liked-corine-source",
      titleStoreKey: "photosbyelie-real-estate-titles-corine-source",
      batchManifest: {
        storageKeyPattern: "real-estate/pdf-batches/corine-source/{batchId}.json",
        template: {
          galleryKey: "corine-source",
          customer: "Corine",
        },
      },
    },
  };
  const sourcePath = path.join(tempDir, "app-context.js");
  fs.writeFileSync(
    sourcePath,
    `window.photosByElieRealEstateImport = ${JSON.stringify(payload)};\n`,
    "utf8",
  );

  const scoped = buildScopedContext({
    sourcePath,
    albumSlug: "common",
    galleryKey: "scoped-la-concha-common-test",
    customer: "Agnes",
    galleryTitle: "La Concha / Common",
  });

  assert.equal(scoped.gallery.key, "scoped-la-concha-common-test");
  assert.equal(scoped.customer.name, "Agnes");
  assert.deepEqual(scoped.albums.map((album) => album.slug), ["common"]);
  assert.equal(scoped.photos.length, 14);
  assert.equal(scoped.photos.every((photo) => photo.albumSlug === "common"), true);
  assert.equal(scoped.gallery.photos.length, 14);
  assert.equal(scoped.cloudPdfWorkflow.selectionStoreKey, "photosbyelie-real-estate-liked-scoped-la-concha-common-test");
  assert.equal(scoped.cloudPdfWorkflow.batchManifest.template.galleryKey, "scoped-la-concha-common-test");
  assert.equal(scoped.cloudPdfWorkflow.batchManifest.storageKeyPattern, "real-estate/pdf-batches/scoped-la-concha-common-test/{batchId}.json");
});
