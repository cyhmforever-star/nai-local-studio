# Empirical Verification & Packaging Audit (`TESTING.md`)

## 1.0.0 — current recipe, library edits and retouch history

### Local checks on macOS arm64, 2026-12-29 UTC

**738 offline tests passed.** Vitest passed 423 tests in 33 files. Rust passed 234 default tests and the separately selected high-entropy XY test. The release suite passed 80 tests. This count excludes reruns, browser checks and the standalone CLI diagnostic. TypeScript, the production frontend build, Rust formatting, locked offline Clippy with warnings denied and the macOS arm64 release build without bundling passed.

Two jsdom cases timed out on a busy local rerun. Both passed three isolated runs and the full suite passed with `VITEST_MAX_WORKERS=4` and unchanged timeouts. A Windows CI failure during a simulated database commit failure led to two extra rollback tests. They check byte-for-byte recovery after reusing the gallery filename and preservation of external edits even at the same size and modification time.

| Area | Results |
| --- | --- |
| Active recipe | Repeated and missing Snippets, multiple copies of a Character Card, disabled characters, edits to copied and mounted items, paused Medium UC, and the confirmation before clearing both prompts. Older local recipes load without guessed sources. Generated requests, assistant inputs and portable XY metadata omit the source labels. |
| Library | In a 20-item list the ninth Snippet stayed ninth after editing. Chromium and Edge reported the same vertical position before and after saving at 920×620 and 1440×920. Checked rename outside a search, late saves, retry after duplicate name, keyboard submission and focus under the sticky tabs. A nonpersistent macOS WKWebView also exercised all six categories. |
| Tags | Exact occurrence removal, weighted phrases, quoted text, escaped commas, random choices, multiline Wildcards, CRLF offsets and IME composition. Checked selection and scrolling in a 101-tag field. |
| Retouch | Single and mixed selections, explicit confirmation, cancel as initial focus, deleting a gallery pick, protecting an editing source, failed saves, stale refreshes and double clicks. Temporary archives exercise branch retention, directory changes, replacement files, missing or corrupted recovery records, rollback and reindexing. Browser tests use synthetic artwork and page-local preview IPC. |
| Assistant | Simulated OS accounts, login failure before image upload, session cleanup and denial of tool and permission requests. A separate macOS diagnostic with outbound IP traffic blocked reached session creation in agy 1.6.4 with local sign-in. No model prompt or attachment was submitted. See [login isolation](docs/adr/0005-agy-login-isolation.md). |

No personal gallery, installed studio app or paid API was used for regression. Live model output, billing, Windows sign-in and interactive operating-system upgrades remain unverified.

### Recheck the 1.0.0 workflows

Use the [offline commands](#reproduce-from-the-repository-root) and the browser prerequisites below. Each run uses a fresh browser context, blocks off-origin requests and writes evidence under `src-tauri/target/codex-checks/`. Library runs use ports 4201 and 4202. Retouch runs share port 4199 and should run in sequence.

```bash
pnpm build
node scripts/verify-library.mjs --production
node scripts/verify-library.mjs --production --edge
node scripts/verify-retouch.mjs
node scripts/verify-retouch.mjs --edge
```

## 0.6.0 — retouch studio and button help

### Local results — 2026-12-29 UTC, macOS arm64

**629 offline tests passed.** Vitest passed 329 tests across 25 files, Rust passed 219 default tests and the separately selected high-entropy XY test, and the release suite passed 80 tests. These totals exclude browser checks and repeat runs. TypeScript, the production build, Rust formatting, locked offline Clippy with warnings denied, version checks and release script syntax passed.

The offline runs used generated PNGs, an in-memory credential vault, temporary archives and databases, a fake gateway, loopback HTTP and simulated ACP sessions. No personal gallery, installed app, Google or NovelAI account was used. No Anlas or Google credits were spent.

| Area | Checks |
| --- | --- |
| Assistant | First-use disclosure, session replacement, cancellation, late replies, invalid geometry, inclusion and exclusion points, missing fields, actual model and resolved character words, limited parameter export, hidden PNG data, refusal of extra permissions and tool calls. The Unix process tests launch a temporary mock program. |
| Editing | All ten tools, both line-art outputs, grouped responses, converted model and crop coordinates, protection priority, brush edits, undo, resize and zoom. Rust tests compare the source and output including 8-bit and 16-bit RGBA, transparent and semi-transparent edges. |
| Queue and charges | Quotes and approvals include the source, draft and credential scope. Tests exercise simultaneous submission, changed parameters, mixed queues, cancellation, restart, unknown outcomes, truncated archives, local-only recovery and replay after queue cleanup. |
| History | SQLite v4 → v5, interrupted migration, selected versions only in search and paging, multi-select, branches, missing originals, directory changes, reindexing, private-directory aliases and scrolling back after 63 thumbnails. |
| Button help | Virtual time at 1,999 and 2,000 ms, nested SVGs, disabled controls, native titles, dialogs, tooltip descriptions for every tool, changing targets, click, Escape and teardown. |
| Chromium 149 and Edge 159 | Library and retouch flows at 920×620 and 1440×920 with off-origin requests blocked. Checked layout, simulated Chinese conversation, focus, approval, comparison, gallery picks and moving back. The original canvas kept its image. |
| Pixel comparison in both browsers | An 832×1216 sample changed 64,491 pixels inside the mask. Strict mode preserved 946,472 exterior pixels and 749 protected pixels. Blending changed an additional 8,464 pixels in the displayed band. The saved mask matched the approved overlay in both cases. |
| macOS WebKit | A separate nonpersistent WKWebView loaded the production frontend in preview mode over loopback. Both window sizes passed generation, disclosure, assistant, focus, help and Escape, tools, approval, comparison, gallery picks and moving back. |

The browser uses a simulated scene and a local tint to make a selection measurable. Actual model access, official agy login, extension behavior, Google overage enforcement, recognition accuracy, remote prices, output formats, native upgrades and Windows UI behavior remain unverified.

### Recheck the 0.6.0 workflows

Run the [offline commands](#reproduce-from-the-repository-root) with dependencies cached. The optional end-to-end test uses an existing Playwright installation. Set `NAI_PLAYWRIGHT_CORE` to the path of its `playwright-core` package if Node cannot resolve it, and `NAI_CHROMIUM` to a local Chromium executable if the default browser is unavailable.

```bash
node scripts/verify-retouch.mjs
node scripts/verify-retouch.mjs --edge
```

Both commands use loopback port 4199 and write screenshots under `src-tauri/target/codex-checks/`. The Edge run needs an existing Edge installation. For additional checks, follow the [retouch acceptance list](.scratch/nai-client/issues/11-retouch.md).

## 0.5.0 — workbench, base images and generation costs

### Local results — 2026-12-28 UTC, macOS arm64

**498 offline tests passed.** The count includes 274 Vitest tests in 19 files, 143 default Rust tests, the separately selected high-entropy XY test and 80 release tests. The default Rust run skips that one opt-in test. Browser scenarios, builds and repeat runs are counted separately.

| Area | What passed |
| --- | --- |
| Source image | Opening the original, fit and actual size, changing sliders while replacing an image, undo after other edits, decode errors, and selecting a gallery original independently of recipe import. A delayed 32 px to 768 px swap blocked both normal and XY submission until repricing. A later import toggle kept the replacement. |
| Costs | Boundary area and rounding, 28 vs 29 steps, single vs multiple samples, repeated runs, forced High, source strength, expired subscriptions, unavailable or fractional battery, additional references and uncached Vibe identity. With 832×1216 at 28 steps, Opus and a 0.5 redraw strength, per-image estimates were 10 for V4.5, 15 for V5 High and 8 for V5 Medium. |
| Confirmation and queue | Late estimates never supplied authority to spend. Repeated activation, cancelling a paid operation, refreshing after a 429, losing quota, pausing between items, local recovery and ambiguous charges were exercised with a fake gateway. |
| Input and navigation | Chinese composition, tag matching, keyboard shortcuts, character position and clothing, six library types, queue actions, archive navigation, settings and update locks. |
| Chromium 149 and Edge 159 | Both browsers passed 28 library states at 920×620 and 1440×920. Each also exercised 34 source-image and billing states across both sizes. No horizontal overflow was reported. An additional Chromium pass checked workbench and gallery at 22 widths from 920 to 1680 px with 150 paused items and a seven-digit mock balance. |
| Accessible controls | axe-core 4.14.1 reported no violations across 40 workbench and 28 library snapshots in Chromium after correcting accessible names, sticky category controls and focusable scrolling regions. At 920×620, Tab reached the price details and Page Down scrolled the text. Some rules still require manual judgment. These results do not establish full WCAG conformance. |
| macOS WebKit | A nonpersistent WKWebView loaded the production frontend in preview mode from loopback. All 18 states passed at each size, including view, resize, remove, undo, matrix, guardrail, generated result, gallery reuse, queue and settings. |
| Reproducibility | TypeScript, Vite, Rust formatting, locked offline Clippy with warnings denied, version checks, release scripts and the high-entropy XY archive, preview and reindex test passed. A clean pnpm 10 frozen install also built and passed all 274 frontend tests with four workers. |

The local runs used Node.js 24.13.0, pnpm 11.25.0 and 10.34.10, Rust 1.101.0 and Python 3.14.2. They used synthetic images, mock accounts, temporary databases and a fake gateway. They spent **0 Anlas**, without accessing a personal gallery, launching an installed copy or testing actual NovelAI billing. WebKit preview covers rendering and interaction. Native installation and operating-system prompts are outside this run.

### Recheck the 0.5.0 workflows

Use the [offline commands below](#reproduce-from-the-repository-root). See the [workbench screenshots](README.md#050-工作台) and [acceptance plan](docs/PLAN-0.5.0.md).

1. Open the reference panel and select a test image. Preview it at actual size, return to fit, adjust strength, replace it and cancel a second replacement. Remove the image, edit the prompt, then undo. Check that the later text remains. Select a different result, then explicitly set it as the source.
2. With a simulated valid Opus account, compare 1024×1024 and 1024×1088, steps 28 and 29, and repeated one-image requests vs one multi-image request. Try a denied battery, a base image, a Precise Reference and five cached Vibes on V4.5. Inspect the breakdown before and after adjusting to the base range.
3. Delay a quote or file read and change the selection. Cancel any confirmation, then reopen it. Verify that neither a stale response nor a held key can create an additional request. Check the normal queue and the XY flow independently.
4. In both window sizes, use the keyboard to move from the source to settings, dialogs and the queue. Inspect long content and independently scrolling sidebars. Use synthetic data for all archive and account scenarios.

## 0.4.0 — creative library and workbench

### Local results — 2026-12-27 UTC, macOS arm64

**327 offline tests passed.** This counts 132 default Rust tests, 1 opt-in Rust test, 114 Vitest tests in 8 files and 80 release tests. The default Rust run skips the opt-in case. Browser scenarios, repeated runs and package checks are additional.

| Area | What passed |
| --- | --- |
| SQLite migration | A temporary v3 store retained settings, legacy cards, snippets, wildcards, spend reservations and a staged PNG. Recovery archived the original bytes with no gateway calls. An incompatible table caused the upgrade transaction to roll back. The exact schema test now includes `text_presets`. |
| Generation and XY | Mounted snippets followed recipe order. Disabled characters and suspended Medium negatives skipped expansion. Reference promotion restored High behavior. Reimporting the composite PNG retained clothing text once per character without the wardrobe name. The high-entropy sheet test passed separately in 70.78 seconds. |
| Workbench | Selection and full-text saves, duplicate handling, draft recovery, keyboard focus, editing references, moving between views, explicit outfit targets and gallery restore passed. Delayed archive, file and weight responses could not overwrite newer choices. Both XY axes kept quick-added snippet IDs separate from multi-line text. |
| Chromium 149 and Edge 159 | Each browser passed 28 library states across 920×620 and 1440×920. Mock desktop IPC also covered a 108-item queue, long filenames, a large balance and five widths from 920 to 1440 px. No horizontal overflow was detected in the checked controls. External requests were blocked. |
| macOS WebKit | A nonpersistent WKWebView loaded the production frontend from loopback in preview mode at both sizes. Selection, confirmed prompt replacement, dressing a character, saving a card, deleting the source outfit, simulated generation, gallery inspection and restoration passed. |
| Update UI | Both browsers blocked installation on an unknown or busy queue, handled a missed completion event via manual refresh, allowed a delayed queue retry, and displayed scrollable notes and progress with or without a total. Update commands were mocked. |
| Build and packaging | TypeScript, Vite, Rust formatting, locked offline Clippy with warnings denied, release consistency and shell syntax passed. Tauri CLI 2.13.1 built the local 0.4.0 arm64 app and DMG with updater artifacts disabled. Read-only DMG verification, bundle identity, version, system-only linkage and strict resource seal verification passed. |
| Local macOS release | Tests covered the marked main commit, owner status, strict pre-tag timestamps, a separate signing process, Windows artifact and ZIP validation, and checks before and after draft upload. Mocked DMGs with a missing app executable, wrong version, identifier, executable name or architecture all failed under macOS Bash 3.2. Four Apple Silicon preparation cases run only on native arm64 macOS. |

These checks used synthetic inputs, temporary storage and a fake gateway. They spent **0 Anlas** and did not open a user database, access a NovelAI account, launch an installed copy or run a Windows installer. The local DMG uses ad hoc signing. Public updater signatures and platform code signing are separate checks.

### Reproducing the checks

Use the [offline commands below](#reproduce-from-the-repository-root). Run them in the checkout to be tested with cached dependencies. The local toolchain used Rust 1.101.0, Node.js 24.13.0 and Python 3.14.2.

1. In browser preview, save a selection containing weights and line breaks. Copy a snippet to an artist string and check that the source remains. Save both raw prompt fields in Medium, switch to High, cancel a replacement, then confirm it. Check that Seed and mounted snippets stay unchanged.
2. Give the second of two characters an outfit. Save a card without references, change and delete the source, then restore the card. Check the snapshot and remove it. The original character text and independent negative prompt must remain.
3. In a temporary or simulated archive, verify the character and clothing fields separately in the gallery. Restore a recipe while another read is pending. Toggle only Seed after a selective import and verify subsequent text edits survive.
4. Before upgrading existing data, follow the [backup instructions](README.md#upgrade). Verify both platforms on the exact main commit before creating its annotated tag. Use the two hosted jobs by default. For a marked local macOS release, follow the [maintainer instructions](README.md#在-apple-silicon-本机验收-macos使用-github-构建-windows) and confirm the owner status and Windows CI. Follow the [update acceptance checklist](#update-acceptance-checklist) for the public assets.

---

## 0.3.0 — signed desktop updates

### Local results — 2026-12-26, macOS arm64

**227 offline test passes, no failures:** 118 default Rust + 1 opt-in Rust + 51 Vitest + 57 release tests. The manual and packaging checks below are additional and are not included in that count.

| Check | Observed |
| --- | --- |
| Rust 1.101.0 | 118 default passes and 1 separately selected high-entropy XY test (94.29 s). Formatting and locked, offline, all-target Clippy with warnings denied passed. Update tests cover an active queue, work arriving mid-download, blocked retries, failed installer launch, restart ownership, version selection, release paths and IPC error redaction. |
| UI | 51 Vitest passes in 3 files. TypeScript and Vite production build passed. The WebView CSP and capabilities are unchanged from 0.2.0. |
| Release tooling | 57 passes on Python 3.14.2 and Node.js 24.13.0. Covered key and version mismatches, altered packages even after rehashing, draft completeness, moved tags, failed uploads and refusal to overwrite. Shell syntax, `node --check scripts/verify-updater.mjs`, actionlint 1.7.12 and `git diff --check` passed. |
| Chromium and Edge 159, mocked desktop IPC | At 920×620 and 1440×920: checked opt-in behavior, pending/running jobs, failed queue reads and delayed retries, long keyboard-scrollable plain-text notes, download with and without a total, Esc during installation flow, latest version, offline → retry, and disabled preview. One install call per successful flow, no off-origin requests, no page errors or horizontal dialog overflow. |
| Native package | Tauri CLI 2.13.1 built the arm64 application, DMG and signed `.app.tar.gz`. The read-only mounted DMG and extracted updater contained byte-identical app files. `hdiutil verify`, bundle identity and version, system-only dynamic linkage and `codesign --verify --deep --strict` passed. The build without an updater key also produced a verified DMG and no signed update artifacts. |
| Offline update probe | Tauri updater 2.14.1 rejected damaged bytes and a substituted version without changing a temporary stub `.app`. The valid staged update replaced only that stub; its new version was 0.3.0 and the resource seal passed. Separately, with a disposable signer and synthetic installers, both `stage` commands and `assemble` produced nine files. Tauri parsed the resulting manifest and verified macOS, NSIS and MSI signatures. |
| Native download on loopback | A local HTTP fixture redirected both the manifest and the signed macOS download. Tauri returned no update for 0.3.0. For a simulated older version it selected the correct platform, reported progress with and without `Content-Length`, returned the exact signed bytes and rejected a modified payload. No external hosts, installed copies or production configuration were used as test targets. |

These checks used no live NovelAI requests or Anlas, no user vault or database, and no installed copy. The isolated macOS replacement did not launch the app. It does not establish Windows installer execution, OS relaunch, Apple notarization or Authenticode signing. For published files always use checksums from the same release, not a local build.

### Regressions caught before release

- **Queue safety:** a failed initial queue read could look like an empty queue. The update button now stays disabled during failure and retry, and stale responses cannot replace newer queue state. A missed completion event no longer leaves the update button permanently disabled: both browsers confirmed a manual refresh made one queue read and no install request.
- **Restart ownership:** the previous macOS instance could retain the database lock while the new instance opened it. The regression test now opens the database after a successful handoff while the old core is still alive. A simulated rejected installer launch keeps the lock, releases the installation reservation and permits retry. On Windows the updater no longer clears the window before learning whether the installer launched.
- **Signing scope:** the bundler could pass the signing environment to WiX or NSIS. The local candidate was bundled without signing variables, then signed separately with the release version and verified with the configured public key. Workflow tests check that only a gated signing step can read the secret.
- **Tag integrity:** a secret deleted before the final commit, or present only in an annotated tag, could previously escape a snapshot check. Local Git fixtures now reject both. A successful push to a temporary bare repository transmitted only the checked commit and tag, even when a hook changed the local ref.
- **Publication order:** both CI jobs must finish strictly before the annotated tag and original release run. Equal timestamps and late CI success on a rerun fail closed. Simulated changes to `main`, CI, repository visibility or release notes during upload leave the draft unpublished.
- **Windows checkout:** with Git `core.autocrlf=true`, both shell scripts previously failed `bash -n`. A fresh local clone now checks them out as LF while Python sources and the changelog use CRLF. Both shell syntax checks, tag preflight and all 57 release tests passed in that clone; these are repeats, not additional test cases.

### Reproduce from the repository root

Use cached frontend and Rust dependencies, Python 3.11+, Node.js 24 and the stable Rust toolchain. No NovelAI token, paid request, production database, GitHub credentials or update signing key is needed for these checks. The opt-in image stress test is listed separately.

```bash
set -e
pnpm test
pnpm build
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --locked --offline --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml --locked --offline
cargo test --manifest-path src-tauri/Cargo.toml --locked --offline --lib high_entropy_xy_sheet_fits_archive_and_can_be_previewed_and_reindexed -- --ignored
python3 -B scripts/test_release.py
python3 -B scripts/release.py check
node --check scripts/verify-updater.mjs
bash -n scripts/publish-github.sh
bash -n scripts/verify-macos-dmg.sh
git diff --check
```

On Apple Silicon, verify a local build **without** creating official updater artifacts. Do not publish the resulting DMG as an official update.

```bash
CI=true CARGO_NET_OFFLINE=true pnpm tauri build --ci --config '{"bundle":{"createUpdaterArtifacts":false}}' -- --locked
version=$(node -p "require('./package.json').version")
bash scripts/verify-macos-dmg.sh "src-tauri/target/release/bundle/dmg/NAI Local Studio_${version}_aarch64.dmg"
```

### Update acceptance checklist

- **No implicit network or installation:** use a mocked desktop IPC client. Opening settings must not check automatically. Test a current version, unavailable network, retry and a newer release with multiline, untrusted notes. Browser preview must not invoke native update commands.
- **Preserve work:** try updating with a pending or running job, then with an idle queue. Check for a clear warning, no cancelled or duplicated jobs, progress with and without a known total, and only one installation request. Never test with a live paid generation.
- **Verify the package, not just the metadata:** use Tauri's updater with an older mock version and a disposable application directory. Reject modified bytes and a version differing from the signed version before replacing anything. Do not launch the packaged application or point this test at an installed copy. A mock older version does not mean that 0.2.0 shipped with an updater; [the first upgrade is manual](README.md#upgrade).
- **After publishing** (public GitHub access required): compare the [stable update channel](https://github.com/cyhmforever-star/nai-local-studio/releases/latest/download/latest.json) with the tagged `latest.json` while that version is current. Verify the release's own `SHA256SUMS` against the other eight downloaded files (`shasum -a 256 -c SHA256SUMS` on macOS). Use the embedded public key to verify the `.app.tar.gz`, NSIS `.exe` and WiX `.msi` against the three detached signatures. A hash list is not a substitute for signature verification.

---

## 0.2.0 release candidate — 2026-12-26, macOS arm64

**168 local test passes, no failures:** 108 default Rust tests + 1 opt-in Rust stress test + 34 Vitest tests + 25 Python release tests. Tests used temporary storage, memory credentials, fake gateways, loopback HTTP and mock IPC. No live NovelAI requests, paid Anlas, personal archives, real vault entries, installed clients or production databases were used.

| Check | Result and scope |
| --- | --- |
| Rust stable 1.101.0 | `cargo fmt --check`, locked offline tests and all-target Clippy with warnings denied passed. Coverage includes v1/v2 → v3 migrations, session-bound quotes, uncertain Vibe requests, partial responses, local-only recovery, emergency spooling, replaced files, restartable XY sheets, cache reuse and private-source export boundaries. The opt-in high-entropy sheet passed preview and reindex in 91.42 s. |
| UI | 34 passes in 2 files, including settings version vs Tauri metadata. Isolated library, XY → filtered Gallery restore and PNG/Vibe import scenarios passed three consecutive runs with a 1.2 s per-test limit locally. The standard CI timeout is unchanged. TypeScript and Vite 8.4.6 production build passed. |
| Chromium preview | At 920×620 and 1440×920: version visible in settings, no horizontal dialog overflow, footers in view, focus inside dialogs. Cancelled the 8-run quote (208 simulated Anlas); rejected 42 cells, cancelled and reopened a 2×2 quote with inputs intact, then confirmed exactly 4 mock jobs (104 simulated Anlas). No off-origin requests or page errors. |
| Release tooling | Python 3.14.2, 25 passes. Temporary Git repositories and local shims exercise version and tag mismatches, sensitive paths including recovery files, partial artifacts, draft digest checks and refusal to overwrite. Tests check the shim paths **after** Bash startup because Git for Windows can prepend its binaries. Shell syntax and `git diff --check` passed. |
| Tauri CLI 2.13.1 | `.app` 21.72 MiB; `com.cyhm.nai-desktop-studio` 0.2.0, Mach-O arm64, 16 system links only. DMG 8,188,402 bytes; `hdiutil verify` VALID. The initial linker-only signature failed strict bundle verification. Explicit ad-hoc signing sealed the resources; `codesign --verify --deep --strict` passed both on disk and inside the read-only mounted DMG. |

SHA-256 of this **local** DMG: `b9397e7ad88f0276c720ff3e52bde03d60838844d1fefba3efaa97c35b48ba7f`. Independently built installers can differ. For distributed packages use the **same release's** `SHA256SUMS`, not this hash. See the [upgrade checklist](README.md#upgrade), [CI runs](https://github.com/cyhmforever-star/nai-local-studio/actions/workflows/ci.yml) and [installer runs](https://github.com/cyhmforever-star/nai-local-studio/actions/workflows/release.yml). The table records local checks only; it does not claim a Windows installation, live billing validation, Apple notarization, Developer ID or Authenticode signing.

### Reproduce 0.2.0 with dependencies cached

```bash
set -e
pnpm run test
pnpm run build
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo test --manifest-path src-tauri/Cargo.toml --locked --offline
cargo test --manifest-path src-tauri/Cargo.toml --locked --offline --lib high_entropy_xy_sheet_fits_archive_and_can_be_previewed_and_reindexed -- --ignored
cargo clippy --manifest-path src-tauri/Cargo.toml --locked --offline --all-targets -- -D warnings
python3 -B scripts/test_release.py  # Python >= 3.11
bash -n scripts/publish-github.sh
bash -n scripts/verify-macos-dmg.sh
git diff --check
CI=true CARGO_NET_OFFLINE=true pnpm tauri build --ci
bash scripts/verify-macos-dmg.sh 'src-tauri/target/release/bundle/dmg/NAI Local Studio_0.2.0_aarch64.dmg'
# After committing: checks the committed branch SHA, does not push or create a tag.
./scripts/publish-github.sh --dry-run --branch "$(git branch --show-current)" --tag v0.2.0
```

For the browser smoke test, follow the mock preview steps in the historical section and also check the version in settings and the exact count of four queue items. Do not launch an installed client or enter a real token.

---

## Historical review — 2026-12-26, macOS arm64, bundle 0.1.0

**86 passed, 0 failed.** These results supersede the original M1–M4 totals and bundle checksums below. This is a local build, not a published release. No production credentials, user database, live NovelAI requests or Anlas were used. No native app launch, Windows build, hosted CI run, live billing comparison or Apple notarization was performed.

| Check | Observed | Coverage |
| --- | ---: | --- |
| Rust unit / account / library / protocol / queue / metadata | 2 + 9 + 7 + 16 + 23 + 8 = **65** | Temporary SQLite and PNG directories, fake gateways, held requests, v1 migration, exclusive database ownership, recovery, quota refresh after 429, credential rotation, uncertain Vibe charges, missing volumes, file replacement and effective model indexing |
| Vitest / Testing Library | **21** in 2 files | Native batch quote display and failure, stale events, XY confirmation failure and resubmission, pagination, stale search and image-specific deletion |
| Static checks | Passed | `rustfmt`, Clippy with warnings denied, TypeScript and Vite production build, `git diff --check` |
| Chromium preview | Passed | Mock IPC only. At 920×620 and 1440×920: settings, batch of 8 (208 simulated Anlas), Esc, rejected 42-cell XY, nested confirmation cancellation preserving inputs, then one approved 2×2 sweep (104 simulated Anlas, 4 queue rows). No horizontal dialog overflow; footer visible without scrolling. |
| Tauri 2.13.1 release | Passed | `.app` 21.15 MiB, plist OK, Mach-O arm64, system-only dynamic linkage, ad-hoc signature; `.dmg` 7.73 MiB, `hdiutil verify` VALID |

SHA-256 of this specific DMG (rebuilding may change it): `fcce86a0986bd7e57b908644939a8a9289f3f457837380ae0a4b34ad92d074d4`.

### Reproduce with dependencies already cached

```bash
set -e
pnpm run test
pnpm run build
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo test --manifest-path src-tauri/Cargo.toml --locked --offline
cargo clippy --manifest-path src-tauri/Cargo.toml --locked --offline --all-targets -- -D warnings
CI=true CARGO_NET_OFFLINE=true pnpm tauri build --ci
app='src-tauri/target/release/bundle/macos/NAI Local Studio.app'
plutil -lint "$app/Contents/Info.plist"
file "$app/Contents/MacOS/nai-desktop-studio"
otool -L "$app/Contents/MacOS/nai-desktop-studio"
hdiutil verify 'src-tauri/target/release/bundle/dmg/NAI Local Studio_0.1.0_aarch64.dmg'
git diff --check
```

For the modal smoke test run `pnpm run preview --host 127.0.0.1 --port 4197 --strictPort` after building. Confirm the preview footer is visible and **never enter real credentials**. Use the default recipe, set the batch to 8, open the confirmation and press Esc. In XY enter 21 comma-separated X values with two Y values, check that submit is disabled, then use `5,7` for X. Cancel the spend dialog once, check the same values remain, resubmit and confirm. Verify exactly four jobs. Stop the preview server afterwards.

See [README.md](README.md) for the backup and upgrade procedure. A legacy PNG fingerprint binds on first successful read; the migration cannot prove the file was unchanged before that read.

---

## Historical record — M1–M4 (not the current verification)

<details>
<summary>Original scope, timings, checksums and CI audit</summary>

## 1. Claim & Scope

End-to-end offline verification, static analysis, native macOS `aarch64-apple-darwin` production bundling, and cross-platform Windows/macOS GitHub Actions workflow validation for **NAI Local Studio v0.1.0** (Milestones `M1`–`M4`, Ticket `#06`).

- **Public Testing Seam**: All Rust domain suites execute against `StudioCore` backed by temporary SQLite instances, temporary archive directories, `MemoryCredentialVault`, and deterministic `FakeNovelAiGateway` fixtures (**0 live NovelAI HTTP requests, 0 Anlas spent**).
- **Frontend Testing Seam**: All React 19 / TypeScript UI suites execute in Vitest + Testing Library against typed `StudioIpc` mocks (`@tauri-apps/api/mocks` and `createPreviewIpc`).
- **Packaging Scope**:
  - Bespoke `1024×1024` master icon (`src-tauri/icons/icon.svg`, `icon.png`) and derived Tauri v2 desktop bundle icons (`32x32.png`, `128x128.png`, `128x128@2x.png`, macOS 10-layer `icon.icns`, Windows 6-layer `icon.ico`).
  - Hardened `src-tauri/tauri.conf.json` (`dragDropEnabled: false` for native HTML5 `File` drag-and-drop reverse import on WebView2 & WKWebView; strict CSP blocking remote scripts while permitting `data:`/`blob:` previews; explicit `["app", "dmg", "nsis", "msi"]` bundle targets) and least-privilege `src-tauri/capabilities/default.json`.
  - Cross-platform CI & installer workflows (`.github/workflows/ci.yml`, `.github/workflows/release.yml`) and idempotent publishing helper (`scripts/publish-github.sh`).

---

## 2. Environment & Reproduction Commands

- **Host OS / Arch**: macOS Darwin `arm64` (`aarch64-apple-darwin`)
- **Toolchains**: Rust `stable` (`cargo`, `rustfmt`, `clippy`), Node.js + `pnpm`, Tauri CLI `v2.8+`, Vitest `v4.1.12`, Vite `v8.4.6`, TypeScript `~5.9.3`

### Canonical Full Verification Command

```bash
pnpm test \
  && pnpm build \
  && (cd src-tauri && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test) \
  && CI=true pnpm tauri build --ci
```

---

## 3. Empirical Test & Lint Results

### 3.1 Rust `StudioCore` Suites (`cargo test` — 49/49 Passed, 0 Failed, 0 Anlas Spent)

| Suite Target | Passed | Duration | Verified Domain Invariants |
| :--- | :---: | :---: | :--- |
| `src/lib.rs` (unit tests) | `2 / 2` | `0.00s` | Canonical unique bilingual Danbooru lexicon invariants; `/ai/encode-vibe` multipart JSON field order & deduplicated blob parts |
| `tests/m1_vault_account_tests.rs` | `9 / 9` | `0.01s` | OS Vault token isolation (never written to SQLite or returned over IPC); 7-table schema persistence; stale balance invalidation on failed refresh or cleared token; structured `GuardrailConfirmationRequired` payload |
| `tests/m2_protocol_pricing_tests.rs` | `16 / 16` | `2.11s` | V5 & V4.5 wire JSON parity & integer serialization; Quality Tags, UC Presets, `nsfw` & `fur dataset` injection; V5 quoted `teXt:` extraction; V5 32 freeform coords vs V4.5 6-char 5×5 snapping; V5 Medium fixed settings & auto-promotion to High on **Precise Reference**; Lanczos3 97-bucket V5 center-crop & 3-bucket V4.5 black-margin fit; Alpha LSB stealth scrubbing; MessagePack stream & ZIP fallback; exact Opus / **Usage Battery** / `+5` Precise Reference / `+2` Vibe pricing & token-bound **Anlas Guardrail** |
| `tests/m2_vibe_metadata_archive_tests.rs` | `8 / 8` | `0.12s` | Permanent `(image_sha256, model, params_sha256)` SQLite Vibe deduplication & concurrent request coalescing; multi-vibe strength normalization; `.naiv4vibe` / `.naiv4vibebundle` / PNG `naidata` round-trip & unsafe thumbnail/ID rejection; metadata fallback across `tEXt`, `zTXt`, compressed `iTXt`, EXIF `UserComment`, and column-major Alpha LSB `stealth_pngcomp`; reverse import auto-tag stripping; verbatim open-folder PNG archive & `reindexArchive` recovery |
| `tests/m2_library_tags_xy_tests.rs` | `7 / 7` | `0.14s` | SQLite CRUD & nested/cycle-safe expansion for **Snippets**, **Character Cards**, and `__name__` **Wildcards**; offline CN/EN tag ranking + CJK UTF-16 `/suggest-tags` threshold fusion; `Cmd/Ctrl + Up/Down` `weight::tag::` step editing & unwrap at `1.0`; **XY Matrix Sweep** `1..=40` bounds, shared seed lock, 39-char `…` header truncation, and composite grid PNG rendering |
| `tests/m2_queue_integration_tests.rs` | `7 / 7` | `0.16s` | Opus `0-Anlas` batch wildcard expansion, live `DenoisingFrame` streaming & verbatim PNG archiving; Guardrail spend-token blocking/release; `429` rate-limit retry vs paid `5xx`/network drop transition to `MaybeProcessed` (zero double-billing); SQLite crash recovery, pause/resume/cancel; end-to-end `2×2` **XY Matrix Sweep** cell + composite sheet archival |
| **Total** | **`49 / 49`** | **`2.54s`** | **100% green, 0 warnings, 0 network calls** |

### 3.2 Rust Formatting & Static Analysis
- `cd src-tauri && cargo fmt --check` $\rightarrow$ **Exit 0** (`0` formatting diffs).
- `cd src-tauri && cargo clippy --all-targets -- -D warnings` $\rightarrow$ **Exit 0** (`0` warnings across lib, binary, and all 5 integration test targets).

### 3.3 Frontend TypeScript & Vitest Suites (`pnpm test` & `pnpm build`)
- `pnpm test` (`vitest run` v4.1.12): **`2 / 2` test files passed, `15 / 15` tests passed** (`5.71s`):
  - `src/__tests__/topbar-vault.test.tsx`: Vault modal token lifecycle, masked `pst-••••` status, subscription & V5 **Usage Battery** rendering, archive folder picker, and **Anlas Guardrail** toggle persistence.
  - `src/__tests__/workbench-workflows.test.tsx`: V5/V4.5 adaptive Left Inspector & Medium-to-High **Effort Mode** promotion notice, bilingual CN/EN tag autocomplete + `Cmd/Ctrl + Up/Down` weight shortcuts, 2D spatial Character Stage (32 V5 freeform / 6 V4.5 5×5-snapped), **Anlas Guardrail** itemized confirmation modal flow, **Generation Queue** / Library (**Snippets**, **Character Cards**, **Wildcards**) / **XY Matrix Sweep** workflows, Fullscreen Gallery filtering, and drag-and-drop PNG/Vibe reverse import + undo.
- `pnpm build` (`tsc --noEmit && vite build` v8.4.6): **Exit 0** (`0` TypeScript errors, `1707` modules transformed in `85ms`):
  - `dist/index.html` (`0.53 kB`, gzip `0.32 kB`)
  - `dist/assets/studio-Bqe-2efq.svg` (`0.80 kB`, gzip `0.42 kB`)
  - `dist/assets/index-DYJ7HFyw.css` (`29.23 kB`, gzip `6.55 kB`)
  - `dist/assets/index-D17IWaQ8.js` (`354.94 kB`, gzip `110.71 kB`)

---

## 4. Native macOS Production Bundle & Cross-Platform CI Verification

### 4.1 Local macOS `arm64` Bundle (`CI=true pnpm tauri build --ci`)
- **Application Bundle**: `src-tauri/target/release/bundle/macos/NAI Local Studio.app` (`20.63 MiB`)
  - Executable `Contents/MacOS/nai-desktop-studio`: `Mach-O 64-bit executable arm64` (`20 MiB`).
  - Dynamic Library Audit (`otool -L`): Links exclusively to Apple system frameworks (`AppKit`, `Security`, `WebKit`, `CoreGraphics`, `Foundation`, `libSystem.B.dylib`) with **zero external Homebrew/third-party `.dylib` dependencies** (SQLite is statically bundled via `rusqlite/bundled`; TLS uses `rustls-tls`).
  - Bundle Plist (`plutil -lint Contents/Info.plist`): **`OK`** (`CFBundleDisplayName = "NAI Local Studio"`, `CFBundleIdentifier = "com.cyhm.nai-desktop-studio"`, `CFBundleShortVersionString = "0.1.0"`, `CFBundleIconFile = "icon.icns"`, `LSApplicationCategoryType = "public.app-category.graphics-design"`, `NSHighResolutionCapable = true`).
  - Embedded Retina Icon (`Contents/Resources/icon.icns`): `413,385 bytes` (`16×16` through `512×512@2x` `1024×1024` RGBA).
- **Disk Image Installer**: `src-tauri/target/release/bundle/dmg/NAI Local Studio_0.1.0_aarch64.dmg` (`7.64 MiB`, UDIF zlib-compressed)
  - Checksum Integrity (`hdiutil verify`): **`VALID`** (MBR CRC32 `$8018AB68`, Apple_HFS CRC32 `$50737903`, Whole-Image CRC32 `$946615C6`).

### 4.2 Windows Installer CI & Helper Script Verification
- `.github/workflows/ci.yml` & `.github/workflows/release.yml`: Parsed and validated cleanly via YAML schema check; `release.yml` runs isolated frontend (`pnpm test`) and Rust (`cargo test --manifest-path src-tauri/Cargo.toml`) steps so Windows PowerShell never masks a non-zero test exit code, builds `x86_64-pc-windows-msvc` (**NSIS `*-setup.exe` + WiX `*.msi`**) on `windows-latest` and `aarch64-apple-darwin` (**`*.dmg` + `*.app`**) on `macos-latest` under `permissions: contents: read`, and uses a single downstream `publish` job (`needs: bundle`, `if: startsWith(github.ref, 'refs/tags/v')`, `permissions: contents: write`) to publish all Windows & macOS installers atomically to GitHub Releases without parallel matrix race conditions.
- `scripts/publish-github.sh`: Validated with `bash -n`, the 24-assertion adversarial probe suite, and additional recursive/token probes, confirming dirty-tree blocking, recursive `:(glob)**/{HANDOFF.md,.env,.env.*,*.sqlite,*.sqlite3,*.db}` blocking, tracked `pst-...` Persistent API Token leak rejection (with output redaction), strict `gh auth status` & `gh api user` verification when `origin` is absent, URL credential redaction, separate `git push` / tag push execution, and `gh workflow run release.yml` dispatch.

---

## 5. Edge Cases & Platform Caveats Surfaced

1. **WebView File Drag-and-Drop Interception**: Tauri v2 enables native OS drag-drop interception (`dragDropEnabled: true`) by default, which suppresses standard HTML5 `DragEvent.dataTransfer.files` inside WebView2 (Windows) and WKWebView (macOS). Explicitly setting `"dragDropEnabled": false` on the `"main"` window in `src-tauri/tauri.conf.json` preserves full window-wide HTML5 `File` drop reverse import for PNGs and `.naiv4vibe` bundles.
2. **Headless macOS DMG Creation (`CI=true`)**: `tauri-bundler`'s `bundle_dmg.sh` invokes Finder via AppleScript to position DMG icons unless `CI=true` is present in the environment (which passes `--skip-jenkins`). In SSH, CI runners, or background terminals without Finder Automation permission, Finder times out with `AppleEvent (-1712)`. Setting `CI: 'true'` in `.github/workflows/release.yml` and documenting `CI=true pnpm tauri build` makes DMG creation deterministic in headless sessions.

---

## 6. Verdict

The original M1–M4 audit recorded 49 Rust and 15 Vitest passes. See the review section above for current results and limits.

</details>
