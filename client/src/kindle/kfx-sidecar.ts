import { isFatalTransportFailure } from "../error-diagnostics";
import type { KindleBookMetadata } from "./book-metadata";
import type {
  KindleObjectStore,
  KindleOperationOptions,
  KindleStoredObjectInfo,
} from "./contracts";
import { hasSufficientKindleObjectDistinguishability } from "./matching";
import type { KindleMetadataCache, KindleMetadataCacheEvidence, KindleMetadataCacheEntry } from "./metadata-cache";
import { filenameKey, filenamesEqual } from "./filenames";
import type { KindleInventoryObject } from "./inventory";
import {
  KFX_BOOK_DESCRIPTOR_LIMIT,
  KindleKfxMetadataError,
  type KfxTitleChoices,
  type KindleKfxFormatDetail,
  type KindleKfxMetadataErrorCode,
  parseKindleKfxMetadata,
  type KindleKfxMetadataParserOptions,
} from "./kfx-metadata";

const UINT32_MAX = 0xffff_ffff;
const OBJECT_FORMAT_ASSOCIATION = 0x3001;
const MAX_FALLBACK_BOOKS = 32;
const MAX_FALLBACK_BOOK_BYTES = 8 * 1024 * 1024;
const MAX_FALLBACK_TOTAL_BYTES = 48 * 1024 * 1024;
const DEFAULT_MAX_BOOKS = 2_000;
const DEFAULT_MAX_SIDECAR_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const DEFAULT_MAX_CHILD_OBJECTS = 32;
const DEFAULT_MAX_FILENAME_LENGTH = 254;
const HARD_MAX_BOOKS = 2_000;
const HARD_MAX_SIDECAR_BYTES = 16 * 1024 * 1024;
const HARD_MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const HARD_MAX_CHILD_OBJECTS = 256;

export interface KindleKfxSidecarMetadataOptions extends KindleKfxMetadataParserOptions {
  /** Keep AZW8 outside the KFX physical trial, including on mixed devices. */
  readonly kfxOnly?: boolean;
  /** Browser trial only. The low-level sidecar reader stays opt-in. */
  readonly bookFallback?: boolean;
  /** Set only by an explicit On Device action in an idle USB session. */
  readonly continueScan?: boolean;
  readonly maxBookBytes?: number;
  readonly maxBooks?: number;
  readonly maxSidecarBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxChildObjects?: number;
}

export type KindleKfxSidecarSkipReason =
  | "book-limit"
  | "object-size"
  | "total-bytes";

// Fixed labels only. USB errors can contain file paths or private identifiers.
export type KindleKfxFailure =
  | "folder listing" | "assets folder ambiguous or wrong type"
  | "assets listing" | "metadata.kfx missing" | "metadata.kfx ambiguous or wrong type"
  | "assets folder missing" | "metadata read" | "metadata parse"
  | KindleKfxFormatDetail | KindleKfxMetadataErrorCode;

type BookReadFailure = KindleKfxFailure | "book read" | "book changed" | "not enough metadata";

export interface KindleKfxFallbackSummary {
  readonly attempted: number;
  readonly recovered: number;
  readonly cached: number;
  readonly overSize: number;
  readonly deferred: number;
  readonly limited: number;
  readonly failures: Readonly<Partial<Record<BookReadFailure, number>>>;
}

export type KindleKfxSidecarMetadataOutcome =
  | {
    readonly state: "enriched";
    readonly metadata: KindleBookMetadata;
    readonly readBytes: number;
    readonly budgetedBytes: number;
  }
  | {
    readonly state: "failed";
    readonly reason: KindleKfxFailure;
    readonly titleChoices?: KfxTitleChoices;
  }
  | {
    readonly state: "skipped";
    readonly reason: KindleKfxSidecarSkipReason;
  };

export interface KindleKfxSidecarMetadataResult {
  readonly fallback?: KindleKfxFallbackSummary;
  readonly attemptedObjects: number;
  readonly readBytes: number;
  readonly budgetedBytes: number;
  readonly byBookHandle: ReadonlyMap<number, KindleKfxSidecarMetadataOutcome>;
}

interface ResolvedLimits {
  readonly maxBooks: number;
  readonly maxSidecarBytes: number;
  readonly maxTotalBytes: number;
  readonly maxChildObjects: number;
  readonly parser: KindleKfxMetadataParserOptions;
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  name: string,
): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < minimum || resolved > maximum) {
    throw new RangeError(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return resolved;
}

function resolveLimits(options: KindleKfxSidecarMetadataOptions): ResolvedLimits {
  const maxSidecarBytes = boundedInteger(
    options.maxSidecarBytes,
    DEFAULT_MAX_SIDECAR_BYTES,
    1,
    HARD_MAX_SIDECAR_BYTES,
    "kfxSidecarMetadata.maxSidecarBytes",
  );
  return {
    maxBooks: boundedInteger(options.maxBooks, DEFAULT_MAX_BOOKS, 1, HARD_MAX_BOOKS, "kfxSidecarMetadata.maxBooks"),
    maxSidecarBytes,
    maxTotalBytes: boundedInteger(
      options.maxTotalBytes,
      DEFAULT_MAX_TOTAL_BYTES,
      1,
      HARD_MAX_TOTAL_BYTES,
      "kfxSidecarMetadata.maxTotalBytes",
    ),
    maxChildObjects: boundedInteger(
      options.maxChildObjects,
      DEFAULT_MAX_CHILD_OBJECTS,
      1,
      HARD_MAX_CHILD_OBJECTS,
      "kfxSidecarMetadata.maxChildObjects",
    ),
    parser: Object.freeze({
      ...(options.maxInputBytes === undefined ? { maxInputBytes: maxSidecarBytes } : { maxInputBytes: options.maxInputBytes }),
      ...(options.maxEntities === undefined ? {} : { maxEntities: options.maxEntities }),
      ...(options.maxFields === undefined ? {} : { maxFields: options.maxFields }),
      ...(options.maxDepth === undefined ? {} : { maxDepth: options.maxDepth }),
      ...(options.maxStringBytes === undefined ? {} : { maxStringBytes: options.maxStringBytes }),
      ...(options.maxDecodedBytes === undefined ? {} : { maxDecodedBytes: options.maxDecodedBytes }),
      ...(options.maxAuthors === undefined ? {} : { maxAuthors: options.maxAuthors }),
      ...(options.maxIdentifiers === undefined ? {} : { maxIdentifiers: options.maxIdentifiers }),
    }),
  };
}

function isAbort(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted) return true;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  return typeof error === "object" && error !== null && Reflect.get(error, "code") === "MTP_OPERATION_ABORTED";
}

function isUint32(value: number): boolean {
  return Number.isInteger(value) && value > 0 && value < UINT32_MAX;
}

function exactLeaf(value: string): boolean {
  return value.length > 0
    && value.length <= DEFAULT_MAX_FILENAME_LENGTH
    && !/[\u0000-\u001f\u007f/\\]/u.test(value);
}

export function exactKindleSidecarName(
  filename: string,
  supportedBookExtensions: ReadonlySet<string>,
): string | undefined {
  if (!exactLeaf(filename)) return undefined;
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) return undefined;
  const extension = filename.slice(dot + 1).toLocaleLowerCase("en-US");
  if (!supportedBookExtensions.has(extension)) return undefined;
  return `${filename.slice(0, dot)}.sdr`;
}

function exactChildInfo(
  info: KindleStoredObjectInfo,
  handle: number,
  storageId: number,
  parentHandle: number,
): boolean {
  return info.handle === handle
    && isUint32(handle)
    && info.storageId === storageId
    && info.parentHandle === parentHandle
    && exactLeaf(info.filename)
    && Number.isSafeInteger(info.compressedSize)
    && info.compressedSize >= 0;
}

export async function listExactKindleSidecarChildren(
  store: KindleObjectStore,
  storageId: number,
  parentHandle: number,
  maxChildObjects: number,
  operationOptions: KindleOperationOptions,
): Promise<readonly KindleStoredObjectInfo[]> {
  const handles = await store.listObjectHandles({
    storageId,
    associationHandle: parentHandle,
    maxHandles: maxChildObjects,
  }, operationOptions);
  const unique = new Set<number>();
  const children: KindleStoredObjectInfo[] = [];
  for (const handle of handles) {
    if (!isUint32(handle) || unique.has(handle)) throw new Error("Invalid Kindle sidecar child handle set.");
    unique.add(handle);
    const info = await store.getObjectInfo(handle, operationOptions);
    if (!exactChildInfo(info, handle, storageId, parentHandle)) {
      throw new Error("Kindle sidecar child metadata is inconsistent.");
    }
    children.push(info);
  }
  return Object.freeze(children);
}

export function findExactKindleSiblingSidecar(
  objects: readonly KindleInventoryObject[],
  book: KindleInventoryObject,
  supportedBookExtensions: ReadonlySet<string>,
): KindleInventoryObject | undefined {
  const expectedSidecar = book.kind === "file" && !book.metadataAdjusted
    ? exactKindleSidecarName(book.filename, supportedBookExtensions)
    : undefined;
  if (expectedSidecar === undefined) return undefined;
  const claimingBooks = objects.filter((candidate) => {
    if (
      candidate.kind !== "file"
      || candidate.metadataAdjusted
      || candidate.storageId !== book.storageId
      || candidate.parentHandle !== book.parentHandle
    ) {
      return false;
    }
    const candidateSidecar = exactKindleSidecarName(candidate.filename, supportedBookExtensions);
    return candidateSidecar !== undefined && filenamesEqual(candidateSidecar, expectedSidecar);
  });
  if (claimingBooks.length !== 1 || claimingBooks[0]!.handle !== book.handle) return undefined;
  const matches = objects.filter((candidate) => (
    candidate.kind === "folder"
    && !candidate.metadataAdjusted
    && candidate.storageId === book.storageId
    && candidate.parentHandle === book.parentHandle
    && candidate.associationType === 1
    && filenamesEqual(candidate.filename, expectedSidecar)
  ));
  return matches.length === 1 ? matches[0] : undefined;
}

function exactlyOneNamed(
  objects: readonly KindleStoredObjectInfo[],
  filename: string,
  association: boolean,
): KindleStoredObjectInfo | undefined {
  const matches = objects.filter((object) => filenamesEqual(object.filename, filename));
  const child = matches.length === 1 ? matches[0] : undefined;
  return child && (child.objectFormat === OBJECT_FORMAT_ASSOCIATION) === association
    && child.associationType === (association ? 1 : 0) ? child : undefined;
}

interface BookCache {
  readonly cache: KindleMetadataCache;
  evidence(book: KindleInventoryObject): KindleMetadataCacheEvidence | undefined;
}

// Index siblings once per scan. Wrong-type and duplicate entries still count
// as competing claims. A missing directory is distinct from an ambiguous one.
function indexSiblings(objects: readonly KindleInventoryObject[], extensions: ReadonlySet<string>) {
  const groups = new Map<string, { books: number; siblings: KindleInventoryObject[] }>();
  const key = (item: KindleInventoryObject, name: string) =>
    `${item.storageId}/${item.parentHandle}/${filenameKey(name)}`;
  for (const item of objects) {
    const name = exactKindleSidecarName(item.filename, extensions);
    if (!name && !/\.sdr$/iu.test(item.filename)) continue;
    const id = key(item, name ?? item.filename);
    const group = groups.get(id) ?? { books: 0, siblings: [] };
    if (name) group.books += 1;
    else group.siblings.push(item);
    groups.set(id, group);
  }
  return (book: KindleInventoryObject) => {
    if (book.kind !== "file" || book.metadataAdjusted) return undefined;
    const name = exactKindleSidecarName(book.filename, extensions);
    const group = name && groups.get(key(book, name));
    if (!group || group.books !== 1 || group.siblings.length > 1) return undefined;
    const folder = group.siblings[0];
    if (!folder) return null; // unambiguous book with no sibling
    return folder.kind === "folder" && !folder.metadataAdjusted && folder.associationType === 1
      ? folder : undefined;
  };
}

function usable(book: KindleInventoryObject, metadata: KindleBookMetadata): boolean {
  return hasSufficientKindleObjectDistinguishability({
    ...metadata, filename: book.filename, handle: book.handle, size: book.size,
  });
}

/** Check exact sidecars before any opt-in KFX book reads. */
export async function readKindleKfxSidecarMetadata(
  store: KindleObjectStore,
  objects: readonly KindleInventoryObject[],
  options: KindleKfxSidecarMetadataOptions,
  operationOptions: KindleOperationOptions = {},
  browser?: BookCache,
): Promise<KindleKfxSidecarMetadataResult> {
  const limits = resolveLimits(options);
  const byBookHandle = new Map<number, KindleKfxSidecarMetadataOutcome>();
  const supportedBookExtensions = new Set(["kfx", "azw8"]);
  const siblingFor = indexSiblings(objects, supportedBookExtensions);
  const maxBookBytes = Math.min(MAX_FALLBACK_BOOK_BYTES,
    boundedInteger(options.maxBookBytes, MAX_FALLBACK_BOOK_BYTES, 1, Number.MAX_SAFE_INTEGER, "maxBookBytes"),
    boundedInteger(options.maxInputBytes, MAX_FALLBACK_BOOK_BYTES, 1, Number.MAX_SAFE_INTEGER, "maxInputBytes"));
  // The manual pass remains subject to the total book ceiling, per-file
  // limit, byte limits and connection deadline. Sidecars retain their cap.
  const manual = options.continueScan === true && options.bookFallback === true;
  const fallbackBudget = manual ? 128 * 1024 * 1024 : MAX_FALLBACK_TOTAL_BYTES;
  const sidecarBudget = manual ? Math.min(limits.maxTotalBytes, DEFAULT_MAX_TOTAL_BYTES) : limits.maxTotalBytes;
  let attemptedBooks = 0;
  let budgetedBytes = 0;
  let readBytes = 0;
  const attemptedObjects = new Set<number>();
  const candidates: KindleInventoryObject[] = [];

  for (const book of objects) {
    if (options.kfxOnly && !/\.kfx$/iu.test(book.filename)) continue;
    // Still check every supported extension for conflicting claims on the same sibling.
    const sidecar = siblingFor(book);
    let titleChoices: KfxTitleChoices | undefined;
    const canTryBook = options.bookFallback && book.kind === "file" && !book.metadataAdjusted
      && book.protectionStatus === 0 && !book.managedToken && /\.kfx$/iu.test(book.filename) && book.associationType === 0
      && exactLeaf(book.filename) && !filenamesEqual(book.filename, "metadata.kfx");
    if (!sidecar) {
      if (sidecar === null && canTryBook) candidates.push(book);
      continue;
    }
    operationOptions.signal?.throwIfAborted();
    if (attemptedBooks >= limits.maxBooks) {
      byBookHandle.set(book.handle, Object.freeze({ state: "skipped", reason: "book-limit" }));
      continue;
    }
    attemptedBooks += 1;

    let stage: KindleKfxFailure = "folder listing";
    try {
      const sidecarChildren = await listExactKindleSidecarChildren(
        store,
        book.storageId,
        sidecar.handle,
        limits.maxChildObjects,
        operationOptions,
      );
      stage = sidecarChildren.some(child => filenamesEqual(child.filename, "assets"))
        ? "assets folder ambiguous or wrong type" : "assets folder missing";
      const assets = exactlyOneNamed(sidecarChildren, "assets", true);
      if (assets === undefined) throw new Error("Exact KFX assets folder is absent or ambiguous.");
      stage = "assets listing";
      const assetChildren = await listExactKindleSidecarChildren(
        store,
        book.storageId,
        assets.handle,
        limits.maxChildObjects,
        operationOptions,
      );
      stage = assetChildren.some(child => filenamesEqual(child.filename, "metadata.kfx"))
        ? "metadata.kfx ambiguous or wrong type" : "metadata.kfx missing";
      const metadata = exactlyOneNamed(assetChildren, "metadata.kfx", false);
      if (metadata === undefined) throw new Error("Exact KFX metadata sidecar is absent or ambiguous.");
      if (metadata.compressedSize < 1 || metadata.compressedSize > limits.maxSidecarBytes) {
        byBookHandle.set(book.handle, Object.freeze({ state: "skipped", reason: "object-size" }));
        continue;
      }
      if (metadata.compressedSize > sidecarBudget - budgetedBytes) {
        byBookHandle.set(book.handle, Object.freeze({ state: "skipped", reason: "total-bytes" }));
        continue;
      }
      budgetedBytes += metadata.compressedSize;
      attemptedObjects.add(book.handle);
      stage = "metadata read";
      const bytes = await store.readObject(metadata.handle, {
        ...operationOptions,
        maxBytes: metadata.compressedSize,
      });
      if (bytes.byteLength !== metadata.compressedSize) {
        throw new Error("KFX metadata sidecar size changed during its bounded read.");
      }
      readBytes += bytes.byteLength;
      stage = "metadata parse";
      const parsed = parseKindleKfxMetadata(bytes, limits.parser, (choices) => { titleChoices = choices; });
      if (canTryBook && !parsed.title && !parsed.authors.length && !parsed.identifiers.length) candidates.push(book);
      byBookHandle.set(book.handle, Object.freeze({
        state: "enriched",
        metadata: parsed,
        readBytes: bytes.byteLength,
        budgetedBytes: metadata.compressedSize,
      }));
    } catch (error) {
      if (isAbort(error, operationOptions.signal)) throw error;
      if (isFatalTransportFailure(error)) throw error;
      const reason = error instanceof KindleKfxMetadataError ? error.detail ?? error.code : stage;
      byBookHandle.set(book.handle, Object.freeze({ state: "failed", reason, ...(titleChoices ? { titleChoices } : {}) }));
      if (canTryBook && (reason === "assets folder missing" || reason === "metadata.kfx missing"
        || reason === "metadata read" || (error instanceof KindleKfxMetadataError
          && error.code !== "KFX_METADATA_CONFLICT" && !error.code.endsWith("_LIMIT")))) {
        candidates.push(book);
      }
    }
  }

  // Finish cheaper sidecars first. A fallback can only supply evidence for
  // its own live object. Never merge a partial or contradictory pair.
  const failures: Partial<Record<BookReadFailure, number>> = {};
  let attempted = 0;
  let recovered = 0;
  let limited = 0;
  let fallbackBytes = 0;
  let cached = 0;
  let overSize = 0;
  let deferred = 0;
  const eligible: KindleInventoryObject[] = [];
  const evidence = new Map<number, KindleMetadataCacheEvidence>();
  for (const book of candidates) {
    if (book.size < 1 || book.size > maxBookBytes) {
      overSize += 1;
      limited += 1;
      continue;
    }
    if (!byBookHandle.has(book.handle) && attemptedBooks >= limits.maxBooks) {
      limited += 1;
      continue;
    }
    if (!byBookHandle.has(book.handle)) attemptedBooks += 1;
    eligible.push(book);
    // A custom parser policy must be checked against the bytes again.
    const live = Object.keys(limits.parser).length === 1 ? browser?.evidence(book) : undefined;
    if (live) evidence.set(book.handle, { ...live, kfxObjectFormat: book.objectFormat });
  }
  // Only reuse metadata for a freshly enumerated, unambiguous fallback
  // candidate. An empty result only moves a retry behind untried files.
  const retries = new Map<number, number>();
  const reused = new Set<number>();
  if (browser && evidence.size) {
    try {
      const handles = [...evidence.keys()];
      const hits = await browser.cache.lookupMany([...evidence.values()]);
      operationOptions.signal?.throwIfAborted();
      const byHandle = new Map(eligible.map(book => [book.handle, book]));
      for (const [i, handle] of handles.entries()) {
        const hit = hits[i];
        if (!hit || hit.authoritative !== false) continue;
        if (!usable(byHandle.get(handle)!, hit.metadata)) {
          retries.set(handle, hit.storedAt);
          continue;
        }
        reused.add(handle);
        byBookHandle.set(handle, Object.freeze({
          state: "enriched", metadata: hit.metadata, readBytes: 0, budgetedBytes: 0,
        }));
        cached += 1;
      }
    } catch (error) {
      if (isAbort(error, operationOptions.signal)) throw error;
      // Browser cache availability is optional.
    }
  }
  const updates: KindleMetadataCacheEntry[] = [];
  eligible.sort((a, b) => (retries.get(a.handle) ?? -1) - (retries.get(b.handle) ?? -1));
  for (const book of eligible) {
    operationOptions.signal?.throwIfAborted();
    if (reused.has(book.handle)) continue;
    if ((!manual && attempted >= MAX_FALLBACK_BOOKS) || book.size > fallbackBudget - fallbackBytes
      || book.size > limits.maxTotalBytes - budgetedBytes) {
      if (!retries.has(book.handle)) deferred += 1;
      limited += 1;
      continue;
    }
    attempted += 1;
    const liveEvidence = evidence.get(book.handle);
    let stage: BookReadFailure = "book changed";
    try {
      const live = await store.getObjectInfo(book.handle, operationOptions);
      if (!exactChildInfo(live, book.handle, book.storageId, book.parentHandle)
        || live.filename !== book.filename || live.objectFormat !== book.objectFormat
        || live.associationType !== 0 || live.compressedSize !== book.size
        || live.protectionStatus !== book.protectionStatus
        || (book.modificationDate !== undefined && live.modificationDate !== book.modificationDate)) {
        throw new Error("KFX object changed after enumeration.");
      }
      operationOptions.signal?.throwIfAborted();
      stage = "book read";
      attemptedObjects.add(book.handle);
      fallbackBytes += book.size;
      budgetedBytes += book.size;
      const bytes = await store.readObject(book.handle, { ...operationOptions, maxBytes: book.size });
      operationOptions.signal?.throwIfAborted();
      if (bytes.byteLength !== book.size) throw new Error("Incomplete KFX read.");
      readBytes += bytes.byteLength;
      stage = "metadata parse";
      const metadata = parseKindleKfxMetadata(bytes, {
        ...limits.parser, maxInputBytes: maxBookBytes, maxEntities: limits.parser.maxEntities ?? KFX_BOOK_DESCRIPTOR_LIMIT,
      }, (titleChoices) => {
        byBookHandle.set(book.handle, Object.freeze({ state: "failed", reason: "conflicting titles", titleChoices }));
      });
      if (!usable(book, metadata)) {
        stage = "not enough metadata";
        throw new Error("Insufficient embedded KFX metadata.");
      }
      byBookHandle.set(book.handle, Object.freeze({
        state: "enriched", metadata, readBytes: bytes.byteLength, budgetedBytes: book.size,
      }));
      if (liveEvidence) updates.push({ evidence: liveEvidence, metadata });
      recovered += 1;
    } catch (error) {
      if (isAbort(error, operationOptions.signal) || isFatalTransportFailure(error)) throw error;
      const reason = error instanceof KindleKfxMetadataError ? error.detail ?? error.code : stage;
      failures[reason] = (failures[reason] ?? 0) + 1;
      if (liveEvidence && stage !== "book changed") {
        updates.push({ evidence: liveEvidence, metadata: { authors: [], identifiers: [] } });
      }
    }
  }
  operationOptions.signal?.throwIfAborted();
  if (browser && updates.length) {
    try {
      await browser.cache.rememberMany(updates);
    } catch (error) {
      if (isAbort(error, operationOptions.signal)) throw error;
    }
    operationOptions.signal?.throwIfAborted();
  }
  return Object.freeze({
    byBookHandle, attemptedObjects: attemptedObjects.size, readBytes, budgetedBytes,
    ...(options.bookFallback ? {
      fallback: Object.freeze({ attempted, recovered, cached, limited, overSize, deferred, failures: Object.freeze(failures) }),
    } : {}),
  });
}
