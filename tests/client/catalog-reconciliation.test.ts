// @vitest-environment jsdom

import { approvalIdentityForDevice } from "../../client/src/kindle/device-identity";
import { KindleApprovals } from "../../server/kindle-approvals";
import { DatabaseSync } from "node:sqlite";
import type { ApprovalRecord, BookIdentity } from "../../shared/kindle-approvals";
import { editDeviceMetadata } from "../../client/src/device-metadata-editor";
import { KindleIdentification } from "../../client/src/kindle/book-identification";
import { webcrypto } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { reconcileCatalogIndexes, asLastSeenInventory } from "../../client/src/catalog-reconciliation";
import { createKindleManualMatchDecisionStore, createManagedFilenameToken, type KindleInventorySnapshot } from "../../client/src/kindle";
import type { CatalogMatchIndex } from "../../client/src/catalog-client";
import { METADATA_CLAIM_BITMAP_BYTES } from "../../shared/catalog-contracts";

function claimSummary(collisions: readonly number[] = [], complete = true): NonNullable<CatalogMatchIndex["metadataClaims"]> {
  const bytes = new Uint8Array(METADATA_CLAIM_BITMAP_BYTES);
  for (const position of collisions) {
    bytes[position >>> 3] = (bytes[position >>> 3] ?? 0) | (1 << (position & 7));
  }
  return {
    complete,
    collisionBitmap: btoa(String.fromCharCode(...bytes)),
  };
}

function index(bookId: string): CatalogMatchIndex {
  return {
    profileId: "profile-a",
    generatedAt: "2026-08-29T10:00:00.000Z",
    metadataClaims: claimSummary(),
    entries: [{
      bookId,
      sourceFilename: "Meditations.epub",
      sourceFormat: "EPUB",
      sourceSize: 123,
      contentHash: "a".repeat(64),
      identifiers: ["isbn:9780000000001"],
      title: "Meditations",
      authors: ["Marcus Aurelius"],
      deliveries: [],
    }],
  };
}

async function inventory(bookId: string, status: "complete" | "partial" = "complete"): Promise<KindleInventorySnapshot> {
  const token = await createManagedFilenameToken(bookId, "a".repeat(64));
  return {
    status,
    storageId: 1,
    documentsHandle: 2,
    objects: [{
      handle: 10,
      storageId: 1,
      parentHandle: 2,
      objectFormat: 0xb00a,
      protectionStatus: 0,
      associationType: 0,
      size: 321,
      filename: `Meditations-${token}-20260829T100000Z-abcdef.azw3`,
      relativePath: `Books/Meditations-${token}.azw3`,
      depth: 2,
      kind: "file",
      managedToken: token,
      metadataAdjusted: false,
    }, {
      handle: 11,
      storageId: 1,
      parentHandle: 2,
      objectFormat: 0xb00a,
      protectionStatus: 0,
      associationType: 0,
      size: 20,
      filename: "unmanaged.azw3",
      relativePath: "unmanaged.azw3",
      depth: 1,
      kind: "file",
      metadataAdjusted: false,
      title: "A Distinct Unmanaged Book",
      authors: ["Another Author"],
      identifiers: [],
      bookMetadataState: "enriched",
    }],
    issues: status === "partial" ? [{ code: "children-unavailable", operation: "list-children" }] : [],
    issueCount: status === "partial" ? 1 : 0,
    scannedObjectCount: 2,
    bookMetadata: {
      status: "complete",
      eligibleObjectCount: 2,
      attemptedObjectCount: 2,
      parsedObjectCount: 2,
      enrichedObjectCount: 1,
      failedObjectCount: 0,
      skippedObjectCount: 0,
      indistinguishableObjectCount: 0,
      readByteCount: 341,
      budgetedByteCount: 341,
      truncated: false,
      truncationReasons: [],
    },
  };
}

describe("catalog/Kindle reconciliation", () => {
  it("applies a manual same-book choice only to one unchanged candidate in a complete inventory", async () => {
    const base = await inventory("another-book");
    const possible: KindleInventorySnapshot = {
      ...base,
      objects: [{
        ...base.objects[1]!,
        filename: "Meditations.azw3",
        relativePath: "Books/Meditations.azw3",
        modificationDate: "20260903T120000",
      }],
      scannedObjectCount: 1,
    };
    const decisions = createKindleManualMatchDecisionStore({ persistence: null });
    const options = {
      deviceLabel: "Kindle",
      deviceIdentity: { key: "d".repeat(64), stability: "session" as const },
      manualMatchDecisions: decisions,
    };
    const first = await reconcileCatalogIndexes([index("book-1")], possible, options);
    expect(first.statuses.get("book-1")).toBe("possible");
    expect(first.inventory.items[0]?.candidates?.[0]?.evidence).toMatchObject({
      tier: "filename-similarity",
      candidateCount: 1,
      comparisons: expect.objectContaining({ filename: "match" }),
    });
    const evidence = [...first.manualMatchEvidence.values()][0]!;
    expect(await decisions.remember(evidence, "same-book")).toBe(true);

    const confirmed = await reconcileCatalogIndexes([index("book-1")], possible, options);
    expect(confirmed.statuses.get("book-1")).toBe("confirmed");
    expect(confirmed.inventory.items[0]).toMatchObject({
      bookId: "book-1",
      match: "confirmed",
      candidates: [expect.objectContaining({ decision: "same-book" })],
    });

    const changed = await reconcileCatalogIndexes([index("book-1")], {
      ...possible,
      objects: [{ ...possible.objects[0]!, size: possible.objects[0]!.size + 1 }],
    }, options);
    expect(changed.statuses.get("book-1")).toBe("possible");
    expect(changed.inventory.items[0]?.candidates?.[0]?.decision).toBeUndefined();
  });

  it("retires a manual same-book choice when the catalog presentation changes", async () => {
    const base = await inventory("another-book");
    const possible: KindleInventorySnapshot = {
      ...base,
      objects: [{
        ...base.objects[1]!,
        filename: "Meditations.azw3",
        relativePath: "Books/Meditations.azw3",
        modificationDate: "20260903T120000",
      }],
      scannedObjectCount: 1,
    };
    const decisions = createKindleManualMatchDecisionStore({ persistence: null });
    const options = {
      deviceLabel: "Kindle",
      deviceIdentity: { key: "d".repeat(64), stability: "session" as const },
      manualMatchDecisions: decisions,
    };
    const baseIndex = index("book-1");
    const original: CatalogMatchIndex = {
      ...baseIndex,
      entries: [{ ...baseIndex.entries[0]!, presentationVersion: "a".repeat(64) }],
    };
    const first = await reconcileCatalogIndexes([original], possible, options);
    expect(await decisions.remember([...first.manualMatchEvidence.values()][0]!, "same-book")).toBe(true);
    expect((await reconcileCatalogIndexes([original], possible, options)).statuses.get("book-1")).toBe("confirmed");

    const changed: CatalogMatchIndex = {
      ...original,
      entries: [{ ...original.entries[0]!, presentationVersion: "b".repeat(64) }],
    };
    const result = await reconcileCatalogIndexes([changed], possible, options);

    expect(result.statuses.get("book-1")).toBe("possible");
    expect(result.inventory.items[0]?.candidates?.[0]?.decision).toBeUndefined();
  });

  it("removes a manually rejected exact candidate without resurrecting an absent object", async () => {
    const base = await inventory("another-book");
    const possible: KindleInventorySnapshot = {
      ...base,
      objects: [{ ...base.objects[1]!, filename: "Meditations.azw3", relativePath: "Meditations.azw3" }],
      scannedObjectCount: 1,
    };
    const decisions = createKindleManualMatchDecisionStore({ persistence: null });
    const options = {
      deviceLabel: "Kindle",
      deviceIdentity: { key: "d".repeat(64), stability: "session" as const },
      manualMatchDecisions: decisions,
    };
    const first = await reconcileCatalogIndexes([index("book-1")], possible, options);
    expect(await decisions.remember([...first.manualMatchEvidence.values()][0]!, "not-this-book")).toBe(true);
    const rejected = await reconcileCatalogIndexes([index("book-1")], possible, options);

    expect(rejected.statuses.get("book-1")).toBe("not-on-kindle");
    expect(rejected.inventory.items[0]).toMatchObject({ match: "unmatched" });
    expect(rejected.inventory.items[0]?.candidates?.[0]).toMatchObject({ decision: "not-this-book" });
  });

  it("marks only a unique managed token in a complete inventory as confirmed", async () => {
    const result = await reconcileCatalogIndexes(
      [index("book-1")],
      await inventory("book-1"),
      { deviceLabel: "Household Kindle", scannedAt: new Date("2026-08-29T12:00:00Z") },
    );

    expect(result.statuses.get("book-1")).toBe("confirmed");
    expect(result.statusCountsByProfile.get("profile-a")).toEqual({
      confirmed: 1,
      possible: 0,
      notOnKindle: 0,
      unknown: 0,
    });
    expect(result.inventory.completeness).toBe("complete");
    expect(result.inventory.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ bookId: "book-1", match: "confirmed", managed: true }),
      expect.objectContaining({ filename: "unmanaged.azw3", match: "unmatched", managed: false }),
    ]));
  });

  it("preserves parsed authors and identifiers for presentation without inventing absent metadata", async () => {
    const snapshot = await inventory("book-1");
    const authors = ["Marcus Aurelius", "Gregory Hays"];
    const identifiers = ["isbn:9780000000001", "asin:B000TEST123"];
    const result = await reconcileCatalogIndexes([index("book-1")], {
      ...snapshot,
      objects: [snapshot.objects[0]!, { ...snapshot.objects[1]!, authors, identifiers }],
    }, { deviceLabel: "Kindle" });

    expect(result.inventory.items[1]).toMatchObject({
      author: "Marcus Aurelius, Gregory Hays",
      authors,
      identifiers,
    });
    expect(result.inventory.items[0]).not.toHaveProperty("authors");
    expect(result.inventory.items[0]).not.toHaveProperty("identifiers");
  });

  it.each(["kfx", "azw", "azw8", "prc"] as const)(
    "uses a unique managed .%s object as Kindle presence evidence",
    async (extension) => {
      const snapshot = await inventory("book-1");
      const managed = snapshot.objects[0]!;
      const extended: KindleInventorySnapshot = {
        ...snapshot,
        objects: [{
          ...managed,
          filename: managed.filename.replace(/\.azw3$/u, `.${extension}`),
          relativePath: managed.relativePath.replace(/\.azw3$/u, `.${extension}`),
        }],
        scannedObjectCount: 1,
        bookMetadata: {
          ...snapshot.bookMetadata!,
          eligibleObjectCount: 1,
          attemptedObjectCount: 1,
          parsedObjectCount: 1,
          enrichedObjectCount: 0,
          readByteCount: managed.size,
          budgetedByteCount: managed.size,
        },
      };

      const result = await reconcileCatalogIndexes([index("book-1")], extended, { deviceLabel: "Kindle" });

      expect(result.statuses.get("book-1")).toBe("confirmed");
      expect(result.inventory.items[0]).toMatchObject({
        format: extension.toLocaleUpperCase("en-US"),
        bookId: "book-1",
        match: "confirmed",
      });
    },
  );

  it("associates every duplicate managed device copy with the same confirmed book", async () => {
    const snapshot = await inventory("book-1");
    const managed = snapshot.objects[0]!;
    const first = {
      ...managed,
      filename: managed.filename.replace(/\.azw3$/u, ".kfx"),
      relativePath: managed.relativePath.replace(/\.azw3$/u, ".kfx"),
    };
    const duplicate = {
      ...managed,
      handle: managed.handle + 1,
      filename: managed.filename.replace(/\.azw3$/u, ".azw8"),
      relativePath: managed.relativePath.replace(/\.azw3$/u, ".azw8"),
    };
    const ambiguous: KindleInventorySnapshot = {
      ...snapshot,
      objects: [first, duplicate],
      scannedObjectCount: 2,
      bookMetadata: {
        ...snapshot.bookMetadata!,
        eligibleObjectCount: 2,
        attemptedObjectCount: 2,
        parsedObjectCount: 0,
        enrichedObjectCount: 0,
        readByteCount: first.size + duplicate.size,
        budgetedByteCount: first.size + duplicate.size,
      },
    };

    const result = await reconcileCatalogIndexes([index("book-1")], ambiguous, { deviceLabel: "Kindle" });

    expect(result.statuses.get("book-1")).toBe("confirmed");
    expect(result.inventory.items).toHaveLength(2);
    expect(result.inventory.items.every(({ bookId, match }) => bookId === "book-1" && match === "confirmed")).toBe(true);
  });

  it("rotates strong match authority when a stable catalog path is replaced with different bytes", async () => {
    const priorVersionOnKindle = await inventory("book-1");
    const replacement = index("book-1");
    const replacementIndex: CatalogMatchIndex = {
      ...replacement,
      entries: [{ ...replacement.entries[0]!, contentHash: "b".repeat(64) }],
    };

    const result = await reconcileCatalogIndexes([replacementIndex], priorVersionOnKindle, {
      deviceLabel: "Kindle",
    });

    expect(result.statuses.get("book-1")).not.toBe("confirmed");
    expect(result.inventory.items[0]?.match).not.toBe("confirmed");
  });

  it("keeps an old managed version yellow but exposes its exact removal-only association", async () => {
    const oldVersion = await inventory("book-1");
    const oldToken = oldVersion.objects[0]!.managedToken!;
    const staleObject: KindleInventorySnapshot = {
      ...oldVersion,
      objects: [{
        ...oldVersion.objects[0]!,
        title: "Meditations",
        authors: ["Marcus Aurelius"],
        identifiers: ["isbn:978-0-0000-0000-1"],
        bookMetadataState: "enriched",
      }],
      scannedObjectCount: 1,
      bookMetadata: {
        ...oldVersion.bookMetadata!,
        eligibleObjectCount: 1,
        attemptedObjectCount: 1,
        parsedObjectCount: 1,
        enrichedObjectCount: 1,
        indistinguishableObjectCount: 0,
        readByteCount: 321,
        budgetedByteCount: 321,
      },
    };
    const replacement = index("book-1");
    const replacementIndex: CatalogMatchIndex = {
      ...replacement,
      entries: [{
        ...replacement.entries[0]!,
        contentHash: "b".repeat(64),
        staleManagedTokens: [oldToken],
      }],
    };

    const result = await reconcileCatalogIndexes([replacementIndex], staleObject, {
      deviceLabel: "Kindle",
      deviceKey: "device-key",
    });

    expect(result.statuses.get("book-1")).toBe("possible");
    expect(result.inventory.items[0]).toMatchObject({
      bookId: "book-1",
      match: "possible",
      managed: true,
      stalePresentation: true,
    });
    expect(result.inventory.possibleMatches).toEqual([
      expect.objectContaining({
        profileId: "profile-a",
        bookId: "book-1",
        evidence: expect.objectContaining({ tier: "prior-presentation", candidateCount: 1 }),
      }),
    ]);
  });

  it("omits settings only from display while keeping documents and unresolved books", async () => {
    const source = await inventory("existing");
    const names = ["a".repeat(32) + ".settings", "B.SETTINGS", "a".repeat(32), "Notes.txt", "Novel.settings.kfx"];
    const extra = names.map((filename, i) => ({
      ...source.objects[1]!, filename, relativePath: filename, handle: 20 + i,
      title: undefined, authors: undefined, bookMetadataState: undefined,
    }));
    const snapshot = { ...source, objects: [...source.objects, ...extra] };
    const result = await reconcileCatalogIndexes([index("new")], snapshot, { deviceLabel: "Kindle" });
    expect(result.inventory.items.map(item => item.filename)).toEqual([
      ...source.objects.map(item => item.filename), ...names.slice(2),
    ]);
    expect(result.inventory.total).toBe(5);
    expect(result.statuses.get("new")).toBe("unknown");
    expect(snapshot.objects).toHaveLength(7);
  });

  it("never confirms a managed-looking token on a non-book Kindle object", async () => {
    const snapshot = await inventory("book-1");
    const nonBook: KindleInventorySnapshot = {
      ...snapshot,
      objects: [{
        ...snapshot.objects[0]!,
        filename: snapshot.objects[0]!.filename.replace(/\.azw3$/u, ".txt"),
        relativePath: snapshot.objects[0]!.relativePath.replace(/\.azw3$/u, ".txt"),
      }],
      scannedObjectCount: 1,
      bookMetadata: {
        ...snapshot.bookMetadata!,
        eligibleObjectCount: 0,
        attemptedObjectCount: 0,
        parsedObjectCount: 0,
        enrichedObjectCount: 0,
        readByteCount: 0,
        budgetedByteCount: 0,
      },
    };

    const result = await reconcileCatalogIndexes([index("book-1")], nonBook, { deviceLabel: "Kindle" });

    expect(result.statuses.get("book-1")).toBe("not-on-kindle");
    expect(result.inventory.items[0]).toMatchObject({ managed: true, match: "unmatched" });
  });

  it("downgrades token evidence when inventory is partial and labels cached data Last seen", async () => {
    const result = await reconcileCatalogIndexes(
      [index("book-1")],
      await inventory("book-1", "partial"),
      { deviceLabel: "Kindle" },
    );

    expect(result.statuses.get("book-1")).toBe("possible");
    expect(asLastSeenInventory(result.inventory)?.completeness).toBe("last-seen");
  });

  it("preserves an actionable explanation when a partial inventory has no candidate object", async () => {
    const base = await inventory("different-book", "partial");
    const partial: KindleInventorySnapshot = {
      ...base,
      objects: [],
      scannedObjectCount: 0,
      bookMetadata: {
        ...base.bookMetadata!,
        status: "partial",
        eligibleObjectCount: 0,
        attemptedObjectCount: 0,
        parsedObjectCount: 0,
        enrichedObjectCount: 0,
        failedObjectCount: 0,
        skippedObjectCount: 0,
        indistinguishableObjectCount: 0,
        readByteCount: 0,
        budgetedByteCount: 0,
      },
    };

    const result = await reconcileCatalogIndexes([index("book-1")], partial, { deviceLabel: "Kindle" });

    expect(result.statuses.get("book-1")).toBe("possible");
    expect(result.inventory.items).toHaveLength(0);
    expect(result.inventory.possibleMatches).toEqual([{
      profileId: "profile-a",
      bookId: "book-1",
      reason: "The Kindle scan was incomplete, so this possible match cannot be confirmed.",
      evidence: expect.objectContaining({
        tier: "inventory-partial",
        inventoryCompleteness: "partial",
        candidateCount: 0,
        ambiguous: true,
        comparisons: {
          title: "not-compared",
          authors: "not-compared",
          identifiers: "not-compared",
          filename: "not-compared",
          size: "not-compared",
        },
      }),
    }]);
  });

  it("never gives failed, queued, or sending delivery records strong match authority", async () => {
    const deviceSnapshot = await inventory("different-book");
    const deviceToken = deviceSnapshot.objects[0]!.managedToken!;
    for (const status of ["failed", "queued", "sending"] as const) {
      const failedIndex = index("book-1");
      const withUnprovenDelivery: CatalogMatchIndex = {
        ...failedIndex,
        entries: [{
          ...failedIndex.entries[0]!,
          deliveries: [{
            deviceKey: "device-key",
            filename: deviceSnapshot.objects[0]!.filename,
            artifactSize: deviceSnapshot.objects[0]!.size,
            managedToken: deviceToken,
            status,
            deliveredAt: "2026-08-29T10:00:00.000Z",
          }],
        }],
      };

      const result = await reconcileCatalogIndexes([withUnprovenDelivery], deviceSnapshot, {
        deviceLabel: "Kindle",
        deviceKey: "device-key",
      });
      expect(result.statuses.get("book-1"), status).not.toBe("confirmed");
    }
  });

  it("confirms a uniquely enriched unmanaged book by normalized title and author", async () => {
    const snapshot = await inventory("another-book");
    const enriched: KindleInventorySnapshot = {
      ...snapshot,
      objects: [{
        ...snapshot.objects[1]!,
        title: "Meditations",
        authors: ["Marcus Aurelius"],
        identifiers: [],
        bookMetadataState: "enriched",
      }],
      scannedObjectCount: 1,
      bookMetadata: {
        ...snapshot.bookMetadata!,
        eligibleObjectCount: 1,
        attemptedObjectCount: 1,
        parsedObjectCount: 1,
        enrichedObjectCount: 1,
        readByteCount: 20,
        budgetedByteCount: 20,
      },
    };

    const result = await reconcileCatalogIndexes([index("book-unmanaged")], enriched, {
      deviceLabel: "Kindle",
    });

    expect(result.statuses.get("book-unmanaged")).toBe("confirmed");
    expect(result.inventory.items[0]).toMatchObject({
      title: "Meditations",
      author: "Marcus Aurelius",
      bookId: "book-unmanaged",
      managed: false,
      match: "confirmed",
    });
  });

  it("scopes Calibre-compatible metadata matching to the selected profile", async () => {
    const snapshot = await inventory("another-book");
    const enriched: KindleInventorySnapshot = {
      ...snapshot,
      objects: [{
        ...snapshot.objects[1]!,
        title: "Meditations",
        authors: ["Marcus Aurelius"],
        identifiers: ["isbn:978-0-0000-0000-1"],
        bookMetadataState: "enriched",
      }],
      scannedObjectCount: 1,
      bookMetadata: {
        ...snapshot.bookMetadata!,
        eligibleObjectCount: 1,
        attemptedObjectCount: 1,
        parsedObjectCount: 1,
        enrichedObjectCount: 1,
        readByteCount: 20,
        budgetedByteCount: 20,
      },
    };
    const collided = index("book-unmanaged");
    const result = await reconcileCatalogIndexes([{ ...collided, metadataClaims: claimSummary([0]) }], enriched, {
      deviceLabel: "Kindle",
    });

    expect(result.statuses.get("book-unmanaged")).toBe("confirmed");
    expect(result.inventory.items[0]?.match).toBe("confirmed");
  });

  it("does not let a legacy cross-profile summary weaken selected-profile evidence", async () => {
    const unmanagedSnapshot = await inventory("another-book");
    const enriched: KindleInventorySnapshot = {
      ...unmanagedSnapshot,
      objects: [{
        ...unmanagedSnapshot.objects[1]!,
        title: "Meditations",
        authors: ["Marcus Aurelius"],
        identifiers: ["isbn:978-0-0000-0000-1"],
        bookMetadataState: "enriched",
      }],
      scannedObjectCount: 1,
      bookMetadata: {
        ...unmanagedSnapshot.bookMetadata!,
        eligibleObjectCount: 1,
        attemptedObjectCount: 1,
        parsedObjectCount: 1,
        enrichedObjectCount: 1,
        readByteCount: 20,
        budgetedByteCount: 20,
      },
    };
    const incomplete = index("book-unmanaged");
    const metadataResult = await reconcileCatalogIndexes([
      { ...incomplete, metadataClaims: claimSummary([], false) },
    ], enriched, { deviceLabel: "Kindle" });
    expect(metadataResult.statuses.get("book-unmanaged")).toBe("confirmed");

    const managed = index("book-managed");
    const managedResult = await reconcileCatalogIndexes([
      { ...managed, metadataClaims: claimSummary([0], false) },
    ], await inventory("book-managed"), { deviceLabel: "Kindle" });
    expect(managedResult.statuses.get("book-managed")).toBe("confirmed");
  });

  it("uses a verified AZW3 byte length in the live title-author-size tier", async () => {
    const snapshot = await inventory("another-book");
    const enriched: KindleInventorySnapshot = {
      ...snapshot,
      objects: [{
        ...snapshot.objects[1]!,
        size: 123,
        title: "Meditations",
        authors: ["Marcus Aurelius"],
        identifiers: [],
        bookMetadataState: "enriched",
      }],
      scannedObjectCount: 1,
      bookMetadata: {
        ...snapshot.bookMetadata!,
        eligibleObjectCount: 1,
        attemptedObjectCount: 1,
        parsedObjectCount: 1,
        enrichedObjectCount: 1,
        indistinguishableObjectCount: 0,
        readByteCount: 123,
        budgetedByteCount: 123,
      },
    };
    const azw3 = index("book-azw3");
    const azw3Index: CatalogMatchIndex = {
      ...azw3,
      entries: [{
        ...azw3.entries[0]!,
        sourceFilename: "Meditations.azw3",
        sourceFormat: "AZW3",
        sourceSize: 123,
        identifiers: [],
      }],
    };

    const result = await reconcileCatalogIndexes([azw3Index], enriched, { deviceLabel: "Kindle" });

    expect(result.statuses.get("book-azw3")).toBe("confirmed");
    expect(result.inventory.items[0]).toMatchObject({ bookId: "book-azw3", match: "confirmed" });
  });

  it("falls through from an unusable EPUB source length to Calibre-compatible title-author evidence", async () => {
    const snapshot = await inventory("another-book");
    const enriched: KindleInventorySnapshot = {
      ...snapshot,
      objects: [{
        ...snapshot.objects[1]!,
        size: 123,
        title: "Meditations",
        authors: ["Marcus Aurelius"],
        identifiers: [],
        bookMetadataState: "enriched",
      }],
      scannedObjectCount: 1,
      bookMetadata: {
        ...snapshot.bookMetadata!,
        eligibleObjectCount: 1,
        attemptedObjectCount: 1,
        parsedObjectCount: 1,
        enrichedObjectCount: 1,
        indistinguishableObjectCount: 0,
        readByteCount: 123,
        budgetedByteCount: 123,
      },
    };

    const result = await reconcileCatalogIndexes([index("book-epub")], enriched, { deviceLabel: "Kindle" });

    expect(result.statuses.get("book-epub")).toBe("confirmed");
    expect(result.inventory.items[0]).toMatchObject({ bookId: "book-epub", match: "confirmed" });
  });

  it("confirms an exact parsed row even when an unrelated object's metadata is incomplete", async () => {
    const snapshot = await inventory("another-book");
    const exact = {
      ...snapshot.objects[1]!,
      title: "Meditations",
      authors: ["Marcus Aurelius"],
      identifiers: ["isbn:978-0-0000-0000-1"],
      bookMetadataState: "enriched" as const,
    };
    const unread = {
      ...snapshot.objects[1]!,
      handle: 12,
      filename: "unread.azw3",
      relativePath: "unread.azw3",
      title: undefined,
      authors: undefined,
      identifiers: undefined,
      bookMetadataState: "skipped-object-count" as const,
    };
    const incomplete: KindleInventorySnapshot = {
      ...snapshot,
      objects: [exact, unread],
      scannedObjectCount: 2,
      bookMetadata: {
        ...snapshot.bookMetadata!,
        status: "partial",
        eligibleObjectCount: 2,
        attemptedObjectCount: 1,
        parsedObjectCount: 1,
        enrichedObjectCount: 1,
        skippedObjectCount: 1,
        indistinguishableObjectCount: 0,
        readByteCount: 20,
        budgetedByteCount: 20,
        truncated: true,
        truncationReasons: ["object-count"],
      },
    };

    const result = await reconcileCatalogIndexes([index("book-unmanaged")], incomplete, {
      deviceLabel: "Kindle",
    });

    expect(result.statuses.get("book-unmanaged")).toBe("confirmed");
    expect(result.inventory.items.find(({ filename }) => filename === "unmanaged.azw3")).toMatchObject({
      bookId: "book-unmanaged",
      match: "confirmed",
    });
    expect(result.inventory.items.find(({ filename }) => filename === "unread.azw3")).toMatchObject({
      match: "unmatched",
    });
  });

  it("deterministically assigns an indistinguishable Kindle object to one selected-profile book", async () => {
    const snapshot = await inventory("another-book");
    const enriched: KindleInventorySnapshot = {
      ...snapshot,
      objects: [{
        ...snapshot.objects[1]!,
        title: "Meditations",
        authors: ["Marcus Aurelius"],
        identifiers: ["isbn:978-0-0000-0000-1"],
        bookMetadataState: "enriched",
      }],
      scannedObjectCount: 1,
      bookMetadata: {
        ...snapshot.bookMetadata!,
        eligibleObjectCount: 1,
        attemptedObjectCount: 1,
        parsedObjectCount: 1,
        enrichedObjectCount: 1,
        readByteCount: 20,
        budgetedByteCount: 20,
      },
    };
    const first = index("book-a");
    const indistinguishable = { ...first.entries[0]!, identifiers: [] };
    const ambiguousIndex: CatalogMatchIndex = {
      ...first,
      entries: [{ ...indistinguishable, bookId: "book-b" }, indistinguishable],
    };

    const result = await reconcileCatalogIndexes([ambiguousIndex], enriched, { deviceLabel: "Kindle" });

    expect(result.statuses.get("book-a")).toBe("confirmed");
    expect(result.statuses.get("book-b")).toBe("not-on-kindle");
    expect(result.statusCountsByProfile.get("profile-a")).toEqual({
      confirmed: 1,
      possible: 0,
      notOnKindle: 1,
      unknown: 0,
    });
    expect(result.inventory.items[0]).toMatchObject({ bookId: "book-a", match: "confirmed" });
  });

  it("lets a non-lexicographic preferred presentation win a current confirmed tie", async () => {
    const snapshot = await inventory("another-book");
    const enriched: KindleInventorySnapshot = {
      ...snapshot,
      objects: [{
        ...snapshot.objects[1]!,
        title: "Meditations",
        authors: ["Marcus Aurelius"],
        identifiers: ["isbn:978-0-0000-0000-1"],
        bookMetadataState: "enriched",
      }],
      scannedObjectCount: 1,
      bookMetadata: {
        ...snapshot.bookMetadata!,
        eligibleObjectCount: 1,
        attemptedObjectCount: 1,
        parsedObjectCount: 1,
        enrichedObjectCount: 1,
        readByteCount: 20,
        budgetedByteCount: 20,
      },
    };
    const first = index("book-a");
    const indistinguishable = { ...first.entries[0]!, identifiers: [] };
    const preferredIndex: CatalogMatchIndex = {
      ...first,
      entries: [
        indistinguishable,
        { ...indistinguishable, bookId: "book-z", preferredPresentation: true },
      ],
    };

    const result = await reconcileCatalogIndexes([preferredIndex], enriched, { deviceLabel: "Kindle" });

    expect(result.statuses.get("book-a")).toBe("not-on-kindle");
    expect(result.statuses.get("book-z")).toBe("confirmed");
    expect(result.inventory.items[0]).toMatchObject({ bookId: "book-z", match: "confirmed" });
  });

  it("ignores a stale preference whose book is not among the current confirmed claims", async () => {
    const snapshot = await inventory("another-book");
    const enriched: KindleInventorySnapshot = {
      ...snapshot,
      objects: [{
        ...snapshot.objects[1]!,
        title: "Meditations",
        authors: ["Marcus Aurelius"],
        identifiers: ["isbn:978-0-0000-0000-1"],
        bookMetadataState: "enriched",
      }],
      scannedObjectCount: 1,
      bookMetadata: {
        ...snapshot.bookMetadata!,
        eligibleObjectCount: 1,
        attemptedObjectCount: 1,
        parsedObjectCount: 1,
        enrichedObjectCount: 1,
        readByteCount: 20,
        budgetedByteCount: 20,
      },
    };
    const first = index("book-a");
    const indistinguishable = { ...first.entries[0]!, identifiers: [] };
    const stalePreference: CatalogMatchIndex = {
      ...first,
      entries: [
        { ...indistinguishable, bookId: "book-b" },
        indistinguishable,
        {
          ...indistinguishable,
          bookId: "book-z",
          preferredPresentation: true,
          title: "A different book",
          authors: ["A different author"],
        },
      ],
    };

    const result = await reconcileCatalogIndexes([stalePreference], enriched, { deviceLabel: "Kindle" });

    expect(result.statuses.get("book-a")).toBe("confirmed");
    expect(result.statuses.get("book-b")).toBe("not-on-kindle");
    expect(result.statuses.get("book-z")).toBe("not-on-kindle");
    expect(result.inventory.items[0]).toMatchObject({ bookId: "book-a", match: "confirmed" });
  });

  it("does not leave a weak overlapping-author claim possible after an exact Calibre match wins", async () => {
    const snapshot = await inventory("another-book");
    const enriched: KindleInventorySnapshot = {
      ...snapshot,
      objects: [{
        ...snapshot.objects[1]!,
        title: "Meditations",
        authors: ["Marcus Aurelius"],
        identifiers: [],
        bookMetadataState: "enriched",
      }],
      scannedObjectCount: 1,
      bookMetadata: {
        ...snapshot.bookMetadata!,
        eligibleObjectCount: 1,
        attemptedObjectCount: 1,
        parsedObjectCount: 1,
        enrichedObjectCount: 1,
        readByteCount: 20,
        budgetedByteCount: 20,
      },
    };
    const exact = index("book-exact");
    const base = { ...exact.entries[0]!, identifiers: [] };
    const overlapping: CatalogMatchIndex = {
      ...exact,
      entries: [
        base,
        { ...base, bookId: "book-overlap", authors: ["Marcus Aurelius", "Another Author"] },
      ],
    };

    const result = await reconcileCatalogIndexes([overlapping], enriched, { deviceLabel: "Kindle" });

    expect(result.statuses.get("book-exact")).toBe("confirmed");
    expect(result.statuses.get("book-overlap")).toBe("not-on-kindle");
    expect(result.inventory.items[0]).toMatchObject({ bookId: "book-exact", match: "confirmed" });
  });

  it("keeps absence unknown when bounded Kindle metadata enrichment is incomplete", async () => {
    const snapshot = await inventory("some-other-book");
    const metadataPartial: KindleInventorySnapshot = {
      ...snapshot,
      objects: snapshot.objects.slice(1),
      scannedObjectCount: 1,
      bookMetadata: {
        ...snapshot.bookMetadata!,
        status: "partial",
        eligibleObjectCount: 1,
        attemptedObjectCount: 0,
        parsedObjectCount: 0,
        enrichedObjectCount: 0,
        skippedObjectCount: 1,
        readByteCount: 0,
        budgetedByteCount: 0,
        truncated: true,
        truncationReasons: ["object-count"],
      },
    };

    const result = await reconcileCatalogIndexes([index("book-unknown")], metadataPartial, {
      deviceLabel: "Kindle",
    });

    expect(result.statuses.get("book-unknown")).toBe("unknown");
    expect(result.statusCountsByProfile.get("profile-a")?.unknown).toBe(1);
    expect(result.inventory.metadata).toMatchObject({
      status: "partial",
      eligible: 1,
      enriched: 0,
      skipped: 1,
      truncated: true,
    });
    expect(result.inventory.completeness).toBe("complete");
    expect(result.inventory.truncated).toBe(false);
  });

  async function kfxFixture(extra = 0) {
    const base = await inventory("other");
    const entries = [index("one").entries[0]!, {
      ...index("two").entries[0]!, title: "A New Journey", sourceFilename: "A New Journey.epub",
    }];
    const catalog = [{ ...index("one"), entries }];
    const decisions = createKindleManualMatchDecisionStore({ persistence: null });
    const options = {
      deviceLabel: "Kindle", deviceIdentity: { key: "c".repeat(64), stability: "session" as const },
      manualMatchDecisions: decisions,
    };
    const objects = Array.from({ length: extra + 1 }, (_, i) => {
      const filename = i === 0 ? "Meditations_B012345678_EBOK.kfx" : "Unidentified-" + i + ".kfx";
      return {
        ...base.objects[1]!, handle: 100 + i, filename, relativePath: "Books/" + filename,
        modificationDate: "20261222T104512", title: undefined, authors: undefined, identifiers: undefined,
        bookMetadataState: "skipped-unsupported-format" as const,
      };
    });
    const snapshot: KindleInventorySnapshot = {
      ...base, objects, scannedObjectCount: objects.length,
      bookMetadata: {
        ...base.bookMetadata!, status: "partial", eligibleObjectCount: objects.length,
        parsedObjectCount: 0, enrichedObjectCount: 0, attemptedObjectCount: 0, skippedObjectCount: objects.length,
        truncated: true, truncationReasons: ["unsupported-format"],
      },
    };
    const check = (input = snapshot, opts = options) => reconcileCatalogIndexes(catalog, input, opts);
    return { catalog, decisions, options, objects, snapshot, check };
  }

  it("migrates a browser approval once and recognizes the same file on a second computer", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const db = new DatabaseSync(":memory:");
    try {
      const table = new KindleApprovals(db);
      const store = {
        instance: async () => table.namespace,
        lookup: async (entries: {key:string; legacy?:BookIdentity}[]) => table.lookup(entries),
        save: async (record:ApprovalRecord, book:BookIdentity|null) => table.save({...record,book}),
      };
      const { snapshot, objects } = await kfxFixture();
      const start = (size=objects[0]!.size) => new KindleIdentification(
        {...snapshot,objects:[{...objects[0]!,size}]}, vi.fn(),vi.fn(async () => []),store);
      const id = "mtp-00000064", mac = "a".repeat(64), other = "b".repeat(64);
      const book = {title:"An example",authors:["Writer"],source:"Manual" as const};
      const local = start(); await local.prepare(mac);
      expect(local.choose({id,token:local.reviews.get(id)!.token,action:"identify",book})).toBe(true);
      const hardware = await approvalIdentityForDevice("Sample-Serial-123",0x1949,0x9981);
      expect(hardware).toBeDefined();
      const migrated = start(); await migrated.prepare(mac,hardware);
      expect(migrated.reviews.get(id)).toMatchObject({shared:true,approved:book});
      const second = start(); await second.prepare(other,await approvalIdentityForDevice("Sample-Serial-123",0x1949,0x9981));
      expect(second.reviews.get(id)).toMatchObject({shared:true,approved:book});
      const unrelated = start(); await unrelated.prepare(other,await approvalIdentityForDevice("Other reader",0x1949,0x9981));
      expect(unrelated.reviews.get(id)?.approved).toBeUndefined();
      const changed = start(objects[0]!.size+1); await changed.prepare(other,hardware);
      expect(changed.reviews.get(id)?.approved).toBeUndefined();
      expect(await second.chooseShared({id,token:second.reviews.get(id)!.token,action:"undo"})).toBe(true);
      const revisit = start(); await revisit.prepare(mac,hardware);
      expect(revisit.reviews.get(id)?.approved).toBeUndefined();
      expect(await approvalIdentityForDevice(undefined,0x1949,0x9981)).toBeUndefined();
    } finally {
      localStorage.removeItem("shelfsend.title-reviewed.v1");
      db.close();
      vi.unstubAllGlobals();
    }
  });

  it("identifies a book outside the catalog only on approval and rechecks the device evidence", async () => {
    const { catalog, snapshot, options, objects } = await kfxFixture();
    const file = { ...objects[0]!, filename: "B012345678_EBOK.kfx" };
    const current = { ...snapshot, objects: [file] };
    const id = "mtp-00000064";
    const lookup = vi.fn(async () => []);
    const session = new KindleIdentification(current, vi.fn(), lookup);
    const read = () => reconcileCatalogIndexes(catalog, current, { ...options, deviceBookIdentities: session.identities });
    vi.stubGlobal("crypto", webcrypto);
    try {
      await session.prepare("a".repeat(64));
      await session.run();
      expect(lookup).not.toHaveBeenCalled();
      const first = session.reviews.get(id)!;
      expect(first.state).toBe("missing");
      session.choose({ action: "manual", id, token: first.token, title: "Other title", author: "Another Author" });
      expect(session.choose({ action: "approve", id, token: first.token, index: 0 })).toBe(false);
      expect((await read()).statuses.get("two")).toBe("unknown");
      expect(session.choose({ action: "approve", id, token: session.reviews.get(id)!.token, index: 0 })).toBe(true);
      expect((await read()).inventory.items[0]).toMatchObject({ title: "Other title", match: "unmatched", manuallyMatched: true });
      expect((await read()).statuses.get("two")).toBe("not-on-kindle");
      expect(file.title).toBeUndefined();
      for (const [device, size, expected] of [["a", file.size, true], ["a", 99, false], ["b", file.size, false]] as const) {
        const refresh = new KindleIdentification({ ...snapshot, objects: [{ ...file, handle: 11, size }] }, vi.fn(), lookup);
        await refresh.prepare(device.repeat(64));
        expect(!!refresh.identities.get(11)).toBe(expected);
      }
      session.choose({ action: "undo", id, token: session.reviews.get(id)!.token });
      expect((await read()).statuses.get("two")).toBe("unknown");
    } finally { localStorage.removeItem("shelfsend.title-reviewed.v1"); vi.unstubAllGlobals(); }
  });

  it("separates title approval from duplicate decisions and only holds the affected queue entry", async () => {
    const { catalog, snapshot, options, decisions } = await kfxFixture();
    const deviceBookIdentities = new Map([[100, { title: "Meditations", authors: ["Marcus Aurelius"], source: "Manual" as const }]]);
    const read = () => reconcileCatalogIndexes(catalog, snapshot, { ...options, deviceBookIdentities });
    const first = await read();
    expect(first.statuses.get("one")).toBe("possible");
    expect(first.statuses.get("two")).toBe("not-on-kindle");
    const evidence = [...first.manualMatchEvidence.values()][0]!;
    expect(await decisions.remember(evidence, "same-book")).toBe(true);
    expect((await read()).statuses.get("one")).toBe("confirmed");
    expect(await decisions.remember(evidence, "not-this-book")).toBe(true);
    expect((await read()).statuses.get("one")).toBe("not-on-kindle");
    await decisions.forget(evidence);
    expect((await read()).statuses.get("one")).toBe("possible");
  });

  it("supports unreadable non-KFX books and keeps incomplete scans blocked", async () => {
    const { catalog, snapshot, options, objects } = await kfxFixture();
    const other = { ...objects[0]!, filename: "Other.mobi", relativePath: "Other.mobi", bookMetadataState: "failed" as const };
    const current = { ...snapshot, objects: [other], bookMetadata: { ...snapshot.bookMetadata!,
      failedObjectCount: 1, skippedObjectCount: 0, truncated: false, truncationReasons: [] } };
    const session = new KindleIdentification(current, vi.fn(), async () => []);
    await session.prepare();
    const id = "mtp-00000064";
    session.choose({ action: "manual", id, token: session.reviews.get(id)!.token, title: "Other", author: "Writer" });
    session.choose({ action: "approve", id, token: session.reviews.get(id)!.token, index: 0 });
    const config = { ...options, deviceBookIdentities: session.identities };
    expect((await reconcileCatalogIndexes(catalog, current, config)).statuses.get("two")).toBe("not-on-kindle");
    for (const unsafe of [{ ...current, issueCount: 1 }, { ...current, status: "partial" as const },
      { ...current, bookMetadata: { ...current.bookMetadata, truncationReasons: ["transport-failure" as const] } }]) {
      expect((await reconcileCatalogIndexes(catalog, unsafe, config)).statuses.get("two")).not.toBe("not-on-kindle");
    }
  });

  it("does not accept a late provider response after manual input", async () => {
    const { snapshot } = await kfxFixture();
    let finish!: () => void;
    const waiting = new Promise<void>((r) => { finish = r; });
    const lookup = vi.fn(async () => { await waiting; return []; });
    const session = new KindleIdentification(snapshot, vi.fn(), lookup);
    await session.prepare();
    const running = session.run();
    const id = "mtp-00000064";
    session.choose({ action: "manual", id, token: session.reviews.get(id)!.token, title: "Other", author: "Writer" });
    finish();
    await running;
    expect(session.reviews.get(id)!.choices[0]?.title).toBe("Other");
    session.stop();
    expect(session.choose({ action: "approve", id, token: session.reviews.get(id)!.token, index: 0 })).toBe(false);
  });

  it("clears only a completely reviewed KFX gap and rechecks the exact live evidence after undo or reconnect", async () => {
    const { decisions, options, objects, snapshot, check } = await kfxFixture();
    const first = await check();
    expect(first.statuses.get("one")).toBe("possible");
    expect(first.statuses.get("two")).toBe("unknown");
    expect(first.inventory.items[0]?.candidates?.[0]?.suggestion).toEqual({ title: "Meditations", authors: ["Marcus Aurelius"], basis: "title" });
    const evidence = [...first.manualMatchEvidence.values()][0]!;
    expect(await decisions.remember(evidence, "same-book")).toBe(true);
    const yes = await check();
    expect(yes.inventory.items[0]).toMatchObject({ manuallyMatched: true, match: "confirmed", bookId: "one" });
    expect(yes.inventory.items[0]?.title).toBeUndefined();
    expect(yes.inventory.metadata).toMatchObject({ status: "partial", resolvedByReview: true });
    expect(yes.statuses.get("two")).toBe("not-on-kindle");
    expect(yes.statusCountsByProfile.get("profile-a")).toMatchObject({ confirmed: 1, notOnKindle: 1 });
    const switched = await check(snapshot, { ...options, deviceIdentity: { ...options.deviceIdentity, key: "f".repeat(64) } });
    expect(switched.statuses.get("two")).toBe("unknown");
    expect(switched.statuses.get("one")).toBe("possible");
    for (const patch of [{ size: 321 }, { modificationDate: "20261223T011202" }, { metadataAdjusted: true }]) {
      const changed = await check({ ...snapshot, objects: [{ ...objects[0]!, ...patch }] });
      expect(changed.statuses.get("two")).toBe("unknown");
      expect(changed.statuses.get("one")).toBe("possible");
    }
    expect((await check({ ...snapshot, status: "partial" })).statuses.get("one")).toBe("possible");
    await decisions.forget(evidence);
    expect((await check()).statuses.get("two")).toBe("unknown");
    expect(await decisions.remember(evidence, "not-this-book")).toBe(true);
    expect((await check()).statuses.get("one")).toBe("unknown");
  });

  it("leaves unrelated sends blocked with even one unidentified file among twenty KFX books", async () => {
    const { decisions, objects, snapshot, check } = await kfxFixture(19);
    const evidence = [...(await check()).manualMatchEvidence.values()][0]!;
    expect(await decisions.remember(evidence, "same-book")).toBe(true);
    const result = await check();
    expect(result.inventory.items).toHaveLength(20);
    expect(result.statuses.get("one")).toBe("confirmed");
    expect(result.statuses.get("two")).toBe("unknown");
    const duplicate = await check({ ...snapshot, objects: [objects[0]!, { ...objects[0]!, handle: 300 }] });
    expect(duplicate.manualMatchEvidence.size).toBe(0);
    expect(duplicate.statuses.get("one")).toBe("possible");
  });

  it("puts an exact title ahead of a partial title and holds both choices until reviewed", async () => {
    const { catalog, check, decisions, objects, snapshot } = await kfxFixture();
    const title = "Meditations on Travel";
    catalog[0]!.entries[1] = { ...catalog[0]!.entries[1]!, title };
    const book = "Meditations_on_Travel_B012345678_EBOK.kfx";
    const scan = { ...snapshot, objects: [{ ...objects[0]!, filename: book, relativePath: book }] };
    const first = await check(scan);
    expect(first.inventory.items[0]?.candidates?.map((c) => c.bookId)).toEqual(["two", "one"]);
    const [partial, exact] = [...first.manualMatchEvidence.values()];
    await decisions.remember(exact!, "same-book");
    expect((await check(scan)).statuses.get("one")).toBe("possible");
    await decisions.remember(partial!, "not-this-book");
    expect((await check(scan)).statuses.get("one")).toBe("not-on-kindle");
  });

  it("does not infer absence from a review without a live timestamp or with other unfinished work", async () => {
    const { decisions, check, objects, snapshot } = await kfxFixture();
    for (const input of [
      { ...snapshot, objects: [{ ...objects[0]!, modificationDate: undefined }] },
      { ...snapshot, bookMetadata: { ...snapshot.bookMetadata!, failedObjectCount: 1 } },
      { ...snapshot, issueCount: 1 },
    ]) {
      const [choice] = (await check(input)).manualMatchEvidence.values();
      await decisions.remember(choice!, "same-book");
      expect((await check(input)).statuses.get("two")).toBe("unknown");
    }
  });

  it("keeps competing filenames unresolved and refuses two stored confirmations on one object", async () => {
    const { catalog, decisions, check } = await kfxFixture();
    catalog[0]!.entries[1] = { ...catalog[0]!.entries[1]!, title: "Meditations" };
    const [first, second] = [...(await check()).manualMatchEvidence.values()];
    await decisions.remember(first!, "same-book");
    expect((await check()).statuses.get("two")).toBe("possible");
    await decisions.remember(second!, "same-book");
    expect([...(await check()).statuses.values()]).toEqual(["possible", "possible"]);
  });

  it("keeps absence unknown when an unmanaged KFX object has no supported metadata parser", async () => {
    const snapshot = await inventory("some-other-book");
    const opaqueKfx = {
      ...snapshot.objects[1]!,
      filename: "opaque-amazon-book.KFX",
      relativePath: "opaque-amazon-book.KFX",
      title: undefined,
      authors: undefined,
      identifiers: undefined,
      bookMetadataState: "skipped-unsupported-format" as const,
    };
    const metadataPartial: KindleInventorySnapshot = {
      ...snapshot,
      objects: [opaqueKfx],
      scannedObjectCount: 1,
      bookMetadata: {
        ...snapshot.bookMetadata!,
        status: "partial",
        eligibleObjectCount: 1,
        attemptedObjectCount: 0,
        parsedObjectCount: 0,
        enrichedObjectCount: 0,
        skippedObjectCount: 1,
        readByteCount: 0,
        budgetedByteCount: 0,
        truncated: true,
        truncationReasons: ["unsupported-format"],
      },
    };

    const result = await reconcileCatalogIndexes([index("book-unknown")], metadataPartial, {
      deviceLabel: "Kindle",
    });

    expect(result.statuses.get("book-unknown")).toBe("unknown");
    expect(result.inventory.items[0]).toMatchObject({
      filename: "opaque-amazon-book.KFX",
      match: "unmatched",
    });
  });

  it.each([
    {
      label: "empty",
      metadata: {
        title: undefined,
        authors: [] as readonly string[],
        identifiers: [] as readonly string[],
        bookMetadataState: "empty" as const,
      },
    },
    {
      label: "title-only",
      metadata: {
        title: "An Unidentified Kindle Book",
        authors: [] as readonly string[],
        identifiers: [] as readonly string[],
        bookMetadataState: "enriched" as const,
      },
    },
  ])("keeps global absence unknown for a parsed $label unmanaged object", async ({ metadata }) => {
    const snapshot = await inventory("some-other-book");
    const insufficient: KindleInventorySnapshot = {
      ...snapshot,
      objects: [{ ...snapshot.objects[1]!, ...metadata }],
      scannedObjectCount: 1,
      // Deliberately retain a legacy/optimistic complete summary: reconciliation
      // must independently reject global absence from the actual object evidence.
      bookMetadata: {
        ...snapshot.bookMetadata!,
        status: "complete",
        eligibleObjectCount: 1,
        attemptedObjectCount: 1,
        parsedObjectCount: 1,
        enrichedObjectCount: metadata.bookMetadataState === "empty" ? 0 : 1,
        indistinguishableObjectCount: 0,
        readByteCount: 20,
        budgetedByteCount: 20,
      },
    };

    const result = await reconcileCatalogIndexes([index("book-unknown")], insufficient, {
      deviceLabel: "Kindle",
    });

    expect(result.statuses.get("book-unknown")).toBe("unknown");
    expect(result.statusCountsByProfile.get("profile-a")?.unknown).toBe(1);
  });

  it.each([
    {
      label: "trustworthy identifier",
      metadata: {
        title: undefined,
        authors: [] as readonly string[],
        identifiers: ["asin:B0DISTINCT"] as readonly string[],
      },
    },
    {
      label: "title and author",
      metadata: {
        title: "A Distinct Kindle Book",
        authors: ["Another Author"] as readonly string[],
        identifiers: [] as readonly string[],
      },
    },
  ])("does not broaden global unknown for an unmanaged object with $label", async ({ metadata }) => {
    const snapshot = await inventory("some-other-book");
    const distinguishable: KindleInventorySnapshot = {
      ...snapshot,
      objects: [{
        ...snapshot.objects[1]!,
        ...metadata,
        bookMetadataState: "enriched",
      }],
      scannedObjectCount: 1,
      bookMetadata: {
        ...snapshot.bookMetadata!,
        eligibleObjectCount: 1,
        attemptedObjectCount: 1,
        parsedObjectCount: 1,
        enrichedObjectCount: 1,
        indistinguishableObjectCount: 0,
        readByteCount: 20,
        budgetedByteCount: 20,
      },
    };

    const result = await reconcileCatalogIndexes([index("book-absent")], distinguishable, {
      deviceLabel: "Kindle",
    });

    expect(result.statuses.get("book-absent")).toBe("not-on-kindle");
    expect(result.statusCountsByProfile.get("profile-a")?.notOnKindle).toBe(1);
  });
});

describe("Kindle metadata editor", () => {
  const a = { title: "A Work", authors: ["A Writer"], source: "Open Library" as const, year: 1910 };
  const b = { ...a, title: "Another Work", year: 1940 };
  const setup = (lookup: Parameters<typeof editDeviceMetadata>[1]) => {
    const approve = vi.fn(() => true);
    const editor = editDeviceMetadata({ id: "item", filename: "unreadable.azw3", review: {
      token: 41, state: "missing", choices: [],
    }, current: () => true, approve, closed: vi.fn() }, lookup);
    const el = document.querySelector<HTMLDialogElement>(".device-metadata-editor")!;
    function input(selector: string, text: string) {
      const node = el.querySelector<HTMLInputElement>(selector)!;
      node.value = text;
      node.dispatchEvent(new Event("input"));
    }
    const click = (selector: string) => el.querySelector<HTMLButtonElement>(selector)!.click();
    return { el, editor, approve, input, click };
  };

  it("debounces typing and ignores stale results, including after a rescan", async () => {
    vi.useFakeTimers();
    let first!: (value: { books: typeof a[]; more: boolean }) => void;
    const lookup = vi.fn().mockImplementationOnce(() => new Promise((r) => { first = r; }))
      .mockResolvedValueOnce({ books: [b], more: false });
    const { editor, el, approve, input } = setup(lookup);
    try {
      input("#device-query","wor");
      await vi.advanceTimersByTimeAsync(330);
      input("#device-query","work");
      await vi.advanceTimersByTimeAsync(400);
      expect(lookup).toHaveBeenCalledTimes(1);
      input("#device-query","another work");
      expect(lookup.mock.calls[0]![1].aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(400);
      first({ books: [a], more: false });
      await vi.advanceTimersByTimeAsync(1);
      expect(el.querySelector(".device-choices")?.textContent).toContain("Another Work");
      expect(el.querySelector(".device-choices")?.textContent).not.toContain("1910");
      editor.update({ token: 42, state: "missing", choices: [] });
      expect(el.isConnected).toBe(false);
      expect(approve).not.toHaveBeenCalled();
    } finally { editor.close(); vi.useRealTimers(); }
  });

  it("supports more results, broadening and local edits before approval", async () => {
    vi.useFakeTimers();
    const lookup = vi.fn().mockResolvedValueOnce({ books: [a], more: true })
      .mockResolvedValueOnce({ books: [a,b], more: false }).mockResolvedValueOnce({ books: [b], more: false });
    const { editor, el, approve, input, click } = setup(lookup);
    try {
      input("#device-query", "another work");
      await vi.advanceTimersByTimeAsync(401);
      click(".more");
      await vi.advanceTimersByTimeAsync(1);
      expect(lookup.mock.calls[1]?.[2]).toBe(2);
      expect(el.querySelectorAll(".metadata-candidate-card")).toHaveLength(2);
      click(".broaden");
      await vi.advanceTimersByTimeAsync(1);
      expect(lookup.mock.calls[2]!.slice(2)).toEqual([1, true]);
      click(".metadata-candidate-card");
      input("#device-authors", "A Writer\nB Writer");
      expect(approve).not.toHaveBeenCalled();
      click(".primary");
      expect(approve).toHaveBeenCalledWith({ title: "Another Work", source: "Manual", authors: ["A Writer", "B Writer"] });
      expect(lookup).toHaveBeenCalledTimes(3);
    } finally { editor.close(); vi.useRealTimers(); }
  });

  it("keeps manual edits offline, escapes text and discards canceled drafts", () => {
    const lookup = vi.fn();
    const { editor, el, approve, input, click } = setup(lookup);
    try {
      editor.update({ token: 41, state: "review", choices: [{ ...a, title: "<img src=other>" }] });
      expect(el.querySelector("img")).toBeNull();
      click(".metadata-candidate-card");
      input("#device-title", "A correction");
      click(".cancel");
      expect(approve).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
      expect(el.isConnected).toBe(false);
    } finally { editor.close(); }
  });
});
