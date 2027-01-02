# ADR 0011: knowledge documents are read in a process of their own

- **Status:** Accepted
- **Date:** 2027-01-02
- **Requirements:** FR-50 (uploads), FR-51 (ingestion), NFR-05 (availability), SPEC §7.3 (`knowledge.ingest`)

## Context

SPEC.md names the job that ingests a document, `knowledge.ingest`, but not where a document is read or how long that may take. Parsing is synchronous. For other work to go on meanwhile, and for a read to end when its job does, it needs a place of its own.

## Options

| Option | For | Against |
|---|---|---|
| A. Limits inside the parsers | No new process | Every parser would need its own |
| B. A worker thread | Starts fast, can be ended | Shares the engine's memory, and its limits count the JavaScript heap only |
| **C. A child process for each document** | Ending it frees everything, and the system can end it without the engine | About 0.2 seconds more for each document |
| D. A separate service | Its own container limits | One more image, service and secret for every install |

## Decision

Option C. `createDocumentReader()` in `packages/knowledge` starts `read-document.js`, which ships beside the engine's bundle.

- **Every format** goes through it, and so does splitting the text into chunks.
- **Time:** 120 seconds from the start of the process. The largest documents that Weir accepts take a second or two on a desktop.
- **Memory:** 448 MB of JavaScript heap and 640 MB in all, which fits beside the engine in its 1 GB container. For that reason documents are read one at a time. Embedding still runs for two at once.
- **Over a limit**, the process is killed and the document fails at once with the new code `too_complex`, without a retry. A crash is still retried, as before.
- **Isolation:** the process gets the document and nothing else: no environment variables, and its output is dropped, because parsers may print parts of a document.
- **Word files:** the XML parts may expand to 50 MB together and the whole file to 200 MB. Pictures count only towards the second, as they are never read. The XML has to be complete.

## Consequences

- Runs go on while a document is read.
- A large Word file with much more formatting than text can fail as `too_complex`. The message says to split it or to save it in a simpler format.
- The limits are constants. An install with more memory gains nothing until they become settings.
- The total memory check reads `/proc`, so it works on Linux only, where the engine ships. Elsewhere the heap and time limits apply.
- Migration 0081 adds the code to the check on `knowledge_documents.error`.
