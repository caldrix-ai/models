// A dataset on the Hub: its Parquet branch's commit, one directory's listing a page at a time, and
// its files through the cache every model file shares.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import {
  BodyPastSize,
  CACHE_NAME,
  DATASET_BRANCH_CAP,
  DATASET_PAGE_CAP,
  datasetBranchUrl,
  datasetFileUrl,
  datasetTreeUrl,
  fetchDatasetBranch,
  fetchDatasetTree,
  fetchFile,
  isDatasetCached,
  readDatasetRange,
  streamDatasetFile,
  type Hasher,
  type StreamOptions,
} from "../../src/hub";
import { ModelsError } from "../../src/errors";
import { MIN_PART_BYTES, PART_POLICY_URL, PART_PROBE_REFUSED_URL, indexUrl, partUrl } from "../../src/parted";
import { FakeCaches, FakeFetch } from "./fake-fetch";

const BASE = "http://hub.test";
const REPO = "org/data";
const COMMIT = "a".repeat(40);
const BRANCH = `${BASE}/api/datasets/org/data/revision/refs%2Fconvert%2Fparquet`;
const TREE = `${BASE}/api/datasets/org/data/tree/${COMMIT}`;
const text = (s: string) => new TextEncoder().encode(s);

let ff: FakeFetch;
let caches: FakeCaches;

const net = { hubBaseUrl: BASE, offline: false };

async function rejection(p: Promise<unknown>): Promise<ModelsError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ModelsError);
    return e as ModelsError;
  }
  throw new Error("expected a rejection");
}
/** The refusal a call that throws before it returns a promise, or rejects, ends in. */
function refusal(f: () => unknown): Promise<ModelsError> {
  return rejection((async () => f())());
}

beforeEach(() => {
  ff = new FakeFetch();
  caches = new FakeCaches();
  vi.stubGlobal("fetch", ff.fetch);
  vi.stubGlobal("caches", caches);
});
afterEach(() => vi.unstubAllGlobals());

describe("a dataset's addresses", () => {
  it("the_three_addresses_are_the_hubs", () => {
    expect(datasetBranchUrl(REPO, BASE)).toBe(BRANCH);
    expect(datasetTreeUrl(REPO, COMMIT, "", BASE)).toBe(TREE);
    expect(datasetTreeUrl(REPO, COMMIT, "default", BASE)).toBe(`${TREE}/default`);
    expect(datasetTreeUrl(REPO, COMMIT, "default/train", BASE)).toBe(`${TREE}/default/train`);
    expect(datasetFileUrl(REPO, COMMIT, "default/train/0000.parquet", BASE)).toBe(`${BASE}/datasets/org/data/resolve/${COMMIT}/default/train/0000.parquet`);
    // One trailing `/` on the base is the same origin.
    expect(datasetBranchUrl(REPO, `${BASE}/`)).toBe(BRANCH);
    expect(datasetTreeUrl(REPO, COMMIT, "", `${BASE}/`)).toBe(TREE);
    // Every byte outside the unreserved set is written %XX.
    expect(datasetFileUrl(REPO, COMMIT, "my set/a(1)!.parquet", BASE)).toBe(`${BASE}/datasets/org/data/resolve/${COMMIT}/my%20set/a%281%29%21.parquet`);
    expect(datasetTreeUrl("org/it's", COMMIT, "é*", BASE)).toBe(`${BASE}/api/datasets/org/it%27s/tree/${COMMIT}/%C3%A9%2A`);
  });

  it("a_dataset_is_named_owner_slash_name", async () => {
    for (const repo of ["data", "a/b/c", "org/", "/data", "org/..", "org/a%2Fb"]) {
      for (const f of [() => datasetBranchUrl(repo, BASE), () => datasetTreeUrl(repo, COMMIT, "", BASE), () => datasetFileUrl(repo, COMMIT, "x", BASE)]) {
        const e = await refusal(f);
        expect(e.kind, repo).toBe("validate");
        expect(e.message, repo).toContain(JSON.stringify(repo));
      }
    }
  });

  it("a_revision_that_is_not_a_commit_is_refused", async () => {
    for (const rev of ["main", "a".repeat(39), "A".repeat(40), "a".repeat(41), `${"a".repeat(39)}/`, ""]) {
      for (const f of [() => datasetTreeUrl(REPO, rev, "", BASE), () => datasetFileUrl(REPO, rev, "x", BASE)]) {
        const e = await refusal(f);
        expect(e.kind, rev).toBe("request");
        expect(e.message, rev).toBe(`a dataset is read only at a commit (40 lowercase hex digits), not ${JSON.stringify(rev)}`);
      }
    }
  });

  it("an_unsafe_dataset_path_is_refused", async () => {
    const nine = "a/b/c/d/e/f/g/h/i";
    for (const path of ["a//b", "../x", "a/./b", "a/b%2Fc", "/a", "a/", "a\\b", "a?b", "a#b", "a\u0000b", nine]) {
      for (const f of [() => datasetTreeUrl(REPO, COMMIT, path, BASE), () => datasetFileUrl(REPO, COMMIT, path, BASE)]) {
        const e = await refusal(f);
        expect(e.kind, path).toBe("validate");
      }
    }
    expect((await refusal(() => datasetFileUrl(REPO, COMMIT, nine, BASE))).message).toBe(`the dataset path ${JSON.stringify(nine)} has 9 segments; at most 8 are read`);
    // Eight are read; no path is a file, and it is the root of a listing.
    expect(datasetFileUrl(REPO, COMMIT, "a/b/c/d/e/f/g/h", BASE)).toBe(`${BASE}/datasets/org/data/resolve/${COMMIT}/a/b/c/d/e/f/g/h`);
    expect((await refusal(() => datasetFileUrl(REPO, COMMIT, "", BASE))).kind).toBe("validate");
    expect(datasetTreeUrl(REPO, COMMIT, "", BASE)).toBe(TREE);
  });
});

describe("fetchDatasetBranch", () => {
  it("the_branch_answer_is_returned_as_bytes_and_not_cached", async () => {
    const answer = text(`{"sha":"${COMMIT}"}`);
    ff.routes.set(BRANCH, { chunks: [answer.slice(0, 5), answer.slice(5)] });
    expect(await fetchDatasetBranch(REPO, net)).toEqual(answer);
    expect(ff.calls.map((c) => c.url)).toEqual([BRANCH]);
    // Nor by the browser's own HTTP cache: the branch moves.
    expect(ff.calls[0].cache).toBe("no-store");
    expect(caches.size()).toBe(0);
    expect(await fetchDatasetBranch(REPO, net)).toEqual(answer);
    expect(ff.calls).toHaveLength(2);
    expect(caches.size()).toBe(0);
  });

  it("offline_refuses_the_branch_and_a_listing_by_name", async () => {
    ff.routes.set(BRANCH, { chunks: [text("{}")] });
    ff.routes.set(TREE, { chunks: [text("[]")] });
    const off = { hubBaseUrl: BASE, offline: true };
    const b = await rejection(fetchDatasetBranch(REPO, off));
    expect([b.kind, b.missing, b.message]).toEqual(["fetch", "offline-uncached", "the Parquet branch of the dataset org/data is never cached and offline is set"]);
    const t = await rejection(fetchDatasetTree(REPO, COMMIT, "default", off));
    expect([t.kind, t.missing, t.message]).toEqual(["fetch", "offline-uncached", `the listing of "default" of the dataset org/data is never cached and offline is set`]);
    expect(ff.calls).toHaveLength(0);
  });

  it("a_branch_answer_past_its_cap_is_refused", async () => {
    expect(DATASET_BRANCH_CAP).toBe(1048576);
    const route = { chunks: [new Uint8Array(DATASET_BRANCH_CAP), new Uint8Array(1), new Uint8Array(1)], cancelled: false };
    ff.routes.set(BRANCH, route);
    const e = await rejection(fetchDatasetBranch(REPO, net));
    expect([e.kind, e.message]).toEqual(["validate", "the Parquet branch of the dataset org/data passed the 1 MiB (1048576-byte) cap"]);
    expect(route.cancelled).toBe(true);
    // Exactly the cap is read.
    ff.routes.set(BRANCH, { chunks: [new Uint8Array(DATASET_BRANCH_CAP)] });
    expect((await fetchDatasetBranch(REPO, net)).byteLength).toBe(DATASET_BRANCH_CAP);
  });

  it("a_401_and_a_404_name_the_dataset", async () => {
    const r401 = { status: 401, chunks: [text("no")], cancelled: false };
    ff.routes.set(BRANCH, r401);
    const a = await rejection(fetchDatasetBranch(REPO, net));
    // A 401 is not "not there": the caller that rules on an absent directory must not take it for one.
    expect([a.kind, a.missing]).toEqual(["fetch", undefined]);
    expect(a.message).toBe("the dataset org/data: the Hub answered HTTP 401: it does not exist, or it is private or gated (the browser sends no token)");
    expect(r401.cancelled).toBe(true);
    ff.routes.set(BRANCH, { status: 404, chunks: [text("no")] });
    const b = await rejection(fetchDatasetBranch(REPO, net));
    expect([b.kind, b.missing]).toEqual(["fetch", "not-found"]);
    expect(b.message).toBe("the dataset org/data: the Hub has no Parquet conversion of it, or no such dataset (HTTP 404)");
    ff.routes.set(TREE, { status: 401 });
    const ta = await rejection(fetchDatasetTree(REPO, COMMIT, "", net));
    expect([ta.kind, ta.missing, ta.message]).toEqual(["fetch", undefined, a.message]);
    ff.routes.set(`${TREE}/default/train`, { status: 404 });
    const t = await rejection(fetchDatasetTree(REPO, COMMIT, "default/train", net));
    expect([t.kind, t.missing]).toEqual(["fetch", "not-found"]);
    expect(t.message).toBe(`the dataset org/data: no directory "default/train" at commit ${COMMIT} (HTTP 404)`);
    ff.routes.set(TREE, { status: 404 });
    expect((await rejection(fetchDatasetTree(REPO, COMMIT, "", net))).message).toBe(`the dataset org/data: no commit ${COMMIT} (HTTP 404)`);
    ff.routes.set(BRANCH, { status: 503 });
    const c = await rejection(fetchDatasetBranch(REPO, net));
    expect([c.kind, c.missing, c.message]).toEqual(["fetch", undefined, "fetching the Parquet branch of the dataset org/data failed: HTTP 503"]);
  });

  it("an_answer_redirected_off_the_hub_is_refused", async () => {
    const away = { chunks: [text("{}")], url: "http://evil.test/x", cancelled: false };
    ff.routes.set(BRANCH, away);
    const e = await rejection(fetchDatasetBranch(REPO, net));
    expect([e.kind, e.message]).toEqual(["fetch", "the Parquet branch of the dataset org/data was redirected off http://hub.test (to http://evil.test/x)"]);
    expect(away.cancelled).toBe(true);
    ff.routes.set(TREE, { chunks: [text("[]")], url: "https://hub.test/x" });
    expect((await rejection(fetchDatasetTree(REPO, COMMIT, "", net))).message).toContain("was redirected off http://hub.test");
    // The same origin under another path is the Hub's own answer.
    ff.routes.set(TREE, { chunks: [text("[]")], url: `${BASE}/elsewhere` });
    expect((await fetchDatasetTree(REPO, COMMIT, "", net)).bytes).toEqual(text("[]"));
  });

  it("a_refused_address_asks_nothing", async () => {
    await rejection(fetchDatasetBranch("data", net));
    await rejection(fetchDatasetTree(REPO, "main", "", net));
    await rejection(fetchDatasetTree(REPO, COMMIT, "a//b", net));
    expect(ff.calls).toHaveLength(0);
  });
});

describe("fetchDatasetTree", () => {
  it("a_listing_page_carries_its_link_header", async () => {
    const link = `<${TREE}/default?limit=2&cursor=abc>; rel="next"`;
    ff.routes.set(`${TREE}/default`, { chunks: [text("[1]")], headers: { link } });
    const page = await fetchDatasetTree(REPO, COMMIT, "default", net);
    expect(page).toEqual({ bytes: text("[1]"), link, url: `${TREE}/default` });
    ff.routes.set(TREE, { chunks: [text("[]")] });
    expect(await fetchDatasetTree(REPO, COMMIT, "", net)).toEqual({ bytes: text("[]"), link: null, url: TREE });
    expect(caches.size()).toBe(0);
  });

  it("a_next_page_is_asked_at_the_same_address_with_another_query", async () => {
    const next = `${TREE}/default?limit=1000&cursor=abc`;
    ff.routes.set(next, { chunks: [text("[2]")] });
    const page = await fetchDatasetTree(REPO, COMMIT, "default", { ...net, page: next });
    expect(page).toEqual({ bytes: text("[2]"), link: null, url: next });
    expect(ff.calls.map((c) => c.url)).toEqual([next]);
    expect(ff.calls[0].cache).toBe("no-store");
    // A fragment is not sent.
    await fetchDatasetTree(REPO, COMMIT, "default", { ...net, page: `${next}#x` });
    expect(ff.calls.map((c) => c.url)).toEqual([next, next]);
  });

  it("a_pages_url_is_in_one_form_for_the_first_page_and_a_later_one", async () => {
    const odd = { hubBaseUrl: "HTTP://Hub.Test:80/", offline: false };
    const next = `${TREE}/default?cursor=abc`;
    ff.routes.set(`${TREE}/default`, { chunks: [text("[1]")], headers: { link: `<${next}>; rel="next"` } });
    ff.routes.set(next, { chunks: [text("[2]")] });
    const first = await fetchDatasetTree(REPO, COMMIT, "default", odd);
    expect(first.url).toBe(`${TREE}/default`);
    const later = await fetchDatasetTree(REPO, COMMIT, "default", { ...odd, page: next });
    expect(later.url).toBe(next);
    // The same origin and path, exactly, and each request went to the address `url` says.
    expect(later.url.split("?")[0]).toBe(first.url);
    expect(ff.calls.map((c) => c.url)).toEqual([first.url, later.url]);
  });

  it("a_next_page_at_another_origin_or_path_is_refused_before_any_request", async () => {
    const q = "?limit=1000&cursor=abc";
    const pages = [
      `http://evil.test/api/datasets/org/data/tree/${COMMIT}/default${q}`,
      `https://hub.test/api/datasets/org/data/tree/${COMMIT}/default${q}`,
      `http://hub.test:8080/api/datasets/org/data/tree/${COMMIT}/default${q}`,
      `http://user:pw@hub.test/api/datasets/org/data/tree/${COMMIT}/default${q}`,
      `${BASE}/api/datasets/org/other/tree/${COMMIT}/default${q}`,
      `${TREE}/default/more${q}`,
      `${TREE}${q}`,
      `${TREE}/default/${q}`,
      `${TREE}/default/../default${"/x"}${q}`,
      `${BASE}/datasets/org/data/resolve/${COMMIT}/default${q}`,
      `/api/datasets/org/data/tree/${COMMIT}/default${q}`,
      "not a url",
      "",
    ];
    for (const page of pages) {
      const e = await rejection(fetchDatasetTree(REPO, COMMIT, "default", { ...net, page }));
      expect(e.kind, page).toBe("validate");
      expect(e.message, page).toBe(`the next page of the listing of "default" of the dataset org/data, ${JSON.stringify(page)}, is not at ${TREE}/default`);
    }
    expect(ff.calls).toHaveLength(0);
  });

  it("a_listing_page_past_its_cap_is_refused", async () => {
    expect(DATASET_PAGE_CAP).toBe(1048576);
    const route = { chunks: [new Uint8Array(DATASET_PAGE_CAP - 1), new Uint8Array(2), new Uint8Array(1)], cancelled: false };
    ff.routes.set(TREE, route);
    const e = await rejection(fetchDatasetTree(REPO, COMMIT, "", net));
    expect([e.kind, e.message]).toEqual(["validate", "the listing of the root of the dataset org/data passed the 1 MiB (1048576-byte) cap"]);
    expect(route.cancelled).toBe(true);
  });

  it("an_abort_is_a_fetch_error_naming_the_listing", async () => {
    const before = new AbortController();
    before.abort();
    ff.routes.set(TREE, { chunks: [text("[")] });
    const a = await rejection(fetchDatasetTree(REPO, COMMIT, "", { ...net, signal: before.signal }));
    expect([a.kind, a.message]).toEqual(["fetch", "fetching the listing of the root of the dataset org/data was aborted"]);
    const during = new AbortController();
    ff.routes.set(TREE, { chunks: [text("["), text("]")], afterChunk: (i) => i === 1 && during.abort() });
    const b = await rejection(fetchDatasetTree(REPO, COMMIT, "", { ...net, signal: during.signal }));
    expect([b.kind, b.message]).toEqual(["fetch", "fetching the listing of the root of the dataset org/data was aborted"]);
    ff.routes.set(BRANCH, { chunks: [text("{")], failAfter: new Error("reset") });
    const c = await rejection(fetchDatasetBranch(REPO, net));
    expect([c.kind, c.message]).toEqual(["fetch", "fetching the Parquet branch of the dataset org/data failed: reset"]);
  });
});

const FILE = "default/train/0000.parquet";
const FILE_URL = `${BASE}/datasets/org/data/resolve/${COMMIT}/${FILE}`;
const BYTES = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const SHA = sha(BYTES);
const nodeHasher = (): Hasher => {
  const h = createHash("sha256");
  return { update: (b) => void h.update(b), finish: () => h.digest("hex") };
};
const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
/** Streams a dataset file under the pins of `want`, returning the answer and the bytes delivered. */
async function stream(want: Uint8Array = BYTES, extra: Partial<StreamOptions> = {}, path = FILE) {
  const got = new Uint8Array(want.byteLength);
  const onChunk = (b: Uint8Array, at: number) => got.set(b, at);
  const r = await streamDatasetFile(REPO, COMMIT, path, { ...net, hasher: nodeHasher, onChunk, sha256: sha(want), bytes: want.byteLength, ...extra });
  return { r, got };
}
/** The cache's keys, the part policy's own entries aside. */
const keys = () => [...(caches.stores.get(CACHE_NAME)?.entries.keys() ?? [])].filter((k) => k !== PART_POLICY_URL && k !== PART_PROBE_REFUSED_URL).sort();

describe("streamDatasetFile", () => {
  it("a_dataset_file_is_cached_under_its_resolve_address", async () => {
    expect(datasetFileUrl(REPO, COMMIT, FILE, BASE)).toBe(FILE_URL);
    ff.routes.set(FILE_URL, { chunks: [BYTES.slice(0, 4), BYTES.slice(4)], headers: { "content-length": "10" } });
    const first = await stream();
    expect(first.r).toEqual({ source: "network", verified: true, cached: true, loaded: 10 });
    expect(first.got).toEqual(BYTES);
    expect(keys()).toEqual([FILE_URL]);
    const second = await stream();
    expect(second.r).toEqual({ source: "cache", verified: true, cached: true, loaded: 10 });
    expect(second.got).toEqual(BYTES);
    expect(ff.calls.map((c) => c.url)).toEqual([FILE_URL]);
  });

  it("a_dataset_file_without_both_pins_is_refused", async () => {
    ff.routes.set(FILE_URL, { chunks: [BYTES] });
    for (const lacking of [{ sha256: undefined }, { bytes: undefined }, { sha256: undefined, bytes: undefined }]) {
      const e = await rejection(stream(BYTES, lacking));
      expect([e.kind, e.message]).toEqual(["request", `${FILE}: a dataset file is fetched only under its listed sha256 and size (sha256 and bytes)`]);
    }
    expect(ff.calls).toHaveLength(0);
    expect(keys()).toEqual([]);
  });

  it("a_pin_that_is_not_a_size_or_a_sha256_is_refused", async () => {
    ff.routes.set(FILE_URL, { chunks: [BYTES] });
    for (const bytes of [NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "10" as unknown as number]) {
      const e = await rejection(stream(BYTES, { bytes }));
      expect([e.kind, e.message], String(bytes)).toEqual(["request", `${FILE}: the listed size ${String(bytes)} is not a whole number of bytes`]);
    }
    for (const sha256 of ["", SHA.toUpperCase(), SHA.slice(1), `${SHA}0`, `sha256:${SHA}`.slice(0, 64)]) {
      const e = await rejection(stream(BYTES, { sha256 }));
      expect([e.kind, e.message], sha256).toEqual(["request", `${FILE}: the listed sha256 ${JSON.stringify(sha256)} is not 64 lowercase hex digits`]);
    }
    expect(ff.calls).toHaveLength(0);
    // A file of no bytes is a file.
    const none = new Uint8Array(0);
    ff.routes.set(FILE_URL, { chunks: [], headers: { "content-length": "0" } });
    expect((await stream(none)).r.loaded).toBe(0);
  });

  it("a_dataset_file_past_its_listed_size_is_refused_and_not_cached", async () => {
    const route = { chunks: [BYTES.slice(0, 6), BYTES.slice(6), BYTES], cancelled: false };
    ff.routes.set(FILE_URL, route);
    const e = await rejection(stream(BYTES, { bytes: 9 }));
    expect(e).toBeInstanceOf(BodyPastSize);
    expect(e.message).toBe(`${FILE}: the body passed its pinned size, 9 bytes`);
    expect(route.cancelled).toBe(true);
    expect(keys()).toEqual([]);
  });

  it("a_dataset_file_that_fails_its_sha256_is_refused_and_not_cached", async () => {
    const other = BYTES.slice();
    other[0] ^= 1;
    ff.routes.set(FILE_URL, { chunks: [other] });
    const e = await rejection(stream());
    expect([e.kind, e.message]).toEqual(["digest", `${FILE}: sha256 is ${sha(other)} but the listing pins ${SHA}`]);
    expect(keys()).toEqual([]);
    // A body short of its listed size is not the listed file either.
    ff.routes.set(FILE_URL, { chunks: [BYTES.slice(0, 9)] });
    expect((await rejection(stream())).kind).toBe("digest");
    expect(keys()).toEqual([]);
  });

  it("a_cached_dataset_file_that_fails_its_pin_is_dropped_and_fetched_again", async () => {
    const other = BYTES.slice();
    other[9] ^= 1;
    await (await caches.open(CACHE_NAME)).put(FILE_URL, new Response(other, { headers: { "x-caldrix-verified": "1" } }));
    // Offline the copy is refused by name, naming who pinned it.
    const off = await rejection(stream(BYTES, { offline: true }));
    expect([off.kind, off.missing, off.message]).toEqual(["fetch", "offline-uncached", `${FILE}: the cached copy fails the listing's sha256 pin and offline is set`]);
    await (await caches.open(CACHE_NAME)).put(FILE_URL, new Response(other, { headers: { "x-caldrix-verified": "1" } }));
    ff.routes.set(FILE_URL, { chunks: [BYTES] });
    const again = await stream();
    expect(again.r).toEqual({ source: "network", verified: true, cached: true, loaded: 10 });
    expect(again.got).toEqual(BYTES);
    expect(ff.calls).toHaveLength(1);
    expect(await readDatasetRange(REPO, COMMIT, FILE, 10, net)).toEqual(BYTES);
  });

  it("a_dataset_file_and_a_model_file_of_one_name_do_not_share_a_key", async () => {
    const model = `${BASE}/org/data/resolve/${COMMIT}/x`;
    const dataset = `${BASE}/datasets/org/data/resolve/${COMMIT}/x`;
    const theModels = new Uint8Array([9, 9, 9]);
    ff.routes.set(model, { chunks: [theModels] });
    ff.routes.set(dataset, { chunks: [BYTES], headers: { "content-length": "10" } });
    await fetchFile(REPO, COMMIT, "x", { ...net });
    await stream(BYTES, {}, "x");
    expect(keys()).toEqual([dataset, model].sort());
    expect(await readDatasetRange(REPO, COMMIT, "x", 3, net)).toEqual(BYTES.slice(0, 3));
    expect((await fetchFile(REPO, COMMIT, "x", { ...net })).bytes).toEqual(theModels);
    expect(ff.calls).toHaveLength(2);
  });

  it("rememberAbsent_and_cache_false_are_refused_for_a_dataset_file", async () => {
    ff.routes.set(FILE_URL, { chunks: [BYTES] });
    for (const extra of [{ cache: false }, { rememberAbsent: true }]) {
      const e = await rejection(stream(BYTES, extra));
      expect([e.kind, e.message]).toEqual(["request", `${FILE}: a dataset file is always cached and never optional (cache: false and rememberAbsent are refused)`]);
    }
    expect(ff.calls).toHaveLength(0);
  });

  it("an_unsafe_path_or_a_branch_name_is_refused_before_the_cache_is_read", async () => {
    caches.failOpen = new Error("the cache was opened");
    expect((await rejection(stream(BYTES, {}, "a/../b"))).kind).toBe("validate");
    expect((await rejection(streamDatasetFile(REPO, "main", FILE, { ...net, hasher: nodeHasher, onChunk: () => undefined, sha256: SHA, bytes: 10 }))).kind).toBe("request");
    expect((await rejection(readDatasetRange(REPO, COMMIT, "a//b", 1, net))).kind).toBe("validate");
    expect((await rejection(readDatasetRange(REPO, "refs/convert/parquet", FILE, 1, net))).kind).toBe("request");
    expect((await rejection(isDatasetCached("data", COMMIT, FILE, net))).kind).toBe("validate");
    expect(ff.calls).toHaveLength(0);
  });
});

describe("readDatasetRange", () => {
  const PART = MIN_PART_BYTES;
  const SIZE = 4 * PART + 100;
  const BIG = new Uint8Array(SIZE).map((_, i) => (i * 31 + (i >> 8)) & 0xff);
  const range = (length: number, start?: number) => readDatasetRange(REPO, COMMIT, FILE, length, net, start);
  /** The file streamed into the cache as five parts. */
  async function keepParts() {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(PART_POLICY_URL, new Response(String(PART)));
    await cache.put(PART_PROBE_REFUSED_URL, new Response(JSON.stringify({ bytes: 2 * PART, agent: navigator.userAgent })));
    ff.routes.set(FILE_URL, { chunks: [BIG.slice(0, PART - 7), BIG.slice(PART - 7, 3 * PART + 5), BIG.slice(3 * PART + 5)], headers: { "content-length": String(SIZE) } });
    expect((await stream(BIG)).r).toEqual({ source: "network", verified: true, cached: true, loaded: SIZE });
    expect(keys()).toEqual([indexUrl(FILE_URL), ...[0, 1, 2, 3, 4].map((i) => partUrl(FILE_URL, PART, i))].sort());
    return cache;
  }

  it("a_range_is_read_from_the_cached_copy", async () => {
    ff.routes.set(FILE_URL, { chunks: [BYTES] });
    await stream();
    expect(await range(4)).toEqual(BYTES.slice(0, 4));
    expect(await range(3, 4)).toEqual(BYTES.slice(4, 7));
    expect(await range(2, 8)).toEqual(BYTES.slice(8));
    expect(await range(10)).toEqual(BYTES);
    expect(ff.calls).toHaveLength(1);
  });

  it("a_range_of_a_file_kept_as_parts_is_read_across_parts", async () => {
    await keepParts();
    for (const [start, length] of [[0, 8], [PART - 3, 6], [PART - 1, 2 * PART + 2], [SIZE - 100, 100], [SIZE - 8, 8], [0, SIZE]]) {
      expect(same(await range(length, start), BIG.subarray(start, start + length)), `${start}+${length}`).toBe(true);
    }
    expect(ff.calls).toHaveLength(1);
  });

  it("a_range_of_a_file_that_is_not_cached_is_refused_with_no_request", async () => {
    ff.routes.set(FILE_URL, { chunks: [BYTES] });
    const e = await rejection(range(4, 2));
    expect([e.kind, e.missing, e.message]).toEqual(["fetch", undefined, `${FILE}: bytes 2 to 6 are not in the cache; a dataset file is read only from its cached, checked copy`]);
    expect(ff.calls).toHaveLength(0);
    // An extent past the end of a cached copy is not in the cache either.
    await stream();
    expect((await rejection(range(4, 7))).message).toBe(`${FILE}: bytes 7 to 11 are not in the cache; a dataset file is read only from its cached, checked copy`);
    expect((await rejection(range(1, 10))).kind).toBe("fetch");
    expect(ff.calls).toHaveLength(1);
    for (const [length, start] of [[0, 0], [-1, 0], [1.5, 0], [1, -1], [1, Number.MAX_SAFE_INTEGER]]) {
      expect((await rejection(range(length, start))).kind, `${length}@${start}`).toBe("request");
    }
  });

  it("a_range_over_a_part_that_is_gone_is_refused_with_no_request", async () => {
    const cache = await keepParts();
    await cache.delete(partUrl(FILE_URL, PART, 2));
    for (const [start, length] of [[2 * PART, 1], [PART - 1, PART + 2], [0, SIZE], [3 * PART - 1, 2]]) {
      const e = await rejection(range(length, start));
      expect([e.kind, e.message], `${start}+${length}`).toEqual(["fetch", `${FILE}: bytes ${start} to ${start + length} are not in the cache; a dataset file is read only from its cached, checked copy`]);
    }
    expect(await isDatasetCached(REPO, COMMIT, FILE, net)).toBe(false);
    expect(ff.calls).toHaveLength(1);
    // Without its index the parts are no file at all.
    await cache.delete(indexUrl(FILE_URL));
    expect((await rejection(range(1))).kind).toBe("fetch");
    expect(ff.calls).toHaveLength(1);
  });

  it("a_range_clear_of_a_part_that_is_gone_is_refused_too", async () => {
    // The file is not in the cache whole, so nothing of it is read: a reader of its footer learns that
    // before it plans a read of the rest.
    const cache = await keepParts();
    await cache.delete(partUrl(FILE_URL, PART, 2));
    for (const [start, length] of [[0, 8], [SIZE - 8, 8], [PART - 3, 6]]) {
      const e = await rejection(range(length, start));
      expect([e.kind, e.message], `${start}+${length}`).toEqual(["fetch", `${FILE}: bytes ${start} to ${start + length} are not in the cache; a dataset file is read only from its cached, checked copy`]);
    }
    expect(ff.calls).toHaveLength(1);
  });

  it("a_range_over_a_part_shorter_than_its_extent_is_refused_never_filled_from_the_next_part", async () => {
    const cache = await keepParts();
    await cache.put(partUrl(FILE_URL, PART, 1), new Response(BIG.slice(PART, 2 * PART - 100)));
    const e = await rejection(range(130, 2 * PART - 200));
    expect(e.kind).toBe("fetch");
    // An extent the short part still holds whole is the file's bytes.
    expect(same(await range(50, PART + 10), BIG.subarray(PART + 10, PART + 60))).toBe(true);
    expect(ff.calls).toHaveLength(1);
  });

  it("isDatasetCached_is_true_only_for_a_whole_copy", async () => {
    expect(await isDatasetCached(REPO, COMMIT, FILE, net)).toBe(false);
    ff.routes.set(FILE_URL, { chunks: [BYTES] });
    await stream();
    expect(await isDatasetCached(REPO, COMMIT, FILE, net)).toBe(true);
    expect(await isDatasetCached(REPO, COMMIT, "default/train/0001.parquet", net)).toBe(false);
    expect(await isDatasetCached(REPO, "b".repeat(40), FILE, net)).toBe(false);
    (await caches.open(CACHE_NAME)).entries.clear();
    await keepParts();
    expect(await isDatasetCached(REPO, COMMIT, FILE, net)).toBe(true);
    expect(ff.calls).toHaveLength(2);
  });
});
