import { describe, expect, it } from "vitest";
import { reconcileCatalogIndexes } from "../../client/src/catalog-reconciliation";
import {
  KindleDevice,
  MTP_OBJECT_FORMAT_ASSOCIATION,
} from "../../client/src/kindle/kindle-device";
import { FakeKindleObjectStore, objectInfo } from "./fake-store";
import { createKindleMetadataCache } from "../../client/src/kindle/metadata-cache";
import { kindleInventoryToDeviceMetadataCacheEntries } from "../../client/src/kindle/device-metadata-cache";
import { matchingKfxMetadataFixture, kfxContainer, kfxEntity, ionObject, ionString } from "./kfx-fixtures";

function device(store: FakeKindleObjectStore): KindleDevice {
  return new KindleDevice(store, {
    now: () => new Date("2026-09-03T12:00:00Z"),
    random: () => 0,
  });
}

function addKfxSidecar(store: FakeKindleObjectStore): Uint8Array {
  const metadata = matchingKfxMetadataFixture();
  store.objects.set(11, objectInfo(11, {
    parentHandle: 10,
    filename: "Exact Book.azw8",
    compressedSize: 900_000_000,
  }));
  store.objects.set(12, objectInfo(12, {
    parentHandle: 10,
    objectFormat: MTP_OBJECT_FORMAT_ASSOCIATION,
    associationType: 1,
    filename: "Exact Book.sdr",
  }));
  store.objects.set(13, objectInfo(13, {
    parentHandle: 12,
    objectFormat: MTP_OBJECT_FORMAT_ASSOCIATION,
    associationType: 1,
    filename: "assets",
  }));
  store.objects.set(14, objectInfo(14, {
    parentHandle: 13,
    filename: "metadata.kfx",
    compressedSize: metadata.byteLength,
  }));
  store.objectData.set(14, metadata);
  return metadata;
}

describe("exact bounded KFX sidecar metadata", () => {
  it("checks KFX sidecars again on reconnect and blocks absence when evidence disappears", async () => {
    const store = new FakeKindleObjectStore();
    const bytes = addKfxSidecar(store);
    const original = bytes.slice();
    store.objects.set(11, { ...store.objects.get(11)!, filename: "Exact Book.KFX" });
    const scan = async () => {
      const snapshot = await device(store).inventory({ kfxSidecarMetadata: { kfxOnly: true } });
      return reconcileCatalogIndexes([{
        profileId: "library",
        generatedAt: "2026-09-03T12:00:00Z",
        entries: [{
          bookId: "another", sourceFilename: "Another.epub", sourceFormat: "EPUB", sourceSize: 123,
          contentHash: "a".repeat(64), identifiers: [], title: "Another", authors: ["Someone Else"], deliveries: [],
        }],
      }], snapshot, { deviceLabel: "Kindle" });
    };
    for (let i = 0; i < 2; i += 1) {
      const result = await scan();
      expect(result.inventory.metadata?.kfx).toMatchObject({ total: 1, usable: 1, otherUnknown: 0 });
      expect(result.statuses.get("another")).toBe("not-on-kindle");
    }
    expect(store.readRequests.map(({ handle }) => handle)).toEqual([14, 14]);
    expect(store.objectData.get(14)).toEqual(original);
    store.objects.delete(12);
    const missing = await scan();
    expect(missing.inventory.metadata?.kfx).toMatchObject({ total: 1, missing: 1, usable: 0 });
    expect(missing.statuses.get("another")).toBe("unknown");
    expect(store.deletedHandles).toEqual([]);
    expect(store.readRequests).toHaveLength(2);
  });

  it("leaves AZW8 off in the trial and rejects shared KFX and AZW8 sidecar names", async () => {
    const store = new FakeKindleObjectStore();
    addKfxSidecar(store);
    const options = { kfxSidecarMetadata: { kfxOnly: true, bookFallback: true } };
    const first = await device(store).inventory(options);
    expect(first.bookMetadata?.kfx).toMatchObject({ total: 0, otherUnknown: 1 });
    store.objects.set(15, objectInfo(15, { parentHandle: 10, filename: "Exact Book.kfx" }));
    const second = await device(store).inventory(options);
    expect(second.bookMetadata?.kfx).toMatchObject({ total: 1, missing: 1, otherUnknown: 1 });
    expect(second.bookMetadata?.status).toBe("partial");
    expect(store.readRequests).toEqual([]);
  });

  it.each(["assets", "metadata", "read", "parse"] as const)("identifies %s failures without device details", async (stage) => {
    const store = new FakeKindleObjectStore();
    const data = addKfxSidecar(store);
    store.objects.set(11, { ...store.objects.get(11)!, filename: "Exact Book.kfx" });
    if (stage === "assets") store.objects.delete(13);
    if (stage === "metadata") store.objects.delete(14);
    if (stage === "read") store.readObject = async () => { throw new Error("private device details"); };
    if (stage === "parse") store.objectData.set(14, new Uint8Array(data.length));
    const snapshot = await device(store).inventory({ kfxSidecarMetadata: { kfxOnly: true } });
    const reason = {
      assets: "assets folder missing", metadata: "metadata.kfx missing",
      read: "metadata read", parse: "missing CONT signature",
    }[stage];
    expect(snapshot.bookMetadata?.status).toBe("partial");
    expect(snapshot.bookMetadata?.kfx?.failures).toEqual({ [reason]: 1 });
    expect(snapshot.bookMetadata?.kfx?.failed).toBe(1);
    expect(store.deletedHandles).toEqual([]);
  });

  it("remains disabled by default and preserves ordinary .sdr pruning", async () => {
    const store = new FakeKindleObjectStore();
    addKfxSidecar(store);

    const snapshot = await device(store).inventory();

    expect(snapshot.objects.map(({ handle }) => handle)).toEqual([11, 12]);
    expect(snapshot.objects[0]).toMatchObject({
      handle: 11,
      bookMetadataState: "skipped-unsupported-format",
    });
    expect(store.childListRequests.map(({ associationHandle }) => associationHandle)).not.toContain(12);
    expect(store.readRequests).toEqual([]);
    expect(store.rangeReadRequests).toEqual([]);
  });

  it("reads only the exact metadata.kfx object and never the whole KFX/AZW8 book", async () => {
    const store = new FakeKindleObjectStore();
    const metadata = addKfxSidecar(store);

    const snapshot = await device(store).inventory({ kfxSidecarMetadata: {} });

    expect(snapshot.objects.map(({ handle }) => handle)).toEqual([11, 12]);
    expect(snapshot.objects[0]).toMatchObject({
      handle: 11,
      title: "The Example",
      authors: ["Ada Author", "Ben Writer"],
      identifiers: ["asin:B012345678", "isbn:9781234567890"],
      language: "en",
      bookMetadataState: "enriched",
    });
    expect(snapshot.bookMetadata).toMatchObject({
      attemptedObjectCount: 1,
      parsedObjectCount: 1,
      enrichedObjectCount: 1,
      readByteCount: metadata.byteLength,
      budgetedByteCount: metadata.byteLength,
    });
    expect(store.childListRequests.map(({ associationHandle }) => associationHandle)).toContain(12);
    expect(store.childListRequests.map(({ associationHandle }) => associationHandle)).toContain(13);
    expect(store.readRequests).toEqual([{ handle: 14, maxBytes: metadata.byteLength }]);
    expect(store.readRequests.some(({ handle }) => handle === 11)).toBe(false);
    expect(store.rangeReadRequests).toEqual([]);
  });

  it("does not inspect inexact or ambiguous sibling folders", async () => {
    const store = new FakeKindleObjectStore();
    addKfxSidecar(store);
    store.objects.set(12, objectInfo(12, {
      parentHandle: 10,
      objectFormat: MTP_OBJECT_FORMAT_ASSOCIATION,
      associationType: 1,
      filename: "Different Book.sdr",
    }));
    store.objects.set(15, objectInfo(15, {
      parentHandle: 10,
      objectFormat: MTP_OBJECT_FORMAT_ASSOCIATION,
      associationType: 1,
      filename: "Exact Book.SDR",
    }));
    store.objects.set(16, objectInfo(16, {
      parentHandle: 10,
      objectFormat: MTP_OBJECT_FORMAT_ASSOCIATION,
      associationType: 1,
      filename: "exact book.sdr",
    }));

    const snapshot = await device(store).inventory({ kfxSidecarMetadata: {} });

    expect(snapshot.objects.find(({ handle }) => handle === 11)).toMatchObject({
      bookMetadataState: "skipped-unsupported-format",
    });
    expect(store.childListRequests.map(({ associationHandle }) => associationHandle)).not.toContain(15);
    expect(store.childListRequests.map(({ associationHandle }) => associationHandle)).not.toContain(16);
    expect(store.readRequests).toEqual([]);
  });

  it("rejects wrong-parent and deeper lookalike paths", async () => {
    const wrongParent = new FakeKindleObjectStore();
    addKfxSidecar(wrongParent);
    wrongParent.objects.set(20, objectInfo(20, {
      parentHandle: 10,
      objectFormat: MTP_OBJECT_FORMAT_ASSOCIATION,
      associationType: 1,
      filename: "Other",
    }));
    wrongParent.objects.set(12, objectInfo(12, {
      parentHandle: 20,
      objectFormat: MTP_OBJECT_FORMAT_ASSOCIATION,
      associationType: 1,
      filename: "Exact Book.sdr",
    }));
    const wrongParentSnapshot = await device(wrongParent).inventory({ kfxSidecarMetadata: {} });
    expect(wrongParentSnapshot.objects.find(({ handle }) => handle === 11)).toMatchObject({
      bookMetadataState: "skipped-unsupported-format",
    });
    expect(wrongParent.readRequests).toEqual([]);

    const deeper = new FakeKindleObjectStore();
    addKfxSidecar(deeper);
    deeper.objects.delete(14);
    deeper.objectData.delete(14);
    deeper.objects.set(15, objectInfo(15, {
      parentHandle: 13,
      objectFormat: MTP_OBJECT_FORMAT_ASSOCIATION,
      associationType: 1,
      filename: "nested",
    }));
    deeper.objects.set(14, objectInfo(14, {
      parentHandle: 15,
      filename: "metadata.kfx",
      compressedSize: matchingKfxMetadataFixture().byteLength,
    }));
    deeper.objectData.set(14, matchingKfxMetadataFixture());
    const deeperSnapshot = await device(deeper).inventory({ kfxSidecarMetadata: {} });
    expect(deeperSnapshot.objects.find(({ handle }) => handle === 11)).toMatchObject({
      bookMetadataState: "skipped-unsupported-format",
    });
    expect(deeper.readRequests).toEqual([]);
    expect(deeper.childListRequests.map(({ associationHandle }) => associationHandle)).not.toContain(15);
  });

  it("fails closed on ambiguous assets and enforces sidecar byte limits before reading", async () => {
    const ambiguous = new FakeKindleObjectStore();
    addKfxSidecar(ambiguous);
    ambiguous.objects.set(15, objectInfo(15, {
      parentHandle: 12,
      objectFormat: MTP_OBJECT_FORMAT_ASSOCIATION,
      associationType: 1,
      filename: "ASSETS",
    }));
    const ambiguousSnapshot = await device(ambiguous).inventory({ kfxSidecarMetadata: {} });
    expect(ambiguousSnapshot.objects[0]).toMatchObject({ bookMetadataState: "skipped-unsupported-format" });
    expect(ambiguous.readRequests).toEqual([]);

    const oversized = new FakeKindleObjectStore();
    addKfxSidecar(oversized);
    const snapshot = await device(oversized).inventory({
      kfxSidecarMetadata: { maxSidecarBytes: 32 },
    });
    expect(snapshot.objects[0]).toMatchObject({ bookMetadataState: "skipped-object-size" });
    expect(oversized.readRequests).toEqual([]);
  });

  it("enforces aggregate and live child-enumeration limits before reading", async () => {
    const totalLimited = new FakeKindleObjectStore();
    addKfxSidecar(totalLimited);
    const totalSnapshot = await device(totalLimited).inventory({
      kfxSidecarMetadata: { maxTotalBytes: 32 },
    });
    expect(totalSnapshot.objects[0]).toMatchObject({ bookMetadataState: "skipped-total-bytes" });
    expect(totalLimited.readRequests).toEqual([]);

    const childLimited = new FakeKindleObjectStore();
    addKfxSidecar(childLimited);
    childLimited.objects.set(15, objectInfo(15, {
      parentHandle: 12,
      filename: "unrelated.bin",
    }));
    const childSnapshot = await device(childLimited).inventory({
      kfxSidecarMetadata: { maxChildObjects: 1 },
    });
    expect(childSnapshot.objects[0]).toMatchObject({ bookMetadataState: "skipped-unsupported-format" });
    expect(childLimited.readRequests).toEqual([]);
  });

  it("contains hostile sidecar parse failures without reading the book object", async () => {
    const store = new FakeKindleObjectStore();
    addKfxSidecar(store);
    const hostile = new TextEncoder().encode("not a KFX container");
    store.objects.set(14, objectInfo(14, {
      parentHandle: 13,
      filename: "metadata.kfx",
      compressedSize: hostile.byteLength,
    }));
    store.objectData.set(14, hostile);

    const snapshot = await device(store).inventory({ kfxSidecarMetadata: {} });

    expect(snapshot.objects[0]).toMatchObject({ bookMetadataState: "skipped-unsupported-format" });
    expect(store.readRequests).toEqual([{ handle: 14, maxBytes: hostile.byteLength }]);
    expect(store.readRequests.some(({ handle }) => handle === 11)).toBe(false);
  });

  it("propagates aborts and fatal transport loss instead of downgrading them", async () => {
    const aborted = new FakeKindleObjectStore();
    addKfxSidecar(aborted);
    const controller = new AbortController();
    controller.abort();
    await expect(device(aborted).inventory({
      signal: controller.signal,
      kfxSidecarMetadata: {},
    })).rejects.toMatchObject({ name: "AbortError" });

    const disconnected = new FakeKindleObjectStore();
    addKfxSidecar(disconnected);
    disconnected.childListFailures.set(12, Object.assign(new Error("gone"), {
      code: "USB_DEVICE_DISCONNECTED",
    }));
    await expect(device(disconnected).inventory({
      kfxSidecarMetadata: {},
    })).rejects.toMatchObject({ code: "USB_DEVICE_DISCONNECTED" });
  });
});

const trial = { kfxSidecarMetadata: { kfxOnly: true, bookFallback: true } };

function smallBook(store: FakeKindleObjectStore, handle = 11, filename = "Exact Book.kfx") {
  const bytes = matchingKfxMetadataFixture();
  store.objects.set(handle, objectInfo(handle, { parentHandle: 10, filename, compressedSize: bytes.length }));
  store.objectData.set(handle, bytes);
  return bytes;
}

describe("bounded KFX book fallback", () => {
  it("prefers valid sidecars, charges failed reads, and keeps unavailable matches unknown", async () => {
    const store = new FakeKindleObjectStore();
    const bytes = addKfxSidecar(store);
    bytes[4] = 2;
    smallBook(store);
    const scan = async () => reconcileCatalogIndexes([{
      profileId: "library", generatedAt: "2026-09-03T12:00:00Z",
      entries: [{
        bookId: "another", sourceFilename: "Another.epub", sourceFormat: "EPUB", sourceSize: 123,
        contentHash: "a".repeat(64), identifiers: [], title: "Another", authors: ["Someone Else"], deliveries: [],
      }],
    }], await device(store).inventory(trial), { deviceLabel: "Kindle" });
    expect((await scan()).statuses.get("another")).toBe("not-on-kindle");
    expect(store.readRequests.map(r => r.handle)).toEqual([14]);
    store.objectData.set(14, new Uint8Array(bytes.length));
    const snapshot = await device(store).inventory(trial);
    expect(snapshot.bookMetadata).toMatchObject({
      readByteCount: 2 * bytes.length, budgetedByteCount: 2 * bytes.length,
      kfx: { usable: 1, failed: 0, fallback: { attempted: 1, recovered: 1 } },
    });
    expect(store.readRequests.slice(1)).toEqual([14, 11].map(handle => ({ handle, maxBytes: bytes.length })));
    expect(kindleInventoryToDeviceMetadataCacheEntries(snapshot)).toEqual([]);
    expect((await scan()).statuses.get("another")).toBe("not-on-kindle");
    store.objectData.set(11, new Uint8Array(bytes.length));
    const broken = await scan();
    expect(broken.statuses.get("another")).toBe("unknown");
    expect(broken.inventory.metadata?.kfx?.fallback?.failures).toEqual({ "missing CONT signature": 1 });
    expect(store.deletedHandles).toEqual([]);
    expect(store.createRequests).toEqual([]);
    expect(store.rangeReadRequests).toEqual([]);
  });

  it.each([12, 13, 14])("handles a missing path component %s without guessing from filenames", async (handle) => {
    const store = new FakeKindleObjectStore();
    addKfxSidecar(store);
    smallBook(store);
    store.objects.delete(handle);
    const snapshot = await device(store).inventory(trial);
    expect(snapshot.objects[0]?.title).toBe("The Example");
    expect(store.readRequests.map(r => r.handle)).toEqual([11]);
  });

  it("falls back for empty metadata but refuses partial or conflicting evidence", async () => {
    const store = new FakeKindleObjectStore();
    addKfxSidecar(store);
    smallBook(store);
    const title = [153, ionString("Other")] as const;
    for (const fields of [[], [title], [title, title]]) {
      const data = kfxContainer([kfxEntity(258, 1, ionObject(fields))]);
      store.objects.set(14, { ...store.objects.get(14)!, compressedSize: data.length });
      store.objectData.set(14, data);
      const snapshot = await device(store).inventory(trial);
      expect(snapshot.bookMetadata?.kfx?.usable).toBe(fields.length ? 0 : 1);
    }
    expect(store.readRequests.map(r => r.handle)).toEqual([14, 11, 14, 14]);
  });

  it("never guesses through ambiguous paths or failed folder listings", async () => {
    const store = new FakeKindleObjectStore();
    addKfxSidecar(store);
    smallBook(store);
    store.objects.set(15, { ...store.objects.get(14)!, handle: 15, filename: "METADATA.KFX" });
    const first = await device(store).inventory(trial);
    expect(first.bookMetadata?.kfx?.failures).toEqual({ "metadata.kfx ambiguous or wrong type": 1 });
    store.childListFailures.set(12, new Error("private details"));
    await device(store).inventory(trial);
    store.objects.set(16, { ...store.objects.get(12)!, handle: 16 });
    await device(store).inventory(trial);
    expect(store.readRequests).toEqual([]);
  });

  it("rechecks the live object before reading and contains ordinary failures", async () => {
    const store = new FakeKindleObjectStore();
    smallBook(store);
    const get = store.getObjectInfo.bind(store);
    store.getObjectInfo = async (handle, options) => {
      const info = await get(handle, options);
      return handle === 11 && store.metadataRequests.filter(h => h === handle).length === 2
        ? { ...info, filename: "Changed.kfx" } : info;
    };
    const snapshot = await device(store).inventory(trial);
    expect(snapshot.bookMetadata?.kfx?.fallback?.failures).toEqual({ "book changed": 1 });
    expect(store.readRequests).toEqual([]);
  });

  it("propagates abort and USB failure during fallback", async () => {
    for (const code of ["USB_DEVICE_DISCONNECTED", "MTP_OPERATION_ABORTED"]) {
      const store = new FakeKindleObjectStore();
      smallBook(store);
      store.readFailures.set(11, Object.assign(new Error("gone"), { code }));
      await expect(device(store).inventory(trial)).rejects.toMatchObject({ code });
    }
  });

  it("charges unsuccessful reads against the 48 MiB fallback ceiling and rejects oversized files", async () => {
    const store = new FakeKindleObjectStore();
    const limit = 8 * 1024 * 1024;
    for (let h = 11; h <= 18; h++) {
      store.objects.set(h, objectInfo(h, { filename: h + ".kfx", parentHandle: 10, compressedSize: h === 11 ? limit + 1 : limit }));
    }
    const snapshot = await device(store).inventory(trial);
    expect(snapshot.bookMetadata?.kfx?.fallback).toMatchObject({ attempted: 6, limited: 2, overSize: 1, recovered: 0 });
    expect(store.readRequests.map(r => r.handle)).toEqual([12, 13, 14, 15, 16, 17]);
    expect(snapshot.bookMetadata?.budgetedByteCount).toBe(6 * limit);
    await expect(device(store).inventory({ kfxSidecarMetadata: { bookFallback: true, maxBookBytes: NaN } }))
      .rejects.toThrow(RangeError);
  });

  it("respects a tighter shared budget even after failed sidecar reads", async () => {
    const store = new FakeKindleObjectStore();
    const data = addKfxSidecar(store);
    smallBook(store);
    store.readFailures.set(14, new Error("read failed"));
    const snapshot = await device(store).inventory({
      kfxSidecarMetadata: { ...trial.kfxSidecarMetadata, maxTotalBytes: 2 * data.length - 1 },
    });
    expect(snapshot.bookMetadata?.kfx?.fallback).toMatchObject({ attempted: 0, limited: 1 });
    expect(store.readRequests.map(r => r.handle)).toEqual([14]);
  });

  it("makes progress past 32 unreadable files and reuses only matching live browser entries", async () => {
    const store = new FakeKindleObjectStore();
    const cache = createKindleMetadataCache({ persistence: null });
    const scan = (key = "a") => new KindleDevice(store, undefined, {
      cache, identity: { key: key.repeat(64), stability: "installation" },
    }).inventory(trial);
    for (let h = 11; h < 81; h++) {
      const bytes = smallBook(store, h, h + ".kfx");
      if (h < 43) store.objectData.set(h, new Uint8Array(bytes.length));
    }
    expect((await scan()).bookMetadata?.kfx).toMatchObject({ usable: 0, fallback: { limited: 38 } });
    expect(store.readRequests).toHaveLength(32);
    expect((await scan()).bookMetadata?.kfx).toMatchObject({ usable: 32, fallback: { limited: 38 } });
    expect((await scan()).bookMetadata?.kfx).toMatchObject({ usable: 38, fallback: { cached: 32, recovered: 6 } });
    expect(store.readRequests.slice(0, 70).map(r => r.handle)).toEqual(Array.from({ length: 70 }, (_, i) => i + 11));
    expect((await scan()).bookMetadata?.status).toBe("partial");
    expect((await scan("b")).bookMetadata?.kfx?.fallback?.cached).toBe(0);
  });

  it("finds late metadata in a book with many resources without increasing sidecar limits", async () => {
    const store = new FakeKindleObjectStore();
    const data = kfxContainer([
      ...Array.from({ length: 3000 }, (_, i) => kfxEntity(417, i + 1, ionObject([]))),
      kfxEntity(258, 1, ionObject([[153, ionString("Late title")], [222, ionString("Example Author")]])),
    ]);
    store.objects.set(11, objectInfo(11, { parentHandle: 10, filename: "Example.kfx", compressedSize: data.length }));
    store.objectData.set(11, data);
    const result = await device(store).inventory(trial);
    expect(result.objects[0]?.title).toBe("Late title");
    expect(result.bookMetadata?.kfx?.fallback?.recovered).toBe(1);
    const capped = await device(store).inventory({ kfxSidecarMetadata: {
      ...trial.kfxSidecarMetadata, maxEntities: 256,
    } });
    expect(capped.bookMetadata?.kfx?.fallback?.failures).toEqual({ KFX_METADATA_ENTITY_LIMIT: 1 });
    addKfxSidecar(store);
    store.objects.set(11, { ...store.objects.get(11)!, filename: "Exact Book.kfx" });
    store.objects.set(14, { ...store.objects.get(14)!, compressedSize: data.length });
    store.objectData.set(14, data);
    const sidecar = await device(store).inventory(trial);
    expect(sidecar.bookMetadata?.kfx?.failures).toEqual({ KFX_METADATA_ENTITY_LIMIT: 1 });
    expect(sidecar.bookMetadata?.kfx?.fallback?.attempted).toBe(0);
  });

  it("finishes 1,000 small KFX books in a manual pass without reading the first 32 twice", async () => {
    const store = new FakeKindleObjectStore();
    const kindle = new KindleDevice(store, undefined, {
      cache: createKindleMetadataCache({ persistence: null }),
      identity: { key: "a".repeat(64), stability: "installation" },
    });
    for (let h = 11; h < 1011; h++) smallBook(store, h, h + ".kfx");
    const initial = await kindle.inventory(trial);
    expect(initial.bookMetadata?.kfx?.fallback).toMatchObject({ attempted: 32, deferred: 968 });
    const next = await kindle.inventory({
      deviceMetadataCache: "read-only",
      kfxSidecarMetadata: { ...trial.kfxSidecarMetadata, continueScan: true, maxTotalBytes: 256 * 1024 * 1024 },
    });
    expect(next.bookMetadata?.kfx).toMatchObject({ usable: 1000, fallback: { attempted: 968, cached: 32, deferred: 0 } });
    expect(store.readRequests).toHaveLength(1000);
    expect(new Set(store.readRequests.map(r => r.handle)).size).toBe(1000);
    expect(store.createRequests).toEqual([]);
    expect(store.deletedHandles).toEqual([]);
  });

  it("caps a manual pass at 128 MiB of book reads and keeps the per-file limit", async () => {
    const store = new FakeKindleObjectStore();
    for (let h = 11; h <= 28; h++) {
      const compressedSize = 8 * 1024 * 1024 + (h === 11 ? 1 : 0);
      store.objects.set(h, objectInfo(h, { filename: h + ".kfx", parentHandle: 10, compressedSize }));
    }
    const snapshot = await device(store).inventory({
      kfxSidecarMetadata: { ...trial.kfxSidecarMetadata, continueScan: true, maxTotalBytes: 256 * 1024 * 1024 },
    });
    expect(snapshot.bookMetadata?.budgetedByteCount).toBe(128 * 1024 * 1024);
    expect(snapshot.bookMetadata?.kfx?.fallback).toMatchObject({ attempted: 16, deferred: 1, overSize: 1 });
    expect(store.readRequests).toHaveLength(16);
  });

  it("advances through a large readable collection without re-reading the first batch", async () => {
    const store = new FakeKindleObjectStore();
    const cache = createKindleMetadataCache({ persistence: null });
    const scan = () => new KindleDevice(store, undefined, {
      cache, identity: { key: "a".repeat(64), stability: "installation" },
    }).inventory(trial);
    for (let h = 11; h < 111; h++) smallBook(store, h, h + ".kfx");
    for (const usable of [32, 64, 96, 100]) {
      const inv = await scan();
      expect(inv.bookMetadata?.kfx?.usable).toBe(usable);
      expect(inv.bookMetadata?.status).toBe(usable === 100 ? "complete" : "partial");
    }
    expect((await scan()).bookMetadata).toMatchObject({
      readByteCount: 0, browserCacheHitObjectCount: 100, parsedObjectCount: 0,
    });
    expect(store.readRequests).toHaveLength(100);
    store.objects.delete(11);
    store.objects.set(12, { ...store.objects.get(12)!, modificationDate: "20260901T120000Z" });
    store.objects.set(13, { ...store.objects.get(13)!, objectFormat: 0x3004 });
    store.objects.set(14, { ...store.objects.get(14)!, filename: "other.kfx" });
    store.objects.set(15, { ...store.objects.get(15)!, modificationDate: "" });
    store.objects.set(16, { ...store.objects.get(16)!, compressedSize: 1 });
    const fresh = await scan();
    expect(fresh.bookMetadata?.kfx).toMatchObject({ total: 99, usable: 98, fallback: { cached: 94 } });
    expect(store.readRequests.slice(100).map(r => r.handle)).toEqual([12, 13, 14, 15, 16]);
    expect(fresh.objects.some(object => object.handle === 11)).toBe(false);
  });
});
