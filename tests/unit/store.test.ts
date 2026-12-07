import { describe, expect, it } from "vitest";
import { ModelsError } from "../../src/errors";
import { MadeModels, STORE, type MadeRecord } from "../../src/store";
import { CACHE_NAME } from "../../src/hub";
import { FakeDir, FakeFile, fakeRoot } from "./fake-opfs";

const BYTES = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
const SHA = "a".repeat(64);
const RECORD = { bytes: BYTES.length, sha256: SHA, from: { repo: "Qwen/Qwen3-0.6B", revision: "c".repeat(40) }, recipe: "Q8_0", by: "tunix.js" };

async function refusal(p: Promise<unknown>): Promise<ModelsError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ModelsError);
    return e as ModelsError;
  }
  throw new Error("expected a refusal");
}

/** Writes BYTES in three parts out of order and commits them as `name`. */
async function made(store: MadeModels, name = "qwen3-q8", record = RECORD): Promise<MadeRecord> {
  const w = await store.begin(name, "model.gguf");
  w.handle.write(BYTES.subarray(6), { at: 6 });
  w.handle.write(BYTES.subarray(0, 3), { at: 0 });
  w.handle.write(BYTES.subarray(3, 6), { at: 3 });
  return w.commit(record);
}

/** The store's directory of made models in the fake tree. */
async function madeDir(fake: FakeDir): Promise<FakeDir> {
  let d = fake;
  for (const part of STORE.made.split("/")) d = await d.getDirectoryHandle(part, { create: true });
  return d;
}

describe("the store's names", () => {
  it("keeps the Hub cache's name and puts made models beside it", () => {
    expect(STORE.hubCache).toBe("caldrix.js");
    expect(CACHE_NAME).toBe(STORE.hubCache);
    expect(STORE.made).toBe("caldrix-ai/models");
  });
});

describe("MadeModels", () => {
  it("a_committed_model_is_listed_and_read_back", async () => {
    const { root } = fakeRoot();
    const store = await MadeModels.open(root);
    const rec = await made(store);
    expect(rec).toEqual({ name: "qwen3-q8", file: "model.gguf", ...RECORD });
    const { models, refused } = await store.list();
    expect(models).toEqual([rec]);
    expect(refused).toEqual([]);
    const got = await store.get("qwen3-q8");
    expect(got.record).toEqual(rec);
    expect(new Uint8Array(await got.file.arrayBuffer())).toEqual(BYTES);
  });

  it("an_uncommitted_model_is_not_listed", async () => {
    const { fake, root } = fakeRoot();
    const store = await MadeModels.open(root);
    const w = await store.begin("half", "model.gguf");
    w.handle.write(BYTES, { at: 0 });
    expect((await store.list()).models).toEqual([]);
    expect((await store.list()).refused).toEqual([]);
    await w.abort();
    expect([...(await madeDir(fake)).files().keys()]).toEqual([]);
    expect((await madeDir(fake)).children.size).toBe(0);
  });

  it("a_commit_whose_size_differs_is_refused", async () => {
    const { root } = fakeRoot();
    const store = await MadeModels.open(root);
    const e = await refusal(made(store, "short", { ...RECORD, bytes: BYTES.length + 1 }));
    expect(e.message).toContain(String(BYTES.length));
    expect(e.message).toContain(String(BYTES.length + 1));
    expect((await store.list()).models).toEqual([]);
  });

  it("a_hostile_record_is_refused_by_name", async () => {
    const { fake, root } = fakeRoot();
    const store = await MadeModels.open(root);
    await made(store, "good");
    const hostile: [string, (r: Record<string, unknown>) => Uint8Array][] = [
      ["huge", () => new Uint8Array(64 * 1024 + 1).fill(0x20)],
      ["bytes-a-string", (r) => json({ ...r, bytes: "9" })],
      ["file-escapes", (r) => json({ ...r, file: "../x" })],
      ["name-elsewhere", (r) => json({ ...r, name: "good" })],
      ["not-json", () => new TextEncoder().encode("{")],
    ];
    for (const [name, body] of hostile) {
      await made(store, name);
      const rec = (await madeDir(fake)).children.get(name) as FakeDir;
      const file = rec.children.get("model.json") as FakeFile;
      const r = JSON.parse(new TextDecoder().decode(file.data)) as Record<string, unknown>;
      file.data = body(r);
    }
    for (const [name] of hostile) {
      const e = await refusal(store.get(name));
      expect(e.message, name).toContain(name);
    }
    const { models, refused } = await store.list();
    expect(models.map((m) => m.name)).toEqual(["good"]);
    expect(refused.map((r) => r.name).sort()).toEqual(hostile.map(([n]) => n).sort());
    for (const r of refused) expect(r.why.length, r.name).toBeGreaterThan(0);
  });

  it("an_unsafe_name_is_refused", async () => {
    const { root } = fakeRoot();
    const store = await MadeModels.open(root);
    for (const bad of ["", ".", "..", "a/b", "a\\b", ".hidden", "x".repeat(129)]) {
      const e = await refusal(store.begin(bad, "model.gguf"));
      expect(e.kind, bad).toBe("validate");
    }
    const e = await refusal(store.begin("ok", "../model.gguf"));
    expect(e.kind).toBe("validate");
  });

  it("a_committed_name_is_not_overwritten", async () => {
    const { root } = fakeRoot();
    const store = await MadeModels.open(root);
    await made(store, "once");
    const e = await refusal(store.begin("once", "model.gguf"));
    expect(e.message).toContain("once");
    expect(new Uint8Array(await (await store.get("once")).file.arrayBuffer())).toEqual(BYTES);
  });

  it("a_name_being_written_is_not_begun_twice", async () => {
    const { root } = fakeRoot();
    const store = await MadeModels.open(root);
    const w = await store.begin("busy", "model.gguf");
    const e = await refusal(store.begin("busy", "model.gguf"));
    expect(e.message).toContain("busy");
    await w.abort();
  });

  it("a_file_left_without_its_record_is_cleared_by_the_next_begin", async () => {
    const { fake, root } = fakeRoot();
    const store = await MadeModels.open(root);
    const dir = await (await madeDir(fake)).getDirectoryHandle("left", { create: true });
    (await dir.getFileHandle("model.gguf", { create: true })).data = new Uint8Array([7]);
    expect((await store.list()).models).toEqual([]);
    await made(store, "left");
    expect(new Uint8Array(await (await store.get("left")).file.arrayBuffer())).toEqual(BYTES);
  });

  it("a_file_named_like_the_record_is_refused", async () => {
    const { root } = fakeRoot();
    const store = await MadeModels.open(root);
    const e = await refusal(store.begin("clash", "model.json"));
    expect(e.kind).toBe("validate");
    expect(e.message).toContain("model.json");
  });

  it("abort_after_commit_keeps_the_model", async () => {
    const { root } = fakeRoot();
    const store = await MadeModels.open(root);
    const w = await store.begin("kept", "model.gguf");
    w.handle.write(BYTES, { at: 0 });
    await w.commit(RECORD);
    await w.abort();
    expect((await store.list()).models.map((m) => m.name)).toEqual(["kept"]);
  });

  it("a_begin_or_remove_during_another_commit_is_refused_and_the_commit_stands", async () => {
    const { root } = fakeRoot();
    const a = await MadeModels.open(root);
    const b = await MadeModels.open(root);
    const w = await a.begin("race", "model.gguf");
    w.handle.write(BYTES, { at: 0 });
    const committing = w.commit(RECORD);
    const begun = await refusal(b.begin("race", "model.gguf"));
    expect(begun.message).toBe('the model "race" is being written elsewhere (another tab or worker)');
    const removed = await refusal(b.remove("race"));
    expect(removed.message).toBe('the model "race" is being written elsewhere (another tab or worker)');
    await committing;
    expect(new Uint8Array(await (await b.get("race")).file.arrayBuffer())).toEqual(BYTES);
    // Once committed, the name is free again: a remove goes through.
    await b.remove("race");
    expect((await b.list()).models).toEqual([]);
  });

  it("a_commit_cut_between_its_two_moves_is_uncommitted_never_a_model_and_the_next_begin_clears_it", async () => {
    const { fake, root } = fakeRoot();
    const store = await MadeModels.open(root);
    // What a page that died after the file's move and before the record's leaves: the file under its own name,
    // the record's partial half written, no record.
    const dir = await (await madeDir(fake)).getDirectoryHandle("cut", { create: true });
    (await dir.getFileHandle("cut.gguf", { create: true })).data = new Uint8Array([1, 2, 3]);
    (await dir.getFileHandle(".model.json.partial", { create: true })).data = new TextEncoder().encode('{"name":"cut","fi');
    expect(await store.list()).toEqual({ models: [], adapters: [], refused: [], uncommitted: ["cut"] });
    await expect(store.get("cut")).rejects.toMatchObject({ kind: "request", message: 'no model named "cut" is kept' });
    const w = await store.begin("cut", "cut.gguf");
    w.handle.write(new Uint8Array([9]), { at: 0 });
    const record = await w.commit({ bytes: 1, sha256: "a".repeat(64), from: { repo: "o/n", revision: "b".repeat(40) }, recipe: "Q8_0", by: "test" });
    expect(record.bytes).toBe(1);
    expect((await store.list()).models.map((m) => m.name)).toEqual(["cut"]);
  });

  it("kept_says_whether_a_name_has_a_record_whatever_the_record_holds_and_refuses_a_bad_name", async () => {
    const { fake, root } = fakeRoot();
    const store = await MadeModels.open(root);
    expect(await store.kept("none")).toBe(false);
    const w = await store.begin("one", "one.gguf");
    expect(await store.kept("one")).toBe(false);
    w.handle.write(new Uint8Array([9]), { at: 0 });
    await w.commit({ bytes: 1, sha256: "a".repeat(64), from: { repo: "o/n", revision: "b".repeat(40) }, recipe: "Q8_0", by: "test" });
    expect(await store.kept("one")).toBe(true);
    // A record the store refuses still holds the name: begin refuses it too.
    const bad = await (await madeDir(fake)).getDirectoryHandle("bad", { create: true });
    (await bad.getFileHandle("model.json", { create: true })).data = new TextEncoder().encode("not json");
    expect(await store.kept("bad")).toBe(true);
    await expect(store.kept("../x")).rejects.toMatchObject({ kind: "validate" });
  });

  it("uncommitted_leftovers_are_reported_and_a_write_in_progress_is_not", async () => {
    const { fake, root } = fakeRoot();
    const store = await MadeModels.open(root);
    const dir = await (await madeDir(fake)).getDirectoryHandle("left", { create: true });
    (await dir.getFileHandle("model.gguf", { create: true })).data = new Uint8Array([7]);
    const w = await store.begin("writing", "model.gguf");
    const seen = await store.list();
    expect(seen.uncommitted).toEqual(["left"]);
    expect(seen.models).toEqual([]);
    await w.abort();
    await store.remove("left");
    expect((await store.list()).uncommitted).toEqual([]);
  });

  it("remove_deletes_the_model", async () => {
    const { fake, root } = fakeRoot();
    const store = await MadeModels.open(root);
    await made(store, "gone");
    await store.remove("gone");
    expect((await store.list()).models).toEqual([]);
    expect((await madeDir(fake)).children.has("gone")).toBe(false);
    expect((await refusal(store.remove("gone"))).message).toContain("gone");
  });
});

function json(v: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(v));
}

describe("MadeModels.reader", () => {
  it("a_reader_lists_and_gets_what_a_writer_committed", async () => {
    const { root } = fakeRoot();
    await made(await MadeModels.open(root));
    const r = await MadeModels.reader(root);
    expect((await r.list()).models.map((m) => m.name)).toEqual(["qwen3-q8"]);
    const got = await r.get("qwen3-q8");
    expect(got.record).toMatchObject({ name: "qwen3-q8", file: "model.gguf", bytes: BYTES.length });
    expect(new Uint8Array(await got.file.arrayBuffer())).toEqual(BYTES);
  });

  it("a_reader_of_a_site_that_kept_nothing_creates_nothing_and_knows_no_model", async () => {
    const { fake, root } = fakeRoot();
    const r = await MadeModels.reader(root);
    expect(await r.list()).toEqual({ models: [], adapters: [], refused: [], uncommitted: [] });
    const e = await refusal(r.get("qwen3-q8"));
    expect([e.kind, e.message]).toEqual(["request", 'no model named "qwen3-q8" is kept']);
    expect([...fake.children.keys()]).toEqual([]);
  });

  it("a_reader_refuses_by_name_a_store_path_part_that_is_a_file", async () => {
    const { fake, root } = fakeRoot();
    await fake.getFileHandle("caldrix-ai", { create: true });
    await expect(MadeModels.reader(root)).rejects.toMatchObject({
      name: "ModelsError",
      kind: "validate",
      message: '"caldrix-ai" in the private file system is a file, not the store\'s directory',
    });
  });

  it("a_reader_opens_without_move_or_locks", async () => {
    const { root } = fakeRoot();
    await made(await MadeModels.open(root));
    const nav = { storage: { getDirectory: async () => root } };
    const g = globalThis as { navigator?: unknown; FileSystemFileHandle?: unknown };
    const saved = [g.navigator, g.FileSystemFileHandle];
    Object.defineProperty(globalThis, "navigator", { value: nav, configurable: true, writable: true });
    g.FileSystemFileHandle = undefined;
    try {
      const r = await MadeModels.reader();
      expect((await r.get("qwen3-q8")).record.bytes).toBe(BYTES.length);
      await expect(MadeModels.open()).rejects.toThrow("FileSystemFileHandle.move");
    } finally {
      Object.defineProperty(globalThis, "navigator", { value: saved[0], configurable: true, writable: true });
      g.FileSystemFileHandle = saved[1];
    }
  });

  it("a_reader_refuses_a_browser_without_a_private_file_system", async () => {
    const g = globalThis as { navigator?: unknown };
    const saved = g.navigator;
    Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true, writable: true });
    try {
      const e = await refusal(MadeModels.reader());
      expect(e.kind).toBe("backend");
      expect(e.message).toContain("navigator.storage.getDirectory");
    } finally {
      Object.defineProperty(globalThis, "navigator", { value: saved, configurable: true, writable: true });
    }
  });
});

describe("made adapters", () => {
  const CONFIG = new Uint8Array([1, 2, 3]);
  const MODEL = new Uint8Array([4, 5, 6, 7, 8]);
  const hex = async (b: Uint8Array): Promise<string> =>
    Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", b as Uint8Array<ArrayBuffer>)), (x) => x.toString(16).padStart(2, "0")).join("");
  const BASE = { repo: "acme/tiny-gqa", revision: "0123456789abcdef0123456789abcdef01234567" };

  async function adapter(store: MadeModels, name = "a1") {
    const w = await store.beginAdapter(name);
    (await w.file("adapter_config.json")).write(CONFIG, { at: 0 });
    (await w.file("adapter_model.safetensors")).write(MODEL, { at: 0 });
    return w.commit({
      files: [
        { file: "adapter_config.json", bytes: CONFIG.length, sha256: await hex(CONFIG) },
        { file: "adapter_model.safetensors", bytes: MODEL.length, sha256: await hex(MODEL) },
      ],
      base: BASE,
      recipe: "--steps 3",
      by: "tunix.js 0.3.0",
    });
  }

  it("an_adapter_is_written_listed_read_back_and_removed", async () => {
    const { root } = fakeRoot();
    const store = await MadeModels.open(root);
    const rec = await adapter(store);
    expect(rec.kind).toBe("adapter");
    expect(rec.name).toBe("a1");
    const l = await store.list();
    expect(l.adapters).toEqual([rec]);
    expect(l.models).toEqual([]);
    expect(l.refused).toEqual([]);
    const got = await store.getAdapter("a1");
    expect(got.record).toEqual(rec);
    expect(got.files.get("adapter_model.safetensors")!.size).toBe(5);
    expect(new Uint8Array(await got.files.get("adapter_config.json")!.arrayBuffer())).toEqual(CONFIG);
    expect((await store.read("a1")).kind).toBe("adapter");
    expect(await store.kept("a1")).toBe(true);
    await store.remove("a1");
    expect((await refusal(store.getAdapter("a1"))).missing).toBe("not-found");
  });

  it("a_model_record_still_reads_as_a_model", async () => {
    const { root } = fakeRoot();
    const store = await MadeModels.open(root);
    await made(store);
    expect((await store.read("qwen3-q8")).kind).toBe("model");
    expect((await store.list()).adapters).toEqual([]);
  });

  it("get_refuses_an_adapter_by_name", async () => {
    const { root } = fakeRoot();
    const store = await MadeModels.open(root);
    await adapter(store);
    expect((await refusal(store.get("a1"))).message).toContain("is an adapter");
    expect((await refusal(store.getAdapter("missing"))).missing).toBe("not-found");
  });

  it("a_hostile_adapter_record_is_refused_by_name", async () => {
    const { fake, root } = fakeRoot();
    const store = await MadeModels.open(root);
    const hostile: [string, (r: Record<string, unknown>) => Record<string, unknown>, string][] = [
      ["no-files", (r) => ({ ...r, files: undefined }), "has no files"],
      ["other-file", (r) => ({ ...r, files: [(r.files as object[])[0], { file: "x.bin", bytes: 5, sha256: "b".repeat(64) }] }), "names the file"],
      ["other-size", (r) => ({ ...r, files: [(r.files as object[])[0], { ...(r.files as object[])[1], bytes: 6 }] }), "has 5 bytes but its record says 6"],
      ["bad-sha", (r) => ({ ...r, files: [(r.files as object[])[0], { ...(r.files as object[])[1], sha256: "XYZ" }] }), "SHA-256"],
      ["bad-commit", (r) => ({ ...r, base: { repo: "acme/x", revision: "main" } }), "commit"],
      ["lora", (r) => ({ ...r, kind: "lora" }), 'is of a kind this reader does not know: "lora"'],
    ];
    for (const [name, change] of hostile) {
      await adapter(store, name);
      const file = ((await madeDir(fake)).children.get(name) as FakeDir).children.get("model.json") as FakeFile;
      file.data = new TextEncoder().encode(JSON.stringify(change(JSON.parse(new TextDecoder().decode(file.data)) as Record<string, unknown>)));
    }
    const { adapters, refused } = await store.list();
    expect(adapters).toEqual([]);
    for (const [name, , words] of hostile) {
      const r = refused.find((x) => x.name === name);
      expect(r, name).toBeDefined();
      expect(r!.why, name).toContain(words);
    }
  });

  it("a_commit_whose_file_size_differs_from_its_record_aborts", async () => {
    const { fake, root } = fakeRoot();
    const store = await MadeModels.open(root);
    const w = await store.beginAdapter("short");
    (await w.file("adapter_config.json")).write(CONFIG, { at: 0 });
    (await w.file("adapter_model.safetensors")).write(MODEL, { at: 0 });
    await refusal(
      w.commit({
        files: [
          { file: "adapter_config.json", bytes: CONFIG.length, sha256: await hex(CONFIG) },
          { file: "adapter_model.safetensors", bytes: 9, sha256: await hex(MODEL) },
        ],
        base: BASE,
        recipe: "--steps 3",
        by: "tunix.js 0.3.0",
      }),
    );
    expect((await madeDir(fake)).children.has("short")).toBe(false);
  });

  it("begin_adapter_of_a_kept_or_busy_name_is_refused", async () => {
    const { root } = fakeRoot();
    const store = await MadeModels.open(root);
    await adapter(store);
    expect((await refusal(store.beginAdapter("a1"))).message).toContain("already kept");
    await made(store, "m1");
    expect((await refusal(store.beginAdapter("m1"))).message).toContain("already kept");
    const w = await store.beginAdapter("busy");
    expect((await refusal(store.beginAdapter("busy"))).message).toContain("being written elsewhere");
    await w.abort();
  });
});
