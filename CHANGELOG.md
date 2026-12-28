# Changelog

Format after [Keep a Changelog](https://keepachangelog.com/); versions are independent semver, tagged
`models-js-v<version>`.

## 0.7.0 — unreleased

### Added

- Hub files kept in the origin's private file system, for a dedicated worker that reads them in place. They are kept
  under `caldrix.js/kept/<owner>/<name>/<revision>/<file>`; the Cache Storage entries and the made models are unchanged.
  - `keepFile` streams a file, under a hidden name until its size and sha256 both hold; a file already kept under the
    same size and sha256 is not fetched again. A download that is cut, fails its check or runs out of storage keeps nothing.
  - `keepRange` keeps one range of a file, from a `206` of exactly its length (any other answer, a `200` included, is
    refused as `fetch`). No digest checks a range: the caller holds what it reads.
  - `openKept` gives a synchronous `read` over what is kept, held to its kept length when it is opened. With a fourth
    argument, `{ offset, length }`, it opens the one range kept as exactly that, whatever became of the file's others.
  - `listKept` and `removeKept` list and delete what is kept, by repo and revision.
  - A file is held by one reader or writer at a time. One that is held is tried again for up to a second, since a worker
    that was just ended frees its files a little later, and is then refused (`backend`, `... is open elsewhere`).
  - Every refusal of a file or range names its repo beside it.
  - A browser without the private file system, `createSyncAccessHandle` or `FileSystemFileHandle.move` is refused by name.
- Types: `KeptPin`, `KeepFileOptions`, `KeepRangeOptions`, `KeptReader` and `KeptEntry`.

## 0.6.0 — 2026-12-16

### Added

- `fetchRange` takes `keep`: a range read from the network (a `206` of exactly the asked length; any other answer, a
  `200` included, is refused) is written to the cache as an entry of its own, keyed by the file's address with the
  range in its query (`?caldrix-range=<start>-<length>`, so no existing cache key changes), and a later `fetchRange`
  of the same file and range with `keep` reads it with no request. A kept entry whose length is not the range's is
  dropped and the range read again. A range larger than the cache's part size is read and not written, and a write
  the cache refuses is not an error: the range is read and unkept, and the cache learns a smaller part size from the
  refusal as from a refused part.
- `fetchRange` takes `onRange(from)`, called once a range is read, with `"cache"` or `"network"`.
- `keptRangeBytes(opts?)`: the most bytes one kept range may have, the cache's part size as this browser has learned
  it, for a caller that reads a long extent in pieces to keep.

## 0.5.0 — 2026-12-11

### Added

- Datasets on the Hub, read from their Parquet conversion at one commit: `fetchDatasetBranch` (the Hub's answer naming
  the commit the conversion is at) and `fetchDatasetTree` (one directory's listing, a page at a time, with the answer's
  `Link` header; a next page is followed only at the listing's own address), both returned as bytes capped at 1 MiB
  (`DATASET_BRANCH_CAP`, `DATASET_PAGE_CAP`) and never cached; `streamDatasetFile`, which streams one file under the
  size and sha256 its listing gave and keeps it in Cache Storage under the file's own address on the Hub;
  `readDatasetRange`, which reads a span of a kept file from the cache alone, never from the network;
  `isDatasetCached`; and the addresses themselves, `datasetBranchUrl`, `datasetTreeUrl` and `datasetFileUrl`. No
  existing cache key changes.
- A listing page's `url` is in one form for the first page and a later one (the address as the platform's `URL` writes
  it: lower-case scheme and host, no default port), so a caller can hold a next page's address to the first's.

## 0.4.0 — 2026-12-07

### Added

- Each progress report (`onProgress`) names where its bytes came from, `source`: `"network"`, `"cache"` or `"store"`
  (`Progress`).

### Changed

- A file read from Cache Storage reports its progress too, as `"cache"`, where it reported none: `fetchFile` once, when
  the copy was read and accepted (every byte of it), and `streamFile` as the copy is delivered (`total` is the size of
  a copy kept as parts, `null` for one kept whole). A copy that fails its check reports nothing; the file is fetched
  again and reports `"network"` from 0.

## 0.3.0 — 2026-12-07

### Added

- Made adapters in `MadeModels`: `beginAdapter(name)` writes a LoRA adapter's files under one commit, with a record of
  `kind: "adapter"` (each file's size and sha256, the base's repo and commit); `list()` names them in `adapters`,
  `getAdapter(name)` and `read(name)` read one, `remove(name)` removes it. `get(name)` refuses an adapter by name, and a
  record of a kind the reader does not know is refused by name.
- `BASE_TEXT_FILES`, the small files a text load of a base reads, with their caps; `keepListing` and `isCached`; and
  `fetchListing`'s `pinned` option, which reads a listing at a commit from the cache first.

## 0.2.1 — 2026-11-24

### Added

- `MadeModels`' `kept(name)` (on `open()` and `reader()`): whether a model of that name is kept, without reading
  its record; a name the store does not keep is refused (`validate`).

### Fixed

- `MadeModels.reader()` refuses by name (`validate`) a part of the store's path that is a file, where it rejected
  with the browser's own error.

## 0.2.0 — 2026-11-24

### Added

- `streamFile`'s `cache: false`: a file streamed from the network and checked, but not kept in Cache Storage (a
  copy already there is not read) nor in the browser's HTTP cache (its request is `no-store`).
- `MadeModels.reader()`: the store to read only (`get`, `list`), with no file moves or Web Locks needed, creating
  nothing.
- `blobRange` and `streamBlob`: a kept file read as a Hub file is, a span or the whole of it in pieces, held to its
  record's size and sha256.

## 0.1.0 — 2026-11-23

### Added

- The first release: a Hugging Face repo's listing and files fetched at a revision, each file's sha256 checked against
  the Hub's, kept in the browser's Cache Storage (a large file in parts), read whole, by range or as a stream, and served
  from the cache offline.
- `MadeModels`: models made on the device, kept in the browser's private file system by name with a record of what each
  was made from, how and by what, written from a worker under a Web Lock and read by any package on the same site.
