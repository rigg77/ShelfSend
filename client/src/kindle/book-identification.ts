import { isKindleReadableBookFilename, type KindleInventoryObject, type KindleInventorySnapshot } from "./inventory";
import { hasSufficientKindleObjectDistinguishability } from "./matching";

import { APPROVAL_BATCH, validDeviceTitle, validIdentity, type BookIdentity, type ApprovalRecord } from "../../../shared/kindle-approvals";
import { sharedApprovals } from "./shared-approvals";
export { validIdentity, type BookIdentity } from "../../../shared/kindle-approvals";

export interface DeviceBookReview {
  readonly token: number;
  readonly state: "pending" | "review" | "approved" | "missing" | "failed" | "dismissed";
  readonly choices: readonly BookIdentity[];
  readonly approved?: BookIdentity;
  readonly remembered?: boolean;
  readonly shared?: boolean;
  readonly sharedError?: boolean;
  readonly storageWarning?: boolean;
  readonly hint?: string;
}
export interface DeviceBookAction {
  id: string;
  token: number;
  action: "approve" | "dismiss" | "undo" | "identify" | "manual";
  book?: BookIdentity;
  index?: number;
  title?: string;
  author?: string;
}

const ENDPOINT = "https://openlibrary.org/search.json";
const STORE = "shelfsend.title-reviewed.v1";
const MAX = 2000;
const DAY = 86400000;
const clean = (s: unknown, max: number): s is string => typeof s === "string" && s.length <= max
  && !!s.trim() && !/[\p{Cc}\p{Cf}]/u.test(s);
// Only recognizable titles go to the provider. Keep opaque IDs local.
// A human can still supply a short title or correct an ambiguous filename.


export function automaticTitle(filename: string, embedded?: string): string | undefined {
  if (!clean(filename, 255) || !isKindleReadableBookFilename(filename) || /[\\/@:?#%]/u.test(filename)) return;
  const name = filename.slice(0, filename.lastIndexOf(".")).normalize("NFKC")
    .replace(/(?:^|[ _.-])B0[A-Z0-9]{8}(?=$|[ _.-])/giu, " ")
    .replace(/(?:^|[ _.-])(?:EBOK|PDOC|sample|ASIN|ISBN)(?=$|[ _.-])/giu, " ")
    .replace(/[_.]+/gu, " ").trim();
  // "Title - Author" and "Author - Title" are indistinguishable here.
  if (!embedded && /\s[-–—]\s/u.test(name)) return;
  const title = (embedded?.trim() || name).replace(/\s+/gu, " ");
  if (!validDeviceTitle(title) || !/\p{L}{3}/u.test(title)
      || /^(?:metadata|unknown|untitled|document|book|sample|unidentified|download|kindle|file)(?:[ -]?\d+)?$/iu.test(title)
      || title.split(/[ -]/u).some((word) => word.length > 30 || /^[a-f0-9]{8,}$/iu.test(word)
        || (/\d/u.test(word) && word.length >= 6))) return;
  return title;
}

async function readResponse(response: Response): Promise<unknown> {
  const limit = 256 * 1024;
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > limit
      || !response.headers.get("content-type")?.includes("application/json")) {
    await response.body?.cancel();
    throw new Error("Lookup unavailable");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "", size = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.length;
    if (size > limit) {
      await reader.cancel();
      throw new Error("Lookup response too large");
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

const PAGE_SIZE = 20;
export interface TitlePage {
  providers?: string[];
  books: BookIdentity[];
  more: boolean;
}

// Let Open Library rank the complete title. Wildcards can match unrelated
// edition titles, so use them only when someone asks for a broader search.
export function titleQuery(title: string, broad = false): string | undefined {
  title = title.trim();
  if (!validDeviceTitle(title) || !/[\p{L}\p{N}]/u.test(title)) return;
  if (!broad) return title;
  const words = title.toLocaleLowerCase("en-US").match(/[\p{L}\p{N}]+/gu) ?? [];
  const useful = words.filter((word) => !/^(the|a|an|and|or|not|of|to|in|for)$/u.test(word));
  const tokens = (useful.length ? useful : words).slice(0, 20);
  if (!tokens.length) return;
  const last = tokens.length - 1;
  if (tokens[last]!.length >= 3) tokens[last] += "*";
  return "title:(" + tokens.join(" OR ") + ")";
}

async function openLibraryPage(title: string, signal: AbortSignal, page = 1, broad = false): Promise<TitlePage> {
  const q = titleQuery(title.trim(), broad);
  if (!q || !Number.isSafeInteger(page) || page < 1 || page > 50) return { books: [], more: false };
  const url = new URL(ENDPOINT);
  url.searchParams.set(broad ? "q" : "title", q);
  url.searchParams.set("fields", "title,author_name,first_publish_year");
  url.searchParams.set("limit", String(PAGE_SIZE));
  url.searchParams.set("page", String(page));
  const response = await fetch(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    mode: "cors", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store",
  });
  if (response.status === 429) nextRequest = Date.now() + 10000;
  const data = await readResponse(response);
  if (!data || typeof data !== "object" || !("docs" in data) || !Array.isArray(data.docs)) throw new Error("Invalid search results");
  const books: BookIdentity[] = [];
  for (const row of data.docs.slice(0, PAGE_SIZE)) {
    if (!row) continue;
    const year = Number.isInteger(row.first_publish_year) && row.first_publish_year > 0 && row.first_publish_year < 3000
      ? row.first_publish_year : undefined;
    const book: BookIdentity = { source: "Open Library", title: row.title, authors: row.author_name, year };
    if (validIdentity(book) && !books.some((b) => sameIdentity(b, book))) books.push(book);
  }
  const count = "numFound" in data && typeof data.numFound === "number" ? data.numFound : undefined;
  return { books, more: page < 50 && data.docs.length === PAGE_SIZE && (count === undefined || page * PAGE_SIZE < count) };
}

async function waitForTitleSearch(signal: AbortSignal): Promise<void> {
  // Throttle foreground and background together, including after a rescan.
  while (nextRequest > Date.now() && !signal.aborted) await pause(nextRequest - Date.now(), signal);
  signal.throwIfAborted();
  nextRequest = Date.now() + 1100;
}

export async function searchTitlePage(title: string, signal: AbortSignal, page = 1, broad = false): Promise<TitlePage> {
  if (!titleQuery(title, broad) || !Number.isSafeInteger(page) || page < 1 || page > 50) return { books: [], more: false };
  await waitForTitleSearch(signal);
  return openLibraryPage(title, signal, page, broad);
}

export function sameIdentity(a: BookIdentity, b: BookIdentity): boolean {
  return a.title === b.title && a.year === b.year && a.authors.length === b.authors.length
    && a.authors.every((name, i) => name === b.authors[i]);
}

export async function searchOpenLibrary(title: string, signal: AbortSignal): Promise<BookIdentity[]> {
  return (await searchTitlePage(title, signal)).books;
}

interface ProviderBooks {
  source: string;
  books: BookIdentity[];
  available: boolean;
}

async function keyedTitleSources(title: string, signal: AbortSignal): Promise<ProviderBooks[]> {
  const response = await fetch("/api/device-title-search", {
    method: "POST", mode: "same-origin", credentials: "same-origin", redirect: "error", cache: "no-store",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
  const data = await readResponse(response);
  if (!data || typeof data !== "object" || !("providers" in data) || !Array.isArray(data.providers)
      || data.providers.length > 2) throw new Error("Invalid provider response");
  return data.providers.map(group => {
    if (!group || !["Google Books", "Hardcover"].includes(group.source) || typeof group.available !== "boolean"
        || !Array.isArray(group.books) || group.books.length > 12
        || !group.books.every((book: unknown) => validIdentity(book) && book.source === group.source)) throw new Error("Invalid provider results");
    return group as ProviderBooks;
  });
}

export async function searchAvailableTitlePage(title: string, signal: AbortSignal, page = 1, broad = false): Promise<TitlePage> {
  if (!titleQuery(title, broad)) return { books: [], more: false };
  // The keyed adapters each return their top candidates once. Only Open Library exposes further pages.
  if (page !== 1) return searchTitlePage(title, signal, page, broad);
  await waitForTitleSearch(signal);
  const [open, keyed] = await Promise.allSettled([
    openLibraryPage(title, signal, 1, broad), keyedTitleSources(title.trim(), signal),
  ]);
  signal.throwIfAborted();
  const groups: ProviderBooks[] = [{
    source: "Open Library", available: open.status === "fulfilled", books: open.status === "fulfilled" ? open.value.books : [],
  }, ...(keyed.status === "fulfilled" ? keyed.value : [{ source: "ShelfSend providers", available: false, books: [] }])];
  if (!groups.some(group => group.available)) throw new Error("Search unavailable");
  const books: BookIdentity[] = [];
  // Interleave provider rankings so a second source's best match is visible on the first screen.
  for (let i = 0; i < Math.max(...groups.map(group => group.books.length)); i++) {
    for (const group of groups) {
      const book = group.books[i];
      if (book && !books.some(existing => sameIdentity(existing, book))) books.push(book);
    }
  }
  return { books, more: open.status === "fulfilled" && open.value.more,
    providers: groups.map(group => group.source + " · " + (group.available ? group.books.length : "unavailable")) };
}

async function availableSuggestions(title: string, signal: AbortSignal): Promise<BookIdentity[]> {
  return (await searchAvailableTitlePage(title, signal)).books;
}

type Stored = { key: string; at: number; book: BookIdentity };
function saved(): Stored[] {
  try {
    const list: Stored[] = JSON.parse(localStorage.getItem(STORE) ?? "[]");
    return list.slice(-MAX).filter((s) => s && /^[a-f0-9]{64}$/u.test(s.key) && s.at <= Date.now()
      && s.at > Date.now() - 365 * DAY && validIdentity(s.book));
  } catch { return []; }
}

async function storageKey(device: string | undefined, file: KindleInventoryObject, portable = false): Promise<string | undefined> {
  if (!device || !/^[a-f0-9]{64}$/iu.test(device) || !file.modificationDate || !globalThis.crypto?.subtle) return undefined;
  const data = portable ? ["shared-v1", device, file.storageId, file.relativePath, file.objectFormat, file.size, file.modificationDate] : [device, file.storageId, file.relativePath, file.objectFormat, file.size,
    file.modificationDate, file.kfxTitleChoices, file.title, file.authors, file.identifiers];
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(data)));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Re-enumeration after a send must not repeatedly look up the same title.
// Retain suggestions briefly in memory only. Explicit searches always refresh.
const recent = new Map<string, { at: number; choices: BookIdentity[] }>();
type Job = { shared?: ApprovalRecord; handle: number; key?: string; review: DeviceBookReview; title?: string };
let sequence = 0;
let nextRequest = 0;
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** One live inventory. The only provider input is a title.
 * Approval is separate from the catalog, device metadata and removal authority. */
export class KindleIdentification {
  readonly #jobs = new Map<string, Job>();
  readonly #abort = new AbortController();
  #working = false;
  constructor(readonly inventory: KindleInventorySnapshot,
    private readonly publish: (reviews: ReadonlyMap<string, DeviceBookReview>) => void,
    private readonly lookup = availableSuggestions, private readonly store = sharedApprovals) {}

  stop(): void { this.#abort.abort(); }
  get reviews(): ReadonlyMap<string, DeviceBookReview> {
    return new Map(Array.from(this.#jobs, ([id, job]) => [id, job.review]));
  }
  get identities(): ReadonlyMap<number, BookIdentity | undefined> {
    return new Map(Array.from(this.#jobs.values(), (job) => [job.handle, job.review.approved]));
  }

  async prepare(stableDevice?: string, approvalIdentity?: (namespace: string) => Promise<string>, lifetime?: AbortSignal): Promise<void> {
    if (this.inventory.status !== "complete" || this.inventory.issueCount !== 0
      || this.inventory.bookMetadata?.status !== "partial") return;
    const paths = new Map<string, number>();
    for (const f of this.inventory.objects) paths.set(f.relativePath, (paths.get(f.relativePath) ?? 0) + 1);
    const known = new Map(saved().map((s) => [s.key, s.book]));
    const files = this.inventory.objects.filter((f) => f.kind === "file" && !f.managedToken && !f.metadataAdjusted
      && f.size > 0 && f.relativePath.length > 0 && paths.get(f.relativePath) === 1 && isKindleReadableBookFilename(f.filename)
      && !/^metadata\.kfx$/iu.test(f.filename) && !hasSufficientKindleObjectDistinguishability(f)).slice(0, MAX);
    const keys = await Promise.all(files.map((file) => storageKey(stableDevice, file).catch(() => undefined)));
    files.forEach((file, index) => {
      const key = keys[index];
      const approved = key ? known.get(key) : undefined;
      const local = file.kfxTitleChoices;
      const choices = local?.titles.map((title): BookIdentity => ({ title, authors: local.authors, source: "Kindle" })).filter(validIdentity) ?? [];
      const title = automaticTitle(file.filename, file.title);
      const state = approved ? "approved" : choices.length ? "review" : title ? "pending" : "missing";
      this.#jobs.set("mtp-" + file.handle.toString(16).padStart(8, "0"), {
        handle: file.handle, key, title, review: { state, token: ++sequence, choices, approved, remembered: !!approved, hint: title },
      });
    });
    if (!approvalIdentity || !files.length) return;
    const signal = lifetime ? AbortSignal.any([this.#abort.signal, lifetime]) : this.#abort.signal;
    const shareable = files.filter(file => !!file.modificationDate);
    if (!shareable.length) return;
    try {
      const deviceKey = await approvalIdentity(await this.store.instance(signal));
      for (let start = 0; start < shareable.length; start += APPROVAL_BATCH) {
        const batch = shareable.slice(start, start + APPROVAL_BATCH);
        const entries = await Promise.all(batch.map(async file => {
          // Handles and parser output can differ between scans. Bind only to live, portable MTP file evidence.
          const key = await storageKey(deviceKey, file, true);
          if (!key) throw new Error("No portable file evidence.");
          const job = this.#jobs.get("mtp-" + file.handle.toString(16).padStart(8, "0"))!;
          return { job, key, legacy:job.review.approved };
        }));
        const records = await this.store.lookup(entries.map(({key,legacy}) => ({key,legacy})), signal);
        entries.forEach(({job}, i) => this.applyShared(job, records[i]!));
      }
    } catch {
      for (const file of shareable) {
        const job = this.#jobs.get("mtp-" + file.handle.toString(16).padStart(8, "0"))!;
        if (!job.shared) {
          const previous = job.review;
          job.review = { ...previous, approved: undefined, remembered: false, sharedError: true,
            state: previous.approved ? (job.title ? "pending" : "missing") : previous.state };
        }
      }
    }
  }

  async run(): Promise<void> {
    if (this.#working) return;
    this.#working = true;
    const signal = this.#abort.signal;
    try {
      while (!signal.aborted) {
        const job = Array.from(this.#jobs.values()).find((j) => j.review.state === "pending");
        if (!job) return;
        const before = job.review;
        let choices: BookIdentity[] = [];
        let failed = false;
        const cached = job.title && this.lookup === availableSuggestions ? recent.get(job.title) : undefined;
        if (cached && Date.now() - cached.at < 600000) choices = cached.choices;
        else if (job.title) {
          const title = job.title;
          try {
            choices = await this.lookup(title, signal);
            if (!signal.aborted && this.lookup === availableSuggestions) {
              recent.set(title, { at: Date.now(), choices });
              if (recent.size > 256) recent.delete(recent.keys().next().value!);
            }
          } catch {
            failed = true;
            if (!signal.aborted) nextRequest = Math.max(nextRequest, Date.now() + 5000);
          }
        }
        if (signal.aborted) return;
        if (job.review !== before) continue;
        job.review = { ...before, token: before.token, hint: job.title, state: failed ? "failed" : choices.length ? "review" : "missing", choices };
        this.publish(this.reviews);
      }
    } finally { this.#working = false; }
  }

  private applyShared(job: Job, record: ApprovalRecord): void {
    job.shared = record;
    const before = job.review;
    const approved = record.book ?? undefined;
    job.review = { ...before, approved, shared: !!approved, remembered: !!approved, sharedError:false,
      state: approved ? "approved" : before.approved ? (before.choices.length ? "review" : job.title ? "pending" : "missing") : before.state };
  }

  async chooseShared(request: DeviceBookAction): Promise<boolean> {
    const job = this.#jobs.get(request.id);
    if (!job || this.#abort.signal.aborted || job.review.token !== request.token) return false;
    if (request.action !== "identify" && request.action !== "approve" && request.action !== "undo") return this.choose(request);
    if (job.review.sharedError && !job.shared) return false;
    if (!job.shared) return this.choose(request);
    const book = request.action === "undo" ? null : request.action === "identify" ? request.book : job.review.choices[request.index ?? -1];
    if (book !== null && !validIdentity(book)) return false;
    try {
      const result = await this.store.save(job.shared, book ?? null, this.#abort.signal);
      if (this.#abort.signal.aborted || job.review.token !== request.token) return false;
      if (result.saved) this.choose(request);
      this.applyShared(job, result.record);
      job.review = {...job.review, token: ++sequence, sharedError: !result.saved};
      this.publish(this.reviews);
      return result.saved;
    } catch {
      if (!this.#abort.signal.aborted) {
        job.review = {...job.review, sharedError:true};
        this.publish(this.reviews);
      }
      return false;
    }
  }

  choose(request: DeviceBookAction): boolean {
    const job = this.#jobs.get(request.id);
    if (!job || this.#abort.signal.aborted || job.review.token !== request.token) return false;
    const { action, title, author } = request;
    const before = job.review;
    if (action !== "identify" && (action === "undo" ? !before.approved : !!before.approved)) return false;
    if (action === "dismiss" || action === "manual") {
      const choices: BookIdentity[] = [];
      if (action === "manual") {
        if (!clean(title, 300) || !clean(author, 160)) return false;
        choices.push({ title, authors: [author], source: "Manual" });
      }
      job.review = { token: ++sequence, choices, hint: job.title, state: choices.length ? "review" : "dismissed" };
      this.publish(this.reviews);
      void this.run();
      return false;
    }
    const approved = action === "identify" ? request.book : action === "approve" ? before.choices[request.index ?? -1] : undefined;
    if (action !== "undo" && (!approved || !validIdentity(approved))) return false;
    let remembered = false;
    let storageWarning = false;
    if (job.key) {
      const list = saved().filter((item) => item.key !== job.key);
      if (approved) list.push({ key: job.key, at: Date.now(), book: approved });
      try { localStorage.setItem(STORE, JSON.stringify(list.slice(-MAX))); remembered = !!approved; }
      catch {
        storageWarning = !approved && !!before.remembered;
      }
    }
    const choices = approved ? [approved, ...before.choices.filter((b) => !sameIdentity(b, approved))].slice(0, PAGE_SIZE)
      : before.choices.length ? before.choices : before.approved ? [before.approved] : [];
    job.review = { token: ++sequence, hint: job.title, state: approved ? "approved" : "review", choices, approved, remembered, storageWarning };
    this.publish(this.reviews);
    return true;
  }
}
