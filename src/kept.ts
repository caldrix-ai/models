// Hub files kept in the origin's private file system (OPFS) for a worker that reads them in place,
// synchronously: `caldrix.js/kept/<owner>/<name>/<revision>/<file>`. Beside a file `<base>`, under
// names no file maps to (they start with '.'): `.<base>.partial`, the file being written;
// `.<base>.kept`, its record (size and sha256), written last; `.<base>.ranges/<start>-<length>`, the
// ranges kept of a file not held whole. A file with no record, and a range under its partial name, are
// not kept. A name is held by its sync access handle, which is exclusive. What is read back is hostile:
// held to its record's or its name's length here, its contents to the caller's own checks.

import { ModelsError } from "./errors";
import { BodyPastSize, checkRange, offlineUncached, readBody, resolvePathUrl, streamAt, type FetchOptions, type Hasher } from "./hub";
import { SEGMENT, STORE, errName, type DirH, type FileH, type SyncHandle } from "./store";

/** What a whole file is held to before it is kept. */
export interface KeptPin {
  bytes: number;
  /** 64 lowercase hex digits. */
  sha256: string;
}

export interface KeepRangeOptions {
  hubBaseUrl: string;
  /** Refuse what is not already kept rather than ask the Hub. */
  offline?: boolean;
  signal?: AbortSignal;
  /** Bytes written of the bytes asked for; one report, all done, when they were already kept. */
  onProgress?: (done: number, total: number) => void;
}

export interface KeepFileOptions extends KeepRangeOptions {
  /** A fresh incremental SHA-256 (`StreamOptions.hasher`). */
  hasher: () => Hasher;
}

/** A kept file open for reading; `close` lets another reader open it. */
export interface KeptReader {
  /** A whole file's size; of a file kept as ranges, where its last range ends (not the file's size). */
  readonly bytes: number;
  /** `length` bytes from `offset`: within the file, or within one kept range. */
  read(offset: number, length: number): Uint8Array<ArrayBuffer>;
  close(): void;
}

/** What is kept of one repo at one revision. */
export interface KeptEntry {
  repo: string;
  revision: string;
  /** Empty when only a write that never finished is there. */
  files: { file: string; bytes: number; ranged: boolean }[];
}

interface RandomHandle extends SyncHandle {
  read(buf: Uint8Array, opts?: { at?: number }): number;
  truncate(size: number): void;
}

const RECORD_CAP = 1024;
const SHA256 = /^[0-9a-f]{64}$/;
const RANGE = /^(0|[1-9][0-9]*)-([1-9][0-9]*)$/;

const partialName = (base: string): string => `.${base}.partial`;
const recordName = (base: string): string => `.${base}.kept`;
// Not `.partial`: that is the partial of a file named `<base>.kept`.
const recordPartialName = (base: string): string => `.${base}.kept-partial`;
const rangesName = (base: string): string => `.${base}.ranges`;

/** The directory names of a repo, revision and file; each is refused unless it is a name as it stands. */
function place(repo: string, revision: string, file?: string): { dirs: string[]; base: string } {
  const bad = (what: string, s: string): ModelsError =>
    new ModelsError("validate", `the ${what} ${JSON.stringify(s)} is not one that is kept: each part is 1 to 128 letters, digits, '.', '_' or '-', not starting with '.'`);
  const owner = repo.split("/");
  if (owner.length !== 2 || !owner.every((p) => SEGMENT.test(p))) throw bad("repo (owner/name)", repo);
  if (!SEGMENT.test(revision)) throw bad("revision", revision);
  if (file === undefined) return { dirs: [...owner, revision], base: "" };
  const parts = file.split("/");
  if (!parts.every((p) => SEGMENT.test(p))) throw bad("file", file);
  const base = parts.pop()!;
  return { dirs: [...owner, revision, ...parts], base };
}

async function keptRoot(): Promise<DirH> {
  const storage = (globalThis as { navigator?: { storage?: { getDirectory?: () => Promise<unknown> } } }).navigator?.storage;
  if (typeof storage?.getDirectory !== "function") {
    throw new ModelsError("backend", "this browser cannot keep model files: it has no private file system (navigator.storage.getDirectory)");
  }
  let dir: DirH;
  try {
    dir = (await storage.getDirectory()) as DirH;
  } catch (e) {
    throw new ModelsError("backend", `this browser refused its private file system: ${String(e)}`);
  }
  for (const part of STORE.kept.split("/")) dir = await dir.getDirectoryHandle(part, { create: true });
  return dir;
}

/** `null` where `p` finds nothing. */
async function found<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch (e) {
    if (errName(e) === "NotFoundError") return null;
    throw e;
  }
}

async function descend(dir: DirH, names: string[], create: boolean): Promise<DirH | null> {
  for (const name of names) {
    const next = await found(dir.getDirectoryHandle(name, { create }));
    if (!next) return null;
    dir = next;
  }
  return dir;
}

async function remove(dir: DirH, name: string, recursive = false): Promise<void> {
  await found(dir.removeEntry(name, { recursive }));
}

/**
 * How long a held name is tried again before it is refused. A worker that was ended frees its handles some
 * milliseconds after its Web Locks (Chromium), and nothing tells a page when: a caller that waited for the lock may
 * still find them held.
 */
const HELD_MS = 1_000;
const HELD_RETRY_MS = 10;

/** The sync access handle of `fh`, `what` in messages: refused where the browser has none or it stays held. */
async function handleOf(fh: FileH, what: string): Promise<RandomHandle> {
  if (typeof fh.createSyncAccessHandle !== "function") {
    throw new ModelsError("backend", "this browser cannot keep model files here: it has no synchronous file access (createSyncAccessHandle, in a dedicated worker)");
  }
  for (const until = performance.now() + HELD_MS; ; ) {
    try {
      return (await fh.createSyncAccessHandle()) as RandomHandle;
    } catch (e) {
      if (errName(e) !== "NoModificationAllowedError") throw e;
      if (performance.now() >= until) throw new ModelsError("backend", `${what} is open elsewhere (another reader or writer)`);
    }
    await new Promise((resolve) => setTimeout(resolve, HELD_RETRY_MS));
  }
}

async function sizeOf(fh: FileH): Promise<number> {
  return (await fh.getFile()).size;
}

/** What the file system threw, as a `ModelsError`; a caller's own error is left as it is. */
function refusal(e: unknown, what: string, bytes: number): unknown {
  if (e instanceof ModelsError) return e;
  const name = errName(e);
  if (name === "QuotaExceededError") return new ModelsError("fetch", `keeping ${what} needs ${bytes} bytes, more than this site may store`);
  if (name === "TypeMismatchError") return new ModelsError("validate", `${what}: a file and a directory of one name are in the way`);
  if (name === "NoModificationAllowedError") return new ModelsError("backend", `${what} is open elsewhere (another reader or writer)`);
  if (e instanceof DOMException && name !== "AbortError") return new ModelsError("backend", `keeping ${what} failed: ${e.message}`);
  return e;
}

/**
 * Writes `name` in `dir`: `fill` writes a partial through its handle, which is moved onto `name` only
 * when `fill` resolved. A failure removes the partial.
 */
async function put(dir: DirH, partial: string, name: string, what: string, fill: (write: (b: Uint8Array) => void) => Promise<void> | void): Promise<void> {
  const fh = await dir.getFileHandle(partial, { create: true });
  if (typeof fh.move !== "function") {
    await remove(dir, partial);
    throw new ModelsError("backend", "this browser cannot keep model files: it cannot move a file in its private file system (FileSystemFileHandle.move)");
  }
  // Held elsewhere: that writer's partial, left where it is.
  const handle = await handleOf(fh, what);
  try {
    try {
      handle.truncate(0);
      let at = 0;
      await fill((b) => {
        if (handle.write(b, { at }) !== b.byteLength) throw new DOMException("a short write", "QuotaExceededError");
        at += b.byteLength;
      });
      handle.flush();
    } finally {
      handle.close();
    }
    await fh.move(name);
  } catch (e) {
    await remove(dir, partial).catch(() => undefined);
    throw e;
  }
}

/** The record of `base`, or `null` when there is none or it is not one. */
async function readRecord(dir: DirH, base: string): Promise<KeptPin | null> {
  const fh = await found(dir.getFileHandle(recordName(base)));
  if (!fh) return null;
  const raw = await fh.getFile();
  if (raw.size > RECORD_CAP) return null;
  try {
    const r = JSON.parse(await raw.text()) as Partial<KeptPin> | null;
    if (!Number.isSafeInteger(r?.bytes) || r!.bytes! < 0 || typeof r!.sha256 !== "string" || !SHA256.test(r!.sha256)) return null;
    return { bytes: r!.bytes!, sha256: r!.sha256 };
  } catch {
    return null;
  }
}

/**
 * Keeps the Hub's `file`, streamed under a hidden name and moved onto its own only when its size and
 * sha256 are the pin's. A file kept under the same pin, at that size, is not fetched again.
 */
export async function keepFile(repo: string, revision: string, file: string, pin: KeptPin, o: KeepFileOptions): Promise<void> {
  const { dirs, base } = place(repo, revision, file);
  const url = resolvePathUrl(repo, revision, file, o.hubBaseUrl);
  const what = `${file} of ${repo}`;
  if (!Number.isSafeInteger(pin.bytes) || pin.bytes < 0 || !SHA256.test(pin.sha256)) {
    throw new ModelsError("request", `${what}: a pin is a whole number of bytes and 64 lowercase hex digits`);
  }
  try {
    const dir = (await descend(await keptRoot(), dirs, true))!;
    const record = await readRecord(dir, base);
    const old = await found(dir.getFileHandle(base));
    if (old && record?.bytes === pin.bytes && record.sha256 === pin.sha256 && (await sizeOf(old)) === pin.bytes) {
      o.onProgress?.(pin.bytes, pin.bytes);
      return;
    }
    // The file first: one held open refuses here, its record still beside it.
    await remove(dir, base);
    await remove(dir, recordName(base));
    await put(dir, partialName(base), base, what, async (write) => {
      let loaded = 0;
      const wrongSize = (): ModelsError => new ModelsError("digest", `${what}: the body is not the pinned ${pin.bytes} bytes`);
      try {
        await streamAt(url, what, {
          hubBaseUrl: o.hubBaseUrl,
          offline: o.offline ?? false,
          signal: o.signal,
          sha256: pin.sha256,
          bytes: pin.bytes,
          hasher: o.hasher,
          cache: false,
          onChunk: (b) => {
            write(b);
            loaded += b.byteLength;
          },
          onProgress: (p) => o.onProgress?.(p.loaded, pin.bytes),
          onEnd: () => {
            if (loaded !== pin.bytes) throw wrongSize();
          },
        });
      } catch (e) {
        throw e instanceof BodyPastSize ? wrongSize() : e;
      }
    });
    const bytes = new TextEncoder().encode(JSON.stringify({ bytes: pin.bytes, sha256: pin.sha256 }));
    await put(dir, recordPartialName(base), recordName(base), what, (write) => write(bytes));
  } catch (e) {
    throw refusal(e, what, pin.bytes);
  }
}

/**
 * Keeps `length` bytes from `offset` of the Hub's `file`, from a `206` of exactly that length, as an
 * entry of its own. No digest is checked here: the reader's caller holds what it reads.
 */
export async function keepRange(repo: string, revision: string, file: string, offset: number, length: number, o: KeepRangeOptions): Promise<void> {
  const { dirs, base } = place(repo, revision, file);
  const url = resolvePathUrl(repo, revision, file, o.hubBaseUrl);
  const what = `${file} of ${repo}`;
  checkRange(what, length, offset);
  const failed = (why: string): ModelsError => new ModelsError("fetch", `fetching ${length} bytes from byte ${offset} of ${what} ${why}`);
  const name = `${offset}-${length}`;
  try {
    const ranges = (await descend(await keptRoot(), [...dirs, rangesName(base)], true))!;
    const old = await found(ranges.getFileHandle(name));
    if (old && (await sizeOf(old)) === length) {
      o.onProgress?.(length, length);
      return;
    }
    await remove(ranges, name);
    await put(ranges, partialName(name), name, what, async (write) => {
      if (o.offline) throw offlineUncached(what);
      let res: Response;
      try {
        res = await fetch(url, { headers: { Range: `bytes=${offset}-${offset + length - 1}` }, signal: o.signal, cache: "no-store" });
      } catch (e) {
        throw failed(o.signal?.aborted ? "was aborted" : `failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (res.status !== 206 || !res.body) {
        res.body?.cancel().catch(() => undefined);
        throw failed(`failed: the server answered HTTP ${res.status}, not 206`);
      }
      const reading: FetchOptions = {
        hubBaseUrl: o.hubBaseUrl,
        offline: false,
        signal: o.signal,
        bytes: length,
        onProgress: (p) => o.onProgress?.(p.loaded, length),
      };
      const loaded = await readBody({ body: res.body, etag: null, total: null, identity: true }, what, reading, write);
      if (loaded !== length) throw failed(`failed: the HTTP 206 answer carried ${loaded} bytes, not the ${length} asked for`);
    });
  } catch (e) {
    throw refusal(e, what, length);
  }
}

interface Extent {
  start: number;
  length: number;
  handle: RandomHandle;
}

/**
 * Opens what is kept of `file` for synchronous reads, in a dedicated worker: the whole file when it is
 * kept, else its ranges, or `range` alone, one kept under exactly that offset and length. Every entry
 * opened is held to its kept length now.
 */
export async function openKept(repo: string, revision: string, file: string, range?: { offset: number; length: number }): Promise<KeptReader> {
  const { dirs, base } = place(repo, revision, file);
  const what = `${file} of ${repo}`;
  const notKept = (): ModelsError => new ModelsError("request", `${what} is not kept`, "not-found");
  const extents: Extent[] = [];
  const closeAll = (): void => {
    for (const e of extents.splice(0)) e.handle.close();
  };
  /** Opens `name` as the extent from `start`, held to `length` bytes. */
  const open = async (dir: DirH, name: string, start: number, length: number): Promise<void> => {
    const changed = (got: string): ModelsError => new ModelsError("validate", `${what}: ${got} but was kept as ${length}; keep it again`);
    const fh = await found(dir.getFileHandle(name));
    if (!fh) throw changed("its file is gone");
    const handle = await handleOf(fh, what);
    extents.push({ start, length, handle });
    const size = handle.getSize();
    if (size !== length) throw changed(`it has ${size} bytes`);
  };
  try {
    const dir = await descend(await keptRoot(), dirs, false);
    if (!dir) throw notKept();
    if (await found(dir.getFileHandle(recordName(base)))) {
      const record = await readRecord(dir, base);
      if (!record) throw new ModelsError("validate", `${what}: its record is not readable; keep it again`);
      await open(dir, base, 0, record.bytes);
    } else {
      const ranges = await found(dir.getDirectoryHandle(rangesName(base)));
      for await (const [name] of ranges?.entries() ?? []) {
        const m = RANGE.exec(name);
        if (m && (range === undefined || name === `${range.offset}-${range.length}`)) await open(ranges!, name, Number(m[1]), Number(m[2]));
      }
      if (extents.length === 0) throw notKept();
    }
  } catch (e) {
    closeAll();
    throw refusal(e, what, 0);
  }
  const bytes = extents.reduce((n, e) => Math.max(n, e.start + e.length), 0);
  let closed = false;
  return {
    bytes,
    read(offset, length) {
      if (closed) throw new ModelsError("request", `${what}: the reader is closed`);
      const whole = Number.isSafeInteger(offset) && Number.isSafeInteger(length) && offset >= 0 && length >= 0;
      const e = whole ? extents.find((x) => x.start <= offset && offset + length <= x.start + x.length) : undefined;
      if (!e) throw new ModelsError("validate", `${what}: a read of ${length} bytes at ${offset} is past what is kept of it`);
      const out = new Uint8Array(length);
      for (let got = 0; got < length; ) {
        const n = e.handle.read(out.subarray(got), { at: offset - e.start + got });
        if (n <= 0) throw new ModelsError("validate", `${what}: the kept copy ended at byte ${offset + got}`);
        got += n;
      }
      return out;
    },
    close() {
      closed = true;
      closeAll();
    },
  };
}

async function subdirectories(dir: DirH): Promise<[string, DirH][]> {
  const out: [string, DirH][] = [];
  for await (const [name, e] of dir.entries()) if (e.kind === "directory") out.push([name, e]);
  return out;
}

/** The kept files under `dir` into `files`, `prefix` their path; true when anything at all is there. */
async function walk(dir: DirH, prefix: string, files: KeptEntry["files"]): Promise<boolean> {
  let any = false;
  const ranged: KeptEntry["files"] = [];
  for await (const [name, e] of dir.entries()) {
    if (e.kind === "file") {
      any = true;
      const base = name.startsWith(".") && name.endsWith(".kept") ? name.slice(1, -".kept".length) : null;
      const fh = base === null ? null : await found(dir.getFileHandle(base));
      if (fh) files.push({ file: prefix + base, bytes: await sizeOf(fh), ranged: false });
    } else if (name.startsWith(".") && name.endsWith(".ranges")) {
      let bytes = 0;
      for await (const [range, r] of e.entries()) {
        any = true;
        if (r.kind === "file" && RANGE.test(range)) bytes += await sizeOf(r);
      }
      if (bytes > 0) ranged.push({ file: prefix + name.slice(1, -".ranges".length), bytes, ranged: true });
    } else if (await walk(e, `${prefix}${name}/`, files)) {
      any = true;
    }
  }
  files.push(...ranged.filter((r) => !files.some((f) => f.file === r.file)));
  return any;
}

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Every repo and revision with something kept, sorted. */
export async function listKept(): Promise<KeptEntry[]> {
  const out: KeptEntry[] = [];
  for (const [owner, o] of await subdirectories(await keptRoot())) {
    for (const [name, n] of await subdirectories(o)) {
      for (const [revision, r] of await subdirectories(n)) {
        const files: KeptEntry["files"] = [];
        if (!(await walk(r, "", files))) continue;
        files.sort((a, b) => byName(a.file, b.file));
        out.push({ repo: `${owner}/${name}`, revision, files });
      }
    }
  }
  return out.sort((a, b) => byName(a.repo, b.repo) || byName(a.revision, b.revision));
}

/** Deletes everything kept of `repo` at `revision`; refused while a file of it is open. */
export async function removeKept(repo: string, revision: string): Promise<void> {
  const [owner, name, rev] = place(repo, revision).dirs as [string, string, string];
  const what = `${repo} at ${revision}`;
  try {
    const root = await keptRoot();
    const o = await found(root.getDirectoryHandle(owner));
    const n = o && (await found(o.getDirectoryHandle(name)));
    if (!o || !n || !(await found(n.getDirectoryHandle(rev)))) throw new ModelsError("request", `nothing of ${what} is kept`, "not-found");
    await n.removeEntry(rev, { recursive: true });
    // The empty directories above it, left where another revision or repo is under them.
    await o.removeEntry(name).catch(() => undefined);
    await root.removeEntry(owner).catch(() => undefined);
  } catch (e) {
    throw refusal(e, what, 0);
  }
}
