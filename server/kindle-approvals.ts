import type { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { APPROVAL_BATCH, validApprovalKey, validIdentity, type ApprovalRecord, type BookIdentity } from "../shared/kindle-approvals.js";

/** Additive application tables. Earlier ShelfSend versions can still open the catalog on rollback. */
export class KindleApprovals {
  readonly namespace: string;
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS kindle_approval_instance (id INTEGER PRIMARY KEY CHECK(id=1), namespace TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS kindle_file_approvals (key TEXT PRIMARY KEY, revision INTEGER NOT NULL, book TEXT) STRICT;`);
    db.prepare("INSERT OR IGNORE INTO kindle_approval_instance VALUES (1,?)").run(randomBytes(32).toString("hex"));
    this.namespace = String(db.prepare("SELECT namespace FROM kindle_approval_instance WHERE id=1").get()!.namespace);
  }

  private get(key: string): ApprovalRecord {
    const row = this.db.prepare("SELECT revision, book FROM kindle_file_approvals WHERE key=?").get(key);
    return { key, revision: Number(row?.revision ?? 0), book: row?.book ? JSON.parse(String(row.book)) : null };
  }

  private write(key: string, revision: number, book: BookIdentity | null): ApprovalRecord {
    if (revision === 0 && Number(this.db.prepare("SELECT count(*) AS n FROM kindle_file_approvals").get()!.n) >= 100000)
      throw new RangeError("Shared approval capacity reached.");
    this.db.prepare("INSERT OR REPLACE INTO kindle_file_approvals VALUES (?,?,?)").run(key, revision + 1, book ? JSON.stringify(book) : null);
    return { key, revision: revision + 1, book };
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const value = work(); this.db.exec("COMMIT"); return value; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  lookup(entries: unknown): ApprovalRecord[] {
    if (!Array.isArray(entries) || entries.length > APPROVAL_BATCH || entries.some(e =>
      !e || !validApprovalKey(e.key) || (e.legacy !== undefined && !validIdentity(e.legacy)) ||
      Object.keys(e).some(k => k !== "key" && k !== "legacy"))) throw new TypeError("Invalid approval lookup.");
    return this.transaction(() => entries.map(({key, legacy}) => {
      const current = this.get(key);
      return legacy && !current.revision ? this.write(key, 0, legacy) : current;
    }));
  }

  save(input: Record<string,unknown>): { saved: boolean; record: ApprovalRecord } {
    const { key, revision, book } = input;
    if (!validApprovalKey(key) || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 ||
        (book !== null && !validIdentity(book))) throw new TypeError("Invalid approval.");
    return this.transaction(() => {
      const current = this.get(key);
      if (JSON.stringify(current.book) === JSON.stringify(book)) return { saved: true, record: current };
      if (current.revision !== revision) return { saved: false, record: current };
      return { saved: true, record: this.write(key, revision, book) };
    });
  }
}
