import { describe, expect, it } from "vitest";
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
