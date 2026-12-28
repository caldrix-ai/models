import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelsError } from "../../src/errors";
import { keepFile, keepRange, listKept, openKept, removeKept, type KeepFileOptions } from "../../src/kept";
import { FakeFetch } from "./fake-fetch";
import { FakeDir, FakeSyncHandle, fakeRoot } from "./fake-opfs";

const HUB = "https://hub.test";
const REPO = "owner/model";
const REV = "c".repeat(40);
const FILE = "text_encoder/model.safetensors";
const URL_ = `${HUB}/${REPO}/resolve/${REV}/text_encoder/model.safetensors`;
const BYTES = Uint8Array.from({ length: 20 }, (_, i) => i + 1);
const sha = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const PIN = { bytes: BYTES.length, sha256: sha(BYTES) };
const hasher = () => {
  const h = createHash("sha256");
  return { update: (b: Uint8Array) => void h.update(b), finish: () => h.digest("hex") };
};
const OPTS: KeepFileOptions = { hubBaseUrl: HUB, hasher };

let fake: FakeDir;
let net: FakeFetch;

beforeEach(() => {
  fake = fakeRoot().fake;
  net = new FakeFetch();
  vi.stubGlobal("fetch", net.fetch);
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => fake } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const serve = (chunks: Uint8Array[] = [BYTES.subarray(0, 7), BYTES.subarray(7)], more: object = {}): void => {
  net.routes.set(URL_, { chunks, ...more });
};
const serveRange = (bytes: Uint8Array, status = 206): void => void net.routes.set(URL_, { status, chunks: [bytes] });
const kept = (): string[] => [...fake.files().keys()];

async function refusal(p: Promise<unknown>): Promise<ModelsError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ModelsError);
    return e as ModelsError;
  }
  throw new Error("expected a refusal");
}

/** The directory the kept file's own directory is, in the fake tree. */
async function fileDir(): Promise<FakeDir> {
  let d = fake;
  for (const part of ["caldrix.js", "kept", "owner", "model", REV, "text_encoder"]) d = await d.getDirectoryHandle(part);
  return d;
}

describe("keepFile", () => {
  it("keeps a file that openKept then reads in place", async () => {
    serve();
    const seen: [number, number][] = [];
    await keepFile(REPO, REV, FILE, PIN, { ...OPTS, onProgress: (d, t) => seen.push([d, t]) });
    expect(seen.at(-1)).toEqual([20, 20]);
    const r = await openKept(REPO, REV, FILE);
    expect(r.bytes).toBe(20);
    expect(r.read(0, 20)).toEqual(BYTES);
    expect(r.read(5, 3)).toEqual(BYTES.subarray(5, 8));
    expect(() => r.read(18, 3)).toThrowError(/past/);
    r.close();
    expect(() => r.read(0, 1)).toThrowError(/closed/);
  });

  it("a_cut_download_leaves_nothing_kept", async () => {
    serve([BYTES.subarray(0, 7)], { failAfter: new Error("connection reset") });
    expect((await refusal(keepFile(REPO, REV, FILE, PIN, OPTS))).kind).toBe("fetch");
    expect(kept()).toEqual([]);
    expect((await refusal(openKept(REPO, REV, FILE))).missing).toBe("not-found");
    expect(await listKept()).toEqual([]);
  });

  it("takes a partial a closed tab left as nothing kept, and overwrites it", async () => {
    serve();
    await keepFile(REPO, REV, FILE, PIN, OPTS);
    await removeKept(REPO, REV);
    let d = fake;
    for (const part of ["caldrix.js", "kept", "owner", "model", REV, "text_encoder"]) d = await d.getDirectoryHandle(part, { create: true });
    (await d.getFileHandle(".model.safetensors.partial", { create: true })).data = new Uint8Array(99);
    expect((await refusal(openKept(REPO, REV, FILE))).missing).toBe("not-found");
    await keepFile(REPO, REV, FILE, PIN, OPTS);
    expect((await openKept(REPO, REV, FILE)).bytes).toBe(20);
  });

  it("a_quota_refusal_names_the_bytes_and_keeps_nothing", async () => {
    serve();
    vi.spyOn(FakeSyncHandle.prototype, "write").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    const e = await refusal(keepFile(REPO, REV, FILE, PIN, OPTS));
    expect(e.kind).toBe("fetch");
    expect(e.message).toContain("20 bytes");
    expect(kept()).toEqual([]);
  });

  it("a_wrong_digest_keeps_nothing", async () => {
    serve();
    const e = await refusal(keepFile(REPO, REV, FILE, { bytes: 20, sha256: "0".repeat(64) }, OPTS));
    expect(e.kind).toBe("digest");
    expect(kept()).toEqual([]);
  });

  it("a_refusal_names_the_repo_beside_the_file", async () => {
    // Two repos of one model may both hold a config.json.
    const named = `${FILE} of ${REPO}`;
    serve();
    expect((await refusal(keepFile(REPO, REV, FILE, { bytes: 20, sha256: "0".repeat(64) }, OPTS))).message).toContain(named);
    expect((await refusal(keepFile(REPO, REV, FILE, PIN, { ...OPTS, offline: true }))).message).toContain(named);
    expect((await refusal(keepRange(REPO, REV, FILE, 0, 4, { ...OPTS, offline: true }))).message).toContain(named);
    expect((await refusal(keepRange(REPO, REV, FILE, 0, 0, OPTS))).message).toContain(named);
    expect((await refusal(keepRange(REPO, REV, FILE, -1, 4, OPTS))).message).toContain(named);
    // A body past the range asked for.
    serveRange(BYTES);
    expect((await refusal(keepRange(REPO, REV, FILE, 0, 8, OPTS))).message).toContain(named);
  });

  it("refuses a short and a long body as a size mismatch", async () => {
    serve([BYTES.subarray(0, 7)]);
    expect((await refusal(keepFile(REPO, REV, FILE, PIN, OPTS))).kind).toBe("digest");
    serve([BYTES, BYTES]);
    expect((await refusal(keepFile(REPO, REV, FILE, PIN, OPTS))).kind).toBe("digest");
    serve();
    expect((await refusal(keepFile(REPO, REV, FILE, { bytes: 21, sha256: PIN.sha256 }, OPTS))).kind).toBe("digest");
    expect(kept()).toEqual([]);
  });

  it("a_kept_file_is_not_fetched_twice", async () => {
    serve();
    await keepFile(REPO, REV, FILE, PIN, OPTS);
    const open = await openKept(REPO, REV, FILE);
    await keepFile(REPO, REV, FILE, PIN, OPTS);
    await keepFile(REPO, REV, FILE, PIN, { ...OPTS, offline: true });
    expect(net.calls.length).toBe(1);
    open.close();
  });

  it("a_kept_file_of_another_length_is_refetched", async () => {
    serve();
    await keepFile(REPO, REV, FILE, PIN, OPTS);
    for (const data of [BYTES.slice(0, 19), new Uint8Array(21)]) {
      (await (await fileDir()).getFileHandle("model.safetensors")).data = data;
      const e = await refusal(openKept(REPO, REV, FILE));
      expect(e.kind).toBe("validate");
      expect(e.message).toContain(FILE);
      await keepFile(REPO, REV, FILE, PIN, OPTS);
      const r = await openKept(REPO, REV, FILE);
      expect(r.read(0, 20)).toEqual(BYTES);
      r.close();
    }
    expect(net.calls.length).toBe(3);
  });

  it("a_second_handle_is_refused_by_name", async () => {
    serve();
    await keepFile(REPO, REV, FILE, PIN, OPTS);
    const first = await openKept(REPO, REV, FILE);
    const e = await refusal(openKept(REPO, REV, FILE));
    expect(e.kind).toBe("backend");
    expect(e.message).toContain(FILE);
    first.close();
    (await openKept(REPO, REV, FILE)).close();
  });

  it("a_handle_its_ended_worker_still_holds_is_waited_for", async () => {
    serve();
    await keepFile(REPO, REV, FILE, PIN, OPTS);
    const last = await openKept(REPO, REV, FILE);
    const next = openKept(REPO, REV, FILE);
    setTimeout(() => last.close(), 30);
    const r = await next;
    expect(r.read(0, 20)).toEqual(BYTES);
    r.close();
  });

  it("refuses names it cannot map to directories", async () => {
    for (const [repo, rev, file] of [
      ["model", REV, "a"],
      ["a/b/c", REV, "a"],
      ["../x", REV, "a"],
      [REPO, "..", "a"],
      [REPO, REV, "../a"],
      [REPO, REV, "a//b"],
      [REPO, REV, "/a"],
      [REPO, REV, "a\\b"],
      [REPO, REV, ".hidden"],
      [REPO, REV, ""],
    ] as const) {
      expect((await refusal(keepFile(repo, rev, file, PIN, OPTS))).kind, `${repo} ${rev} ${file}`).toBe("validate");
    }
    expect(net.calls).toEqual([]);
  });

  it("is a backend refusal with no private file system or no sync handle", async () => {
    serve();
    vi.stubGlobal("navigator", {});
    expect((await refusal(keepFile(REPO, REV, FILE, PIN, OPTS))).kind).toBe("backend");
    expect((await refusal(openKept(REPO, REV, FILE))).kind).toBe("backend");
    vi.stubGlobal("navigator", { storage: { getDirectory: async () => fake } });
    const make = FakeDir.prototype.getFileHandle;
    vi.spyOn(FakeDir.prototype, "getFileHandle").mockImplementation(async function (this: FakeDir, name, opts) {
      const f = await make.call(this, name, opts);
      Object.defineProperty(f, "createSyncAccessHandle", { value: undefined, configurable: true });
      return f;
    });
    expect((await refusal(keepFile(REPO, REV, FILE, PIN, OPTS))).kind).toBe("backend");
    expect(net.calls).toEqual([]);
  });
});

describe("kept ranges", () => {
  it("serves reads within a kept range and fetches it once", async () => {
    serveRange(BYTES.subarray(4, 12));
    await keepRange(REPO, REV, FILE, 4, 8, { hubBaseUrl: HUB });
    await keepRange(REPO, REV, FILE, 4, 8, { hubBaseUrl: HUB });
    expect(net.calls.map((c) => c.range)).toEqual(["bytes=4-11"]);
    const r = await openKept(REPO, REV, FILE);
    expect(r.read(4, 8)).toEqual(BYTES.subarray(4, 12));
    expect(r.read(6, 2)).toEqual(BYTES.subarray(6, 8));
    r.close();
  });

  it("a_read_outside_every_kept_range_is_refused", async () => {
    serveRange(BYTES.subarray(0, 4));
    await keepRange(REPO, REV, FILE, 0, 4, { hubBaseUrl: HUB });
    serveRange(BYTES.subarray(4, 8));
    await keepRange(REPO, REV, FILE, 4, 4, { hubBaseUrl: HUB });
    const r = await openKept(REPO, REV, FILE);
    // Adjacent ranges are not merged.
    for (const [at, n] of [[2, 4], [8, 1], [100, 1]] as const) {
      let got: unknown;
      try {
        r.read(at, n);
      } catch (e) {
        got = e;
      }
      expect(got, `${at}+${n}`).toMatchObject({ kind: "validate" });
    }
    const second = await refusal(openKept(REPO, REV, FILE));
    expect(second.kind).toBe("backend");
    r.close();
  });

  it("a_range_answered_200_is_refused", async () => {
    for (const at of [0, 4]) {
      serveRange(BYTES, 200);
      expect((await refusal(keepRange(REPO, REV, FILE, at, 8, { hubBaseUrl: HUB }))).kind).toBe("fetch");
    }
    expect(kept()).toEqual([]);
  });

  it("refuses a short and a long 206 and keeps nothing", async () => {
    for (const bytes of [BYTES.subarray(0, 3), BYTES]) {
      serveRange(bytes);
      expect((await refusal(keepRange(REPO, REV, FILE, 0, 8, { hubBaseUrl: HUB }))).kind).toBe("fetch");
    }
    expect(kept()).toEqual([]);
  });

  it("refuses a kept range of another length, and keeps it again", async () => {
    serveRange(BYTES.subarray(0, 8));
    await keepRange(REPO, REV, FILE, 0, 8, { hubBaseUrl: HUB });
    const dir = await (await fileDir()).getDirectoryHandle(".model.safetensors.ranges");
    (await dir.getFileHandle("0-8")).data = new Uint8Array(3);
    expect((await refusal(openKept(REPO, REV, FILE))).kind).toBe("validate");
    await keepRange(REPO, REV, FILE, 0, 8, { hubBaseUrl: HUB });
    (await openKept(REPO, REV, FILE)).close();
    expect(net.calls.length).toBe(2);
  });

  it("opens one kept range alone, whatever became of the others", async () => {
    serveRange(BYTES.subarray(0, 8));
    await keepRange(REPO, REV, FILE, 0, 8, { hubBaseUrl: HUB });
    serveRange(BYTES.subarray(10, 14));
    await keepRange(REPO, REV, FILE, 10, 4, { hubBaseUrl: HUB });
    const dir = await (await fileDir()).getDirectoryHandle(".model.safetensors.ranges");
    (await dir.getFileHandle("10-4")).data = new Uint8Array(3);
    const r = await openKept(REPO, REV, FILE, { offset: 0, length: 8 });
    expect(r.read(0, 8)).toEqual(BYTES.subarray(0, 8));
    expect(() => r.read(10, 1)).toThrow("past what is kept");
    r.close();
    expect((await refusal(openKept(REPO, REV, FILE, { offset: 10, length: 4 }))).kind).toBe("validate");
    // Not one kept under that name, though bytes of it are.
    expect((await refusal(openKept(REPO, REV, FILE, { offset: 0, length: 4 }))).missing).toBe("not-found");
  });
});

describe("listKept and removeKept", () => {
  it("lists what is kept by repo and revision, and removes it", async () => {
    serve();
    await keepFile(REPO, REV, FILE, PIN, OPTS);
    net.routes.set(`${HUB}/${REPO}/resolve/${REV}/model.safetensors`, { status: 206, chunks: [BYTES.subarray(0, 8)] });
    await keepRange(REPO, REV, "model.safetensors", 0, 8, { hubBaseUrl: HUB });
    expect(await listKept()).toEqual([
      {
        repo: REPO,
        revision: REV,
        files: [
          { file: "model.safetensors", bytes: 8, ranged: true },
          { file: FILE, bytes: 20, ranged: false },
        ],
      },
    ]);
    await removeKept(REPO, REV);
    expect(await listKept()).toEqual([]);
    expect(kept()).toEqual([]);
    expect((await refusal(removeKept(REPO, REV))).missing).toBe("not-found");
  });
});
