# models.js

`@caldrix-ai/models` fetches model files (and a dataset's files) from Hugging Face in the browser, checks them, and
keeps them in the browser's own storage. It resolves a repo at a revision (a branch, a tag or a commit), fetches its listing and its files, checks
each file's sha256 against the one the Hub publishes, and keeps the bytes in Cache Storage so the next load is served
from the disk, offline too. A large file is kept in parts. A file can be read whole, by byte range, or as a stream.

It does not list, search or recommend models: you name the repo.

It is the model source behind [caldrix.js](https://www.npmjs.com/package/@caldrix-ai/caldrix), which bundles it, and
is published on its own for other browser packages.

## Use

```ts
import { fetchFile, fetchListing } from "@caldrix-ai/models";

const hub = { hubBaseUrl: "https://huggingface.co", offline: false };
const listing = await fetchListing("HuggingFaceTB/SmolLM2-135M-Instruct", "main", hub);
const config = await fetchFile("HuggingFaceTB/SmolLM2-135M-Instruct", "main", "config.json", hub);
```

The listing is returned as the Hub sent it (its bytes, capped): parse it as untrusted input. Every failure is a
`ModelsError` with a `kind` (`fetch`, `digest`, `validate`, `backend` or `request`); a file that is simply absent
(not on the Hub, or not cached while offline) also says so in `missing`.

A large file can be streamed instead of read whole: `streamFile` hands it over a piece at a time, checked against
the sha256 you give it, and keeps it in Cache Storage for the next visit. Pass `cache: false` when you keep what you
make of the bytes yourself (a model quantized from them, say): the file is then read from the network, checked the
same way, and not kept.

## Datasets

A dataset on the Hub is read from its Parquet conversion (the branch `refs/convert/parquet`), at one commit:

```ts
import { fetchDatasetBranch, fetchDatasetTree, streamDatasetFile, readDatasetRange } from "@caldrix-ai/models";

const branch = await fetchDatasetBranch("owner/name", hub); // bytes: JSON whose `sha` is the commit
const page = await fetchDatasetTree("owner/name", commit, "default/train", hub); // bytes, and `link`
await streamDatasetFile("owner/name", commit, "default/train/0000.parquet", { ...hub, hasher, onChunk, sha256, bytes });
const footer = await readDatasetRange("owner/name", commit, "default/train/0000.parquet", 8, hub, size - 8);
```

- `fetchDatasetBranch` and `fetchDatasetTree` return what the Hub sent, as bytes capped at 1 MiB: parse them as
  untrusted input. Neither is ever cached (by this package or by the browser), and both are refused when `offline` is set. A listing is one directory,
  a page at a time: when `link` (the answer's `Link` header) names a next page, pass that address back as `page`. It
  is followed only when it is the listing's own address with another query; any other origin or path is refused before
  a request is made.
- `streamDatasetFile` streams one file as `streamFile` does and keeps it in the same Cache Storage, under the file's
  own address on the Hub. It is fetched only under both the size (`bytes`) and the sha256 its listing gave: a body past
  that size or of another sha256 is refused and not kept, and a kept copy is checked against the sha256 on every call.
  `cache: false` is refused.
- `readDatasetRange` reads a span of a kept file from the cache alone and never from the network: a file that is not
  kept, or is no longer kept whole, is refused by name, and so is a span past its end. `isDatasetCached` says whether a file is kept whole.

A dataset is named `owner/name`; a revision other than a commit (40 lowercase hex digits) is refused, and so is a
path with an empty, `.` or `..` segment, a `%` escape, or more than eight segments. Only public datasets are read:
no token is sent. The package parses none of it: which files are a split's, and what is in them, is the caller's.

## Models made on the device

A model made in the browser (quantized there, say) is kept in the browser's private file system, under
`caldrix-ai/models/<name>/`: its file and `model.json`, a record of its size, its sha256, the repo and revision it was
made from, how it was made and by what. Any package on the same site reads it there by name.

```ts
import { MadeModels } from "@caldrix-ai/models";

const store = await MadeModels.open();
// In a worker: the bytes go through a synchronous file handle, in any order.
const w = await store.begin("smollm2-q8", "model.gguf");
w.handle.write(bytes, { at: 0 });
await w.commit({ bytes: bytes.length, sha256, from: { repo, revision }, recipe: "Q8_0", by: "my-app" });

const { models, adapters, refused, uncommitted } = await store.list();
const { record, file } = await store.get("smollm2-q8");
```

A LoRA adapter made on the device is kept the same way, as a record of its own kind: `beginAdapter(name)` takes the
name, `file(name)` gives a handle for each of its two files (`adapter_config.json`, `adapter_model.safetensors`), and
`commit` records each file's size and sha256 with the base it was trained on (the repo as the Hub's listing names it,
and the commit). `list()` names adapters in `adapters`, `getAdapter(name)` reads one, `get(name)` refuses one by name,
and `remove(name)` removes either. A record of a kind this reader does not know is refused by name, never misread.

A model is listed only once it is committed: a write that was aborted is gone, and one that a closed tab left half
done is not a model. `list` names it in `uncommitted`, since it still holds disk, and `remove` or the next `begin`
of its name clears it. A name already kept is never overwritten (`remove` it first), and a name another tab or worker
is writing (from `begin` until its `commit` or `abort` ends) is refused, by `begin` and `remove` alike. A model's file
cannot be named `model.json`, the record's name. Each record is read back as untrusted input: one that is too large,
malformed, or does not match its file is refused by name, and `list` reports it in `refused` with the reason. Names
are 1 to 128 letters, digits, `.`, `_` or `-`, not starting with `.`.

A page that only reads made models opens `MadeModels.reader()` (`get`, `getAdapter`, `read`, `list` and `kept` alone), which needs no file
moves or Web Locks and creates nothing. `kept(name)` says whether a model of that name is kept, without reading its
record. A kept file is read like a Hub file: `blobRange(file, name, length, start)` for a span,
`streamBlob(file, name, options)` for the whole of it a piece at a time, held to the record's size before the first
piece and to its sha256 after the last.

## Files kept for a worker

`keepFile`, `keepRange` and `openKept` keep Hub files in the origin's private file system and read them in place,
synchronously, from a dedicated worker.

- `keepFile(repo, revision, file, { bytes, sha256 }, { hubBaseUrl, hasher })` streams a file and keeps it only when its
  size and sha256 hold. A file already kept under the same size and sha256 is not fetched again. `hasher` makes an
  incremental SHA-256, as `streamFile`'s does.
- `keepRange(repo, revision, file, offset, length, { hubBaseUrl })` keeps one range. No digest checks a range: check
  what you read from it.
- `openKept(repo, revision, file)` gives `read(offset, length)` and `close()`. One reader of a file at a time: a file held
  elsewhere is tried again for up to a second, then refused (`backend`). A read
  of a ranged file lies within one kept range, and the reader's `bytes` is then the end of the last range, not the
  file's size. A fourth argument, `{ offset, length }`, opens the one range kept as exactly that.
- `listKept()` and `removeKept(repo, revision)` list and delete what is kept.

A repo is `owner/name`; each part of a name is letters, digits, `.`, `_` or `-`, not starting with `.`.

## Network

The Hugging Face Hub, and only for the repo or the dataset you name. `hubBaseUrl` names the Hub's origin (another one for a test server
or a mirror); `offline: true` serves from the cache alone. Nothing else is contacted, and nothing is reported anywhere.

## Browsers

It needs a secure context (Cache Storage and `crypto.subtle`). Models made on the device need the private file system
with `FileSystemFileHandle.move`, and Web Locks; `MadeModels.open()` refuses by name a browser without them, and
`MadeModels.reader()` one without the private file system. It is
tested in Chromium.

## License

Apache-2.0 (`LICENSE`, `NOTICE`).
