import { validApprovalKey, validIdentity, type ApprovalRecord, type BookIdentity } from "../../../shared/kindle-approvals";

async function request(route: string, signal: AbortSignal, data?: unknown) {
  const response = await fetch("/api/kindle-approvals/" + route, {
    method: data === undefined ? "GET" : "POST", credentials: "same-origin", mode: "same-origin",
    cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    ...(data === undefined ? {} : { headers: {"Content-Type": "application/json"}, body: JSON.stringify(data) }),
  });
  if (!response.ok && !(route === "save" && response.status === 409)) throw new Error("Shared approvals unavailable.");
  return { ok: response.ok, data: await response.json() };
}

function record(value: ApprovalRecord | undefined, key: string): ApprovalRecord {
  if (!value || value.key !== key || !Number.isSafeInteger(value.revision) || value.revision < 0
    || (value.book !== null && !validIdentity(value.book))) throw new Error("Invalid approval record.");
  return value;
}

export const sharedApprovals = {
  async instance(signal: AbortSignal): Promise<string> {
    const {data} = await request("instance", signal);
    if (!validApprovalKey(data.namespace)) throw new Error("Invalid approval instance.");
    return data.namespace;
  },
  async lookup(entries: {key: string; legacy?: BookIdentity}[], signal: AbortSignal): Promise<ApprovalRecord[]> {
    const {data} = await request("lookup", signal, {entries});
    if (!Array.isArray(data.entries) || data.entries.length !== entries.length) throw new Error("Incomplete approval lookup.");
    return entries.map(({key}, i) => record(data.entries[i], key));
  },
  async save(prior: ApprovalRecord, book: BookIdentity | null, signal: AbortSignal) {
    const result = await request("save", signal, { key: prior.key, revision: prior.revision, book });
    return { saved: result.ok, record: record(result.data, prior.key) };
  },
};
