# Kindle experimental gates and retained findings

These notes preserve the device findings and acceptance requirements needed to maintain ShelfSend without local development journals. They apply to the Kindle integration, particularly the physically tested USB pairing `0x1949 / 0x9981`. The [device guide](devices.md) covers supported workflows; the [release checklist](../deploy/docker/RELEASE_CHECKLIST.md) covers acceptance of a complete release.

Automated fixtures verify software bounds, operation ordering, and rejection of unsafe evidence. They cannot establish physical device behavior. The original single-book Kindle transfer succeeded, but expanded queue, matching, update, removal, cache, and reconnect acceptance remains pending.

## Current defaults

| Capability | Current behavior | Remaining gate |
| --- | --- | --- |
| Exact-byte self-test | Runs on every clean connection before normal inventory and write readiness; policy remains `always` | Expanded physical connection, transfer, recovery, and reconnect acceptance |
| Managed EPUB update | Available only for one freshly revalidated stale ShelfSend-managed presentation; upload, verify, and durably record before exact old-copy deletion | Physical success and interruption matrix |
| `GetPartialObject` (`0x101b`) | Development diagnostic only; production metadata uses bounded full-object reads | Advertised support, correct bounded responses, transport faults, and measured benefit |
| KFX metadata trial | Routine inventory checks sidecars, then eligible small KFX files. AZW8 stays disabled | Exact physical layout, parser fields, and reconciliation |
| Semantic reading status | `readingSidecars: false` and independent browser presentation gate disabled | Trustworthy percentage semantics and an independently proven explicit Read/Unread field |
| Recorded reading data | Separate read-only `recordedReadingData: true` observations shown for a confirmed copy in book details | Integrated physical drawer/deployment acceptance; observations never establish completion |

Internal experimental gates are not ordinary Settings or container configuration options. A cache, probe result, or reading observation never grants device mutation authority.

## Managed replacement acceptance

An eligible edited EPUB must be re-fetched, source/presentation-bound, prepared, converted, and verified before device mutation. The transaction requires a current connection self-test, complete inventory, exact old-object revalidation, coexistence capacity, collision-resistant upload, new-object verification, durable delivery recording, a second old-object revalidation, exact-handle deletion, absence verification, and reconciliation. Insufficient temporary capacity must never trigger delete-first replacement.

Physical acceptance must cover an edited EPUB and cover, readable replacement with correct cover/navigation, exact old-copy absence, reconnect, and unchanged source bytes. Exercise insufficient space and interruption before upload, after upload, before deletion, during deletion/absence verification, and before final reconciliation. At each boundary a known readable old or verified new copy must remain. Ambiguous, possible/manual-only, stale, protected, or edited-AZW3 targets must never authorize deletion.

Failure to durably record the verified upload keeps both copies. Failure during exact old-copy cleanup keeps the verified replacement and requires intervention. Recovery records remain bounded explanatory evidence; they do not authorize later deletion without new live checks. If acceptance fails, hide Update and keep its intervention records inert.

## Partial-object metadata reads

The development probe requires a user-armed next clean connection, the ordinary self-test and complete inventory, then explicit selection and confirmation of one unprotected readable book directly inside Documents. The device must advertise `0x101b`. The probe exposes byte-free counts, response codes, timings, and equality results; it does not export sampled book bytes.

The protocol has unsigned range/overflow checks and a 4 MiB per-request allocation ceiling. Probe samples are capped at 64 KiB. A whole-object comparison reference is limited to 256 KiB by default and 1 MiB maximum.

Before integrating partial reads into production, capture physical advertised operations; test prefix, overlap, middle, tail, repeat, exact EOF and beyond-EOF behavior; compare a small object against bounded `GetObject`; repeat after reconnect; and measure bytes/time for small and large supported books. Exercise abort, deadlines, cable loss, invalid ranges/handles, short or excess data, and response-count mismatches. Fatal transport or protocol desynchronization retires the connection and must not fall back to another read on that session. Keep production partial reads disabled unless correctness and a useful benefit are proven.

**`GetObjectPropList` (`0x9805`) remains prohibited on `0x1949 / 0x9981`.** The exact device is covered by Calibre/libmtp's broken-operation flags, as documented with pinned source links in the [backlog](../BACKLOG.md#probe-partial-object-metadata-reads-on-the-physical-kindle). A successful partial-read probe does not change that prohibition.

## KFX/AZW8 metadata sidecars

The [Calibre MTP driver](https://github.com/kovidgoyal/calibre/blob/master/src/calibre/devices/mtp/driver.py#L340-L430) and [KFX reader](https://github.com/kovidgoyal/calibre/blob/master/src/calibre/ebooks/metadata/kfx.py) are format and workflow references. ShelfSend implements this trial in the browser. Calibre is not required. There is no server upload of device books, cache or USB identifiers.

Routine scans pass `kfxSidecarMetadata: { kfxOnly: true, bookFallback: true }` after the USB self-test. The inventory API defaults to off. Recovery and exact replacement checks retain their own policies. AZW8 and partial-object reads remain disabled.

1. **Check metadata first.** Index sibling names once per live inventory. Inspect only the unique matching `<book stem>.sdr/assets/metadata.kfx` through fresh parent listings. Ordinary traversal still skips the rest of each `.sdr` tree. Maximums are 2,000 books, 32 direct children per folder, 4 MiB per sidecar and 128 MiB across both KFX passes during an automatic scan. Read attempts consume their declared byte budget even when they fail.
2. **Try small books locally.** After the sidecar pass, a missing or unusable metadata file can qualify an unmanaged, unprotected KFX book for an exact, bounded full read. Recheck its live object info first. Allow at most 8 MiB per book, 32 attempts and 48 MiB during an automatic scan within the shared limits. Ambiguous names, conflicting fields, incomplete hierarchy, a competing AZW8, directory listing errors and parser limits never authorize this fallback. USB loss and cancellation stop the scan.
3. **Extract only matching fields.** The parser accepts plain CONT and ENTY layouts 1 and 2 independently. It inspects only the metadata entities for title, authors, identifiers and language. The small metadata file retains its 256-descriptor limit. A book can include up to 8,192 descriptors for layout and other resources, with at most 256 metadata entities decoded. Multiple language labels can leave the optional language unset. Conflicting identity fields, invalid bounds and unsupported layouts remain diagnostic failures. Known non-CONT headers are reported by category only. No protected content is decrypted.
4. **Make progress on repeat scans.** Sidecars are read afresh. The existing browser cache can reuse a book-file result after a fresh enumeration with the same pseudonymous device, storage, exact unique path, object format, size and valid modification time. Missing evidence disables reuse. Only parsed fields or an empty retry marker enter that cache. Try previously unseen files before retrying failures. A marker cannot establish a match or absence. ShelfSend leaves Calibre's `metadata.calibre` alone and excludes KFX from its own portable device cache.

### Title search and duplicate review

Enable `SHELFSEND_DEVICE_TITLE_SEARCH=1` in the server environment to let the browser query [Open Library](https://openlibrary.org/dev/docs/api/search). The default deployment keeps same-origin connections. The opt-in adds only `https://openlibrary.org/search.json` to the browser connection policy. Chrome contacts Open Library directly, which exposes the browser's public IP and the searched title. An inferred title can include other words from the filename. The request omits cookies and referrer. It sends no files, directory paths, device keys, reading history or store ID field. The same option enables title-only searches through the instance’s configured Google Books and Hardcover adapters. Each keyed adapter requires an existing server-side credential and outbound access to its provider. With neither credential configured, Chrome’s Open Library search supplies the baseline.

Under **On Device**, the trial handles unidentified KFX, AZW, AZW3, AZW8, MOBI and PRC entries after a complete device listing. The reader can offer conflicting KFX titles locally when they come with usable author information. Otherwise it tries a readable embedded title or a cleaned filename. A store ID alone produces no search. One browser tab spaces requests by at least 1.1 seconds and briefly caches suggestions in memory. Explicit searches refresh the results.

* Choose **Review metadata** or **Search by title** to open the device metadata editor. It works even when the file has no matching library entry. Type the title alone. Automatic suggestions and the editor search all configured sources by default. The first page interleaves ranked candidates, merges identical title/author/year results and reports counts for each provider before merging. A provider failure is labeled unavailable and other sources can still return results. Results update after a short pause. Press Enter for a short title. **Broaden search** matches any of the significant words in the title. **Show more results** loads another page from Open Library. The editor shows the first publication year when available. **Approve and next** saves your choice and opens the next unresolved file in device-list order. It wraps once if you started in the middle. **Approve match** finishes the last file.
* Select a result, compare the title and author with the Kindle, and correct the fields as needed. Click **Approve match** to identify the device file. **Cancel** discards the draft. **Edit metadata** reopens an approved identification. The catalog editor for library books remains separate.
* **Enter manually** lets you supply the title and author locally when a search fails. Enter one author per line, review the entry and click **Approve match**. If the file is opaque and you cannot tell which book it represents, leave it unidentified.
* **Saved to ShelfSend** means the approved identity is in this instance’s persistent catalog. Connect once in the original browser profile to migrate its approvals for eligible files. Another authorized browser can reuse them after connecting the same Kindle. Each browser grants USB access separately. **Undo** withdraws the shared match on subsequent scans, including on browsers with an older local copy.
* Chrome derives an instance-specific identifier from the reader’s serial, then sends a fingerprint for each eligible file. The fingerprint covers storage, path, format, size and modification time. The server saves only the fingerprint, revision and approved metadata. A changed fingerprint prompts review. Keep the catalog database across upgrades. **Saved in this browser** and **This scan only** describe the fallback when portable evidence is unavailable.
* **Review duplicate** opens the comparison in **On Device** or **Send later**. **Same book** records presence. **Different book** rejects that specific pair. **Decide later** leaves the book queued for review. The transfer button sends only ready entries. Approval never starts a transfer or grants permission to replace or remove a file.

The parsed KFX count and the approval count measure different things. Confirming every remaining unreadable file can resolve absence for unrelated books. A partial listing, a transport failure, a scan budget limit or an unidentified file can still keep presence unknown.

### Filename review

With online title search disabled, when a KFX file lacks identifying metadata, ShelfSend compares its filename with the selected library inside the browser. A matching store ID, title or source name ranks ahead of a partial title. The short-title rule accepts an exact name with an optional author. The offer contains the library title and author. The file retains its original name and metadata. An opaque token without a matching identifier can yield no suggestion.

**On Device → Review match** opens the comparison for a single Kindle file. Choose **Same book** only after comparing the edition on the device. **Different book** dismisses a single candidate. **Undo** withdraws either choice. If several files could match the same catalog entry, review each file. Leave uncertain choices open. A confirmation can establish presence in the selected library. It never allows removal, replacement, a queue run or a metadata write.

The browser checks the decision against the current device and storage, exact path, format, size, available timestamp and metadata, profile and source presentation. A stable device key and working browser storage support reuse after reconnect. New evidence needs a fresh choice. Duplicate paths and adjusted names cannot support a manual decision.

The metadata count measures parser results only. To establish absence for unrelated titles after manual review, the hierarchy must be complete and the selected profile must account for every remaining unidentified file. Each must be a unique, timestamped KFX file with a confirmed choice and no unresolved alternative. Incomplete scans, other unidentified formats and unaccounted limits keep sends blocked. A rejection alone cannot establish absence.

### Large-library limits

| Trigger | Main KFX file attempts | Main file data | Total KFX data |
| --- | --- | --- | --- |
| Connect or routine refresh | Up to 32 | 48 MiB | 128 MiB |
| **On Device → Continue scan** or **Scan again** | Up to the shared 2,000-book ceiling | 128 MiB | 256 MiB |

Leave the device connected. The manual action uses the existing self-tested USB session, inventories the live hierarchy again and updates the comparison. It never opens a chooser, repeats the test write, updates the device cache or sends the queue. The scan deadline defaults to ten minutes. Busy transfers, pending recovery and an unverified session prevent starting a pass. A failed refresh invalidates the previous transfer checks.

The 32-book limit applies only to automatic main-file attempts. Sidecar reads and revalidated browser hits consume no such slots. **Continue scan** appears when eligible files are deferred by a batch limit. When there is no deferred batch, **Scan again** checks the current inventory with the same manual budget. Files outside the size limit require readable sidecars. A missing timestamp, cleared cache, different device identity or unavailable browser storage can prevent progress between scans. A collection beyond the shared inventory limits can still remain incomplete. Cache reuse never grants permission to send, replace or remove a book.

### Checking the KFX trial on a Kindle

1. Connect an unlocked Kindle in the browser. Let the normal self-test and inventory finish. No transfer is needed.
2. Open **On Device**. The **KFX trial** line counts unmanaged KFX files with usable evidence and breaks down missing or ambiguous folders, failed reads, limits and insufficient metadata. The book-file line separates new recoveries, revalidated cache hits, per-file size exclusions and the remaining scan budget. A failed sidecar and book read can describe the same book. No filenames or device identifiers appear in the summary. The comparison also counts other unidentified book files. These numbers are for diagnosis only.
3. If work was deferred, select **Continue scan** without disconnecting. Confirm that the usable and reused counts advance. Compare a known KFX title and author with the Kindle. Check that existing known copies still match. One unidentified book can keep unrelated library entries at **Kindle presence unknown**. Never treat a partial comparison as proof of absence.
4. With title search enabled, try a partial title under **Search by title** on one known Kindle-only book. Select a suggestion, edit the draft, cancel, and confirm the file stayed unidentified. Reopen the editor and approve a correct match. Test **Enter manually** on an unambiguous file. For a possible duplicate, open **Review duplicate** and test **Decide later** before selecting **Same book** or **Different book**. Check the queue and confirm **Remove from Kindle** stays disabled. With title search disabled, check a known **Filename suggestion** instead. Try **Undo**, confirm again and leave transfers idle.
5. Select **Scan again**, then disconnect in ShelfSend and reconnect. Check the same decisions on the same browser profile, including the selected edition. Record only aggregate results. A missing suggestion, wrong candidate or lost choice is a physical test finding.

The document list omits files ending in `.settings` when the name is unmodified. The raw inventory retains them for safety checks. Unknown files without an extension remain visible. Neither file type participates in ebook matching.

A missing folder indicates no unique matching `.sdr` directory. A folder listing error means its children could not be verified. If the directory matched, check the `assets` directory and `metadata.kfx` file results separately. A metadata read error precedes parsing. An unsupported version or invalid container result comes from the parser after a successful read. A failed metadata lookup does not establish that the ebook itself is damaged.

Acceptance needs a real unmanaged KFX/AZW8 sample, verified live layout/container versions, a legally usable sanitized fixture, independently confirmed parsed fields, unchanged sidecar bytes, and diagnostics confirming that only eligible files were read within the limits. Confirm repeat scans reuse eligible book-file results, including after reconnect. Repeat reconciliation after reconnect. Missing, ambiguous, conflicting, malformed, or unsupported-version evidence must remain unknown. Accept each physical format separately before enabling it outside the trial.

## Reading data and semantic status

Physical reading-sidecar capture established LONG container version 1, timer structure version 0, and BYTE last-position version 2. The corrected parser decoded all 32 captured AZW3 reading files. Physical comparison also showed that timer activity fractions can disagree with the Kindle's displayed percentage and completed status. No explicit Read/Unread field has been established, and an `EndActions` record did not consistently identify completed books.

These are retained format findings, not a current release test result. Personal titles, exact reading history, raw reports, and local paths are intentionally excluded from this document.

The available book-details section reports recorded time, counted words, saved positions/timestamps, and bounded technical fields. It labels timer fractions as recorded activity, not completion. Observations stay in the browser session, are associated with one confirmed copy, and become labelled last-seen data after disconnection. They never feed semantic status filters, automatic Read-books membership, or device mutation authority.

The separately gated semantic reader allowlists direct `.sdr` children for AZW3 `.azw3f`/`.azw3r`, KFX/AZW8 `.yjf`/`.yjr`, and legacy `.mbs`/`.mbp1`. Defaults bound it to 2,000 books, 4,000 candidate sidecars, 32 direct children, depth one, 2 MiB per object, and 64 MiB total. Sidecars are never written, renamed, or deleted.

Before enabling semantic status for any format:

1. Compare managed PDOC AZW3 at not-started, mid-book, and completed states, after book close, reconnect, and device reboot. Establish exact paths, versions, refresh timing, percentage/timestamp meaning, and agreement between paired files.
2. Independently prove an explicit Read/Unread field. Never infer Unread from 0%, Read from 100%, or completion from a timer fraction. A validated position denominator and separate completion evidence are required.
3. Verify unchanged sidecar bytes and that missing, malformed, duplicate, conflicting, stale, unsupported, unenumerated, possible-match, and ambiguous evidence remains Unknown and cannot attach to another catalog book.
4. Confirm disconnect, BFCache, and long-hidden lifecycle retirement, accessible grid/list presentation, and pagination/profile-scoped filtering. Test real KFX and legacy formats separately before enabling those format gates.

Only opaque per-profile/book completion membership may persist in server annotations after a valid explicit Read observation. Raw sidecars, positions, percentages, device identity, timestamps, and reading history remain browser-local. Automatic population remains disabled until the physical semantic gate passes.

### Local diagnostic workflow

For deliberate format research, run the development client and open `http://127.0.0.1:5173/reading-diagnostic.html` on the USB-connected computer. This separate development-only entry is excluded from the production build. Its chooser is user initiated and the collector is read only; it releases the session after completion, cancellation, or failure.

The downloaded report includes full Documents paths/ObjectInfo, notes, raw Base64 sidecar bytes, hashes, parser results, and omissions. It can contain personal reading information: keep it local and sanitize any fixture before committing or sharing. Nothing is automatically uploaded. Bounds are 10,000 visited objects, depth 32, 8 MiB per file, 64 MiB attempted reads, and five minutes total. Fatal transport failure or cancellation stops collection.

Inspect an explicitly supplied report offline with `node scripts/inspect-reading-report.mjs <report.json>`; add `--structure` for bounded decoded fields. The script uses the application parser and does not upload or modify the report.

## Self-test cadence decision

Four recorded physical connections measured roughly 0–1 second for the exact-byte self-test and 20–21 seconds for inventory. Those observations justify keeping policy `always`; they do not establish performance for other devices or later software. Adaptive attestation helpers remain inert and cannot authorize mutations.

Reconsider only with fresh separate self-test/inventory timings and a physical matrix covering first use, storage or policy change, expiry, reboot, USB/MTP faults, interrupted writes, lifecycle changes, pending recovery, cleanup failure, explicit diagnostics, and concurrent mutations. Any future deferred test must run exactly once in the current session before the first Send, Remove, Update, or cache write. Prior-session evidence must never be labelled current-session proof.
