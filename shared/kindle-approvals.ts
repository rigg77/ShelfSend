export interface BookIdentity {
  readonly title: string;
  readonly authors: readonly string[];
  readonly source: "Open Library" | "Kindle" | "Manual";
  readonly year?: number;
}

export interface ApprovalRecord {
  key: string;
  revision: number;
  book: BookIdentity | null;
}

export function validIdentity(value: unknown): value is BookIdentity {
  if (!value || typeof value !== "object") return false;
  const book = value as Partial<BookIdentity>;
  const text = (v: unknown, max: number) => typeof v === "string" && !!v.trim() && v.length <= max && !/[\p{Cc}\p{Cf}]/u.test(v);
  return Object.keys(book).every(k => ["title", "authors", "source", "year"].includes(k))
    && text(book.title, 300) && Array.isArray(book.authors) && book.authors.length > 0
    && book.authors.length <= 8 && book.authors.every(a => text(a, 160))
    && (book.source === "Open Library" || book.source === "Kindle" || book.source === "Manual")
    && (book.year === undefined || (Number.isSafeInteger(book.year) && book.year > 0 && book.year < 3000));
}

export const validApprovalKey = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
export const APPROVAL_BATCH = 32;
