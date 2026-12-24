import { afterEach, expect, it, vi } from "vitest";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { cleanupTemporaryDirectories, makeTemporaryDirectory, mutationHeaders, startTestCatalog } from "./catalog-test-support.js";

const cleanups: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); await cleanupTemporaryDirectories(cleanups); });

it("keeps shared decisions and undo across restarts, rejects stale edits and never reimports a deleted local match", async () => {
  vi.stubEnv("SHELFSEND_DEVICE_TITLE_SEARCH","1");
  const dir = await makeTemporaryDirectory(cleanups);
  const books = path.join(dir,"books");
  await mkdir(books);
  let app = await startTestCatalog(dir, books);
  const endpoint = () => app.baseUrl + "/api/kindle-approvals/";
  const post = (route:string,data:unknown, origin=app.baseUrl) => fetch(endpoint()+route,{
    method:"POST", headers:mutationHeaders(origin), body:JSON.stringify(data),
  });
  const namespace = async () => (await (await fetch(endpoint()+"instance")).json()).namespace;
  const key = "a".repeat(64);
  const legacy = {title:"Example",authors:["Author"],source:"Manual"};
  const lookup = async () => (await (await post("lookup",{entries:[{key,legacy}]})).json()).entries[0];
  try {
    const instance = await namespace();
    expect(instance).toMatch(/^[a-f0-9]{64}$/);
    expect(await lookup()).toEqual({key,revision:1,book:legacy});
    const updated = {...legacy,title:"Corrected"};
    expect((await post("save",{key,revision:1,book:updated})).status).toBe(200);
    expect((await post("save",{key,revision:1,book:null})).status).toBe(409);
    await app.service.close();
    app = await startTestCatalog(dir, books);
    expect(await namespace()).toBe(instance);
    expect(await lookup()).toEqual({key,revision:2,book:updated});
    expect((await post("save",{key,revision:2,book:null},"https://unknown.invalid")).ok).toBe(false);
    expect((await post("save",{key,revision:2,book:{...legacy,serial:"x"}})).status).toBe(400);
    expect((await post("save",{key,revision:2,book:null})).ok).toBe(true);
    expect(await lookup()).toEqual({key,revision:3,book:null});
    expect((await post("lookup",{entries:Array(33).fill({key})})).status).toBe(400);
  } finally { await app.service.close(); }
});
