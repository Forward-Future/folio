# Local retrieval validation

Linux x86_64, AMD Ryzen 7 7735HS, 29 GiB RAM, Node 24.20.0 and
Electron 45.2.1. Measurements are local observations, not performance guarantees.
No production document or query was sent to an external inference service.

## Reproducible commands

```
npm run test:retrieval
npm run build
npm run smoke:retrieval
FOLIO_TEST_MODELS=1 npm run smoke:retrieval
```

The last command explicitly installs BGE and MiniLM in a temporary test profile,
verifies CPU inference/retrieval, uses offline mode, and deletes the profile.
`FOLIO_TEST_ALL_MODELS=1` also exercises enabled larger catalog entries.
`FOLIO_KEEP_TEST_PROFILE=1` retains test assets and prints the directory.
`FOLIO_MODEL_FIXTURE=/path/to/test/profile/retrieval/models` reuses already downloaded
models. These flags never point at the user's installed Folio profile.

```
FOLIO_MODEL_FIXTURE=/path/to/test/models npm run benchmark:retrieval
FOLIO_MODEL_FIXTURE=/path/to/test/models FOLIO_BENCHMARK_PAGES=7000 npm run benchmark:retrieval
```

The benchmark emits JSON under `release/`, excluded from Git. It opens the generated
PDF in the reader and indexes that same PDF through the utility process. Relevance
labels are manually assigned for five technical queries (DMA recovery, I2C enable,
software reset, watchdog timeout, PCIe BAR mapping). The four relevant pages are
followed by mechanical-assembly distractor pages. This intentionally simple dataset
checks retrieval mechanics, not general relevance quality or complex PDF layout.

## 7,000-page synthetic baseline

Measured after adding per-model embedding checkpoints. Default indexing: two CPU
threads, four passages per batch; measured semantic query runs use one CPU thread.
The PDF is 1.89 MB with one short passage per page. No images, scans or complex tables.
The large document was open throughout indexing.

| Mode/model | Index duration | First query | Warm mean |
| --- | ---: | ---: | ---: |
| Exact, no model | 11.80 s shared extraction | 8.75 ms | 7.61 ms |
| BGE semantic | 35.83 s embeddings only | 157.11 ms | 30.53 ms |
| BGE hybrid | same index | 27.86 ms | 23.76 ms |
| MiniLM semantic | 23.27 s embeddings only | 132.16 ms | 17.34 ms |
| MiniLM hybrid | same index | 17.79 ms | 17.79 ms |

Semantic first-query measurements include reloading the model after disposing its
session; filesystem caches may be warm. Hybrid reuses the loaded session.
Recall@5, Recall@10, MRR@10 and nDCG@10 were 1.0 for every mode on this small
five-query label set. This is not evidence of equivalent quality on real manuals.

Opening the document took 7.59 s. Peak search-process working set was 357 MiB;
peak sum of all Electron working sets was 1,457 MiB (shared pages can be counted
more than once). Database plus WAL occupied 33.3 MB, excluding model weights and
original PDF. Across 40 samples, reader input-to-navigation averaged 35.82 ms (30.39–54.44 ms).
These measure scripted input/Enter handling, not display-frame latency.

An earlier run without embedding checkpoints took 86.72 s for BGE and 72.01 s for
MiniLM. Profiling the work exposed repeated scans of already embedded chunks;
persisted per-model chunk cursors now bound that work without changing extraction.

## Provisional targets and remaining measurements

On this hardware, target warm retrieval below 250 ms, reader input below 100 ms,
and a search utility working set below 1 GiB for small CPU embedding models.
These provisional targets must be reassessed on dense real documentation. Model
download time depends on the network and is not characterized here.

Real 7,000–10,000-page technical manuals, multiple columns, long register tables,
image-heavy documents and OCR-backed indexing still need their own corpus and
reviewed relevance labels. Windows/macOS binaries and Linux installers require
platform execution beyond the local Linux ASAR harness; no release was published.

## Final package checks

Linux `.deb` (193 MiB) and AppImage (239 MiB) were generated locally with
publication disabled. The final ASAR inside the Linux output passed the hidden
Electron test with all four installed models, Italian-to-English retrieval,
passage highlighting, and pause/cancel/restart/resume over a 1,000-page fixture.
The installer scripts were inspected through Debian package metadata; they were
not executed and the existing installed Folio was not replaced.

The original baseline run stopped in the OCR selection fixture; an untouched
`0590fac` checkout also failed there. After rebasing onto `16f8da3` and making the
smoke's desktop viewport and bookmark starting page explicit, the full
`npm run smoke` passes on Linux, including OCR, printing and retrieval.
The benchmark measurements above were not rerun as part of that smoke validation.
