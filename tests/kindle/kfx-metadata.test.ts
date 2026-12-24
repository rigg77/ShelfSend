import { automaticTitle, searchAvailableTitlePage, searchOpenLibrary, searchTitlePage, titleQuery } from "../../client/src/kindle/book-identification";
import { describe, expect, it, vi } from "vitest";
import {
  KindleKfxMetadataError,
  parseKindleKfxMetadata,
} from "../../client/src/kindle/kfx-metadata";
import {
  concatBytes,
  ionList,
  ionObject,
  ionString,
  ionTyped,
  kfxContainer,
  kfxEntity,
  matchingKfxMetadataFixture,
  varUInt,
} from "./kfx-fixtures";

function expectCode(action: () => unknown, code: string): void {
  try {
    action();
    throw new Error("Expected parser to fail");
  } catch (error) {
    expect(error).toBeInstanceOf(KindleKfxMetadataError);
    expect((error as KindleKfxMetadataError).code).toBe(code);
  }
}

describe("bounded KFX metadata parser", () => {
  it("extracts only matching-relevant direct and nested metadata", () => {
    expect(parseKindleKfxMetadata(matchingKfxMetadataFixture())).toEqual({
      title: "The Example",
      authors: ["Ada Author", "Ben Writer"],
      identifiers: ["asin:B012345678", "isbn:9781234567890"],
      language: "en",
    });
  });

  it.each([[1, 2], [2, 1], [2, 2]])("reads CONT v%i and ENTY v%i independently", (container, entity) => {
    const bytes = kfxContainer([kfxEntity(258, 1, ionTyped(ionObject([
      [99, Uint8Array.of(0x11)],
      [98, Uint8Array.of(0xa3, 1, 2, 3)],
      [153, ionString("Example Title")],
      [97, Uint8Array.of(0x10)],
      [222, ionString("Author, Sample")],
    ])))]);
    bytes[4] = container!;
    const offset = new DataView(bytes.buffer).getUint32(6, true);
    bytes[offset + 4] = entity!;
    expect(parseKindleKfxMetadata(bytes)).toMatchObject({ title: "Example Title", authors: ["Sample Author"] });
    bytes[offset + 4] = 3;
    expectCode(() => parseKindleKfxMetadata(bytes), "KFX_METADATA_UNSUPPORTED_VERSION");
    bytes[offset + 4] = entity!;
    new DataView(bytes.buffer).setUint32(6, bytes.length + 1, true);
    expectCode(() => parseKindleKfxMetadata(bytes), "KFX_METADATA_INVALID_CONTAINER");
  });

  it("rejects malformed boolean and truncated ancillary values", () => {
    for (const value of [Uint8Array.of(0x12), Uint8Array.of(0xa4, 1)]) {
      const bytes = kfxContainer([kfxEntity(258, 1, ionObject([[99, value]]))]);
      expectCode(() => parseKindleKfxMetadata(bytes), "KFX_METADATA_INVALID_ION");
    }
  });

  it("rejects unsupported block versions and invalid entity bounds", () => {
    const version = matchingKfxMetadataFixture();
    version[4] = 3;
    expectCode(() => parseKindleKfxMetadata(version), "KFX_METADATA_UNSUPPORTED_VERSION");

    const bounds = matchingKfxMetadataFixture();
    new DataView(bounds.buffer).setBigUint64(18 + 8, BigInt(bounds.byteLength), true);
    expectCode(() => parseKindleKfxMetadata(bounds), "KFX_METADATA_INVALID_CONTAINER");
  });

  it("reports known headers without including payloads or accepting non-CONT files", () => {
    for (const [offset, magic, reason] of [
      [0, "\xeaDRMION\xee", "DRMION header"], [0, "PK\x03\x04", "ZIP header"],
      [60, "BOOKMOBI", "PalmDB header"], [0, "%PDF-", "PDF header"],
      [0, "\xe0\x01\x00\xea", "standalone Ion header"], [0, "secret", "missing CONT signature"],
    ] as const) {
      const bytes = new Uint8Array(80);
      bytes.set([...magic].map(c => c.charCodeAt(0)), offset);
      bytes.set(new TextEncoder().encode("CONT"), 12);
      expect(() => parseKindleKfxMetadata(bytes)).toThrow(expect.objectContaining({
        code: "KFX_METADATA_INVALID_CONTAINER", detail: reason,
      }));
    }
  });

  it("omits a multi-valued display language without discarding consistent identity", () => {
    const bytes = kfxContainer([kfxEntity(258, 1, ionObject([
      [153, ionString("Example")], [222, ionString("Ada Author")],
      [10, ionList(ionString("en"), ionString("fr"))],
    ]))]);
    expect(parseKindleKfxMetadata(bytes)).toEqual({ title: "Example", authors: ["Ada Author"], identifiers: [] });
  });

  it("retains a separate cap on decoded metadata even for large descriptor tables", () => {
    const many = (type: number, count: number) =>
      kfxContainer(Array.from({ length: count }, (_, i) => kfxEntity(type, i + 1, ionObject([]))));
    expect(() => parseKindleKfxMetadata(many(258, 257), { maxEntities: 8192 }))
      .toThrow(expect.objectContaining({ detail: "metadata entity limit" }));
    expect(() => parseKindleKfxMetadata(many(417, 8193), { maxEntities: 8192 }))
      .toThrow(expect.objectContaining({ detail: "book descriptor limit" }));
  });

  it("enforces input and entity-count limits before decoding", () => {
    const fixture = matchingKfxMetadataFixture();
    expectCode(
      () => parseKindleKfxMetadata(fixture, { maxInputBytes: fixture.byteLength - 1 }),
      "KFX_METADATA_INPUT_LIMIT",
    );
    expectCode(
      () => parseKindleKfxMetadata(fixture, { maxEntities: 1 }),
      "KFX_METADATA_ENTITY_LIMIT",
    );
  });

  it("rejects unterminated variable integers and duplicate fields", () => {
    const unterminated = kfxContainer([
      kfxEntity(258, 1, Uint8Array.of(0xde, 0x88, ...new Uint8Array(8).fill(1))),
    ]);
    expectCode(() => parseKindleKfxMetadata(unterminated), "KFX_METADATA_INVALID_ION");

    const duplicate = kfxContainer([
      kfxEntity(258, 1, ionObject([
        [153, ionString("One")],
        [153, ionString("One")],
      ])),
    ]);
    expectCode(() => parseKindleKfxMetadata(duplicate), "KFX_METADATA_CONFLICT");
  });

  it("enforces field, depth, string, and decoded-total bounds", () => {
    const fields = kfxContainer([kfxEntity(258, 1, ionObject([
      [153, ionString("Title")],
      [222, ionString("Author")],
    ]))]);
    expectCode(() => parseKindleKfxMetadata(fields, { maxFields: 3 }), "KFX_METADATA_FIELD_LIMIT");

    let nested = ionString("bottom");
    for (let count = 0; count < 4; count += 1) nested = ionList(nested);
    const depth = kfxContainer([kfxEntity(258, 1, nested)]);
    expectCode(() => parseKindleKfxMetadata(depth, { maxDepth: 2 }), "KFX_METADATA_DEPTH_LIMIT");

    const longString = kfxContainer([kfxEntity(258, 1, ionObject([
      [153, ionString("long title")],
    ]))]);
    expectCode(() => parseKindleKfxMetadata(longString, { maxStringBytes: 4 }), "KFX_METADATA_STRING_LIMIT");
    expectCode(() => parseKindleKfxMetadata(longString, { maxDecodedBytes: 20 }), "KFX_METADATA_DECODED_TOTAL_LIMIT");
  });

  it("rejects hostile UTF-8, trailing fields, and conflicting metadata", () => {
    const invalidUtf8String = Uint8Array.of(0x82, 0xc3, 0x28);
    const invalidUtf8 = kfxContainer([kfxEntity(258, 1, ionObject([[153, invalidUtf8String]]))]);
    expectCode(() => parseKindleKfxMetadata(invalidUtf8), "KFX_METADATA_INVALID_ION");

    const trailing = kfxContainer([kfxEntity(258, 1, concatBytes(ionObject([]), ionString("extra")))]);
    expectCode(() => parseKindleKfxMetadata(trailing), "KFX_METADATA_INVALID_ION");

    const metadata = (title: string) => ionObject([
      [492, ionString("title")],
      [307, ionString(title)],
    ] as const);
    const conflict = kfxContainer([
      kfxEntity(258, 1, ionObject([[153, ionString("First")]])),
      kfxEntity(490, 2, ionObject([[491, ionList(ionObject([[258, ionList(metadata("Second"))]]))]])),
    ]);
    expectCode(() => parseKindleKfxMetadata(conflict), "KFX_METADATA_CONFLICT");
    expect(() => parseKindleKfxMetadata(conflict)).toThrow(expect.objectContaining({ detail: "conflicting titles" }));
  });

  it("rejects oversized or unterminated explicit lengths without allocation", () => {
    const hostileValue = concatBytes(Uint8Array.of(0x8e), varUInt(1_000_000));
    const fixture = kfxContainer([kfxEntity(258, 1, hostileValue)]);
    expectCode(() => parseKindleKfxMetadata(fixture), "KFX_METADATA_INVALID_ION");
  });
});

describe("device book identification", () => {
  it("only offers usable titles, omitting opaque store IDs, device data and ambiguous paths", () => {
    expect(automaticTitle("Pride_and_Prejudice_B012345678_EBOK.kfx")).toBe("Pride and Prejudice");
    expect(automaticTitle("00423.mobi", "Jane Eyre")).toBe("Jane Eyre");
    expect(automaticTitle("My_Title.prc")).toBe("My Title");
    for (const name of ["B012345678_EBOK.kfx", "9781234567890.azw3", "1234-abcdefabcd.kfx", "unknown.kfx",
      "2b0fb215-e960-4bf6-980e-3f24fa8e947b.azw", "notes.txt", "hidden/path.kfx", "a@example.org.kfx"]) {
      expect(automaticTitle(name)).toBeUndefined();
    }
  });

  it("preserves the Open Library baseline, merges configured sources, and compares provider counts", async () => {
    const first = { title: "Quicksilver", authors: ["Callie Hart"], source: "Google Books" };
    const other = { ...first, authors: ["Another writer"] };
    let configured = false;
    const fetcher = vi.fn(async (url: string | URL) => String(url).startsWith("/api/") ?
      Response.json({ providers: configured ? [{ source: "Google Books", available: true, books: [first,other] }] : [] }) :
      Response.json({docs:[{title:first.title, author_name:first.authors}]}));
    vi.stubGlobal("fetch", fetcher);
    try {
      const signal = new AbortController().signal;
      const baseline = await searchAvailableTitlePage("Quicksilver", signal);
      expect(baseline.providers).toEqual(["Open Library · 1"]);
      configured = true;
      const combined = await searchAvailableTitlePage("Quicksilver", signal);
      expect(combined.providers).toEqual(["Open Library · 1", "Google Books · 2"]);
      expect(combined.books.map(book => book.authors)).toEqual([first.authors,other.authors]);
      expect(combined.books[1]?.source).toBe("Google Books");
      expect(fetcher.mock.calls.filter(([url]) => String(url)==="/api/device-title-search")).toHaveLength(2);
    } finally { vi.unstubAllGlobals(); }
  });

  it("offers keyed matches during an Open Library outage and reports a total outage", async () => {
    let available = true;
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => {
      if (String(url).startsWith("https:")) throw new Error("offline");
      return Response.json({providers:[{source:"Google Books", available, books:available ? [
        {title:"Example", authors:["Writer"], source:"Google Books"}] : []}]});
    }));
    try {
      const signal = new AbortController().signal;
      const page = await searchAvailableTitlePage("Example", signal);
      expect(page.books).toHaveLength(1);
      expect(page.providers).toEqual(["Open Library · unavailable", "Google Books · 1"]);
      available = false;
      await expect(searchAvailableTitlePage("Example", signal)).rejects.toThrow("Search unavailable");
    } finally { vi.unstubAllGlobals(); }
  });

  it("searches only the title field and retains distinct bounded choices for approval", async () => {
    const match = { title: "A Work", author_name: ["First Author"] };
    const send = vi.fn(async (_url: URL, _options: RequestInit) => Response.json({ docs: [
      match, match, { title: "A Work", author_name: ["Second Author"] }, { title: "Missing author" },
    ] }));
    vi.stubGlobal("fetch", send);
    try {
      const signal = new AbortController().signal;
      expect(await searchOpenLibrary("B012345678", signal)).toEqual([]);
      expect(await searchOpenLibrary("A Work", signal)).toHaveLength(2);
      expect(send).toHaveBeenCalledTimes(1);
      const [url, options] = send.mock.calls[0]!;
      expect(url.origin + url.pathname).toBe("https://openlibrary.org/search.json");
      expect(Object.fromEntries(url.searchParams)).toEqual({ title: "A Work", fields: "title,author_name,first_publish_year", limit: "20", page: "1" });
      expect(options).toMatchObject({ credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" });
    } finally { vi.unstubAllGlobals(); }
  });

  it("allows partial titles and broader words without adding another provider field", () => {
    expect(titleQuery("Pride and Preju")).toBe("Pride and Preju");
    expect(titleQuery("Pride and Preju", true)).toBe("title:(pride OR preju*)");
    expect(titleQuery("Title: A test (author:someone)", true)).toBe("title:(title OR test OR author OR someone*)");
    expect(titleQuery("It")).toBe("It");
    expect(titleQuery("id_amazon:B012345678")).toBeUndefined();
    expect(titleQuery("/documents/private")).toBeUndefined();
    expect(titleQuery("!?*")).toBeUndefined();
  });

  it("offers same-title books from different authors for a one-word search", async () => {
    const lookup = vi.fn(async (url: URL) => Response.json({ docs:
      url.searchParams.get("title") === "Quicksilver"
        ? ["Neal Stephenson", "Callie Hart", "Jayne Ann Krentz"].map(author => ({
          title: "Quicksilver", author_name: [author],
        }))
        : [{ title: "The golden treasury", author_name: ["Thomas Houghton"] }],
    }));
    vi.stubGlobal("fetch", lookup);
    try {
      const signal = new AbortController().signal;
      const suggestions = searchOpenLibrary("Quicksilver", signal);
      expect((await suggestions).map(book => book.authors[0])).toEqual(["Neal Stephenson", "Callie Hart", "Jayne Ann Krentz"]);
      const wider = searchTitlePage("Quicksilver", signal, 1, true);
      expect((await wider).books[0]?.title).toBe("The golden treasury");
      expect(lookup.mock.calls[1]![0].searchParams.get("q")).toBe("title:(quicksilver*)");
    } finally { vi.unstubAllGlobals(); }
  });

  it("paginates and keeps the publication year in otherwise identical results", async () => {
    vi.useFakeTimers();
    const docs = Array.from({ length: 20 }, (_, i) => ({ title: "A Work", first_publish_year: 1900 + i, author_name: ["Author"] }));
    const send = vi.fn(async (_url: URL) => Response.json({ docs, numFound: 42 }));
    vi.stubGlobal("fetch", send);
    try {
      const pending = searchTitlePage("A Work", new AbortController().signal, 2);
      await vi.advanceTimersByTimeAsync(1200);
      const page = await pending;
      expect(page.books).toHaveLength(20);
      expect(page.books[1]?.year).toBe(1901);
      expect(page.more).toBe(true);
      expect(send.mock.calls[0]![0].searchParams.get("page")).toBe("2");
    } finally { vi.unstubAllGlobals(); vi.useRealTimers(); }
  });

  it("offers conflicting titles for review without reporting parsed metadata", () => {
    const review = vi.fn();
    const bytes = kfxContainer([
      kfxEntity(258, 1, ionObject([[153, ionString("First")], [222, ionString("Author, Sample")]])),
      kfxEntity(490, 2, ionObject([[491, ionList(ionObject([[258, ionList(ionObject([
        [492, ionString("title")], [307, ionString("Second")],
      ]))]]))]])),
    ]);
    expectCode(() => parseKindleKfxMetadata(bytes, {}, review), "KFX_METADATA_CONFLICT");
    expect(review).toHaveBeenCalledWith({ titles: ["First", "Second"], authors: ["Sample Author"] });
  });
});
