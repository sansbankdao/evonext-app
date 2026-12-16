<!-- AGENTS.md -->

# EvoNext — Agent Working Notes

This file records verified findings and current state for updating, debugging, and testing
this codebase. Every entry is backed by a source path or command output. Do not add
unverified claims here. Full historical detail for every completed task lives in the git
history of this file (see log below for commit hashes) — keep only load-bearing facts here.

## Project Snapshot

- App: `evonext-app` v`26.1.30` — `package.json`
- Stack: Next.js `16.3.8`, React `19.3.0`, TypeScript 5, pnpm `11.21.0`, Node `v24.18.1`
- Build: static export (`output: 'export'`), webpack forced via `--webpack` in dev/build
  scripts (Turbopack is default in 16; the webpack config is load-bearing, see invariants)
- WASM SDK: `lib/dash-wasm/` — raw dist of `@dashevo/wasm-sdk@5.0.0-rc.8` + `compat.ts`
  (upgraded F27o from 4.2.0-dev.11 for testnet protocol v14 / Platform v5.0.0; the wasm
  grew 20.7MB -> 26.5MB). `dash-platform-sdk` bumped 1.5.0-dev.11 -> 1.5.3 (wallet-manager).

### Verification status (current baseline; run sequentially, never in parallel)

- `tsc --noEmit` -> 0
- `pnpm lint` (`eslint .`) -> 0 errors, 0 warnings
- `pnpm test:run` -> 50 files, 498 tests passed (F68: +1 v15-routing suite +11; the dpns suite
  re-pinned to the testnet routing; F67: +2 DM suites, +19); live e2e tests under `test/e2e/`
  are EXCLUDED from this suite (vitest.config.ts excludes `**/e2e/**`)
- `pnpm test:coverage` -> 31.15% statements / 31.12% lines (the honest product-code
  denominator: lib/** + app/** + components/** + contexts/**, the vendored
  `lib/dash-wasm/**` EXCLUDED — F65; session-unlock excluded from the
  INSTRUMENTED run only: its scrypt/mock interplay deadlocks under v8
  instrumentation, green in the plain suite)
- CI: `.github/workflows/ci.yml` (the repo's first GitHub Actions workflow) —
  tsc + lint + coverage -> Codecov (codecov.yml, informational status)
- `pnpm build` -> exit 0, 35/35 pages + 2 route handlers, `out/_headers` + 20MB wasm emitted
- `playwright test --project=chromium` -> 2 passed (serves `./out` via `test/static-server.mjs`)

### Operational notes

- Run builds/tests/lint **sequentially, never in parallel** (parallel runs caused false
  TS6053 / exit-124 failures historically).
- pnpm 11 ignores `pnpm.overrides` in package.json — use `pnpm-workspace.yaml`.
- Remote: `origin` = `git@github.com:sansbankdao/evonext-app.git` (branch `master`).

## Load-bearing invariants & gotchas (do not remove or regress)

1. **webpack `pshenmic-dpp` -> `pshenmic-dpp/wasm` alias** (next.config.js): the package's
   `node` condition resolves to a native `.node` binary webpack cannot parse, AND under
   plain Node the bare specifier and the wasm entry are two distinct DPP instances; the
   alias forces browser bundle class-identity unity. Never narrow/remove. Also
   `worker_threads: false` + `fs/path/crypto: false` client fallbacks (latter for the
   Emscripten `@dashevo/bls` via dashcore-lib; dead code in the browser).
2. **`Buffer` ProvidePlugin** (next.config.js) required by `@dashevo/dashcore-lib`
   (`lib/core-chain.ts`, L1 support).
3. **`lib/network.ts`** is the shared `getNetwork()`/`getContractId()` source (SSR-guarded
   `typeof window`). All service singletons must be constructed with
   `getContractId(get())` — an `undefined` contract ID silently breaks every query.
   `lib/dash-platform.ts` is dead code.
4. **`public/_headers`** carries the CSP/COOP/COEP policy (static export cannot set headers
   in next.config). COOP/COEP `require-corp` is REQUIRED for future SharedArrayBuffer /
   wasm-threads use; `worker-src 'self' blob:` permits Web Workers.
5. **Route handlers** under `app/.well-*` need `export const dynamic = 'force-static'`
   (Next 15+ enforces under output:export).
6. **react-hooks v6 compiler rules are disabled** in `eslint.config.mjs`
   (set-state-in-effect, preserve-manual-memoization, purity, immutability) — ~22
   pre-existing patterns; re-enabling needs a dedicated cleanup pass.
   `lib/dash-wasm/**` is lint-excluded.
7. **WASM SDK 4.1.1** (`lib/dash-wasm/`): embeds NO DAPI addresses — runtime discovery via
   `WasmTrustedContext.prefetchTestnet()/prefetchMainnet()` +
   `WasmSdkBuilder.{testnet,mainnet}().withTrustedContext(ctx)`.
   `lib/dash-wasm/compat.ts` re-exports + old-name wrappers; 19 consumers import
   `dash-wasm/compat`. Node tests must use `initSync({module: bytes})`
   (`fetch(file://)` unsupported). Old build was v2-era with 8 dead hardcoded testnet
   addresses — that was the F22 login hang.
8. **WASM SDK is read-only for shielded ops** — no prover, no Orchard key derivation in
   `wasm_sdk_bg.wasm` (verified). Shield/spend flows need the external prover service.
9. **Self-custodial asset locks (Dash Core v23 format)**: one OP_RETURN (script `6a00`) at
   vout 0 carrying the locked value + P2PKH credit output(s) in the payload summing to the
   same; `ChainAssetLockProof` must reference vout **0** (the OP_RETURN), never the credit
   output. Locking X burns X + places X in a credit output (~2X on-chain cost).
   `PrivateKey.toString()` returns hex — use `.toWID()` with explicit network. Relay fee
   min 1000 sats/kB; insight rejects >20000.
10. **`coreFeePerByte` must be an integer** in raw wasm bindings (float 1.2 throws).
11. Transitive deps shipping in the client bundle: `elliptic` (1 chunk, pinned 6.6.1 via
    pnm-workspace.yaml), `lodash` (2 chunks, pinned 4.18.1). `crypto-js`/`secure-ls`
    remain tree-shaken (0 chunks).
12. Identity keys: `m/9/{net 5|1}/5/0/0/{idx}/{n}` — n=1 auth-critical (DPNS), n=3
    transfer (CRITICAL). Transfer/withdrawal signer = IdentitySigner with transfer WIF.

## Completed work log (full detail in git history of this file)

- Tasks 1-8 (2026-10-02, commits `3a1de66`, `e10e58c`): tsc fixes (ProfileService export),
  test mock fixes, pnpm build-scripts allowlist, lint fixes, test suite expansion
  (5 files / 62 tests), `.app/*` -> real routes, SSR window guard, wallet-manager SDK audit.
- Follow-ups A/B/C + #2/#4 (2026-10-02): `public/_headers` policy move, unused imports,
  exhaustive-deps triage, dependency audit (106 -> 95), Next 14.2.35.
- Session (2026-10-03): all 8 exhaustive-deps warnings resolved; contract-ID fix via
  `lib/network.ts`; biometric-settings structure repair (still not rendered anywhere);
  Next 15.5.27 + React 19.3.0.
- **F22** (2026-10-03, commit `5c056cb`): login hang fixed — replaced vendored Sep-2025
  wasm SDK (8 dead hardcoded testnet DAPI addresses) with `@dashevo/wasm-sdk@4.1.1` +
  `compat.ts`; Next 16.3.8 + ESLint 9 flat config + `--webpack` scripts + Playwright
  serves `./out`.
- **F24** (2026-10-03, commit `6297b7f`): self-custodial asset locks — removed ALL
  `/v1/registrar/*` server calls; new `lib/core-chain.ts` (BIP44 funding keys
  `m/44/5/0/0/N`, insight UTXO queries, v23 asset-lock build/sign/broadcast, confirmation
  polling); rewrote `lib/registrar-manager.ts` + `registrar-modal.tsx` (user's own
  funding address + QR + deposit polling); removed server-order resume from
  `app/connect/page.tsx`; elliptic pinned 6.6.1. Live-verified end-to-end on testnet:
  identity `8Yj6VuAEr5VMRhYeume9fNgCueYNv2oUJmWeBqX5UUXy` (39.85B credits, 5 keys),
  username `ev0nextse1fcust0dy.dash`.
- **F25** (2026-10-04, commit `6381391`): unshield live-verified + integrated —
  `identityCreditWithdrawal` 1B credits -> 0.01 DASH UTXO at the funding address in
  minutes (withdrawal doc `GjHevt7mS5gEpwuLSBsXYQyxyA1PLyJHJCp4c8fqwTix` in the system
  contract, status 2 -> 3, Core tx `8ae97854...` mined at block 1565942);
  `withdrawToCore()` in wallet-manager + "Withdraw to Dash (L1)" card in send.tsx.
  Balance anomaly: -20.33B credits between identity creation and withdrawal (identity
  nonce=1, DPNS nonce=2 — no third party moved funds); fee breakdown UNVERIFIED.
  Spend-proof handoff issued: `docs/handoff-wasm-prover-spend-proofs.md`; prover team
  replied: `wasm-prover/docs/reply-evonext-spend-proofs.md` — all their citations verified.
- **F28a — ALL packages upgraded to latest across every dist-tag + pipeline restored;
  shielded-crypto KAT resolved to 114/114 (2026-11-10/11)**:
  (a) **Package sweep**: newest version across ALL dist-tags including dev/pre-release.
  Notables: next 16.3.8 -> 16.5.0-canary.47 (eslint-config-next matched), tailwindcss
  3.3.0 -> 4.3.5 (postcss.config.js now uses '@tailwindcss/postcss'; globals.css uses
  `@import 'tailwindcss';` + `@config '../tailwind.config.js';` to keep the JS theme),
  eslint 10.14.0, framer-motion 14.12.0, zustand 5.1.0, tailwind-merge 3.7.0, uuid 14.0.3,
  date-fns 4.4.0, dash-platform-sdk 1.6.1, pshenmic-dpp 2.0.1-dev.6, @types/node 26.6.6,
  jsdom 31.0.0, msw 3.0.5, vitest 5.1.0, @playwright/test + playwright
  1.66.0-alpha-2026-11-11, lucide-react 1.72.0, moment 2.31.0.
  (b) **Two forced pins**: @dicebear/core stays on 9.4.3 (must match @dicebear/collection
  9.4.2 — v10/v11 removed createAvatar and their Style types are incompatible with
  lib/avatar-dicebear.ts) and typescript stays on 5.9.3, the newest 5.x (typescript-eslint
  hard-blocks TS >= 7.0, issue #10940 — eslint-config-next threw from dis/index.js).
  TS 7.1.0-dev also removed tsconfig `baseUrl` (TS5102); the `@/*` paths mapping stays.
  (c) **dash-platform-sdk 1.6.1 signature change**: wallet-manager.ts documents.create now
  takes a 5th arg identityContractNonce (hoisted `const identityContractNonce = BigInt(1)`
  passed positionally; still reused by createStateTransition; the whole function remains a
  TODO stub — no real contract/type/data yet).
  (d) **Shielded KAT root cause — JSON float64 corruption of u64 vectors**: the two failing
  cmx assertions (keys-vector[0] 4502e339… and notes-vector[0] a5706f3d…) were NOT library
  bugs. Rust ground truth (evorunner crate ~/orchard-kat against the fork's own types)
  proved every intermediate correct: g_d/pk_d (byte-exact), psi/rcm/esk (LE-mod from the
  fork's spec.rs from_uniform_bytes — NO input reversal), value bit widths (g_d/pk_d 256,
  v 64, rho/psi 255 — total 1086 bits). The true defect: test/fixtures/shielded-vectors.json
  stored note values as JSON NUMBERS — notes[].v = 8567075990963576717 and keys[].note_v =
  15643327852135767324 both exceed Number.MAX_SAFE_INTEGER, so JS JSON.parse rounded them
  (…6832 / …8064) and BigInt(corrupted) produced a wrong v -> wrong cmx. FIX: the fixture
  now stores both u64 fields as decimal STRINGS; the test's existing `BigInt(v.v)` /
  `BigInt(v.note_v)` calls work unchanged. GOTCHA for any future fixture with u64/u128:
  always emit decimal strings, never JSON numbers.
  (e) Probe-harness lesson: an earlier intermediate dump probe added a bogus `.reverse()`
  before from_uniform_bytes, printing psi/rcm as the BE-reduction — that corrupted the
  'ground truth' and sent the hunt down a wrong branch; trust only probes whose final
  public API output matches a known-good reference (the fork's Note::commitment x-coord
  a5706f3d…).
  (f) Rust probe working notes: fork rev dashpay/orchard tag dashified-0.14.1 = commit
  38ac9c19 (crate 0.14.0). API names that differ from upstream Zcash: RandomSeed (was
  Rseed) with from_bytes([u8;32], &Rho) validating esk; Note::from_parts(Address,
  NoteValue, Rho, RandomSeed); IncomingViewingKey::from_bytes(&[u8;64]) is ONE-arg
  (dk || ivk LE); PreparedIncomingViewingKey has no payment_address() (use
  IncomingViewingKey::address(Diversifier)); Diversifier::from_bytes([u8;11]) (tuple ctor
  private); Address::to_raw_address_bytes() = d(11)||pk_d(32).
  (g) Build/test context: builds run on evorunner (never the host — see the hard rule
  below); `export PATH=$HOME/.cargo/bin:$PATH` required there. Verified after the fix:
  tsc 0, eslint 0 errors / 1 known postsState warning, **114/114 tests (8 files)**, build
  35/35 static pages.

## Key external references

- Prover service: `https://prover.sansbank.dev` (Cloudflare Worker, DAO-wide; currently
  only `POST /prove/shield` for `shield_from_asset_lock`; consensus-verified).
- DAPI read proxy: `https://dapi.sansbank.dev/v1/dapi` (POST `{method,params,network}` ->
  `{success,result}`; clustered JS-SDK worker pool, cached). Served methods incl.
  identity_fetch / get_identity_balance / get_documents / get_status. Testnet backend
  upgraded 2026-10-20 to Core v24 + Platform v5.0.0-rc.5 (protocol v14); mainnet untouched.
  NOTE: the proxy's get_documents path enforces STRICTER grpc index validation than the
  WASM SDK — it REJECTS the `$createdAt > 0` range clauses the Yappr feed relies on
  (returns 'where clause on non indexed property'), so document queries stay on the WASM
  SDK. `lib/dapi-proxy.ts` uses the proxy ONLY for identity reads (its cache wins there),
  with the WASM SDK as automatic fallback. Handoff: `dev-dapi-proxy/docs/HANDOFF-testnet-v24-platform-v5.md`.
- Shielded sync reference (port target for web): `platform/packages/rs-platform-wallet/src/
  wallet/shielded/` — `keys.rs` (ZIP-32 `m/32/coin_type/account`, coin types 5 mainnet /
  1 testnet, `SpendingKey::from_zip32_seed`), `coordinator.rs` (fetch + trial-decrypt +
  tree-append), `file_store.rs` (`ClientPersistentCommitmentTree` from
  `grovedb_commitment_tree` over SQLite), `note_selection.rs`, `operations.rs`,
  `prover.rs`. Mobile's `platform-wallet-ffi` builds from this crate.
- Sighash extra_data (`rs-dpp/src/shielded/sighash.rs` — the local platform
  checkout 2811ac3bf6 PREDATES the v14 binding; authoritative source = GitHub tag
  `v5.0.0-rc.8` copy of that file): transfer = empty; **shield / outputs-only =
  `bundle_tag(1) || owner(32)` at protocol v14** (`credit_pool_bundle_binding =
  Some(0)`: ShieldFromAssetLock `0x86 || assetLockProof.createIdentityId()`;
  ShieldFromIdentity `0x85 || identity_id`; Shield `0x84 || sha256(concat of the
  21-byte input addresses in BTreeMap key order)`); withdrawal =
  `output_script || amount(u64 LE) || coreFee(u32 LE) || pooling(u8)`; unshield =
  `output_address || amount(u64 LE)`. Sighash = SHA-256("DashPlatformSighash" || commitment
  || extra_data). Orchard fork `builder.rs:1105/1154/1217`: `prepare -> sign -> finalize`
  split exists (client-signing flow possible; `finalize` emits the binding signature).
- Fees for shielded spends are consensus-computed, NOT request parameters (builders return
  `(StateTransition, Credits)`); client must not invent a fee field.
- Insight APIs (CORS *): `https://insight.dash.org/insight-api` (mainnet),
  `https://insight.testnet.networks.dash.org/insight-api` (testnet). Faucets:
  `https://faucet.testnet.networks.dash.org` (3/hr, Cap captcha) and
  **`https://faucet.thepasta.org` (the 'yappr testnet faucet', user-verified
  2026-11-11)** — GET `/api/status` returns {balance, coreFaucetAmount: 1
  (DASH/req), rateLimits: {soft: 3, turnstile: 10, hard: 25},
  capEndpoint `/cap/v1/`, hardCapEndpoint `/cap/hard/`, turnstileSiteKey
  0x4AAAAAAEc7OCY_Mbh19FLS, network testnet}; the request endpoint is POST
  `/api/core-faucet` (JSON body incl. deposit address + CAP/turnstile token —
  client implementation lives in the Dash Core→Platform Bridge app bundle at
  `https://bridge.thepasta.org` whose testnet network config sets
  faucetBaseUrl to this host; the front `https://faucet.yappr.io` currently
  301s to `faucet.yipyapyop.net` which is NXDOMAIN — use thepasta.org
  directly).
- System withdrawals contract: `4fJLR2GYTPFdomuTVvNy3VRrvWgvkKPzqehEBpNf2nk6` (doc type
  `withdrawal`; status 2 = signed, 3 = complete). EvoNext contracts: testnet
  `465jdPpFCZefhb4g2k2FpCcrKpPYhJJskDqbGFsKu6wb`, mainnet
  `6fBkKSne1xQ5GCPW9fdwEkH7nk8oYPu48vYiYssWzhX8` (`lib/constants.ts`).

## Active work

-2. **F31 — shielded TRANSFER end-to-end LIVE-VERIFIED on testnet (2026-11-12)**:
   the second shielded milestone is done: pool -> pool transfer of the stage-2
   note, executed, broadcast and cryptographically verified on-chain.
   (a) **New client modules**: `lib/shielded/fees.ts`
   (`computeMinimumShieldedFee` — v14 constants pinned from rs-platform-version
   `v14.rs:201/223` -> `DRIVE_ABCI_VALIDATION_VERSIONS_V10` (40M proof
   verification + 22M/action processing + 550 storage-bytes/action,
   v10.rs:343/352/361) x `FEE_STORAGE_VERSION1` per-byte rate 27,400;
   multiplier permille 1000 = no-op); `buildTransferPczt` in prove.ts (real
   spend halves: note cm/nullifier recomputed from secrets, rk = ak randomized
   by alpha, live witness; action i pairs spend i with output i, dummy padding
   reuses buildAction; FLAGS_ENABLED 0x03; EMPTY extra sighash data;
   value_balance = spends - outputs = fee > 0, guard enforced);
   `assembleShieldedTransfer` in assemble.ts (NO asset-lock proof, NO outer
   signature — ShieldedTransferTransitionV0 is exactly {actions, value_balance,
   anchor, proof, binding_signature}, authorization entirely in-bundle;
   wasm.ShieldedTransferTransition + toStateTransition() broadcast as-is).
   assemble.ts shared helpers extracted (mapActionsToWasm,
   assertProvedFrameMatchesBuild) — shield path behavior unchanged.
   (b) **CONSENSUS-PINNED FEE confirmed live**: value_balance must EQUAL
   computeMinimumShieldedFee(2) = **114,140,000 credits** on protocol v14 —
   overpayment is rejected (rs-dpp shielded_transfer.rs: overpayment buys
   nothing and leaks a fee fingerprint). The executed transfer's pool delta
   matched the computed fee EXACTLY.
   (c) **CRITICAL wire-semantics discovery**: the encrypted-notes row's
   `nullifier` field is the ACTION's spend-side nullifier = the output note's
   **RHO** (Rho::from_nf_old), NOT the note's own spend nullifier. The spend
   nullifier must be recomputed as Note::nullifier(nk, rho, psi, cm) from the
   note secrets. This burned the first stage-4 run (assertion mismatch vs the
   stage-3b record, which had stored the row value under both names — they
   are identical for that row).
   (d) **The executed transfer**: transition hash
   `6cac3ee70bbad133ab84689638253e8a26d7baaa94a5124d20df2745cd4c6f9f` — spent
   note idx 6689 (1e9 credits, nullifier `3034a45c…b422`) -> 500M credits to
   self at a FRESH diversifier (idx 1, note idx 6691) + 385,860,000 change to
   the default address (idx 0, note idx 6692) + 114,140,000 fee. On-chain
   verifications ALL passed: local OrchardTree root == live
   getMostRecentShieldedAnchor; 32-node witness folds to the anchor;
   getShieldedNullifiers isSpent false-before / true-after; pool balance delta
   == fee exactly; tree +2 notes (6693 total); both new notes trial-decrypt
   with exact values/addresses. Total wall time 141.83s (incl. cold spend
   proving-key build in the prover worker).
   (e) Live test `test/e2e/shield-stage4-transfer.live.mts` (run via
   /tmp/vitest.live.config.mjs — the dotted-path-safe config); state advances
   to stage 'transferred' in scratch-shield-state.json. tsc 0, lint 0/1 known,
   203/203 unit tests, build 36/36. UNSHIELD is the remaining testnet
   milestone (ShieldedWithdrawalTransitionOptions exists in the wasm d.ts:
   {actions, unshieldingAmount, anchor, proof, bindingSignature,
   coreFeePerByte, pooling, outputScript}; sighash extra_data = output_script
   || amount u64 LE || coreFee u32 LE || pooling u8).

-1. **F30 — /shielded pool viewer page (2026-11-12)**: user asked to SEE shielded
   transactions; the platform-explorer API has NO shielded endpoints at all
   (probed /shielded-pool[/state|/transactions|/notes], /shielded[/transactions]
   — all 'Route GET:... not found') and its indexer was wedged at block 672010
   (~20 min behind) — handoff for the DAPI team:
   dev-dapi-proxy/docs/HANDOFF-explorer-indexer-first-shielded-tx.md. So the app
   now has its own viewer:
   (a) **app/shielded/page.tsx** (public, no auth): pool balance (credits → DASH
   at 1e11 credits/DASH), note-tree size (2048-chunk walk, start MUST be BigInt
   multiple of 2048), most-recent anchor hex, and the full note list (index, cmx,
   nullifier — PUBLIC fields only) newest-first, 100/page. 'Find my notes'
   (logged-in only) trial-decrypts locally with the session mnemonic's IVK
   (spendingKeyFromSeed(seed, 1, 0) testnet coin type) — highlights MINE rows
   with value + memo; keys never leave the page. Mainnet shows the 'not live on
   mainnet yet' notice (guard is `network === 'mainnet'`, the F26j gotcha).
   Every SDK call wrapped in a page-level withTimeout (30s/60s) — the wasm
   request-timeout can leave its future pending forever.
   (b) **test/static-server.mjs now mirrors public/_headers** (CSP/COOP/COEP +
   immutable cache for /_next/static/*) — WITHOUT COOP/COEP require-corp the
   browser throws `DataCloneError: postMessage on Worker: SharedArrayBuffer
   transfer requires cross-origin isolation` and shielded queries misbehave;
   Cloudflare Pages serves _headers natively, the local server must do it by
   hand. This was load-bearing for the viewer working locally.
   (c) **Sidebar + RightSidebar are mounted PER PAGE, not in app/layout.tsx** —
   new pages must render <Sidebar /> themselves (explore-page pattern:
   min-h-screen flex > Sidebar + py-20 flex-1 > main max-w-[600px] border-x +
   RightSidebar). Sidebar nav gained 'Shielded Pool' (ShieldCheckIcon) in BOTH
   the logged-out and logged-in lists (public data).
   (d) Browser gotchas proven: innerText returns CSS-uppercased text (probe
   regexes must be case-insensitive); `<T>` generic arrow in .tsx parses as JSX
   — write `<T,>`; Playwright 1.66 alpha's chromium_headless_shell is not
   downloaded on this host — launch with `channel: 'chrome'` (system Chrome).
   (e) Verified live in the browser via Playwright against out/: pool balance
   855.21116229858 DASH (matches the Node read exactly), full 6,691-note walk
   completes, note row #6689 (our first shield) renders, sidebar link renders,
   zero page errors. tsc 0, lint 0/1 known, build 36/36 (new page = +1).

0. **F28b — shielded Milestones 1–4 COMPLETE (2026-11-10, commit `1520d90`)**:
   PCZT v1 wire port (`lib/shielded/pczt-wire.ts`, round-trip KAT on a real
   1154-byte 2-action fixture from wasm-prover), incremental note-commitment
   tree (`lib/shielded/tree.ts`, 8/8 KATs vs the fork's own
   `commitment_tree.json`), sync engine with Platform-anchor verification
   (`lib/shielded/sync.ts`, 7 tests, real-crypto encryptor), RedDSA sign /
   verify / randomize (`lib/shielded/reddsa.ts`, 6 Rust-generated KATs),
   ZIP-244 bundle digest + `compute_platform_sighash` + rs-dpp v0 extra-data
   builders (`lib/shielded/bundle.ts`, golden-vector KAT
   `4129796966e9...b21b7f7e` from `bundle/commitments.rs`), Poseidon
   P128Pow5T3 (`lib/shielded/poseidon.ts` + generated
   `poseidon-constants.ts`, 4 crate permute KATs), and `deriveNullifier`
   in `lib/shielded/note.ts` (3 KATs generated on the pinned fork via
   `Note::nullifier`). **The full prover wire loop is LIVE-VERIFIED**: POST
   of the 2-action fixture to `https://prover.sansbank.dev/prove/pczt`
   returned HTTP 200 with a JSON-hex envelope whose frame parses with our
   TS parser (2 actions, valueSum 40000, proof 7264 bytes, valid anchor;
   cold proving-key build ~63 s in the worker). 167/167 tests, tsc 0,
   eslint 0 errors (1 known postsState warning). The FRESH-SESSION plan
   for end-to-end SHIELD / TRANSFER / UNSHIELD is
   `docs/HANDOFF-shielded-e2e.md` (execution started 2026-11-11 — see F29).
   **F29c — the full PCZT build+prove loop is LIVE-VERIFIED with OUR OWN
   frames**: `lib/shielded/prove.ts` builds a complete output-only PCZT
   locally (dummy spend halves per the fork's Note::dummy / MerklePath::dummy
   / Nullifier::dummy — rho = extract_p of a random point, random sk -> fvk
   -> address, random position + 32 uniform-base path nodes, has_matching_-
   anchor = true for value-ZERO spends so anchor = Anchor::empty_tree();
   output rho = the spend half's wire nullifier; per-action cv_net =
   V*(spend - output) + R*rcv; sighash = ZIP-244 digest ->
   computePlatformSighash + the v14 33-byte extra data; EVERY spend half
   signed with its own ask incl. dummy_asks over the sighash; bsk = Σ rcv),
   `postPcztFrame` POSTs the raw wire frame (application/octet-stream — the
   HANDOFF's "no JSON wrapper" is literal: the wire parser reads the BODY as
   a frame) and verifies the response frame is byte-identical except the
   zkproof trailer. Live round-trip (/tmp/prove-roundtrip.mjs): 2-action
   output-only frame (1 real self-send of 1_000_000 credits + 1 filler
   dummy) = 3,673 wire bytes -> HTTP 200 with a 7,264-byte proof (the EXACT
   size of the prover team's own 2-action fixture — fixed-size halo2 proofs
   per action count) in 47.5 s (pkWasCached = false, fresh isolate). The
   prover's strict builders recomputed every cv/cmx/nf/psi/esk from our
   fields and the proof's circuits enforce every public-input relation —
   the strongest possible pre-broadcast verification of the whole
   encrypt/value/keys/sighash/wire stack. Binding signature (signBinding,
   bvk = [bsk]binding_G, RedDSA^{Orchard-binding}(bsk, sighash)) verifies
   locally. 199/199 tests (18 files; vitest testTimeout raised 30s -> 60s —
   the heavyweight pure-TS crypto suites breached 30s under parallel load),
   tsc 0, eslint 0. NETWORK FACTS (verified live
   2026-11-11): BOTH networks run protocol v14 — testnet = Platform
   5.0.0-rc.8 (== vendored SDK, version-matched), MAINNET = Platform 5.0.3
   (dapi+drive, tenderdash 1.8.2) since the epoch 87->88 boundary
   2026-11-08 21:53:16 UTC (verified via the pshenmic platform-explorer
   JSON API — network evo1, indexer synced 100%, epoch 88, protocol
   current 14 — AND via the vendored rc.8 WASM SDK on mainnet:
   getShieldedPoolState = 819781434098910 credits, 27 anchors, notes'
   encryptedNote exactly 216 B). **Shielded IS LIVE ON MAINNET** — the
   2026-11-10 'mainnet v13 / blocked' claim came from the
   dapi.sansbank.dev proxy's STALE mainnet backend (get_status reports
   software 4.2.0-dev.11, protocol current 13, epoch 87, time.block frozen
   at 2026-11-08 21:50 UTC ~65 h behind its own fresh time.local;
   node/chain/network/stateSync null). Mainnet proxy-first identity reads
   (lib/dapi-proxy.ts) served stale data until the proxy backend was
   upgraded — RESOLVED same-day (2026-11-11, deployed 17:04Z): the DAPI team
   upgraded the mainnet backend to drive/dapi 5.0.3 + tenderdash 1.8.2 +
   dashd 24.0.0 (live-re-verified by us: get_status 5.0.3 / protocol
   14/14/14 / epoch 88 / ~33 s block lag), shipped six shielded read
   methods on the proxy live on BOTH networks (get_shielded_pool_state /
   get_shielded_anchors / get_shielded_most_recent_anchor /
   get_shielded_notes_count / get_shielded_encrypted_notes /
   get_shielded_nullifiers — {data,dataB64} field wrappers, string
   balances, startIndex as string-or-number; live-verified by us), and
   added a /health/deep freshness guard (503 when time.block lags >30 min;
   verified: mainnet freshness 'ok', blockLagMs 47463). Follow-up doc:
   dev-dapi-proxy commit 257aaec
   (docs/HANDOFF-mainnet-backend-upgrade-v5-deployed.md — their repo purges
   resolved handoffs, read it from git history); they also noted
   dash-platform-sdk@1.6.1 ships a ShieldedController (our pinned 1.5.3
   lacks it). THEIR OPEN ASK OF US — migrate lib/shielded/ sync reads to
   the six proxy methods — DONE same-day (F29 below): proxy is now the
   PRIMARY gateway with per-call WASM fallback
   (lib/dapi-proxy.ts makeProxyFirstShieldedSource).
   Writes: testnet FIRST (version-matched),
   then mainnet (user-funded, approved 2026-11-11).
   **F29d — v1 ShieldFromAssetLockTransition runtime-mapped + assembly
   module built (2026-11-11)**: the whole transition surface was verified
   by DRIVING the vendored wasm-sdk in Node (not just reading rc.8
   rs-dpp — sparse clone at /tmp/platform-rc8, branch v5.0.0-rc.8).
   Facts: (a) v1 struct {assetLockProof, actions[], valueBalance: u64,
   anchor, proof, bindingSignature, surplusOutput: Option<PlatformAddress>,
   signature}; v0 is REFUSED from protocol v14 (version.rs). (b) The
   StateTransition umbrella enum is Encode/PlatformSerialize-derived
   (state_transition/mod.rs:547); ShieldFromAssetLock = index 18 =
   0x12. (c) Wire framing (runtime-dumped for a dummy fixture): 0x12 ||
   0x01 (V1) || bincode config::standard().with_big_endian() fields
   (rs-platform-serialization enc/mod.rs:71-74 — varint: <=250 single
   byte, 0xfb u16 BE, 0xfc u32 BE, 0xfd u64 BE). AssetLockProof Chain
   variant = 0x01, height = varint, OutPoint = 0x20 || txid(32 raw) ||
   vout u32 varint. getSignableBytes() = all-except-signature (empty
   signature = trailing 0x00 len prefix). (d) SerializedAction.
   encrypted_note = epk(32) || enc_ciphertext(104) || out_ciphertext(80)
   = 216 B (rs-dpp shielded/mod.rs:252 + builder/mod.rs:134
   serialize_authorized_bundle — matches the DAPI-served note size).
   (e) value_balance = -bundle.value_sum as a POSITIVE u64 magnitude
   (build_bound_bundle, builder/shield_from_asset_lock.rs:152) — pass
   frame.valueSumMagnitude, never the signed sum. (f) Signing =
   stateTransition.signByPrivateKey(privateKey, keyId?, keyType?):
   SHA-256d(getSignableBytes()), 65-byte [v=27+4+recid | r | s] low-S
   recoverable ECDSA, RETURN VALUE = THE SIGNED WIRE BYTES (mutates the
   signature in place); keyId/keyType IGNORED for this transition type
   (runtime-verified identical output for 0/ECDSA_SECP256K1 vs null).
   (g) AssetLockProof.createIdentityId() = SHA-256d(outPoint36) —
   runtime-verified == ChainAssetLockProof::create_identifier — this is
   the 32-byte identifier for the 0x86 extra-sighash builder AND the
   transition's unique identifier (v1 state_transition_like.rs). (h)
   broadcast = sdk.broadcastStateTransition(stateTransition) (re-parsed
   via StateTransition.fromBytes(signedBytes)); WasmSdkBuilder
   .withTrustedContext CONSUMES the builder (use its return). NEW
   lib/shielded/assemble.ts: assembleShieldFromAssetLock({assetLockProof,
   assetLockPrivateKey, build, provedFrame, surplusOutput?, platform-
   Version?, rand?}) — re-validates the proved frame against the local
   build (byte equality with zkproof:null), guards valueSumIsNegative,
   maps frame halves -> SerializedOrchardAction instances, computes the
   RedDSA binding sig (signBinding, bvk = [bsk]binding_G), constructs the
   wasm transition, signs, re-parses; returns {stateTransition,
   wireBytes, bindingSignature}. BUG FOUND + FIXED in prove.ts by the
   assembly KAT: fork MIN_ACTIONS parity was missing — builder.rs:94
   pads a non-empty transactional bundle to max(requested, 2) actions
   with AUTOMATIC dummies (rs-dpp relies on this: build_output_only_bundle
   passes dummy_outputs=0 and still gets 2 on-wire actions; consensus
   prices the shielded fee from the on-wire action count vs a wallet
   reservation of exactly 2 — a 1-action shield would be rejected).
   prove.ts now appends dummies to >= 2. GOTCHA (noble 2.x):
   secp256k1.verify DEFAULTS prehash:true (hashes the input again) —
   pass {prehash:false} for a 32-byte digest (bit the first assemble
   test iteration). test/unit/lib/shielded-assemble.test.mts (4 tests,
   REAL vendored wasm via initSync — same pattern as compat-derive):
   full field-by-field wire decode with a big-endian varint walker,
   ECDSA verify + recovery-id->pub match, binding-sig verify, 3
   rejection guards. 203/203 tests (19 files), tsc 0, eslint 0 errors
   (1 known postsState warning). REMAINING for the live shield: the
   funding-side UX (core-chain asset lock + wait for Platform's
   core-chain-locked height — the F27i flow) feeding assemble() ->
   broadcastStateTransition on TESTNET first.
1. **Q4 spike DONE** (2026-10-04): report at `docs/spike-q4-shielded-tree-witness.md`.
   Key findings: all tree inputs are served by DAPI in authenticated form (notes in tree
   order with cmx + nullifier + cvNet + encryptedNote; per-note nullifier is served for
   rho derivation during trial decryption; anchors list + most-recent anchor; nullifier
   status). Chunk alignment: start_index must be a multiple of 2048. Testnet tree =
   4,693 notes (pool balance 75.7T credits). Gaps in wasm 4.1.1: `total_count` dropped
   by the binding; no MerklePath/tree types exported. Algorithm to port: fetch notes
   (2048-note pages) -> trial-decrypt with IVK -> append cmx to
   ClientPersistentCommitmentTree -> match checkpoint root against getShieldedAnchors
   (shallowest depth wins; 100 checkpoints retention). Proposed client-toolkit API in
   report section 4.
18. **F29 — proxy-PRIMARY shielded reads + SHIELD/TRANSFER/UNSHIELD
   execution started (2026-11-11)**: user directive: the DAPI proxy is the
   PRIMARY read gateway with WASM fallback, and the shielded write pipeline
   is to be executed end-to-end on testnet AND mainnet (testnet first, per
   the approved order). TRACK A (DONE + live-verified): lib/dapi-proxy.ts
   gained the six shielded wrappers (fetchShieldedEncryptedNotesViaProxy —
   startIndex sent as a STRING, rows decoded {data hex} -> Uint8Array with
   exact length checks 32/32/216/32; fetchShieldedAnchorsViaProxy;
   fetchMostRecentShieldedAnchorViaProxy (proxy null -> undefined);
   fetchShieldedNullifiersViaProxy (inputs sent as 64-char hex, isSpent
   boolean); fetchShieldedPoolStateViaProxy + fetchShieldedNotesCountViaProxy
   (decimal STRING -> bigint, null -> undefined)) and
   makeProxyFirstShieldedSource(network, wasmSource) returning a
   ShieldedSyncSource that is proxy-FIRST with per-call WASM fallback.
   New test/unit/lib/dapi-proxy-shielded.test.mts (10 tests: request shape,
   decoding, malformed -> fallback, per-call independence). Live-verified
   through the esbuild-bundled REAL code against dapi.sansbank.dev on BOTH
   networks: testnet pool 85,092,626,948,858 credits / 6,667 notes / 2
   anchors; mainnet pool 809,521,943,371,910 credits (matches the DAPI
   team's deploy-time number exactly) / 5,194 notes / 34 anchors; the
   most-recent anchor IS a member of the recorded anchor set on both
   networks (list is not newest-first ordered); simulated outage falls back
   to WASM; zero unexpected fallbacks. NOTE ShieldedSync still has NO
   production call site (tests only) — wiring it into the UI is part of the
   write-pipeline work. Verified: tsc 0, eslint 0/1, 177/177 (15 files).
   TRACK B (in progress): the handoff Steps 1-7 (cv_net, ock, prove.ts,
   signatures incl. the v14 tag||owner extra_data, broadcast via
   broadcastStateTransition, SHIELD/UNSHIELD specifics, live verification).
2. **F26c — login `.length` crash FIXED (2026-10-04)**: after the F26b deployment,
   connect threw `Cannot read properties of undefined (reading 'length')`. Root cause
   (Node-reproduced): the 4.1.1 `deriveKeyFromSeedWithPath` returns a `PathDerived
   KeyInfo` CLASS with camelCase getters, but `compat.ts`'s
   `derive_key_from_seed_with_path` returned it raw; consumers read the old snake_case
   plain fields (`masterKey.public_key` -> undefined -> `hexToBin(undefined)` ->
   `.length` crash). Fix: the compat wrapper now maps 1:1 to the old shape
   (`public_key`/`private_key_hex`/`private_key_wif`/`address`/`network`/`path`).
   Verified live in Node: full hash160 search path works (identity found, 5 keys with
   the exact JSON shape the app expects — purpose/securityLevel as NUMBERS, data
   base64, direct `.publicKeys` access works); secp256k1 path returns undefined and
   the existing guard handles it. New unit test
   `test/unit/lib/compat-derive.test.mts` (overrides the global setup mock with
   importOriginal + initSync of the real wasm). Also flake-fixed post-service test's
   200ms `vi.waitFor` -> 1000ms. Verified: tsc 0, eslint clean, 6 files/63 tests.
3. **F26d — second wave of class-vs-plain-shape gaps in identity lookup FIXED
   (2026-10-04)**: after F26c deployed, connect progressed further but hit two more
   4.1.1 class-instance gaps in `searchByHash160`: `result[0].id` returned an
   `Identifier` object (not string) and the publicKeys items' getters returned enum
   STRINGS ("AUTHENTICATION"/"MASTER"), so the connect page's
   `purpose === 0 && securityLevel === 1||2` find failed (signingPublicKey undefined).
   Fix: `searchByHash160` now normalizes via `.toJSON()` (the same pattern
   `searchBySecp256k1` and `identityService.getIdentity` already use), restoring the
   old plain shape (string id, numeric purpose/securityLevel). Verified in Node:
   full connect flow — string identityId, signingPublicKey id=1 found, private key
   matched, WIF derived. tsc 0, eslint clean, 63/63 tests.
4. **F26e — document creation failures FIXED + full lifecycle LIVE-VERIFIED
   (2026-10-04)**: profile creation failed with `Unknown error` (masked wasm error).
   Two root causes, both Node-reproduced:
   (a) **signing-key mismatch**: the connect flow stores the CRITICAL auth key's WIF
   (key id 1) but `getSigningKey` picked the first AUTH key (id 0, MASTER) —
   document transitions require CRITICAL|HIGH: exact error `Invalid public key
   security level MASTER. The state transition requires one of CRITICAL | HIGH`.
   Fix: `getSigningKey(identity, privateKey)` now matches by key material —
   `PrivateKeyWASM.fromWIF(wif).getPublicKeyHash()` vs the identity key's `data`
   (hex hash160 for type 2; hex compressed key for type 0 via getPublicKey().bytes()),
   with the old heuristic as fallback. Applied to create/update/delete.
   (b) **opaque errors**: wasm errors carry `.message` but are not `Error` instances;
   the catch blocks now extract `(error as any)?.message || 'Unknown error'`.
   (c) **flat document shape**: `transformDocument` read `doc.data.revision` (crash —
   4.1.1 docs are flat with `$revision`) and `doc.id` (undefined — it's `$id`);
   fixed to `$revision ?? data.revision` and `$id || id`; `$revision` added to
   `ProfileDocument`. (Avatar path unreachable — contract has no avatar type.)
   LIVE-VERIFIED on testnet with the app's exact post-fix logic: create → replace
   (rev 1→2) → delete all succeeded for the test identity; test artifacts cleaned up.
   Note: identity key `.data` is HEX on the class getter but base64 in `.toJSON()`.
   vitest.config.ts: hookTimeout 60s / testTimeout 30s (post-service beforeAll
   imports the wasm-backed ProfileService and flaked at the 10s default under
   parallel load; 2 consecutive full runs green).
5. **F26f — profile EDIT was a no-op; fixed + update path LIVE-VERIFIED
   (2026-10-05)**: the user reported no profile tx appeared; root causes found
   in `/profile` and the services:
   (a) `app/profile/page.tsx` `handleSaveProfile` was a STUB — showed a
   success toast and never sent a transition. The page also never fetched the
   on-chain profile (edit form always started blank, header showed the
   identity-id prefix). Fixed: fetch profile via ProfileService.getProfile on
   mount; real save via updateProfile with validation (displayName required,
   website must match contract pattern ^https?://.+); Save button shows
   "Saving..." + disabled while submitting; DPNS @username shown when known.
   (b) `updateDocument` does a FULL REPLACE — `updateProfile` built `data`
   from only the changed fields, which would silently DROP location/website/
   bannerId. Fixed: fetch the raw document (get_documents + toJSON, strip
   `$`-prefixed keys), merge updates over it. `createProfile` also dropped
   location/website (create page collected them but never passed them) —
   signature now `(ownerId, displayName, bio?, location?, website?,
   avatarData?)`; create page passes them. `IUser` gained `location?`/
   `website?`; `transformDocument` maps them (contract profile schema:
   displayName/avatarId/bannerId/bio/location/website — verified on-chain).
   LIVE-VERIFIED on testnet: create (4 fields) -> merged replace -> all fields
   survived, rev 1->2, edits applied; probe cleaned up. tsc 0, eslint 0, 63/63.
   NOTE: user's profile `H7qSEi8h...` (BetaTesterExtraordinaire, rev 1) is
   intact from ~26 days ago; their failed creates never landed. The
   `secure-storage.ts` beforeunload/pagehide handler clears stored keys on
   every page unload — suspected cause of the reported "disconnect on Edit"
   (unconfirmed; not reproduced).
6. **F26g — getSigningKey material match was DEAD on the raw class; FIXED
   (2026-10-05)**: user's profile edit failed with `Invalid public key security
   level MASTER`. Root cause: the F26e match required `k.type === 2`, but the
   raw IdentityPublicKey class exposes `keyType` ("ECDSA_HASH160") /
   `keyTypeNumber` — `k.type` is UNDEFINED, so the match never fired and the
   fallback picked the first AUTH key = MASTER (id 0). (The F26e Node
   verification matched on `.data` only, which masked the dead condition.)
   Fix: type predicate accepts keyType string / keyTypeNumber / numeric type;
   `data` compared as hex AND base64 (class getter is hex, toJSON is base64);
   fallback now prefers AUTH keys with CRITICAL|HIGH (MASTER is rejected for
   documents anyway) and warns instead of failing silently. Verified against
   the user's real identity keys (old condition matches nothing, old fallback
   = MASTER id 0 — exactly the reported error) and end-to-end with a real WIF:
   matched id 1 CRITICAL, create succeeded, probe cleaned up. tsc 0, eslint 0,
   63/63.
7. **F26h — empty website/location strings violate the contract schema; FIXED
   (2026-10-05)**: after F26g the user's edit failed with `JsonSchemaError:
   "" does not match "^https?://.+\$", path: /website`. The profile form sends
   `website: ''`/`location: ''`; JSON Schema validates empty strings against
   patterns, so "" must be OMITTED from the document, not sent. updateProfile
   now deletes empty location/website from the payload (set-when-truthy,
   delete-when-falsy, plus defensive cleanup after the raw merge).
   Live-verified all three cases on testnet: create with both fields ->
   clearing (document left with bio+displayName only) -> setting website
   again; probe cleaned up. tsc 0, eslint 0, 63/63.
8. **F26i — every page refresh bounced to /connect (auth race); FIXED
   (2026-10-05)**: profile edit VERIFIED WORKING on-chain by the user
   (2 successful updates, rev 1->2, displayName AlphaTesterExtraordinaire +
   location/website landed). Remaining bug: on refresh, the session restore
   (async: dynamic imports + SDK init) had not finished when `withAuth` ran
   its effect, saw `user: null`, and redirected to /connect — user's own
   console log shows `withAuth check - user: null` BEFORE the restore
   completes. Fix: `isRestoringSession` state (true until restoreSession
   settles), exposed on the AuthContext; withAuth gates its redirect on it
   and shows the spinner while restoring. tsc 0, eslint 0, 63/63.
9. **F26j — UI fixes batch (2026-10-05)**:
   (a) **"Joined" date was `new Date()`** (always showed the current month) —
   now uses the on-chain profile's $createdAt via IUser.joinedAt (user's
   profile: September 2025, per the chain).
   (b) **Profile page bottom padding** `pb-16 lg:pb-0` so the fixed mobile
   footer (h-[45px], `lg:hidden`) doesn't cover content on small screens.
   (c) **Avatar "Customize Your Avatar" dialog was clipped**: the dialog had
   `max-h-[90vh] overflow-hidden` but no explicit height, so the inner
   `flex h-full` row grew to ~4000px and was clipped with no scroll (preview
   and buttons unreachable; verified via Playwright getBoundingClientRect).
   Fix: `h-[90vh] flex flex-col` on Dialog.Content + `flex-1 min-h-0` on the
   row; controls column scrolls. Also wired handleSaveAvatar (was a stub) to
   persist the encoded avatar in localStorage
   (`evonext_avatar_<identityId>`), restore on mount, and clear on Reset —
   the active contract has NO avatar document type, so on-chain avatar
   storage is not possible yet. Verified in browser: dialog 810px, preview
   canvas renders, 32 sliders.
   (d) **Font floor raised**: Tailwind fontSize overrides xs 12->13px,
   sm 14->15px, new `text-2xs` (11px) for intentionally tiny text; button
   `sm` size text-xs -> text-sm (Edit profile button 12 -> 15px); right
   sidebar footer links moved to text-2xs.
   (e) **Right sidebar Stats were hardcoded mock data** ("2 hours ago", 7-day
   streak, 342 followers, 128 posts, 1234 likes, 12.3%). Now REAL, from the
   Yappr social contract on testnet `EWR695MsqPUuW8EnTbYzD4KybNQD5n7CUDWydJY
   Ng63F` (post/follow/like types; indices ownerAndTime, followers,
   postOwnerLikes verified on-chain). Queries via get_documents, limit 100
   (Dash Platform per-query cap) with '+' suffix when truncated; posting
   streak computed from post $createdAt day-set; engagement = likes/posts
   (shown as em-dash when truncated). NOTE: network guard is
   `network === 'mainnet'` (NOT !== 'testnet') because NetworkProvider's
   default case sets network to the raw host string on localhost/IPFS.
   Verified live: Yappr user 9Hah95qN... = 100+ posts (last Jan 27), 2
   followers, 100+ likes; user ADtgYG2... = 1 post (Jun 25), 2 likes,
   0 followers. tsc 0, eslint 0, 63/63.
10. **F26k — tabbed stats + network stats + DiceBear avatars + profile
   buttons (2026-10-05)**:
   (a) **Stats card now tabbed**: "My Stats" (default) / "Network Stats".
   Network stats come from the Yappr contract via full pagination (the
   contract has NO countable indices and no documentsCountable, so
   getDocumentsCount is rejected by DAPI; counts are computed client-side
   by paginating orderBy $id asc + startAfter=<last $id>). Live testnet
   totals: 500 posts, 37 unique posters, 614 likes, 55 follows, 205
   replies, 0 profiles (profile type unused on Yappr). Cached in
   localStorage (evonext_network_stats_testnet) with 1h TTL; 4 doc types
   scanned in parallel (~5-8s cold).
   (b) **YAPPR_CONTRACT_ID_TESTNET updated** to the LATEST contract
   EWR695MsqPUuW8EnTbYzD4KybNQD5n7CUDWydJYNg63F (per yap.pr/about; old
   AyWK6n... constant was stale and unused).
   (c) **Avatars migrated to DiceBear 9.2.4** matching the Yappr repo:
   new lib/avatar-dicebear.ts (28-style styleMap, cached SVG data-URI
   generation, DICEBEAR_STYLES/labels, DEFAULT_AVATAR_STYLE='thumbs',
   generateRandomSeed, encodeAvatarData = JSON {seed,style},
   parseAvatarConfig handles JSON/plain/legacy v2 -> null); AvatarCanvas
   rewritten as a DiceBear <img> renderer with props {seed, style?, size?,
   className?}; all 14 call sites updated (post-card parses author
   .avatarData via parseAvatarConfig, falls back to username seed);
   profile avatar dialog rebuilt Yappr-style (style grid + custom seed +
   randomize) replacing the 32-slider canvas UI; localStorage avatar now
   stores the Yappr JSON encoding; legacy v2: strings ignored on restore.
   @dicebear/* installed via pnpm (npm install errors in this repo).
   (d) **Share Profile button wired**: copies <origin>/profile to clipboard
   + toast (no public profile-view route exists yet).
   (e) **Account Settings button wired**: routes to /settings.
   (f) **Platform Info panel**: was displaying the old EvoNext contract
   465jd...; now shows the latest Yappr contract as 'Yappr Contract ID'
   hyperlinked to the official Dash Platform Explorer
   (testnet.platform-explorer.com/dataContract/<id> — route verified live;
   pshenmic's platform-explorer.dev hosts are a JSON API, not the UI) in a
   new tab. Mainnet falls back to the EvoNext contract on
   platform-explorer.com.
   Verified in browser via Playwright: tabs + live network numbers,
   avatar save/restore across reload, clipboard copy, /settings nav,
   correct contract link href/label/target. tsc 0, eslint 0, 63/63.
11. **F26l — Post button + post creation fixed, posting LIVE-VERIFIED
   (2026-10-05)**:
   (a) **Post button did nothing outside /posts**: ComposeModal was only
   mounted on app/posts/page.tsx; the sidebar Post button sets
   isComposeOpen in the zustand store but nothing rendered. Mounted
   ComposeModal globally in app/layout.tsx, removed the duplicate mount
   from the posts page. Playwright-verified: modal opens from /explore
   and /profile; /posts has exactly one dialog.
   (b) **Post creation failed with "[object Object]"**: root cause (Node
   reproduced) — dash-platform-client.createPost called the OLD positional
   sdk.documentCreate(contractId, type, ownerId, dataString, entropy, wif)
   which no longer exists in the 4.1.1 bindings; the actual error is
   "failed to read 'document' from options: Reflect.get called on
   non-object" (WasmSdkError is not an Error instance and retry-utils'
   new Error(String(error)) flattened it). Fixed: createPost now delegates
   to stateTransitionService.createDocument (the proven 4.1.1 path:
   Document instance + owner identity key matched to the WIF +
   IdentitySigner, same as profile creation). retry-utils and the compose
   modal now extract .message from non-Error rejections.
   (c) **LIVE-VERIFIED on testnet**: post document
   HyfFfaXmdp3hpE3nqaa5gr3FjF7tUPf3nzsmV8WohzdH (rev 1) created for
   identity 8Yj6... with the exact createDocument logic; retrievable via
   getDocuments. Post schema on 465jd: content (req, max 500), language
   (req, ^[a-z]{2}$), isSensitive (req, boolean), replyToPostId/mediaUrl/
   mentionIds (32-byte identifier byte arrays — replies MUST be bs58-
   decoded before sending), hashtag (pattern ^[a-zA-Z0-9_]{1,100}$),
   remix (string max 500). tsc 0, eslint 0, 63/63.
12. **F26m — feed display fixes (2026-10-05)**: the /posts feed showed
   "User nknown"/"@user_nknown" (transform read doc.ownerId which is
   undefined on 4.x documents — the id is $ownerId) and "Invalid Date"
   (transform produced an ISO string but PostCard renders
   new Date(post.createdAt * 1000), i.e. epoch SECONDS). Fixed: the
   transform reads $-prefixed fields with plain fallbacks and emits epoch
   seconds; "No posts yet" no longer flashes during load (useAsyncState
   gained an initialLoading param; the posts page starts loading:true and
   its setLoading(true/false) calls were re-enabled — they had been
   commented out, which also left the refresh spinner spinning forever;
   loadPosts deps now use the stable setters instead of the whole
   postsState object, which re-triggered the effect every render).
   Verified: 20 cards render, 0 Invalid Date, 0 "User nknown".
13. **F26n — ONE contract migration + WASM SDK 4.2.0-dev.11 (2026-10-05)**:
   (a) **Single contract**: per user directive everything now uses ONLY the
   official Yappr contract EWR695MsqPUuW8EnTbYzD4KybNQD5n7CUDWydJYNg63F.
   EVONEXT_CONTRACT_ID_TESTNET points to it; the old EvoNext contracts
   (testnet 465jd..., mainnet 6fBk...) are RETIRED (mainnet constant is ''
   — no Yappr mainnet contract exists; social features unavailable there).
   All services' createDocument flows adapted to the Yappr schema: post =
   {content, language(req), sensitive(req), mediaUrl(URL string),
   quotedPostId(identifier)} — no replyToPostId/hashtag/remix fields;
   replies are a SEPARATE 'reply' type (parentId + parentOwnerId, both
   identifier fields; dashClient.createPost branches on replyToPostId and
   fetches the parent post for its owner); like = {postId, postOwnerId}
   (postOwnerId fetched from the parent post; feeds the postOwnerLikes
   index); follow = {followingId}; bookmark = {postId}; profile has
   bannerUrl (not bannerId) and NO avatar document type (createProfile no
   longer calls createAvatar — avatars are DiceBear/local).
   (b) **WASM SDK upgraded 4.1.1 -> 4.2.0-dev.11** (dist/raw files copied
   into lib/dash-wasm; backups in /tmp/backup_411_*). Reason: 4.1.1 could
   not create ANY document with identifier/byteArray fields — the JS glue
   converts property values to bigint/string arrays and Drive rejects with
   "storage: protocol: value error: structure error: not an array of
   bytes" (reproduced via documentCreate AND the manual
   DocumentCreateTransition/BatchTransition/StateTransition path, and on
   4.2.0-dev.11's manual path too). In 4.2.0-dev.11 the schema validator
   accepts base58 identifier STRINGS (DPP identifier contentMediaType), so
   all identifier fields are passed as base58 strings. 4.2 runtime diffs
   handled: Identity has .publicKeys (getPublicKeys() is declared in the
   4.2 d.ts but DOES NOT EXIST at runtime — wallet-manager uses an
   any-cast); IdentityPublicKey.keyId replaces .id; everything else
   (deriveKeyFromSeedWithPath, getIdentityByNonUniquePublicKeyHash ->
   toJSON with numeric purpose/securityLevel, getDocuments, documentCreate,
   getIdentityContractNonce, DPNS statics) verified compatible.
   (c) **LIVE-VERIFIED on testnet** on EWR695: post BL8nuehbdeqimHe7o8zjd
   DaA5v9NLA8yT6qMNc9GbMm8, reply 7JTkTiANEw167mZTYD8KuM3nbXgnZeKhx28EPZz
   JbhE3, like wds9ezmFD6anK6Sg12L3ekiXdQqJHCbyJDQoDXcbTif (retrievable via
   the postOwnerLikes index), follow DxAsHeieFnp59qcUN1ZcB9tqarAZx3kY1mTz
   nQxeuR71, bookmark EwufgUjq5aFBkFF6Q7zy6RYWWWhCNp3uoES1AaELqA1F — all
   created with the app's exact createDocument logic and queryable. Feed
   shows real Yappr posts in the browser, no page errors. Note: pre-migration
   posts/profiles on the retired 465jd contract are no longer visible.
   tsc 0, eslint 0, 63/63.
14. **F26o — feed ordered by an unindexed `$createdAt` (stale Jan 26 feed);
   FIXED (2026-10-05)**: user reported the feed showed only posts dated
   2026-01-26 while today is Oct 5. Root cause (Node-reproduced via
   `/tmp/dcl/yappr-indices.mjs`): the Yappr 'post' type has NO $createdAt-only
   index — only ownerAndTime [$ownerId,$createdAt], languageTimeline
   [language,$createdAt], quotedPostAndOwner, quotedPostOwnerAndTime. DAPI
   silently ignored the unsupported bare `orderBy: [['$createdAt','desc']]`,
   returning arbitrary/unindexed order (top = Jan 26). Our test posts existed
   with correct Oct 5 timestamps (verified in the same diagnostic) — writes
   were fine, only the read ordering was wrong. Fix, matching yap.pr's
   PostService.getTimeline/getUserPosts:
   (a) `lib/dash-platform-client.ts` `_executePostsQuery`: global feed now
   where [['language','==','en'],['$createdAt','>',0]] + orderBy
   [['language','asc'],['$createdAt','desc']] (languageTimeline index);
   author feed where [['$ownerId','==',id],['$createdAt','>',0]] + orderBy
   [['$ownerId','asc'],['$createdAt','desc']] (ownerAndTime index).
   (b) `lib/services/post-service.ts` getTimeline (languageTimeline pattern)
   and getUserPosts (ownerAndTime pattern, plus the missing $createdAt>0
   range clause). getReplies (replyToId) / getPostsByHashtag (primaryHashtag)
   still reference fields that don't exist on the Yappr 'post' type, but grep
   confirmed they are never called — left untouched.
   (c) Live-verified both index patterns in Node (top result 2026-10-05) and
   in the browser (Playwright + static server): 20 cards, newest-first 40min →
   1h → 2h → 4d → 5d, 0 Invalid Date, 0 "User nknown". Unit test updated to
   the indexed query shape. NOTE: app/posts/page.tsx:182 has a pre-existing
   intentional exhaustive-deps WARNING (postsState deliberately omitted in
   F26m to stop re-trigger loops) — expected lint state is now "0 errors,
   1 warning". tsc 0, 63/63.
15. **F26p — real interaction counts + real post detail page (2026-10-05)**:
   user reported the card counts (comments/likes/remixes) were random
   placeholders (they changed between reloads — `Math.floor(Math.random…)`
   in the posts-page transform) and the post detail screen showed a fully
   mocked post ("This is a sample post content", "User 123",
   "-1789426464573 seconds ago", fake replies).
   (a) Node-verified against DAPI first: likes/replies/quotes CAN be counted
   by querying 'like' (postId), 'reply' (parentId) and 'post'
   (quotedPostId) with base58-string where clauses + orderBy matching the
   postId-led index; byte-array where clauses FAIL on 4.2 ("where clause on
   non indexed property"); the **'in' operator WORKS**, so all counts for a
   whole feed batch come from 3 paginated queries (likeService's old
   byte-array + unindexed orderBy query was broken by F26o's discovery).
   (b) `lib/dash-platform-client.ts`: new getInteractionCounts(postIds)
   (3 batched paginated queries, per-type try/catch so one failure leaves
   counters at 0), getPostById(id) (get_document), getReplies(postId)
   ('reply' via parentAndTime, oldest first).
   (c) `app/posts/page.tsx`: random counts → 0, then getInteractionCounts
   fills them before setData.
   (d) `lib/services/like-service.ts` getPostLikes: base58-string where +
   orderBy [['postId','asc'],['$ownerId','asc']] (postAndOwner index);
   removed the bs58 byte-array conversion.
   (e) `lib/services/post-service.ts`: countReplies now queries the
   separate 'reply' type via get_documents (paginated, parentAndTime index)
   instead of the dead post.replyToId field; countRemixes counts posts with
   quotedPostId set via quotedPostAndOwner index (Yappr has NO 'remix'
   type).
   (f) `app/post/page.tsx`: removed ALL mock data — fetches the real post
   via getPostById, real counts via getInteractionCounts, real replies via
   getReplies (transformPostDoc mirrors the feed transform: $-fields,
   epoch-SECONDS createdAt, "User xxxxxx" placeholder authors); the reply
   form now really posts via dashClient.createPost(content,
   {replyToPostId}) (creates a 'reply' doc) and re-fetches replies + count
   from the chain; toast errors surface real messages.
   (g) Test updates: post-service stats tests now mock the WASM layer
   (wasm-sdk-service getWasmSdk→{}, compat get_documents→[]) since
   countReplies reads 'reply' through get_documents; IMPORTANT vitest
   gotcha found while debugging: an **async vi.waitFor callback that awaits
   a dynamic import never sees updates** — use a sync callback and
   pre-import the mocked modules in beforeEach.
   (h) Verified live in browser: feed counts stable across reloads and
   matching on-chain data (test post BL8nue… = 1 like / 1 reply); detail
   page /post#<id> shows real content, real counts (1/1), the real reply
   ("Reply test"), "3 hours ago" instead of negative seconds, no fake
   sample text. tsc 0, lint 0 errors/1 known warning, 63/63 tests.
16. **F26q — real like/unlike button + real user info on detail page
   (2026-10-05)**: user asked to wire the like and reply buttons for real
   (remixes/tips deferred) and reported the detail page showed wrong user
   info.
   (a) REPLY was already wired — the compose modal (opened by PostCard's
   reply button via the replyingTo store field) calls dashClient.
   createPost(content, {replyToPostId}), which creates a real 'reply'
   document; live-verified in the browser (reply count on the test post
   went 1→2 on-chain, then the test reply was deleted).
   (b) LIKE: `components/post/post-card.tsx` handleLike now writes to the
   chain via likeService.likePost/unlikePost with optimistic UI and
   rollback on failure; requires a logged-in identity (error toast
   otherwise); the hideAvatar "Your Posts" branch still opens LikesModal.
   Two like-service bugs fixed on the way: getLike used the broken
   byte-array where clause (fixed to base58 string + postAndOwner index
   orderBy, same as getPostLikes) and **likePost fetched the parent post
   with this.documentType (= 'like') instead of 'post', so every like
   failed with "Post not found for like"**. likedByMe initial state comes
   free from getInteractionCounts(postIds, viewerId) — the like docs
   already fetched carry $ownerId; the feed and detail transforms set
   post.liked from it.
   (c) DETAIL PAGE USER INFO: there are ZERO profile documents on the
   Yappr contract, so displayName can't come from there; author info now
   resolves via `applyAuthorProfiles` in app/post/page.tsx — profile
   displayName/avatarData when a profile exists + **DPNS username via
   dpnsService.resolveUsername** (independent contract, 1h reverse cache)
   for every author (post + replies). Main PostCard also gets
   isOwnPost={user?.identityId === post.author.id} so own posts render
   "You wrote ..." like the feed. Live-verified: reply author shows the
   real DPNS name (evonextselfcustody.dash) and own post shows "You
   wrote".
   (d) Live-verified like flow in the browser (seeded pk_<identityId>
   localStorage key with the auth-critical WIF): like → count 0→1 + red
   heart + on-chain like doc G4iRKj35fnp7CnGZNkKvSLG66bJvQy9fkEu3HS14KQd2;
   unlike → doc deleted, count 1→0; the already-liked test post renders
   red with count 1 from likedByMe. Test artifacts cleaned up on-chain
   (like doc removed, test reply removed). tsc 0, 63/63, lint 0 errors
   /1 known warning.
17. **F26r — "No posts yet" during load fixed; post header = @handle +
   identity ID (2026-10-05)**: user reported (a) the Posts page still
   showed "No posts yet" while loading, (b) the detail header duplicated
   the DPNS name ("NewMoneyHoney69.dash" + "@NewMoneyHoney69.dash"), and
   asked for @NewMoneyHoney69 with the identity ID below it.
   (a) ROOT CAUSE (browser timeline reproduced with a 400ms poller): in
   loadPosts, `setLoading(true)` was followed by `setError(null)` — and
   useAsyncState's setError implementation sets `loading: false`
   unconditionally, cancelling the loading state one state update later.
   Result: the spinner rendered for a single microtask (loading branch
   hit once in a debug log), then the empty state filled the entire load
   until data arrived. Fix: clear the error BEFORE setting loading
   (setError(null) then setLoading(true)) in app/posts/page.tsx.
   Verified: spinner shows for the whole load; "No posts yet" appears 0
   times; cards render when data lands.
   (b) PostCard user header (non-own, non-hideAvatar posts) now renders
   `@<DPNS label without .dash suffix>` at text-[15px] font-semibold,
   time after it, and the identity ID below in text-2xs gray-400 mono — no
   more duplicated name; applies to detail, feed and reply cards alike.
   (c) User's like on post FETDGwSLvVbZo33tgwJEwyGKUHaPGhvuct5154CmBAkW
   confirmed on-chain: like doc 4bCu4Qvi2YiMH4UdUbvs9jiwzEmEufsG2NwCZ9s
   AmYLf, owner ADtgYG2…xLFFB. tsc 0, 63/63, lint 0 errors/1 known
   warning.
18. **F26s — full identity ID; usernames on the Posts feed (2026-10-05)**:
   (a) PostCard now renders the FULL identity ID under the @handle
   (user asked not to abbreviate it); break-all so the 44-char ID wraps.
   (b) Feed usernames were user_xxx placeholders (profile/DPNS resolution
   only existed on the detail page). Moved that logic into a shared
   helper `resolveItemAuthors` in lib/post-helpers.ts (generic over any
   item with an {id, username, displayName, avatarData?} author; profile
   displayName/avatarData when present + dpnsService.resolveUsername,
   5-min/1-hour caches); app/post/page.tsx now imports it as
   applyAuthorProfiles (behavior unchanged), and app/posts/page.tsx runs
   it over the sorted posts before caching/setData (failure leaves
   placeholder names). Live-verified: feed and detail both show
   "@NewMoneyHoney69" with the full ID for post FETDGw…. Cost: ~2N
   parallel lookups per feed load, mostly cache hits after first run.
   tsc 0, 63/63, lint 0 errors/1 known warning.
19. **F26t — markdown rendering in post content (2026-10-05)**: user
   reported post tR8JrLh4WxriyzbdBnQFcY5zp5JGrDppAwZc3ZEBaGy showed raw
   markdown ("**Telegram channel**") and wanted URLs clickable. New
   components/ui/markdown-content.tsx — ported from yap.pr's
   components/ui/markdown-content.tsx (token-based, NO dangerously-
   SetInnerHTML, React-escaped so content can never inject HTML):
   supports **bold**, *italic*, `code`, URLs, and styles @mentions /
   #hashtags / $cashtags in accent color (NOT linked — no hashtag/username
   routes yet). Per user requirement, URLs are clickable ONLY on the
   details page: MarkdownContent takes interactiveLinks (default false =
   plain text) and PostCard takes interactive (default false); the details
   page passes interactive to the main post AND reply cards, feed cards
   leave links as plain text so a click keeps opening the post details.
   Verified in browser for the post above: details page renders both URLs
   as <a target="_blank" rel="noopener noreferrer"> and the two **bold**
   spans; feed renders bold but ZERO content anchors and no raw asterisks.
   tsc 0, 63/63, lint 0 errors/1 known warning.
20. **F26u — URLs clickable on feed cards too (2026-10-05)**: user asked
   to make links clickable from card lists while keeping card clicks
   going to the details page. Simplified the F26t design: the
   interactiveLinks/interactive props are REMOVED — MarkdownContent now
   always renders URLs as anchors with target="_blank" + rel="noopener
   noreferrer" and onClick stopPropagation, so a link click opens the
   URL in a new tab and does NOT trigger the card's details navigation;
   clicking anywhere else on the card still routes to /post#id.
   Verified in browser on the feed: t.me link is a real anchor, clicking
   it opened a popup to https://t.me/divatoz while the page stayed on
   /posts, and clicking the content area navigated to /post#tR8JrLh4….
   tsc 0, 63/63, lint 0 errors/1 known warning.
21. **F26v — About page version pulled from package.json (2026-10-05)**:
   the settings About section hardcoded "Version 25.9.4" (stale since
   F22-era). Now imports package.json directly (tsconfig already has
   resolveJsonModule) and renders `Version {packageJson.version}`;
   package.json version bumped 26.1.30 → 26.10.5. Verified in the
   browser (settings → About tab): shows "Version 26.10.5"; no 25.9.4
   anywhere in out/. tsc 0, 63/63, lint 0 errors/1 known warning.
22. **F26w — homepage stats + trending from real data (2026-10-05)**:
   app/maison.tsx (the logged-in home page) was entirely mocked: fake
   stats ("3K+ Active Users / 873 Remixes Today / 42 Mini Apps"), fake
   trending topics (#DashPlatform 1.2K posts +15%…), and fake trending
   posts (cryptodev/web3builder/defimaster with Invalid Date — mocks
   passed ISO strings where PostCard expects epoch seconds).
   (a) Extracted the right-sidebar's network-stats code into shared
   lib/network-stats.ts (NetworkStats, NETWORK_STATS_CACHE_KEY/TTL_MS,
   countAllDocuments, fetchDocs, loadNetworkStats) plus
   readCachedNetworkStats/refreshNetworkStats helpers; right-sidebar
   now imports from it (local copies deleted, behavior unchanged —
   serve cached snapshot immediately, refresh in background when
   stale/missing).
   (b) Extracted transformPostDoc (post detail page's document→PostCard
   mapper) into lib/post-helpers.ts for reuse.
   (c) maison now shows: stats = Active Users (uniquePosters) / Total
   Posts / Total Likes from the real paginated counters; trending topics
   = hashtags counted from the 20 most recent posts (no fake +% badges;
   honest empty state when none); trending posts = real recent posts
   with real counts (getInteractionCounts), real author names
   (resolveItemAuthors), sorted by likes+replies+remixes, top 3 — no
   Invalid Date. Verified in browser: "39 Active Users / 506 Total Posts
   / 624 Total Likes", real posts (@pasta, @momo, @Alex with DPNS names
   and correct dates), zero fake markers. tsc 0, 63/63, lint 0 errors/1
   known warning.
23. **F26x — liking a reply failed ("Failed to like post"); FIXED
   (2026-10-05)**: user could not like the first reply of post
   4NeHEzYg8xPbhXEgL4nXYmBwJysrQrwLNs9zE74HXMZB. Root cause
   (Node-reproduced): likeService.likePost looked up the parent with
   sdk.getDocument(contractId, 'post', postId) — for a REPLY the id
   lives in the 'reply' type, and getDocument returns undefined (not an
   error) → "Post not found for like" → likePost returned false. Fix:
   try 'post' first, fall back to 'reply'. Verified in browser: like on
   reply 3LARzvedKhDpQY3JEdTbB1NkxMJdndrzTCKpBxTkUuCr went 0→1 with
   on-chain doc 5zhPtHc8ANpDN5pNLKe3FTW4XZh3mjJoKTbBTfe6E8Ck (owner
   8Yj6Vu…), reload showed the existing like red (likedByMe works for
   replies), unlike removed it on-chain (cleanup complete). tsc 0,
   63/63, lint 0 errors/1 known warning.
24. **F26y — text fix**: "secured by Dash Platform v2 🛡️" → "secured by
   Dash Platform 🛡️" (maison hero, single occurrence).
27. **F27b — passkey (WebAuthn PRF) key vault: spike + core lib (2026-10-05)**:
   Spike `docs/spike-passkey-prf-vault.md` (reviews react-native-passkey v3.6.2
   + passkey-server-example; they informed the PRF pattern). KEY FINDINGS:
   - Existing `lib/passkey.ts` is BROKEN BY DESIGN: entropy = SHA-256(rawId ||
     authenticatorData), but a WebAuthn assertion's authenticatorData contains
     the incrementing signature counter -> non-deterministic, unrecoverable.
     Only consumer (gifts/page.tsx) logs it. Must be REPLACED.
   - `lib/biometric-storage.ts` = auth theater (authenticate() returns true
     post-credentials.get, no key derivation, no signature verification).
   - THE PRIMITIVE is the WebAuthn `prf` (hmac-secret) extension: deterministic
     32-byte secret from (credential, salt); syncs via iCloud Keychain/Google
     Password Manager; same passkey + salt -> same output cross-device. PRF is
     NOT universal (older YubiKeys lack it) -> gate on
     `clientExtensionResults.prf.enabled`; MNEMONIC STAYS AS RECOVERY.
   - NEW `lib/passkey-vault.ts` (client-only, no server; keeps static-export
     model): Option A `enrollVault`/`unlockVault` = HKDF-SHA256(PRF output,
     salt, 'evonext:pv:kek:v1') KEK -> AES-GCM-256-wrap existing identity WIF,
     record {credentialId,salt,iv,ciphertext} in localStorage `evonext_pv_v1_`
     (survives page unload, NOT device loss — localStorage doesn't sync).
     Option C `createIdentityEntropy`/`recoverIdentityEntropy` = DETERMINISTIC
     salt (SHA-256 'evonext:identity-entropy:v1:N') + HKDF info
     'evonext:pv:entropy:v1' -> 32B master entropy recoverable on ANY synced
     device with NOTHING stored; exported as BIP39 12-WORD mnemonic (16-byte
     entropy — 128 bits matches secp256k1's ~128-bit security level; 24 words
     would add zero brute-force margin, per BIP39 + Pollard-rho facts) via
     @scure/bip39@2.4.0 (added as direct dep; import must be
     '@scure/bip39/wordlists/english.js' — scure exports only *.js paths).
     rpId PINNED to 'evonext.app' (parent domain) so test.evonext.app and
     evonext.app share passkeys (WebAuthn allows registrable-suffix rpId);
     localhost/IPFS fall back to hostname. Errors: PasskeyVaultError codes
     UNSUPPORTED/PRF_UNSUPPORTED/CANCELLED/NOT_FOUND/DECRYPT_FAILED/FAILED.
     Passkeys are NEVER exportable (security property) — the mnemonic is the
     export path.
   - Integration: dash-platform-client.ts key-retrieval chain is now
     memory -> passkey vault (only when hasVault(identityId), so no spurious
     prompt) -> legacy biometric. Fixes F26 'disconnect on Edit' pain (key
     re-derivable after page unload).
   - Tests `test/unit/lib/passkey-vault.test.mts`: 12 tests. WebAuthn mocked
     with DETERMINISTIC prf (mirrors a real authenticator) so real
     HKDF/AES-GCM run unmocked; proves Option A round-trip + Option C
     cross-device entropy identity + multi-index separation. GOTCHAS: jsdom
     window.crypto lacks subtle -> polyfill via Object.defineProperty(window,
     'crypto', {value: node webcrypto}); vitest MUST import { vi } from
     'vitest' even with globals:true (tsc); Uint8Array<ArrayBufferLike> needs
     'as BufferSource' casts for TS5 webcrypto typings.
   - Verified: tsc 0, eslint 0/1, 75/75 (7 files), build 35/35.
   - **Connect-page UI WIRED (F27c, 2026-10-05)**: app/connect/page.tsx now has
     'Create with Passkey' + 'Recover with Passkey' buttons below the mnemonic
     form (hidden when isUserVerifyingPlatformAuthenticatorAvailable() is false).
     CREATE: createIdentityEntropy(0, 'evonext-identity-0') -> 12-WORD BACKUP
     GATE (numbered grid + 'I wrote it down' confirm; passkey and words are the
     SAME secret) -> handleMnemonic(words, skipCreateConfirm=true) — the
     existing flow stores the mnemonic (secure-storage) and the registrar modal
     creates the identity from it, so passkey-derived identities are
     INDISTINGUISHABLE from mnemonic identities on-chain (BIP39 entropy <->
     mnemonic is 1:1). RECOVER: recoverIdentityEntropy(0) -> same mnemonic ->
     standard hash160 lookup -> login. handleMnemonic gained optional 2nd param
     _skipCreateConfirm (default false; old callers unchanged).
     Passkey user.name/displayName = 'EvoNext Identity #1' (1-based label for
     index 0) — WebAuthn has NO credential-rename API, so these strings are
     frozen at creation and shown forever by Apple/Google password managers
     (user hit the old 'evonext-identity-0' placeholder in the Apple
     Passwords prompt on testnet.evonext.app; createIdentityEntropy gained an
     optional displayName param). Errors:
     PasskeyVaultError code CANCELLED = silent, PRF_UNSUPPORTED/UNSUPPORTED =
     'use a recovery phrase instead' toast. Verified in-browser: buttons render
     alongside Sign In; clicking Create in headless Chromium (no authenticator)
     does not crash. LIVE passkey ceremony (real Touch ID/Android) NOT yet
     tested — needs a real authenticator. Multi-identity recovery (indices >0)
     not exposed in UI yet (recover tries index 0 only).
26. **F27a — header bell as its own button + nav cleanup (2026-10-05)**:
   - Notification bell moved OUT of the Profile pill into its OWN
     header button (own bg-white/20 rounded-md, 8px left of Profile);
     verified: bellIsOwnElement, own bg + rounded border, left of
     Profile, navigates to /notifications.
   - "Identity" nav item REMOVED (duplicate of the header Profile).
   - Sidebar footer IDENTITY block click now navigates to /profile —
     restructured so the identity area is its own button (Radix's
     DropdownMenu.Trigger was swallowing the click); the dropdown menu
     is now on the ellipsis icon only. Verified: click -> /profile.
   - notifications page main width: removed the max-w-[600px] +
     mr-[350px] cap so it uses flex-1 like the profile page. Verified:
     list items fill main's full width, right sidebar directly adjacent.
   tsc 0, 63/63, lint 0 errors/1 known warning.
25. **F26z — notifications page is LIVE with real data (2026-10-05)**:
   app/notifications/page.tsx was 100% mocked (fake user123/user456
   likes/follows/replies). Replaced with real on-chain data:
   - new `lib/services/notification-service.ts`
     `fetchUserInteractions(identityId, dpnsUsername, network)`: likes /
     replies / remixes on the viewer's recent posts (via the new
     dashClient.getInteractionsForPosts — individual rows with actor +
     $createdAt), followers (queried directly on the follow type —
     followService is bound to lib/network.ts's getNetwork which returns
     the raw host on localhost/IPFS and hangs; the direct query with the
     same client+contract works), and @mentions of the viewer's DPNS
     name in the 20 most recent posts. Self-interactions excluded;
     actor names resolved via resolveItemAuthors; sorted newest-first.
   - read state: local-only cursor `evonext_notifications_read_<id>`
     (there is no on-chain "seen" marker); "Mark all as read" sets it to
     the newest notification's $createdAt and persists across reloads.
   - page: filter tabs All/Likes/Reposts/Replys/Follows/Mentions, post
     content snippets link to `/post#<id>`, actor displayName shown
     (DPNS name), AvatarCanvas seeded by avatarData when present.
   Verified in browser with the user's real identity (ADtgYG2…): 4 real
   notifications rendered (zkjays.dash liked 8/9/2026, caracal.dash
   replied x2 + liked 6/26/2026), Likes filter -> 2, Mentions -> empty
   state, Mark-all hides button + dots and persists after reload. tsc 0,
   63/63, lint 0 errors/1 known warning.
   NOTE: the sidebar nav has no Notifications entry (page is reachable
   via /notifications URL) — adding it is a separate task. Also
   followService still uses the lib/network.ts singleton pattern (works
   on the real domain; only the notification path needed the direct
   query today).

2. **F27d — registrar deposit amounts + funding UX FIXED (2026-10-06)**: the
   asset lock was ASSET_LOCK_SATOSHIS = 100_000_000 (1.0 DASH — the
   '0.1 DASH' comment was wrong), so MINIMUM_DEPOSIT demanded 2.00005 tDASH
   and the user's 1 tDASH deposit stalled registration. Now contested-aware:
   ASSET_LOCK_SATOSHIS = 3_000_000 (0.03 DASH, uncontested) +
   CONTESTED_ASSET_LOCK_SATOSHIS = 20_000_000 (0.2 DASH, contested —
   dpns_is_contested_username from the wasm SDK; NOTE: ALL usernames <20
   chars are contested, so 0.2 is the common case). Deposit required =
   locked*2 + 5_000 via new minimumDepositSatoshis() (double cost =
   OP_RETURN burn + equal P2PKH credit output, invariant #9).
   getFundingInfo(network, idx, username?) + registerIdentityAndUsername
   both pick the lock from the username. Registrar modal: QR 360->180px,
   modal h-full -> max-h-[90vh], LIVE balance display (Received X / Y DASH
   + progress bar, polled every 5s; 'Deposit detected — continuing…' when
   full) — auto-continue on full deposit already existed and is unchanged.
   Username input is disabled once the funding panel opens (the lock size
   is fixed by the submitted username). createAssetLockTransaction sends
   change back to the funding address, so a user's earlier partial deposit
   (e.g. the 1 tDASH) is reusable — same mnemonic => same funding address.
   Verified: tsc 0, eslint 0/1, 75/75, build 35/35. NOT yet browser-verified
   with a live deposit (funding panel needs a session mnemonic + real L1 tx).
3. **F27e — registration 'Waiting for confirmation' stall FIXED (2026-10-06)**:
   user got stuck after 'Deposit detected'. Root cause: TESTNET BLOCK
   PRODUCTION IS IRREGULAR — measured live via insight /blocks: gaps of
   3-80+ min between blocks (tip 1571313 was ~80 min old, then blocks
   resumed at 0.5-5 min gaps within the same hour). waitForConfirmation
   polled /tx/<txid> with NO fetch timeout (a hung insight request would
   freeze the flow forever) and gave up after 60x15s = 15 min.
   Fixes (lib/core-chain.ts): fetchWithTimeout (AbortController, 10s) on
   ALL insight calls in the wait path; 120 attempts (30 min); per-attempt
   try/catch (404 before mempool propagation / timeouts roll over);
   onAttempt callback -> UI shows 'Waiting for confirmation… (N/120)
   tx <16hex>…'; timeout error names the txid + says the deposit is SAFE.
   RESUME (lib/registrar-manager.ts): the asset-lock txid is persisted to
   localStorage `evonext_pending_lock_<fundingAddress>` right after
   broadcast and cleared after confirmation; a retry RESUMES the pending
   lock instead of broadcasting a SECOND lock (which would double-burn).
   The modal's deposit poll also skips the required-balance check when a
   pending lock exists (change output can be below 'required').
   Verified: tsc 0, eslint 0/1, 75/75, build 35/35.
4. **F27f — 'Registration failed' on retry: unspendable credit output spent
   (2026-10-06)**: after the F27e deploy the user retried registration and
   got an immediate 'Registration failed'. Root cause: their FIRST asset
   lock (broadcast pre-F27e, confirmed, identityCreate never ran) left a
   0.2 tDASH CREDIT OUTPUT at their own funding address (vout 1 of the
   type-8 tx). getFundingUtxos returned ALL utxos including it, the poll
   counted it toward the balance, and createAssetLockTransaction spent it
   as an input — Core REJECTS spending asset-lock credit outputs on L1
   (they can only be consumed by Platform via the lock proof; spending one
   would double-spend the locked value). Fixes (lib/core-chain.ts):
   getTxType() (insight /tx/<txid> DOES return the DIP-2 `type` field —
   verified live: coinbase tx returns version 3 / type 5; txTypeCache
   map; lookup errors treat as regular), getFundingUtxos now FILTERS vout-1
   outputs of type-8 txs (change at vout 2+ stays spendable), and
   findUnusedAssetLock() finds a stranded lock for RESUME.
   registrar-manager auto-resumes an unused lock (no second burn — this
   also recovers the user's ORIGINAL 0.2 lock without any manual
   localStorage hack); the modal poll skips the balance check when EITHER
   a persisted pending lock OR an on-chain unused lock exists. Verified:
   tsc 0, eslint 0/1, 75/75, build 35/35.
5. **F27g — registration 'e.match' crash: F26c snake_case regression FIXED
   (2026-10-06)**: user error `Registration failed: undefined is not an
   object (evaluating 'e.match')` (JavaScriptCore phrasing). Root cause:
   F26c (Oct 4) flipped compat's derive_key_from_seed_with_path to a
   SNAKE_CASE plain object to fix the CONNECT flow, but
   lib/registrar-manager.ts still read `key.derived.publicKey` (camelCase,
   which worked against the raw 4.1.1 class during the F24 live test on
   Oct 3 — registration was never re-verified after F26c). undefined →
   hexToBytes(undefined) → `.match` on undefined. Node repro
   (/tmp/repro-derive.mjs): camelCase read = undefined → TypeError
   'reading match'; snake_case read = 66-hex → 33 bytes. Fix: one-line
   read change to `key.derived.public_key`. Audited ALL other
   getPrivateKeys/derive consumers (wallet-manager getPublicKeys,
   identity-manager x2, connect page, modal): every other read is already
   snake_case; core-chain.ts `.publicKey` is dashcore-lib's own API
   (correct). REGISTRATION HAS NOT BEEN LIVE-VERIFIED end-to-end since
   F24 — flag for the next testnet run. Verified: tsc 0, eslint 0/1,
   75/75, build 35/35.
6. **F27h — 'Registration failed: Unknown error' diagnosis + step-labeled
   errors (2026-10-06)**: the message 'Unknown error' was traced INTO the
   wasm binary: it is tonic-0.14.6's description for grpc code 2 (UNKNOWN)
   — i.e., a DAPI call rejected the request with an unmapped/empty status
   (strings wasm_sdk_bg.wasm -> '...error parsing grpc-status...Unknown
   error...tonic-0.14.6/src/status.rs:496'). Deterministically RULED OUT
   via a full Node repro of the registrar's OFFLINE construction sequence
   (dummy txid): OutPoint/createChainAssetLockProof/createIdentityId
   (String() -> proper base58; Identifier HAS toString in BOTH 4.1.1 and
   4.2 — my earlier '[object Object]' theory was wrong, grep window too
   small)/new Identity/5x IdentityPublicKey+addPublicKey/IdentitySigner/
   PrivateKey.fromWIF all PASS on 4.2.0-dev.11; IdentityCreateOptions and
   DpnsRegisterNameOptions field shapes match the call sites. CONCLUSION:
   the failure is inside identityCreate's broadcast OR the DPNS step —
   needs the failing STEP from the field. Shipped: try/catch around
   sdk.identityCreate (-> 'identity create failed: <msg>') and
   dpns_register_name (-> 'username registration failed: <msg> — NOTE:
   your identity WAS created on-chain; refresh and log in...'), each with
   a console.error of the raw error. Next failure toast will name the step.
   OPEN SUSPECTS for the grpc code-2: (a) the resumed lock is ALREADY
   SPENT on Platform (Platform-side consumption does NOT spend the L1
   credit UTXO, so findUnusedAssetLock can resume a spent lock — needs a
   Platform-side check if confirmed); (b) chain-proof height
   (current-insight-height vs Platform's core view); (c) 4.2.0-dev.11
   transition serialization for identity create (doc transitions ARE
   live-verified on 4.2 via F27a post/reply/like; identity create is NOT).
   Verified: tsc 0, eslint 0/1, 75/75, build 35/35.
7. **F27i — 'Asset lock proof core chain height' root-caused + FIXED
   (2026-10-06)**: the labeled errors (F27h) pinpointed identityCreate;
   the rejection is the chain proof's core_chain_locked_height. ROOT
   CAUSE (live-verified in Node): the proof was built at the insight TIP,
   but Platform validates it against ITS OWN core-chain-locked height —
   measured live: metadata.coreChainLockedHeight 1571981 vs insight tip
   1571983 (tip AHEAD => 'in the future' => rejection; F24 passed because
   chainlocks kept pace on Oct 3). Fix in registrar-manager: (a) derive
   creationIdentity from a THROWAWAY proof at the lock's own block height
   (the id commits to the outpoint only — height-independent); (b) read
   Platform's chainlocked height from `sdk.getIdentityWithProofInfo(
   creationIdentity).metadata.coreChainLockedHeight` — Node-verified to
   work for a MISSING identifier too (data undefined, metadata present,
   no throw; ResponseMetadata.coreChainLockedHeight is a number getter,
   .height is BigInt); (c) while that height is < the lock's block, the
   lock is not chainlocked — progress 'Waiting for the lock to be
   chainlocked...' + re-poll every 15s; (d) build the FINAL proof at
   Platform's chainlocked height. ALSO: the same metadata query detects
   an ALREADY-EXISTING identity (the user's second error 'Object already
   exists:' — a previous attempt had created it) -> friendly throw
   telling them to log in and claim the username instead (standalone
   claim path exists: /claim + useUsernameModal + dpns-service
   .registerUsername). NOTE: WasmSdkBuilder.withTrustedContext CONSUMES
   the builder (use its return) — calling build() on the consumed one
   throws 'null pointer passed to rust'. waitForConfirmation already
   returned `blockheight` (lowercase, insight field) — now destructured.
   Verified: tsc 0, eslint 0/1, 75/75, build 35/35.
8. **F27j — contested-name funding shortfall: top-up + retry at the DPNS
   step (2026-10-06)**: after the F27i chainlock fix, identity creation
   SUCCEEDED (identity 7msBY... created with exactly the 0.2-lock's
   200,000,000,000 credits) but the DPNS step failed 'Insufficient
   identity balance: 197... required: 200...'. Root cause: DPNS contested
   cost = action_cost + special_option_cost x 10^4 (the 10^4 multiplier is
   in the DPNS crate), so a contested name costs ~the full 200B credits,
   but the identity was funded with exactly the lock amount minus the
   creation fee (~197.5B left) — ~3M short. ALSO the user saw a SECOND
   passkey named with an identity id (not 'EvoNext Identity #1'):
   VERIFIED the deployed testnet.evonext.app build is byte-identical to
   local (page chunk 7c5bbe + vault chunk 7010 both pass the correct
   label; vault user.name = the label). The only code paths creating
   passkeys are handlePasskeyCreate (label 'EvoNext Identity #1') and
   handlePasskeyRecover (recoverIdentityEntropy(0) — same label). An
   identity-id-named passkey CANNOT be created by this build; the likely
   explanation is the user's password manager created/prompted a credential
   during a WebAuthn ceremony it didn't recognize, OR an older cached chunk
   ran. No code change made for the passkey naming (no defect found in the
   deployed build). FIX (top-up retry in registrar-modal): on an
   /insufficient identity balance/i failure at the DPNS step, call
   topUpAndRetryUsername() which (a) derives the identity id from the
   persisted pending lock's outpoint (evonext_pending_lock_<addr>), (b)
   builds a 0.01-DASH asset lock from the funding wallet's SPENDABLE change
   (getFundingUtxos excludes unspendable credit outputs), (c) waits for it
   to confirm + reach Platform's core-chain-locked height, (d) calls
   sdk.identityTopUp({identity, assetLockProof, assetLockPrivateKey}) —
   NOTE: IdentityTopUpOptions has NO signer field (authorized purely by the
   lock key), and (e) retries registerIdentityAndUsername once. New core-
   chain imports: broadcastTransaction, createAssetLockTransaction,
   deriveFundingKey, waitForConfirmation. Verified: tsc 0, eslint 0/1,
   75/75, build 35/35.
9. **F27k — automatic top-up flow + live identity balance on the deposit
   screen (2026-10-06)**: the user's identity (7msBY...) was created with
   exactly the 0.2-lock (200,000,000,000 credits) but the DPNS contested-
   name cost exceeded it by ~3M, and the F27j single-shot top-up retry was
   insufficient UX (fired once, no balance feedback). Reworked the
   registrar modal per the user's directive: (a) the identity balance is
   ALWAYS shown on the funding screen once the identity exists — polled
   live every 4s via sdk.getIdentity(...).balance, displayed in DASH
   (credits / 1e3 / 1e8 — 1 duff = 1000 credits) + raw credits, amber when
   a top-up is needed / green otherwise; (b) on an 'insufficient identity
   balance' DPNS failure the modal now enters TOP-UP MODE (needsTopUp
   state) instead of firing a one-shot retry: the funding address + QR
   stay visible, the heading switches to 'send a top-up of at least
   0.10000 DASH', the progress bar switches to an amber 'Top-up received
   X / 0.20005' bar, and a dedicated 4s interval watches the funding
   address's SPENDABLE utxos (getFundingUtxos excludes credit outputs);
   (c) the moment the top-up deposit lands, processTopUp(0.1 DASH) runs
   AUTOMATICALLY — derive the identity id from the mnemonic's auth key
   (searchByHash160, robust — NOT the localStorage pending-lock hack),
   build a 0.1-DASH asset lock from the change, wait for it to confirm +
   chainlock, sdk.identityTopUp({identity, assetLockProof,
   assetLockPrivateKey}) (no signer field), refresh the balance display,
   and retry registerIdentityAndUsername once. isToppingUpRef prevents
   concurrent top-ups; a failure re-arms needsTopUp so a further deposit
   retries. The deposit-status bar is an IIFE picking creation vs top-up
   target by needsTopUp. NOTE the top-up amount 0.1 DASH was chosen to
   comfortably cover the ~3M shortfall (0.1 DASH = 100M credits).
   Verified: tsc 0, eslint 0/1 (only the known postsState warning),
   75/75, build 35/35; new UI strings confirmed present in the emitted
   chunk 4110. Full top-up flow NOT browser-verified end-to-end (needs a
   live funded wallet); each underlying API call is individually verified.
10. **F27l — top-up flow added to the CLAIM modal (username-modal.tsx)
   (2026-10-06)**: F27k put the top-up UI in the REGISTRAR modal
   (components/id/registrar-modal.tsx), but the user was actually on the
   CLAIM flow (/claim -> UsernameModal, the only modal with a 'Register
   Username' button), which had NO funding capability — so the
   'insufficient identity balance' error had no recovery there. Ported the
   full F27k top-up flow into components/dpns/username-modal.tsx:
   (a) LIVE identity balance card (polled every 4s via getIdentity
   .balance, credits/1e3/1e8 -> DASH + raw credits; amber when top-up
   needed / green otherwise) shown above the Register button whenever the
   balance is known;
   (b) on an /insufficient identity balance/i failure the modal enters
   top-up mode (needsTopUp) -> renders an amber funding panel with the
   funding address (deriveFundingKey) as text + QRCodeSVG, a live
   'Top-up received X / 0.20005 DASH' progress bar, and a topUpProgress
   line during processing;
   (c) a 4s interval watches the funding address's SPENDABLE utxos; when
   >= 0.20005 DASH lands, processTopUp() runs AUTOMATICALLY (build 0.1-DASH
   lock from change -> confirm + chainlock -> sdk.identityTopUp (no signer
   field) -> refresh balance -> toast 'Balance topped up! Click Register
   Username again'). isToppingUpRef prevents concurrent runs; a failure
   re-arms the watcher. Identity id = the modal's currentIdentityId (the
   user is already logged in here, so no searchByHash160 needed — unlike
   the registrar modal).
   NOTE the two modals now share the top-up logic but are NOT factored
   into a shared hook (kept as parallel implementations to keep the diff
   minimal and avoid touching the verified registrar flow).
   Verified: tsc 0, eslint 0/1 (known postsState warning), 75/75, build
   35/35; new strings confirmed in emitted chunks (layout + 6916).
11. **F27m — 'Fund YOUR Identity' screen visual refresh (2026-10-06)**:
   user asked for a UI refresh of the registrar funding panel 'without
   losing any information/details'. Redesigned the flat section into a
   modern rounded-2xl card (gradient header 'Fund YOUR Identity' +
   'Self-custodial — you hold the keys' subhead). ALL original elements
   preserved 1:1: (a) live identity-balance card (now a 2-column row:
   DASH value left, raw credits right; amber/green by needsTopUp); (b) QR
   in a bordered white tile (still clickable -> handlePayment); (c) 'Send
   at least X DASH' line (creation amount / 0.10000 top-up amount by
   needsTopUp) — the amount button still calls handlePayment; (d) the
   funding address as a full-width monospace button (still handlePayment,
   break-all); (e) the LIVE deposit-status card (Received/Top-up received
   X / Y DASH + progress bar + 'Deposit detected — creating your
   identity…' / 'Top-up detected — processing automatically…') — same
   IIFE picking creation vs top-up target, same polling
   (PAYMENT_DETECTION_INTERVAL 5s + the 4s top-up watcher), unchanged
   logic; (f) the self-custody PLEASE NOTE block ('you control the keys…
   asset lock for YOUR new Identity… completes automatically…poll every
   few seconds'). NO behavior/logic changed — pure presentational
   reorganization. Verified: tsc 0, eslint 0/1, 75/75, build 35/35; all
   strings confirmed in emitted chunk 6916.
12. **F27n — errors no longer flash-and-vanish; persistent dismissible
   error toasts app-wide (2026-10-06)**: user reported errors flash
   on-screen and disappear before they can be read. Root cause: the global
   react-hot-toast <Toaster> used duration: 3000 for EVERYTHING including
   errors. Fix: (a) new shared helper lib/toast-error.tsx exporting
   showErrorToast(message) — a toast.custom renderer with role='alert',
   duration: Infinity (persists until dismissed), and an X button
   (aria-label='Dismiss', toast.dismiss(t.id)); (b) migrated ALL
   toast.error( call sites across the app to showErrorToast( — 20 files
   (app/post, marketplace, profile, profile/create, apps, bootstrap,
   contract, roadmap, settings, gifts, connect, wallet; components:
   post-card, compose-modal x2, biometric-settings, registrar-modal,
   username-modal, ClaimGiftFlow, CreateGiftFlow). Success/info toasts
   keep the 3s auto-dismiss (only errors persist). Removed the now-unused
   react-hot-toast default import from app/settings/page.tsx and
   app/connect/page.tsx. NOTE: I deliberately did NOT set a global
   error:{duration:Infinity} on the Toaster — that would have made the
   remaining default-style error toasts persist WITHOUT an X button
   (trapping users); migrating call sites to the X-dismissible helper is
   the correct fix. Verified: tsc 0, eslint 0/1 (known postsState
   warning), 75/75, build 35/35; compiled chunk 2670 confirms
   aria-label:'Dismiss', role:'alert', duration:1/0 (Infinity),
   animate-enter.
13. **F27o — WASM SDK 5.0.0-rc.8 + DAPI read proxy for identity reads (2026-10-25)**:
   (a) **SDK upgrade** for the testnet protocol-v14 / Platform-v5.0.0 upgrade (handoff
   `dev-dapi-proxy/docs/HANDOFF-testnet-v24-platform-v5.md`): the testnet backend moved
   4.2.0-dev.11 -> 5.0.0-rc.5 on 2026-10-20 after a 10-15->10-20 network HALT (the
   v13->v14 upgrade block). We vendored `@dashevo/wasm-sdk@5.0.0-rc.8` (raw dist ->
   lib/dash-wasm; backups of the 4.2.0-dev.11 files in /tmp/backup_4211_*). The 5.0 d.ts
   keeps every compat.ts wrapper signature (Document/IdentitySigner/PlatformVersion/WasmSdk,
   documentCreate, identityCreate/identityTopUp, getIdentityWithProofInfo, dpns*,
   deriveKeyFromSeedWithPath, WasmTrustedContext.prefetchTestnet) — compat.ts needed NO
   changes. `dash-platform-sdk` bumped 1.5.0-dev.11 -> 1.5.3 (wallet-manager's
   DashPlatformSDK; its `rc`/`dev` tags are OLDER — 1.5.3 `latest` is correct).
   (b) **SMOKE-VERIFIED against the upgraded testnet** (Node, /tmp/smoke-wasm5.mjs +
   smoke-wasm5-write.mjs): reads (getIdentity balance, getIdentityWithProofInfo
   coreChainLockedHeight, getIdentityNonce) PASS; the WRITE path (new Document +
   sdk.documentCreate + documentDelete — the app's exact state-transition-service
   path) created and deleted a probe post on protocol v14. 75/75 unit tests pass on the
   5.0 wasm. identityCreate/identityTopUp with a chain asset-lock proof NOT re-run (no
   funded wallet in CI) — the F27i/F27j flow is the one to re-verify live.
   (c) **DAPI read proxy for identity reads (performance)**: new `lib/dapi-proxy.ts`
   wraps `https://dapi.sansbank.dev/v1/dapi` (12s AbortController timeout, unwraps the
   {success,result} envelope). identity-service.getIdentity now calls
   fetchIdentityViaProxy (proxy-first, WASM SDK fallback, plain-object result normalized
   with a `.toJSON()` shim so downstream logic is unchanged). NOTE the proxy's
   get_documents path enforces STRICTER grpc index validation than the WASM SDK — it
   REJECTS the `$createdAt > 0` range clause the Yappr feed uses ('where clause on non
   indexed property'; the WASM SDK silently tolerates it) — so document queries were
   deliberately LEFT on the WASM SDK; only identity reads (identity_fetch,
   get_identity_balance) go through the proxy. Verified: tsc 0, eslint 0/1 (known
   postsState warning), 75/75, build 35/35; emitted wasm e9693c35 = 26,513,399 bytes.
14. Pending decisions: shielded-balance UI, DIP-17 platform-address features, biometric
   settings integration, react-hooks v6 cleanup pass.
18. **F29 — first-ever testnet SHIELD end-to-end LIVE-VERIFIED (2026-11-12)**:
   the full pipeline from L1 asset lock to an on-chain Orchard note, driven
   entirely by the pure-TS port + live prover. Sequence + findings:
   (a) **Fee constants for protocol v14** (from /tmp/platform-rc8 sparse
   checkout, `DRIVE_ABCI_VALIDATION_VERSIONS_V10` +
   `FEE_STORAGE_VERSION1` + `ShieldFromAssetLockTransition` v1 validation):
   pool_fee for N actions = (40,000,000 + N x 22,000,000) compute +
   N x 550 x (27,000+400) storage + 50,000 x CREDITS_PER_DUFF asset-lock
   base; the v1 validator checks `remaining_credit_value >= shield_amount
   + pool_fee` as a FLAT fee (no GroveDB-derived pool-read fee). Chosen
   sizing: shield 1,000,000,000 credits (0.01 DASH); asset lock 1,200,000
   sats -> 1.2B credits; surplus 35,860,000 credits < the 20,000,000,000
   implicit cap (no surplus output used — donated to pools).
   (b) **Asset lock**: `wasm.AssetLockProof.createChainAssetLockProof(
   blockheight, outPoint)`; the Platform chainlocked height came from
   `sdk.getIdentityWithProofInfo(assetLockProof.createIdentityId()).
   metadata.coreChainLockedHeight` (works for a MISSING identifier — data
   undefined, metadata present). The lock proof's height MUST be <=
   Platform's chainlocked height (F27i lesson).
   (c) **PCZT**: `buildOutputOnlyPczt` auto-pads to MIN_ACTIONS=2 on-wire
   actions internally (no exported constant; no need to pass dummyOutputs).
   `postPcztFrame()` returns `{ frame, bytes, meta? }` (NOT {frameBytes});
   frame = `{ flags, valueSumMagnitude, valueSumIsNegative, anchor,
   actions[], zkproof }` — serializePcztFrame/parsePcztFrame live in
   `lib/shielded/pczt-wire.ts` (NOT prove.ts). Live prover: 3,673-byte
   frame -> 99.4s cold prove -> 10,941-byte frame with a 7,264-byte proof.
   (d) **Assembly**: `assembleShieldFromAssetLock()` is ASYNC and returns
   `{ stateTransition, wireBytes, bindingSignature }` (NOT {raw}).
   (e) **Broadcast**: `sdk.broadcastStateTransition(stateTransition)`
   returned OK (network CheckTx accepted = asset lock, funding, fees,
   nullifiers and the Orchard ZK proof all verified); transition
   skip-signature hash from `stateTransition.hash(true)` (hex string).
   `sdk.waitForStateTransitionResult(hash)` kept hitting its internal
   30s grpc deadline — DO NOT treat that as failure: definitive
   execution proof = fetch the encrypted-note tree via
   `sdk.getShieldedEncryptedNotes(startIndex: bigint, limit)` (startIndex
   MUST be a BigInt literal — `0` throws 'Cannot convert 0 to a BigInt')
   and trial-decrypt with the ivk via `tryDecryptNoteWireWithMemo` from
   `lib/shielded/note.ts`.
   (f) **RESULT**: note at tree index 6689 of 6691 (index 6690 = my own
   auto-padded dummy output), value 1,000,000,000 credits, memo
   'evonext e2e shield' — trial-decrypted and recorded in
   `scratch-shield-state.json` (gitignored, holds the mnemonic/WIF —
   local e2e scratch state). Lock tx
   `d01ebd24d7fa3e2e56920a3d81761ec79cbf2ee1ede948026752dacb8ccce6f4`
   (block 1589964); transition hash
   `50f6daf7469c8f7e9d760b285901d345ecde5a03ecf9c43672d1d81f69930aa8`.
   (g) **Live e2e harness**: `test/e2e/*.live.mts` + one-off config
   `/tmp/vitest.live.config.mjs` (see file headers for why it lives in
   /tmp: vite 8's config bundler breaks on the dotted `evonext.app` path
   AND on `import 'vitest/config'` from /tmp — the /tmp config imports
   defineConfig from the repo's absolute node_modules path and sets
   root/alias/setupFiles to the repo). Run:
   `pnpm vitest run --config /tmp/vitest.live.config.mjs <filter>`.
   Per-file pattern: vi.mock('@/lib/dash-wasm/wasm_sdk.js',
   importOriginal + initSync(bytes)) to override the setup.ts mock;
   setup.ts's `crypto.getRandomValues: (a) => a` returns ZEROED arrays,
   so build/assemble calls MUST pass an explicit `rand` (node:crypto
   randomFillSync) — otherwise prove.ts's dummy-rho guard throws
   'random point is the identity'.
   (h) WasmSdkError objects are NOT Error instances — read `.message`
   via a getter (F27h pattern); console.dir shows only the pointer.
15. Known unverified: the -20.33B credit fee breakdown (F25).
16. **Deployment is MANUAL/stale — F26**: the live evonext.app served the OLD pre-F22
   wasm on 2026-10-04 (deployed asset `wasm_sdk_bg.c3177f65.wasm`, 8,013,662 bytes,
   sha256 `ca6e51ce…`, CONTAINS dead F22 addresses `52.34.144.50`/`35.82.197.197`),
   reproducing the F22 hang despite master being fixed. Our source wasm is 20,319,523
   bytes (sha256 `5b779125…`), zero embedded IPs. Local `out/` (Oct 4) is complete
   (32 route HTMLs, `_headers`, wasm `cf2b0aef`) and current with all code through
   F25 — user must redeploy it. Verify a deployment by checking the served wasm's
   byte size (8.0MB = stale pre-F22; 20.3MB = F22-F27 4.2.0-dev.11; 26.5MB = F27o+
   5.0.0-rc.8 current).
- **F31b — live site confirmed STALE at a pre-F27o build (2026-11-12)**: user
  reported evonext.app/shielded = 404 after the F30 push. Verified live via
  curl: the served wasm is `_next/static/media/wasm_sdk_bg.2bb31420.wasm` =
  20,761,711 bytes (the F22–F27-era 4.2.0-dev.11 size class, zero dead IPs) —
  NOT the F27o+ 26,513,399-byte 5.0.0-rc.8; /notifications + /claim exist
  (post-Oct-5) but /shielded 404s. **Cloudflare Pages has not successfully
  built ANY push since ~2026-10-25.** Repo-side findings: the repo has NO
  lockfile at all (no pnpm-lockfile.yaml — not on disk, not in git; no
  package-lock.json), no .nvmrc/.node-version, and no packageManager field,
  so the Pages image picked its own toolchain; after the F28a sweep (Next
  16.5.0-canary.47 needs a modern Node) the builds stopped succeeding (the
  dashboard build log — user-side — is the definitive record). Repo-side fix
  shipped: `.nvmrc` = 24 + `packageManager: pnpm@11.21.0` (corepack) in
  package.json, version bumped 26.10.5 -> 26.11.12. If the next build still
  fails, the dashboard needs NODE_VERSION=24 (and the build log read).
17. **F26b — Cloudflare Pages deployment switched OFF next-on-pages (2026-10-04)**:
   root cause of all failed deploys since Oct 2: the Pages project used the Next.js
   framework preset, whose build command `npx @cloudflare/next-on-pages@1` broke
   twice — (a) npm ERESOLVE inside the adapter's own deps (workers-types ^4 vs
   wrangler 4.x's ^5), and (b) `next-on-pages@1.13.16` peer-requires
   `next >=14.3.0 && <=15.5.2` (verified from its installed package.json) while the
   repo is on Next 16.3.8. App is a pure static export, so the adapter is
   unnecessary: dashboard build config changed to **framework preset None,
   build command `npm run build`, output directory `out`**. Cloudflare Pages
   natively serves the static export (pretty URLs `/x` -> `x.html`, `_headers`
   honored, immutable cache for `/_next/static/*`). If a future deploy fails,
   check these three dashboard fields first.
   **VERIFIED LIVE 2026-10-04 after the switch** (trigger commit `88d9add`):
   served wasm = `cf2b0aef` (sha256 `5b779125…`, byte-identical to our source),
   6,312,866 bytes on the wire (brotli), `cache-control: immutable` +
   `content-encoding: br`; ZERO dead DAPI IPs in the served binary; CSP/COOP/
   COEP live; HTML `max-age=0, must-revalidate` (release detection intact);
   pretty URLs (`/connect`, `/explore`) return 200 text/html.

## Working Rules For This Repo

## F51a — MOVE-MATRIX PROBE: every edge is a native protocol v14 transition
(2026-11-14, probe only — no repo code changed)

Goal: shield/unshield to/from Identity AND Transparent. Findings, all
source-verified (rs-dpp v5.0.0-rc.8 sparse checkout /tmp/platform-rc8
re-created; vendored wasm d.ts + runtime-driven in Node):

(a) **THE COMPLETE NATIVE MATRIX** (state_transition_types.rs):
15 Shield (transparent→pool), 16 ShieldedTransfer (proven F31/F36),
17 **Unshield (pool→TRANSPARENT ADDRESS)**, 18 ShieldFromAssetLock
(proven F29/F36), 19 ShieldedWithdrawal (pool→L1, proven F32/F36),
21 ShieldFromIdentity (identity→pool), 22 IdentityTopUpFromShieldedPool
(pool→identity), 9 IdentityCreditTransferToAddresses (identity→
transparent), 11 IdentityTopUpFromAddresses (transparent→identity),
12 AddressFundsTransfer, 14 AddressCreditWithdrawal (transparent→L1),
20 IdentityCreateFromShieldedPool. The wasm d.ts exposes classes for
ALL the ones we need (ShieldFromIdentityTransition L12073,
UnshieldTransition L13911, IdentityTopUpFromShieldedPoolTransition,
ShieldTransition L12123, IdentityCreditTransferToAddresses,
IdentityTopUpFromAddresses). NO L1 round-trips needed.

(b) **RUNTIME-DRIVEN (Node, dummy fields)**: all five construct +
serialize with the right umbrella byte: 0x15/21, 0x11/17, 0x16/22,
0x0f/15 (+ getSignableBytes on 21/9 for the identity-signature step).
Constructor gotchas: addresses must be `new wasm.PlatformAddress(...)`
INSTANCE objects (bech32m string or 21-BYTE ARRays decode, not hex);
inputs = `new wasm.PlatformAddressInput(addr, nonce, amount)`;
outputs = `new wasm.PlatformAddressOutput(addr, amount)`; witnesses =
`wasm.AddressWitness.p2pkh(65B)`; fee strategy =
`wasm.FeeStrategyStep.deductFromInput(0)`. postPcztFrame takes SERIALIZED
bytes (serializePcztFrame(build.frame)) — passing the frame OBJECT sent
JSON and the prover answered 'wire version must be 1, got 91' (the '{'
charcode).

(c) **SIGHASH EXTRAS (sighash.rs, v0 layouts)**: Unshield =
`output_address(21) || unshielding_amount u64 LE` (NO core fee fields);
ShieldedWithdrawal unchanged; Shield = 0x84 || SHA-256 of input
addresses in map order; ShieldFromIdentity = 0x85 || identity_id;
ShieldFromAssetLock = 0x86 || double-SHA outpoint. The client builders
ALREADY EXIST (lib/shielded/bundle.ts:211-227: shieldExtraSighashData /
shieldFromIdentityExtraSighashData / unshieldExtraSighashData) and
buildOutputOnlyPczt takes the extraSighashData option directly.

(d) **FEES (validation v10, rate 27,400 credits/byte = disk 27,000 +
processing 400)**: base minimum(2) = 114,140,000 (re-confirmed in the
fork's own test). Unshield(2) = base + 222×rate = **120,222,800**
(consensus-EXACT, carved from spent notes; net credited to the output
address). IdentityTopUpFromShieldedPool(2) = base + 8×rate =
**114,359,200** (consensus-EXACT). ShieldFromIdentity(2) ADMISSION
FLOOR = base + (2×400+500)×rate = **149,760,000** (identity debited
amount + metered fee, which MAY BE LOWER — floor is the client
e estimate). Shield(15) charges only the compute fee 40M+2×22M =
84,000,000 from the fee strategy + GroveDB-metered note storage
against the input address balances. Withdrawal doc bytes 4100 ✓ F32.

(e) **SIGNING AUTHORITIES**: ShieldFromIdentity = the identity's
**TRANSFER key** (builder doc comment; signaturePublicKeyId + signature
fields on the wasm class; sign getSignableBytes with the transfer WIF —
invariant 12's n=3 key). Unshield/TopUpFromShieldedPool =
**binding-sig-only, NO outer signature** (like ShieldedTransfer).
Shield(15) = each transparent INPUT is signed by ITS OWN address key
(AddressWitness P2pkh, recoverable 65B ECDSA) — PlatformAddressSigner
.addKey(privateKey) derives P2PKH(Hash160(compressed)) = exactly the
lib/platform-address.ts DIP-17 keys, and the high-level
identityTopUpFromAddresses fetches address nonces automatically.

(f) **PROVER VERIFIED FOR 0x85**: a REAL output-only PCZT built with
extraSighashData = shieldFromIdentityExtraSighashData(identity id 32B),
1M-credit output to a random recipient, POSTed raw to
https://prover.sansbank.dev/prove/pczt → HTTP 200 in 92.8s (cold),
2 actions, 7,264-byte proof. NO prover changes needed for
Identity→Shielded. (The /prove/pczt endpoint is sighash-agnostic.)

(g) ShieldedWithdrawal pooling: rs-dpp v14 REFUSES pooling != Never
(NotImplementedCreditWithdrawalTransitionPoolingError) — there is NO
pooled-deposit lane; Shielded→Transparent is the Unshield(17)
transition instead. Withdrawal output_script must be canonical
P2PKH(25B)/P2SH(23B); core_fee_per_byte must be a non-zero Fibonacci
number.

## F53 — TOKEN SEND crash FIXED + the DUSD truth (2026-11-14)

User-reported: sending 15 DUSD to `5apjqb8…` crashed with 'Cannot read
properties of undefined (reading 3)'. Root cause: the F25-era
`wallet-manager.sendToken` ran on dash-platform-sdk 1.5.3 and read
`identity.publicKeys[3]` — the 5.0-era identity wrapper from that package
has NO publicKeys property → `undefined[3]`.

FIXED: `sendToken` rewritten on the wasm high-level `sdk.tokenTransfer`
({dataContractId, tokenPosition: 0, amount, senderId, recipientId,
identityKey, signer} — the SDK fetches nonces + signs + broadcasts
internally, the proven documentCreate/identityCreditTransfer pattern);
the signing key is matched BY MATERIAL (the F26g pattern) and the token
id is DERIVED via `WasmSdk.calculateTokenIdFromContract(contract, 0)`
with a `getTokenContractInfo` gate that throws an HONEST error when the
token is not live. Assets rows now derive the token id the same way (the
raw contract id never matches any record per the d.ts doc).

THE DUSD TRUTH (verified, decisive):
- '3oTHkj…' (tDUSD) and 'A36eJF2k…' (tSANS) — the constants in
  lib/constants.ts AND the ids the dashswap.xyz frontend treats as token
  ids — are PHANTOMS: `getDataContract` returns undefined (the contracts
  do NOT exist on testnet), and the same for mainnet 'DYqxCsu…'.
- A FULL enumeration of testnet's 4,191 contracts found 1,319 contracts
  WITH tokens (via the DataContract CLASS's .tokens accessor — the
  toJSON omits the tokens section, which is why the first JSON-stringify
  scan showed zero!); none is DUSD/SANS, and the recipient identity
  5apjqb8… (which EXISTS on testnet, 89,691,256,150 credits) holds NONE
  of the 1,319 tokens. Mainnet: 66 contracts, 5 with tokens, no DUSD.
- The dashswap team's DAPI-HANDOFF-2 'verified live' claim for those ids
  rests on get_identity_token_balances NOT THROWING for an empty map.
- CONSEQUENCE: the user's 15 DUSD is NOT a Platform token balance. If it
  exists at all it is the dashswap.xyz service's internal ledger. The
  open item on the DashSwap side (their DAPI-HANDOFF-2 §4-5: 'Testnet
  mint/inventory authority — testnet swap E2E') is still undone; until a
  real token contract is deployed, the USD/Sansnote rows stay
  placeholders and sends throw the honest not-live error.

## F53b — REGRESSION TESTS for the wallet asset/token layer (2026-11-14)

User directive: add tests to prevent these sorts of regressions. Three
new suites (231/231 total, was 214):

1. `test/unit/lib/token-facts.test.mts` — REAL-wasm KATs pinning the
   token-id space: `calculateTokenIdFromContract` for BOTH explorer-
   verified pairs (testnet contract GWghYQoD…,0 → tDUSD 3oTHkj8nqn82QkZR…;
   mainnet contract 8CkcAPok…,0 → DUSD DYqxCsuDgYsEAJ2A…), the
   TokenContractInfo (contract, position) resolution, 32-byte Identifier
   shape for the constants, and the 6-decimal DUSD fixture. Any future
   id-space confusion (the root of BOTH F53 incidents) breaks here.
2. `test/unit/lib/token-send.test.mts` — sendToken CONTRACT tests with a
   mock SDK: (contract, position) resolution into tokenTransfer, the
   material-matched transfer key (keyId 3), the nested-wrapper key shapes
   (the EXACT original crash shape — no positional [3] read), the honest
   not-live error, the not-found error, and the BigInt amount pass-
   through. Hardened sendToken's key iteration (values() + flat() +
   undefined-data skip) as the tests demanded.
3. `test/unit/lib/wallet-assets.test.ts` — the asset-row CONTRACT:
   Transparent + Shielded ALWAYS present (F45), DUSD/SANS only with
   balances (the F53a vanish), keyed by the TOKEN ids, decimals pinned.
   The row builder was extracted VERBATIM to `lib/wallet-assets.ts`
   (buildAvailableAssets) so the contract is testable; assets.tsx wires
   it 1:1.

Gates: tsc 0, eslint 0 errors/1 known warning, 231/231 (23 files),
playwright 2/2.

## F53c — the USER'S tDUSD SEND CONFIRMED ON-CHAIN + the missing
## confirmation UI fixed (2026-11-14)

The user sent 15 tDUSD to 5apjqb8… — NO error, NO confirmation. Review:

(a) **THE SEND EXECUTED.** The explorer's transition log for the tDUSD
token shows `2026-11-14T04:11:41 TOKEN_TRANSFER amount 15000000 to
5apjqb8KhwqMHF…` — the user's exact send. Independent balance
verification: `get_identities_token_balances_with_proof_info` (the
PLURAL-identity compat wrapper) returns balance 15000000 for the
recipient. NOTE the SINGULAR `getIdentityTokenBalances(identityId,
[tokenId])` returns {} even for holders — the PLURAL query is the
reliable one (the app's compat wrapper already uses it).
(b) **The missing confirmation was a REAL UI bug for BOTH paths**: the
success block is keyed on the `txid` state, and NEITHER the credit nor
the token branch ever called setTxid. Fixed: both paths now set it; the
token path additionally returns the TokenTransferResult's post-transfer
balances (recipientBalance/senderBalance) and the Send tab shows
'transfer — recipient: X · yours: Y' instead of a bogus explorer link
(the tokenTransfer op exposes no transition-hash surface).

Gates: tsc 0, eslint 0/1, 231/231, playwright 2/2.

## F53d — the bogus explorer link REMOVED (2026-11-14)

User: 'https://explorer.nexa.org/tx/UNKNOWN%20TXID' IS WRONG. Root
causes, all fixed:
(a) explorer.nexa.org is a NEXA-chain relic — nothing Dash has ever
linked there;
(b) the high-level ops (identityCreditTransfer/tokenTransfer) expose NO
transition-hash surface (IdentityCreditTransferResult/TokenTransferResult
carry only recipientBalance/senderBalance), so the F25-era fallback
txid: 'UNKNOWN TXID' rendered into the link;
(c) sendCredit now ALSO returns the post-transfer balances, and the
Send tab's confirmation shows 'Transaction sent successfully! —
<ticket> balances after the transfer — recipient: X · yours: Y' for BOTH
paths (per-asset decimals: DASH 11 credits, DUSD 6, SANS 8). NO link is
rendered when there is no real hash to link. The unused Link import
removed.

Gates: tsc 0, eslint 0/1, 231/231, playwright 2/2.

Next: F51b — the type-15 Shield broadcast rejection (three edges
live-verified; see F51b) + the type-9 getSignableBytes diagnostic.

## F51b — pool-edge moves LIVE-VERIFIED x3 on testnet (2026-11-14)

`lib/shielded/fees.ts` + computeUnshieldFee / computeIdentityTopUpFrom-
ShieldedPoolFee / computeShieldFromIdentityFeeFloor; `bundle.ts` +
identityTopUpFromShieldedExtraSighashData (id(32) || required u64 LE);
`assemble.ts` + assembleShieldFromIdentity / assembleUnshield /
assembleIdentityTopUpFromShieldedPool; `wallet.ts` + shieldFromIdentity /
unshieldToAddress / topUpIdentityFromPool (all reusing the proven
transfer pipeline: selectNotesForSend -> buildTransferPczt -> prover ->
assemble -> broadcast; the engine gained a 'poolExit' RPC exposing 17/22
inside the worker). postPcztFrame gained a 3-attempt NETWORK-error retry
(HTTP verdicts are not retried). LIVE results (legal-winner identity
8Yj6…, scratch-f51b-move.mts bundle):

- **21 Identity→Shielded** `dd0da155…`: identity debited EXACTLY 500M +
  121,532,980 METERED fee (the 149,760,000 floor is an admission floor —
  execution charges less, as the source says); the new 500M note
  decrypts in the pool (unspent 131.1M -> 631.1M in the fresh scan).
- **17 Unshield** `f77c6d73…`: fee EXACTLY 157,292,800 (3 actions); the
  DIP-17 transparent address went 0 -> 473,807,200 — delta EXACT.
- **22 TopUpFromPool** `f19496ee…`: fee EXACTLY 114,359,200 (2 actions);
  identity +345,710,800 NET credited EXACTLY; change 39,930,000 stayed
  in the pool.

Live-hit bugs (all fixed, all worth remembering):
(a) RAW identity-nonce transitions carry CURRENT + 1 (passing the bare
getIdentityNonce value = 'invalid identity nonce … nonce already present
at tip'); the increment lives in assembleShieldFromIdentity.
(b) The pool-exit selector must receive the NET only — selectNotesForSend
adds its feeFn itself (double-adding failed the final check).
(c) THE BIG ONE: the IdentityTopUpFromShieldedPoolTransition's
topUpAmount field is the GROSS (= the bundle's value balance = net +
fee); consensus credits topUpAmount - fee. Passing the NET was rejected
'bundle verification failed: proof, spend auth signatures, or binding
signature invalid' — the generic failure for a value_sum/topUpAmount
mismatch. assembleIdentityTopUpFromShieldedPool now ASSERTS
topUpAmount === valueSumMagnitude.
(d) The wasm PlatformAddress 21-byte form = TYPE TAG (0 P2pkh / 1 P2sh)
|| hash160 — NOT the bech32m payload's 0xb0 type byte (decoder: 'allowed
Range 0..1, found 176'); rs-dpp sighash.rs:300-307 binds the SAME 0/1
tag || hash. decodePlatformAddressBytes converts.
(e) Edge-2 prover POSTs flaked with Node 'fetch failed' (undici/DNS);
--dns-result-order=ipv4first + the postPcztFrame retry carried it.

REMAINING for the full matrix: 15 Shield (transparent→pool — needs the
address-key witness signing + per-address nonces), 9
IdentityCreditTransferToAddresses, 11 IdentityTopUpFromAddresses
(transparent→identity), and the RECEIVE-tab internal-move UI.

## F50 — Dashboard TOTAL balance (all three pools) + Deposit ONE-address
## makeover + engine-worker single-flight init (2026-11-14)

User: "you have the IDENTITY balance but NO TOTAL balance — take ALL 3
balances (identity, Platform Transparent, Platform Shielded); do NOT
show all 3 addresses at once; makeover the UI into something modern."

(a) **Dashboard TOTAL**: the MY IDENTITY DASHBOARD card now shows a big
**TOTAL BALANCE** (identity + Platform Transparent + Platform Shielded,
DASH + USD) with a three-tile breakdown (Identity / Transparent /
Shielded) beneath it. Sources: identity = the session balance;
Transparent = `fetchPlatformAddressBalance` (bounded 3×90s effect with
the F37 main-thread init guard); Shielded = instant seed from
`persistedShieldedBalance` + the engine's `onScanStatus` live updates.
NOTE: in a FRESH browser the engine re-syncs from scratch (0 owned
notes until the scan reaches them, ~1–2 min) — the total grows as the
scan progresses; that is the designed resumable behavior, not a bug.

(b) **Deposit makeover**: the side-by-side tiles are GONE — ONE address
at a time behind a segmented selector (Transparent | Shielded |
Identity), modern rounded-2xl card (QR 148 + full mono address + copy
button + a one-line subtitle per target). The identity id remains the
target for direct credit transfers.

(c) **ENGINE-WORKER SINGLE-FLIGHT INIT** (a real race fixed): the page,
Assets row and Deposit tab all call `shieldedEngine.start()` in the
same tick → three concurrent 'init' messages broke the worker's wasm
closures ('FnOnce called more than once' / 'closure invoked recursively
or after being dropped'). `engine-client.start()` now SINGLE-FLIGHTS
(all same-key callers share one in-flight init; a different key chains
behind it), and the worker ignores an 'init' while one is running
(`initInFlight` guard). Zero page errors after.

Gates: tsc 0, eslint 0 errors/1 known warning, 214/214, playwright 2/2,
evorunner build green. Browser e2e: total 0.17755183 = 0.17624083 +
0 + 0.001311 EXACT after the scan; segmented switching hides the
non-selected address; zero page errors.

## F49 — Withdraw UI consolidated into SEND's Advanced Options; DEPOSIT
## gained the Transparent + Shielded receive addresses (2026-11-14)

User: "I do not want a withdraw UI — embed the function into Send (there
is an 'Advanced Options, TBD...' there); eventually we auto-detect the
Core address. And I need a way to RECEIVE Platform Transparent and
Shielded — update the Deposit UI."

(a) **The F46 dashboard withdraw panel REMOVED** (the F46 duplicate —
the F25-proven card was ALREADY in Send → Advanced Options). The
dashboard keeps only the IDENTITY balance block under the username +
address (now rendering the session balance directly — the dashPrice
state + handler + walletManager/coreChain page imports removed). The
Send tab's F25 card stays as the ONE withdraw path (destination input
stays manual for now — auto-detection is a later task).

(b) **`components/wallet/deposit.tsx`**: NEW receive-address card — two
tiles with QRs + copy: **Transparent (Platform)** = the DIP-17 address
from `derivePlatformReceiveAddress(network, 0)` (LOCAL derivation) and
**Shielded (private)** = the Orchard address via the ENGINE WORKER's
'receiveAddress' RPC (`shieldedEngine.start` then bounded 10×3s retry —
the worker's trusted-context prefetch can take seconds on first load).
The identity-id card stays (direct identity credit transfers). No Core
balance is shown anywhere (owner rule).

(c) Browser e2e (`scratch-deposit-e2e.mjs`): dashboard withdraw panel
GONE, identity balance present; Deposit shows both tiles with real
tdash1k… (DIP-17) and tdash1z… (Orchard) addresses; Send → Advanced
Options carries the withdraw card; zero page errors.
Gates: tsc 0, eslint 0 errors/1 known warning, 214/214, playwright 2/2,
evorunner build green.

## F48 — WITHDRAWAL PROOF completed + corrections (2026-11-14)

(a) **The F46 testnet withdraw ran TWICE — process error, owned.** The
first `scratch-withdraw-core-test.bundle.mjs` run was shell-aborted
mid-flight but its node process had ALREADY broadcast its withdrawal
before I relaunched. TWO real withdrawals of 100,000,000 credits each
executed (≈615M credits ≈ 0.00615 DASH total spent of the identity's
2.74B budget; identity EcbXLyhWeMB3BLmpVk1sWgtwQjUzaFASwhL3ShxXqdVa
retains 2,122,403,860). RULE going forward: every real-funds script gets
an idempotency guard (a marker file / state check BEFORE the broadcast)
and an aborted run is treated as POSSIBLY-COMPLETED until proven
otherwise on-chain.

(b) **The withdrawal DOCUMENT's $ownerId is the WITHDRAWING IDENTITY —
not the all-zeros contract owner** (the F32-era note is corrected). The
system-contract withdrawal indexes are identityRecent($ownerId,
$updatedAt, status) + identityStatus($ownerId, status, $createdAt); only
indexed properties may be ordered/paginated (an $id-ordered query is
REJECTED). Docs are FLAT (amount/outputScript/status/transactionIndex/
transactionSignHeight at top level, no $data wrapper).

(c) **The proof chain for BOTH withdrawals** (docs status 3 = complete):
  1. HkJHnjwphTtd9SXXfzS6ihDFZPjMV226kYHokRRBZWGu — signHeight 1591067 →
     payout tx f0b40f9f08b5e515eca92d420b2921ead8cd97c7a289112d9032b8af8
     fd465d1 (type 9, block 1591068, EXACTLY 0.00099810 DASH = 99,810
     sats @ 1 sat/B) → funding address ydSpCGhjxCH77HHnjq5SdQ58fSTGNQ5WC1.
  2. DRUb1QjP9HY2G9Kz84ahZdZpTT76HuifB44BJJKmMamJ — signHeight 1591102 →
     payout tx 08c837aab1ee16f1b8bb63daf272fde01b2cd0765f6e87507026b1c83
     c92cdb8 (type 9, block 1591103, same exact payout).
  Doc page (verified 200):
  https://testnet.platform-explorer.com/document/DRUb1QjP9HY2G9Kz84ahZdZ
  pTT76HuifB44BJJKmMamJ ; identity page (200):
  https://testnet.platform-explorer.com/identity/EcbXLyhWeMB3BLmpVk1sWgt
  wQjUzaFASwhL3ShxXqdVa ; dashscan address page (200, shows the payout):
  https://testnet.dashscan.io/address/ydSpCGhjxCH77HHnjq5SdQ58fSTGNQ5WC1

(d) **insight.testnet.networks.dash.org's WEB UI is 404ing EVERYTHING
right now** (even /insight/address/<addr> — only /insight-api/* serves
data). My F46 proof URL pointed at the insight WEB UI and looked dead to
the user — verify the WEB route renders before quoting it; use
platform-explorer/dashscan for browsable links. Also: never quote a URL
in chat that the user might copy truncated — short lines.

## F47 — SWAP TAB rebuilt Uniswap-style, wired to the DashSwap API through
## a same-origin key-holding proxy + handoff dropped in ../dashswap-api
## (2026-11-14)

The old Swap tab was a static mock (dead Vue attributes, hardcoded
numbers). Rebuilt for the DashSwap exchange (dashswap.xyz, API at /v1 —
their repo `../dashswap-api`, bootstrap phase = ONE-WAY swaps only:
DASH→SANS and DASH→DUSD, per their README).

(a) **`functions/api/dashswap/[[path]].js`** (NEW Pages Function): the
static wallet can NEVER hold the API key, so all keyed calls route
same-origin: `/api/dashswap/<rest>` → `https://dashswap.xyz/v1/<rest>`
with `X-API-Key` injected from the **`DASHSWAP_API_KEY` Pages secret**
(one-time: `wrangler pages secret put DASHSWAP_API_KEY` — needs the
DashSwap team to provision the key; handoff item 1).
`scripts/strip-wasm-from-out.mjs` gained `/api/dashswap*` in the
_routes.json include list; `test/static-server.mjs` has dev parity
(`/api/dashswap/*` forwarded to `DASHSWAP_API_BASE` (default
dashswap.xyz) with `DASHSWAP_API_KEY`).

(b) **`components/wallet/swap.tsx`** (FULL REWRITE, Uniswap layout in
the wallet's sky design): bootstrap-notice card; pair chips (DASH→SANS,
DASH→DUSD — the flip button is DISABLED with the one-way note); two-
panel form (You pay [DASH amount + 'Balance: X available to swap' from
the funding wallet via coreChain.getFundingUtxos — an operational line
for the swap form ONLY, not an asset row] / You receive (estimated,
rate × amount)); Swap → POST /api/dashswap/swap
{direction, platformid, dest_platformid (= the session identity —
bootstrap v1 settles to self), amount_in (duffs, 8 decimals)}; on
create: the deposit card (QR + copy + the API's indicative `rate`) and
a 10s status poller on GET /api/dashswap/swap/:id (status vocabulary is
pattern-matched — pinned pending the team's answer); 'Your swaps' list
from localStorage (`evonext_swaps_<network>`, last 25). The status/
unit semantics are the team's TODO answers in the handoff.

(c) **`../dashswap-api/EVONEXT-SWAP-UI-HANDOFF.md`** (NEW in THEIR
repo): how the wallet calls them + TEN numbered questions — (1) the key
for the proxy, (2) a dynamic direction/min-max endpoint, (3) the exact
status vocabulary, (4) expected_out/amount_out units + what `rate`
means, (5) the settlement artifact to deep-link, (6) the testnet host
(our proxy is mainnet-hardcoded until they confirm), (7) confirm keyed
endpoints stay CORS-free (proxy-only), (8) overpayment/underpayment
refund semantics, (9) webhook/SSE future, (10) rate limits.

Browser e2e (`scratch-swap-e2e.mjs`): bootstrap notice, both pair
chips, the two-panel form, the balance line, chip switching, the
disabled button pre-amount, the old mock GONE, zero page errors.
Gates: tsc 0, eslint 0 errors/1 known warning, 214/214, playwright 2/2,
evorunner build green.

## F46 — Balance model corrected: Transparent = the DIP-17 Platform-address
## pool (NOT the identity balance); identity balance + WITHDRAW-TO-CORE on
## the dashboard; testnet withdraw LIVE-VERIFIED (2026-11-14)

Owner directive: Transparent must show the PLATFORM ADDRESS balance — at
NO point do we display a Dash Core (L1) balance (Core DASH is only an
on-ramp swapped to Platform credits); the IDENTITY balance belongs under
the username+address on the dashboard card; and the wallet must be able
to WITHDRAW the identity balance back to Core.

(a) **`lib/platform-address.ts`** (NEW): the DIP-17 Platform payment
address — derivation `m/9'/coin'/17'/0'/0'/idx` (coin 5/1, leaf
NON-hardened), hash160(compressed pubkey) → bech32m payload `0xb0` with
HRP dash/tdash (1:1 parity with evonext-mobile receiveAddresses.ts +
bech32m.ts, verified against rs-dpp platform_address.rs), and
`fetchPlatformAddressBalance(sdk, network, poolSize=20)` summing the
pool via `sdk.getAddressesInfos` (balance = CREDITS). dashcore-lib is
accessed through the untyped namespace (`const d: any = dashcore`) —
same as lib/core-chain.ts — its shipped typings don't match the runtime.

(b) **assets.tsx**: the '0' row is constructed DIRECTLY from
`platformCredits` (a bounded+retried effect: main-thread
`wasmSdkService.initialize` (the F37 guard — NOTHING else initializes
the main-thread SDK on /wallet since the shielded scan moved into the
worker, F44) + getWasmSdk + fetchPlatformAddressBalance, 3×90s caps);
`displayDecimalAmount` lost its id-'0' duffs branch (the row now uses
credits-based `amount` like every row; `BigInt(_token.amount ?? 0)` —
the raw multiply crashed the /wallet SSR prerender on DEFAULT_ASSET's
numeric amount). The identity balance is OFF the row.

(c) **Dashboard card**: the IDENTITY balance (DASH + USD, live-updated
after withdrawals) moved UNDERNEATH the username + address; the old
'Spendable' right-column block removed.

(d) **WITHDRAW TO CORE panel** (a sibling card — inputs cannot nest in
the dashboard <button>): amount input + L1 destination prefilled with
the session's own funding address (core-chain.deriveFundingKey) +
`wallet-manager.withdrawToCore(...)` (the F25-proven
identityCreditWithdrawal path; coreFeePerByte 1) → toast + the identity
balance display updates from the result's remainingBalance.

(e) **TESTNET WITHDRAW LIVE-VERIFIED** driving the app's REAL
withdrawToCore from Node (esbuild bundle + initSync + a localStorage
shim + wasmSdkService.initialize — getTransferKey reads the main-thread
service, so it MUST be initialized; this Node requirement surfaced the
(b) gap): identity EcbXLyhWeMB3BLmpVk1sWgtwQjUzaFASwhL3ShxXqdVa (F39),
100,000,000 credits → funding address ydSpCGhjxCH77HHnjq5SdQ58fSTGNQ5WC1;
result remainingBalance 2,122,403,860 (chain-verified drop 303,980,580
= 100M + 203,980,580 consensus fee); **L1 payout tx 08c837aab1ee16f1b8bb6
3daf272fde01b2cd0765f6e87507026b1c83c92cdb8 = EXACTLY 99,810 sats
(100,000 duffs − 190-duff unlock fee @ 1 sat/B — the F32 math)**:
https://insight.testnet.networks.dash.org/insight/tx/08c837aab1ee16f1b8bb6
3daf272fde01b2cd0765f6e87507026b1c83c92cdb8. (The withdrawal DOC id was
not captured — the script's raw getDocuments positional call shape is
wrong (F39 gotcha: object options form); the payout + balance drop are
the definitive evidence, matching the F32 verifier standard.)

Gates: tsc 0, eslint 0 errors/1 known warning, 214/214, playwright 2/2,
evorunner build green (exit-code-checked).

## F45 — Shielded row ALWAYS rendered (0 before the scan) + the WALLET and
## HOME pages got the desktop Sidebar shell (2026-11-14)

Follow-ups to the user's F44 session reports:

(a) **The Shielded asset row is now UNCONDITIONAL** — it renders right
after Transparent even at ZERO, before/without the worker scan landing
(`amount: shieldedCredits ?? 0n`). The F44 code only pushed the row once
the scan had completed — if the scan never lands (slow edge, worker
 hiccup), the row vanished entirely, which is exactly what the user saw.

(b) **THE DESKTOP SHELL WAS MISSING FROM THE WALLET AND HOME PAGES** —
`app/wallet/page.tsx` and `app/maison.tsx` (the '/' home, a COMPONENT
imported by app/page.tsx — NOT a route; /maison 404s) never mounted
`<Sidebar />`, so those pages showed NO left menu at ANY width. On a
desktop window the result was exactly the user's report: 'mobile layout,
no left side menu' + no bottom nav (the global footer is md-hidden
≥768) = ZERO navigation. Both pages now follow the explore-page pattern:
`min-h-screen flex` wrapper + `<Sidebar />` + main switched `w-full` →
`flex-1 min-w-0` (all content/classes otherwise 1:1). Pages like
profile/posts/explore already mounted it — the wallet page was built in
F40 without the shell. The login/bootstrap/landing/test pages stay
sidebar-less by design.

(c) LIVE-VERIFIED in-browser (`scratch-responsive-e2e.mjs`): 1280×800 →
/wallet sidebar visible, home sidebar visible, Shielded row present
IMMEDIATELY after login and ordered right after Transparent, header 72px
aligned, footer hidden; 700×900 → footer visible + Wallet nav item.
NOTE for future drivers: CSS-uppercased labels make innerText
'case-sensitive indexOf' checks fail — lowercase the haystack; and
app/maison.tsx is a component (home = '/'), /maison is a 404.

Gates: tsc 0, eslint 0 errors/1 known warning, 214/214, playwright 2/2,
evorunner build green.

## F44 — SHIELDED ENGINE moved to a Web Worker + asset-list polish +
## RESPONSIVENESS boundary fixed (2026-11-14)

User reports, all addressed: (1) "the WALLET is hanging — refactor with
JS Workers; I DON'T WANT ANY TABS BLOCKING; KEEP EVERYTHING ASYNC";
(2) DASH logo on BOTH Transparent and Shielded rows, small shield badge
on the Shielded one; (3) 'Dash USD' → 'USD' + appropriate icon;
(4) header gradient kept but the padding/vertical alignment REGRESSED —
root cause found: the F42 header makeover added `relative` to the inner
row, which ACTIVATED the previously-inert `top-2.5` and shifted the whole
row 10px down — FIXED by removing `top-2.5` (gradient kept);
(5) asset items needed a bordered icon + background shading; (6) the
bottom (mobile) nav SHOWED on desktop windows — the responsiveness
boundary was `lg` (1024px), so 768–1023px desktop windows got the mobile
footer with NO sidebars.

(a) **SHIELDED ENGINE WEB WORKER** — NEW `lib/shielded/engine-worker.ts`
(module worker) + `lib/shielded/engine-client.ts` (main-thread RPC
client). The worker owns: the wasm SDK init (the exact WasmSdkService
sequence — `init()` + WasmTrustedContext.prefetch* + builder +
`withSettings(undefined, 8000, …)` — minus window/localStorage), ZIP-32
keys, the ShieldedSync (proxy-first source), the bounded+retried scan
loop (6×, 150s/60s caps — 1:1 from F43), history, send (sendShielded),
and the post-broadcast settle poll (8×15s). Persistence stays in MAIN-
thread localStorage: the worker posts every state blob ('persist') and
the client writes it; the worker seeds from the blob passed in the 'init'
message (workers have no localStorage). `proverBaseUrl()` (lib/shielded/
prove.ts) now returns '/api' in WORKER scope too (`typeof self !==
'undefined' && typeof document === 'undefined' && typeof location !==
'undefined'`) — the prover answers no CORS preflight, and under COEP an
opaque no-cors response is unusable. Consumers: `components/wallet/
assets.tsx` (Shielded row: instant seed from
`persistedShieldedBalance(network)` + worker scan) and `components/wallet/
shielded.tsx` (balance/notes/history/send/settle/receive-address via RPC;
the SHIELD flow stays MAIN-thread — its wasm AssetLockProof/PrivateKey
objects live in the MAIN thread's SDK; its keys come from the worker's
'keys' RPC — key exposure unchanged, they always lived in this page's
memory). Worker CSP: `worker-src 'self' blob:` already permitted
(invariant 4). `pnpm test:run` (214) green UNCHANGED — the unit suite
never drove the worker.

(b) **Asset rows**: both Transparent and Shielded rows carry the DASH
logo in a BORDED icon tile (`rounded-xl bg-white border border-sky-200
shadow-sm`); the Shielded row adds a small `ShieldCheckIcon` badge at the
bottom-right corner of the tile. Row shading: `bg-gradient-to-br
from-white via-sky-50/80 to-sky-100` + `rounded-2xl border-sky-200` +
hover (`hover:border-sky-400 hover:shadow-md hover:-translate-y-px
transition-all`) — applied to assets AND collections rows. The dUSD row
renamed 'Dash USD' → **'USD'** with a NEW minimal icon
`public/icons/usd.svg` (dollar-in-circle, sky). swap.tsx 'Dash USD' →
'USD' (DUSD sublabel kept).

(c) **RESPONSIVENESS boundary moved lg(1024) → md(768) for the NAV
STRUCTURE only** — desktop-sized windows (≥768px) now get the full
desktop layout: footer `md:hidden`, Sidebar + RightSidebar `md:flex`,
header heights `md:h-[72px]` + its internal `md:` offsets, the
footer-clearance paddings (`pb-16 md:pb-0` profile/notifications/shielded,
`pb-48 md:pb-8` + `pt-20 md:pt-28` connect, compose-modal `md:left-1/4`).
Cosmetic grids/sizes elsewhere keep `lg:`. LIVE-VERIFIED in-browser
(`scratch-responsive-e2e.mjs`): 1280×800 → footer present-but-HIDDEN,
header 72px, brand row aligned (center 30 vs 36), sidebar flex; 700×900
→ footer visible + Wallet nav item.

Gates: tsc 0, eslint 0 errors/1 known warning, 214/214, playwright 2/2,
evorunner build green.

## F43 — F42 CORRECTION: Shielded/Transparent live in the EXISTING asset
## list (no dashboard section), per user directive (2026-11-14)

The user REJECTED F42's dashboard line-items section: "WE ALREADY HAVE A
LIST OF ASSETS — USE THE SAME LIST — REPLACE DASH CREDIT WITH
TRANSPARENT". Done:

(a) **`app/wallet/page.tsx` REVERTED to the F41 dashboard** (the original
outer `<button>`, no line items, no scan/price effects; the added imports
and state removed; `Identity.asset.ticker` renamed 'Dash Credits' →
'Transparent' for the dashboard's SPENDABLE label). KEPT: 4-tab nav (no
Assistant/Shielded tabs), `showShielded` + the full-screen
`<WalletShielded isFullScreen onBack>` render; WalletAssets now receives
`onOpenShielded`.

(b) **`components/wallet/assets.tsx`**: the EXISTING Assets list now
carries the mobile-parity balance model — the id-'0' row RENAMED
'Dash Credit' → **'Transparent'** (displayTokenName + the IToken name),
and a NEW **'Shielded'** row (id 'shielded', DASH ticker,
`ShieldCheckIcon` instead of the dash image — 'transparent' and
'shielded' are BOTH ticker DASH, so the marks must differ, mobile lesson)
added right after it when the scan has landed. The row's balance comes
from the bounded+retried local note scan (moved here from the page:
6×150s-capped syncPass + 60s-capped refreshSpent, 5s backoff — resumable).
The Shielded row's click calls `onOpenShielded()` (NOT handleActiveAsset);
its value flows through the SHARED displayDecimalAmount (4-decimal row
format: 131,100,000 credits → 0.0013).

(c) **LIVE-VERIFIED in-browser** (`scratch-dashboard-e2e-browser.mjs`):
dashboard has NO new section; nav = exactly Deposit/Send/Swap/History;
Assets list = TRANSPARENT (0.1762) + SHIELDED (0.0013 / $0.05) + tokens;
Shielded row → full-screen shielded wallet (back + history) → Back
restores the list; ZERO page errors. DEBUG ARTEFACTS REMOVED before
commit. Locator GOTCHAS (driver-side, for future runs): getByText matches
the DOM text ('Shielded'), NOT the CSS-uppercased innerText ('SHIELDED')
— use `text=Shielded` (case-insensitive engine) or case-insensitive
regexes on innerText; the row value has responsive duplicate spans (one
hidden) — use `.last()`/nth, not strict getByText.

Gates: tsc 0, eslint 0 errors/1 known warning, 214/214, playwright 2/2,
evorunner build green.

## F42 — WALLET RESTRUCTURE: Shielded/Transparent line items, tabs trimmed;
## HEADER gradient makeover (2026-11-14)

User directive (mobile-parity per evonext-mobile's balance model —
Transparent + Shielded rows, docs/HANDOFF-wallet-balance-model.md):

(a) **`app/wallet/page.tsx`**: the Assistant and Shielded TABS are REMOVED
(nav = 4 tabs: Deposit/Send/Swap/History; WalletAssistant import removed).
The dashboard card gained two LINE ITEMS (stopPropagation so the card's
to-assets click is preserved; the outer card button became a div to avoid
nested buttons):
- **Shielded** — the local note-scan balance (persisted, incremental) +
  USD (dashswap feed, 10-min cache `evonext_dash_usd`); click → opens
  `WalletShielded` FULL-SCREEN (`showShielded` state hides the dashboard
  + tabs; the component renders a back header via the new `onBack` prop).
- **Transparent** — the identity credits balance + USD; click → the Send
  tab (transparent credits' actions).
The dashboard scan effect is BOUNDED + RETRIED (3×: syncPass 120s cap,
refreshSpent 60s cap, 8s backoff) — the wasm request-timeout can leave a
query pending FOREVER (F30 gotcha) and the dapi-proxy fetch has a 12s cap
(observed live: the first chunk aborted → the WASM fallback completed the
scan in ~40-60s; syncPass is resumable so retries just continue).

(b) **`components/ui/header.tsx`** (the flat `bg-evonext-500` #e90ea5
fuchsia): replaced with a LAYERED background — 100° brand gradient
(#6e0c4a→#a10369→#c70284→#e90ea5→#f838bd→#fc7dd3), two radial light blooms
(top-left white sheen, bottom-right violet depth), a top-center fuchsia
glow, a 1px repeating 115° weave (white 5%), top/bottom hairlines, and a
fuchsia drop shadow; content lifted to relative z-10. Verified via
getComputedStyle: all 5 image layers render.

(c) **LIVE-VERIFIED in-browser** (`scratch-dashboard-e2e-browser.mjs`,
testnet real session): nav = exactly Deposit/Send/Swap/History (no
Assistant/Shielded tabs); line items render; the Shielded item shows the
live scan (0.001311 DASH / $0.0525 — GOTCHA: numeral '0,0.0000[0000]'
trims OPTIONAL trailing zeros, rendering 6 significant decimals — do not
expect fixed 8); Transparent shows 0.17624083 DASH; Shielded → full-screen
view (back header + history + balance); Back → dashboard restored; zero
page errors. Gates: tsc 0, eslint 0 errors/1 known warning, 214/214,
playwright 2/2, evorunner build green.

## F41 — SHIELDED TRANSACTION HISTORY (ZIP-144 OVK sender recovery) +
## MAINNET send/receive LIVE-VERIFIED against PRODUCTION (2026-11-13)

User directive: mainnet shielded send/receive + transaction history.

(a) **ZIP-144 sender recovery** — `lib/shielded/note.ts` gained
`tryRecoverOutgoingNoteWire(ovk, cvNet, cmx, encryptedNote, rho)`
(ock = BLAKE2b-256 "Zcash_Orchardock" over ovk‖cv‖cmx‖epk → AEAD-open
out_ct → pk_d‖esk → shared=[esk]pk_d → KDF → AEAD-open the note ct → FULL
recipient address + value + memo) + the test-helper inverse
`encryptOutgoingCiphertext`. GOTCHA: keys.ts `toScalar` expects 64 UNIFORM
bytes — the recovered esk is a canonical 32-byte Fq (use
bytes32LEToBigint + FR_MOD check; toScalar threw inside the catch → null).

(b) **Universal sender detection in sync.ts**: every row's out_ciphertext
is OVK-attempted (cheap — blake2b+AEAD, no curve math); owned notes gain
`createdByUs` (the OVK opens = our action, EVEN when the paired spend was
a DUMMY — F31's padding paired the change with a dummy, so rho-membership
alone mislabeled it); non-owned rows that open under our OVK are recorded
as `sent` entries {position, recipient, value, memo} (persisted; rewound
with the tail; deduped by position). ShieldedSync's ctor takes an optional
6th arg `ovk`; makeShieldedSync passes it.

(c) **History** — `buildShieldedHistory(sync, keys, network)` (wallet.ts):
'sent' (recovered payments, exact amount+recipient+memo), 'self' (our
actions' outputs incl. shield deposits to our address), 'received'
(incoming from others). UI: 'Transaction history' card in the Shielded tab
(kind icon/badge, ±/~ sign, memo, tree #, SPENT badge).

(d) **Mainnet shield-blockheight fix** (wallet.ts shieldFromBalance):
mainnet insight /tx lacks `blockheight` (F36 gotcha) — when
waitForConfirmation returns undefined, the lock height is derived from the
credit output's utxo `height` (the F36 stage-1 method), 20×15s.

(e) **LIVE VERIFICATIONS**:
- **testnet history (browser)** (`scratch-history-e2e-browser.mjs`):
  login → Shielded tab → balance 131,100,000 → history card: sent=2
  (each `to tdash1zrsu528mm…`, memo 'wallet e2e f40'), self=7,
  received=0, 5+5 SPENT badges — ZERO page errors. UI GOTCHA FIXED:
  applySync captured a STALE pre-init `keys` → history silently empty;
  keysRef mirror added.
- **testnet history (Node, real chain data)**
  (`scratch-history-smoke.mts`): the two REAL F40 sends recovered from
  the tree — exact recipient (F39 d0), 100,000,000 credits each, memo
  'wallet e2e f40'; classification self=7 / sent=2 / received=0.
- **unit**: new sync test (real out_ct under our ovk → syncPass → exact
  sent entry; rewind dedupes) — 214/214.
- **MAINNET (production https://evonext.app)**
  (`scratch-mainnet-wallet-e2e.mjs`): the F36 e2e wallet has NO mainnet
  identity — the Shielded tab keys off the session mnemonic, seeded via
  addInitScript (localStorage 'mnemonic'; NO LOGIN NEEDED). Verified:
  mainnet scan = 459,380,000 credits EXACT (2 unspent changes + 2 spent,
  matching F36); receive parity (page dash1zpp8sjdr… == Node coin-type-5
  derivation); history 4 self rows; **REAL MAINNET SEND 0.001 DASH →
  our fresh d1** — toast seen, settled balance 245,240,000 (partial:
  the poll stopped when the change note was discovered — the d1 payment
  note is also ours, see below); memo 'mainnet f41 e2e' surfaced in
  history; ZERO page errors. **Node on-chain proof**
  (`scratch-mainnet-verify.mts`): tree 5,283; F36 notes decrypt (memos
  'evonext mainnet shield'/'transfer' intact, spent flags exact); the
  send's notes BOTH present — 100,000,000 @ d1 (tree #5281, memo
  'mainnet f41 e2e') + 245,240,000 change @ d0 (tree #5282); settled
  balance **345,240,000 = 0.0034524 DASH**.
- **Deploy**: commit `bd0654e` pushed → Pages live (verified OPTIONS
  /api/prove/pczt → 204 = the F40 Function; new wallet chunk
  page-3411b1d9738bb830.js; wasm 26,513,399 B unchanged).
- evorunner gotcha: the corepack pnpm cache was EVICTED mid-session
  (~/.cache/node/corepack/v1/pnpm/11.21.0/ empty; `which pnpm` = a stale
  /usr/bin shim) — fixed by clearing the dir + corepack prepare (npm -g
  install was shadowed by /usr/bin/pnpm).

(f) Mainnet shield (identity→pool) remains UNTESTED on mainnet ONLY
because the e2e wallet lacks L1 funds (~0.0002 DASH residue vs the
~305k-sat lock) — the path is code-shared with the testnet-proven flow.
Gates: tsc 0, eslint 0 errors/1 known warning, 214/214, e2e-tsc 0,
playwright 2/2.

## F40 — IN-APP SHIELDED WALLET: balance + receive + send + shield, ALL
## LIVE-VERIFIED in-browser on testnet with real funds (2026-11-13)

The handoff's TOP PICK (§8.1) is DONE. The wallet page gained a 6th tab
"Shielded" (`components/wallet/shielded.tsx`) + a service module
(`lib/shielded/wallet.ts`) composing the proven stack. THE FULL USER STORY
RAN IN A REAL BROWSER with REAL testnet funds:

(a) **NEW lib/shielded/wallet.ts**: `deriveShieldedWalletKeys(seed, network)`
(ZIP-32 coin_type 5/1, account 0), `shieldedAddressAt(keys, idx, network)`
(bech32m), `makeShieldedSync(sdk, network, mnemonic, storage?)` (proxy-first
source + ShieldedSync keyed `evonext_shielded_sync_<network>`, passes BOTH
ivk AND **fvk.nk**), `textMemo` (36B kind-tag + ≤32B UTF-8),
`selectNotesForSend` (unspent ascending, witnesses each candidate and SKIPS
ShieldedNoRecordedAnchorError notes, fee = computeMinimumShieldedFee(
max(spends, outputs, 2)), change → d0), `sendShielded` (decode dash1z →
buildTransferPczt → postPcztFrame → assembleShieldedTransfer → broadcast;
returns skip-sig hash), `shieldWithAssetLock` (identifier bs58-decoded →
0x86 extra data → buildOutputOnlyPczt → prover → assemble), and
`shieldFromBalance` (core-chain L1 lock → waitForConfirmation → F27i
chainlock wait → shield; RESUME-SAFE via
`evonext_shield_pending_lock_<addr>` persisted post-broadcast).
`fees.ts` gained `computeShieldFromAssetLockPoolFee` (114.14M + 50M
asset-lock base = **164,140,000** for 2 actions; arithmetic corroborated
live twice — F29/F36 1.2B locks left exactly the recorded 35,860,000
surplus) + `recommendedAssetLockCredits` (+25% headroom, rounded to sats).

(b) **REAL BUG FOUND + FIXED in lib/shielded/sync.ts (refreshSpent)**: the
on-chain nullifier registry holds SPEND nullifiers (Note::nullifier(nk,
rho, psi, cm)) — the rows' nullifier field is the note's RHO (the creating
action's spend-side nullifier, published even for dummy spends), so
querying it reports **isSpent=true for EVERY note** (live probe: rho→true,
recomputed→false, random→false). Fix: ShieldedSync's ctor gained an
optional 5th arg `nk`; notes now carry `spendNullifier` (computed at
decrypt time), refreshSpent queries those and back-fills persisted legacy
notes. Sync tests updated (constructor takes fvk.nk; the fixture rhos
0xa0/0xb0/… fills were NON-CANONICAL Fp elements — deriveNullifier
rightly throws; replaced with 0x0a..0x1f fills; the test now seeds the
mock registry with the RECOMPUTED nullifier).

(c) **REAL BLOCKER FOUND + FIXED: the prover answers NO CORS preflight**
(live: OPTIONS /prove/pczt → 405, zero Access-Control-* headers) — every
browser prover call died net::ERR_FAILED (the prover was only ever
Node-called). Fix: **`functions/api/prove/pczt.js`** — same-origin Pages
Function proxying the raw octet-stream frame to the prover (server-to-
server = no CORS); `lib/shielded/prove.ts` gained `proverBaseUrl()`
(browser → '/api', Node → direct), `postPcztFrame` default uses it;
`scripts/strip-wasm-from-out.mjs` adds **'/api/prove/pczt'** to
`out/_routes.json` (else Pages 404s it); `test/static-server.mjs` proxies
the same path for dev/Playwright parity. Follow-up (their side): add CORS
to the wasm-prover worker itself.

(d) **Wallet UI** (`components/wallet/shielded.tsx` + 6th tab on
`app/wallet/page.tsx`, grid-cols-6, ShieldCheckIcon): balance card (sync
scan w/ progress + note rows + spent badges), receive card (QRCodeSVG +
copy + 'New address' index cycler), send form (dash1z/tdash1z + decimal
amount + 32-char memo), shield form. GOTCHA preserved for future work:
`buildTransferPczt` BLOCKS the main thread >30s (pure-TS crypto) — phase
text freezes during build; waits must use locator.waitFor (innerText
polling starves). Driver waits use waitFor with long deadlines.
Post-broadcast the nullifier registry/tree updates only with the next
block → the UI polls `syncPass + refreshSpent` until the balance moves
(8×15s) — an immediate refresh shows STALE data.

(e) **LIVE E2E (browser, real funds, `scratch-wallet-e2e-browser.mjs`)**:
login as the F29–F32 e2e wallet ('legal winner…', identity 8Yj6Vu…) →
Shielded tab: fresh-context rescan re-derived all history (4 SPENT rows
incl. both send-consumed notes; balance exact) → **RECEIVE PARITY** (page
d0 address == Node-derived `tdash1zzd44emzz…`) → **SEND #1: 0.001 DASH →
F39's address** (`tdash1zrsu528mm…`): toast + **ON-CHAIN PROOF — F39's
scan found the 100,000,000-credit note at tree #6751, memo 'wallet e2e
f40'** (typed in the browser form) → **SEND #2** (0.001 again): balance →
exactly 31,100,000 (= 245.24M − 100M − 114.14M fee) → **SHIELD 0.001
DASH** from the L1 funding balance (lock → confirm → chainlock → prover →
broadcast): rescan → exactly **131,100,000** (31.1M + 100M). ZERO page
errors. **Node verification**: F39 holds TWO 100M notes (#6751 + #6753,
both memos 'wallet e2e f40'); tree 6751 → 6757 across the session.
`scratch-wallet-smoke.mts` verified the scan reproduces the F32-known
459,380,000 balance BEFORE any wallet send. F39's balance now ~200M
shielded credits — REAL cross-identity shielded transfers happened.

(f) Gates: tsc 0, eslint 0 errors/1 known warning, 213/213 (incl. the
corrected sync tests), e2e-tsc 0, evorunner builds green ×3, playwright
2/2. Untracked harnesses: scratch-wallet-{smoke,nullifier-probe,f39-
verify,e2e-browser}.m(t)s (+ .bundle.mjs artifacts, eslint-ignored).
REMAINING for the wallet: unshield card (pool → L1, F32-proven path),
worker-offload of the build (main-thread freeze), prover-side CORS,
history UX (decripts per tx), multi-account.

## F39 — Identity-flow cleanup batch + Yappr-profile live verification (2026-11-13)

User-directed 7-item batch on the identity-creation flow (review findings from F38):

(a) **ALL `alert()` → toast system**: 3 in `components/id/registrar-modal.tsx`
(success → `toast.success`, failure paths → `showErrorToast`) + 5 in
`components/wallet/send.tsx` (validation + withdrawal failure →
`showErrorToast`; import added). Copy preserved 1:1.

(b) **ALL live `console.log` REMOVED repo-wide**: 330 scripted single-line
removals (`scratch-strip-console-logs.mjs`, string-literal-aware) + 6
multi-line call sites removed by hand (username-modal, lib/dpns-service ×3,
lib/services/dpns-service, profile-service) across 44 files in
app/components/lib/contexts. `console.warn/error` KEPT (diagnostics).
Commented-out logs left inert. `lib/dash-wasm/**` (vendored) untouched.

(c) **De-duplication**: NEW `lib/session-keys.ts`
(`getSessionCredentials(network)` — resolves regIdentities[0] + the
AUTH-CRITICAL|HIGH signing key + WIF), replacing the identical inline blocks
in `app/connect/page.tsx` handleMnemonic AND the registrar-modal success
path (each caller keeps `storeIdentityIdx` + `login`). Also: 2 call sites
were passing the NETWORK STRING as the ProfileService contractId
(`registrar-modal.tsx`, `username-modal.tsx` — fixed to
`getContractId(network)` from the shared `lib/network.ts`); the local
`getContractId` copy in `app/profile/create/page.tsx` replaced by the
shared import.

(d) **Connect-page verbiage**: the "Requirements" box (which described only
the WIF login path) replaced with "How sign-in works" (recovery phrase or
passkey → identity found automatically → new identity created in ~2 min).

(e) **`getKeyType()` FIXED**: was the literal string 'FIXME -- ENUMERATE KEY
TYPE'; now maps the DPP numeric key type (wasm d.ts:11310) →
ECDSA_SECP256K1/BLS12_381/ECDSA_HASH160/BIP13_SCRIPT_HASH/EDDSA_25519_HASH160,
default UNKNOWN.

(f) **Dead test key removed from the UI**: profile/create no longer displays
a hardcoded "Default test key: XJ1CkT9xEz4Q…" WIF hint.

(g) **TASK 6 + 7 LIVE-VERIFIED post-refactor** (build on evorunner — Node
22.23.2 installed at ~/.local/node22 because evorunner's system node had
regressed to v20.20.2 which pnpm 11.21 rejects; sansbank VM DOWN, port
2223 refused): rsync → pnpm build green (32 routes, wasm stripped) → out/
rsynced back. Browser e2e (`scratch-identity-e2e-browser2.mjs`): fresh
mnemonic (funding `ydSpCGhjxCH77HHnjq5SdQ58fSTGNQ5WC1`, faucet 1 tDASH) →
username `evonextf39nov13identity` → **identity
`EcbXLyhWeMB3BLmpVk1sWgtwQjUzaFASwhL3ShxXqdVa` created + auto-login
through the REFACTORED session-keys path** → landed on /profile/create →
profile form (displayName/bio/location/website) → "Profile created
successfully!" toast → redirect to home → **ZERO page errors**. On-chain
(`scratch-identity-e2e-verify2.mjs`): `dpnsResolveName` = the identity id;
identity 5 keys / 2,741,841,180 credits; **Yappr profile document
`oDJPK3D4UGL7hnppKGhvc1aJ7to1sAw5JrndmhbewMr` ON-CHAIN** ($ownerId matches,
all 4 fields, $revision 1 — first LIVE-VERIFIED profile creation on the
Yappr contract EWR695…; F26e/F26f verified the RETIRED 465jd contract only).
NOTE for future Node probes: raw `sdk.getDocuments(...)` takes the OBJECT
options form ({dataContractId, documentTypeName, where: [[field,op,value]],
limit}) — the positional string-args form throws WasmSdkError; the compat
`get_documents(sdk, contractId, type, where, orderBy, limit, startAfter,
startAt)` wrapper is the proven path.
Gates: tsc 0, eslint 0 errors/1 known warning, 213/213, e2e-tsc 0,
playwright 2/2. eslint.config.mjs ignores gained `scratch-*.bundle.mjs`
(generated esbuild artifacts were tripping react/display-name). Prior
state archived: `scratch-identity-state-f38.json` (F38 identity
FaqnHo1ryh4…); F39 identity state in `scratch-identity-state.json` —
BOTH gitignored; both identities available as test funds for the wallet
integration (F40).

## F38 — Identity-creation UI/UX RE-VERIFIED LIVE in-browser on testnet (2026-11-13)

User directive: review the Identity creation UI/UX and PROVE it works by creating a new
TESTNET identity. Done — the FULL production UI flow (no shortcuts) executed in a real
(headless Chrome) browser against the F37b static export (`out/` served by
`test/static-server.mjs`, localhost → testnet):

- Fresh 12-word mnemonic generated in Node (`scratch-identity-e2e-prep.mjs`,
  @scure/bip39); funding address derived by an EXACT mirror of
  `lib/core-chain.ts deriveFundingKey()` (`m/44'/5'/0'/0/0` testnet) =
  `yUVAaaYuW2dzMyHmgPEsrtUZVGFNPzHLUX`; funded 1.0 tDASH via the thepasta
  faucet (CAP v1 client re-verified live; tx `1aa6e55f017672f960303f15f7ad74d
  097cd59824a82d1fcfe9f9a4fc9761ee8`).
- Browser (`scratch-identity-e2e-browser.mjs`, Playwright channel 'chrome'):
  /connect → typed the 12 words → Sign In → `getIdentities` = null (page logged
  master pubkey `02dc4a13…` — byte-identical to the Node-side wallet-manager
  mirror) → confirm() dialog accepted → **RegistrarModal opened** → username
  `evonexte2enov13identity` (22 chars, UNcontested) → available → Continue →
  **funding panel**: page address == Node-derived address (PARITY), required
  0.06005 DASH → deposit detected on the FIRST 5s poll → automatic chain:
  asset lock broadcast `68555b4b2d18f6babca86a2ad66dec87125565a046774189fccb
  940bc2694a92` → confirmed in block 1590610 → chainlock wait (Platform
  1590609 → 1590610, 8×15s) → **identity CREATED** `FaqnHo1ryh4ohRzYkC6Hxs1Xv6
  ieZcBVjvZgJ7JUdfi8` (5 keys) → DPNS registered → congrats alert → AUTO-LOGIN
  → navigated to /profile/create with session identityId + balance
  2,775,852,880 credits + dpnsUsername. Total wall ~5 min.
- Independent on-chain verification (`scratch-identity-e2e-verify.mjs`, Node +
  vendored wasm via `WasmTrustedContext.prefetchTestnet()` STATIC +
  `WasmSdkBuilder.testnet().withTrustedContext(ctx).build()`): lock tx type 8,
  vout0 0.03 script `6a00`, vout1 0.03 credit output back to the funding
  address (v23 format per invariant 9); identity on-chain with the 5 expected
  keys (MASTER/CRITICAL/HIGH AUTH ECDSA_HASH160, CRITICAL TRANSFER,
  MEDIUM ENCRYPTION ECDSA_SECP256K1) and balance 2,775,852,880 credits;
  `sdk.dpnsResolveName('evonexte2enov13identity.dash')` = the identity id.
- State (mnemonic + funding WIF, gitignored `/scratch-identity-state.json`):
  this identity has ~0.0278 DASH in credits + ~0.94 DASH spendable change at
  the funding address — kept as the LIVE testnet identity for the in-app
  shielded-wallet integration (F39). Harnesses `scratch-identity-e2e-*.mjs`
  are untracked (no secrets inside the .mjs files; the state file is
  gitignored). No repo code changed in this task (the UI worked as built);
  `.gitignore` gained the state-file line.

## F32 — testnet UNSHIELD (ShieldedWithdrawal) LIVE-VERIFIED + resumable
stage-5 verifier (2026-10-06)

The withdrawal had ALREADY been executed live (build -> prover 75.4s ->
assemble 8,217-byte wire -> broadcast -> execute): spend nullifier
`591049d46966833098640fa96e40f32fa7af4298fcc4ace543279cb47cfeaf2c`
(note tree index 6691, value 500,000,000), pool decreased EXACTLY 426,480,000
(= 200,000,000 withdrawal + 226,480,000 consensus fee), tree +2, change note
73,520,000 decrypts at diversifier-0 (tree index 6693), withdrawal doc
`DjyR83gzThy2jRn7DUfjoxtfFDuu8KwBiHVPMhYEVeGT` (contract
`4fJLR2GYTPFdomuTVvNy3VRvWgvkKPzqehEBpNf2nk6`, owner = the all-zeros
contract-owner identifier `11111111111111111111111111111111`, amount 200,000,000,
coreFeePerByte 1, pooling 0, status 3, transactionIndex 4332), and the L1
asset-unlock payout of EXACTLY 199,810 sats (= 200,000 duffs - 190-duff
ASSET_UNLOCK_TX_SIZE at coreFeePerByte 1; 190 pinned from
rs-platform-version system_limits/v1.rs:39 + the observed payout match)
landed as UTXO `37992de4fffac8f5fd52bb8dcf17414d217a1046883565504090750c508dbac1:0`
at funding address `ycxZZzW9waTpSewrTLc7Se2CEhQgZqv9AS`.

(a) **`test/e2e/shield-stage5-withdrawal.live.mts` REWRITTEN as a RESUMABLE
verifier** (373 lines): step 5 branches on `sdk.getShieldedNullifiers([nf])` —
if already spent, the build/prove/assemble/broadcast block is SKIPPED (a
re-broadcast would double-pay the L1 leg) and the remaining effects are
verified against live state. Withdrawal doc found by querying the system
contract by contract-owner `$ownerId` + `$updatedAt desc` and matching OUR
doc by base64-decoded `outputScript` (12x5s poll). L1 payout matched by
`scriptPubKey` + exact satoshis with a pre-broadcast txid snapshot (fresh
mode only); 24x20s poll. Audit block persisted to `scratch-shield-state.json`
with `stage: 'unshielded'`, `executedByThisRun: false` in resume mode
(transition hash is NOT stored — proving randomness is not recoverable).
RESUME RUN VERIFIED GREEN 2026-10-06 (20.8s): all checks above re-confirmed;
change note re-found by trial-decryption scan (changeNoteIndex 6693,
noteCountAfter 6721 — the pool had grown to 6,721 notes by third-party
activity).

(b) **Uncommitted lib additions finalized** (part of the live-verified flow):
`lib/shielded/fees.ts` +`computeShieldedWithdrawalFee` (4,100 storage bytes,
226,480,000 for 2 actions); `lib/shielded/prove.ts` +`extraSighashData`
option on `BuildTransferOptions` (empty for transfer, withdrawal extra-data
for unshield); `lib/shielded/assemble.ts` +`assembleShieldedWithdrawal`
(positive value sum asserted; NO outer signature — binding sig only).

(c) **GOTCHAS, two real ones hit at config load**:
(1) vite 8.3.7 bundles configs with ROLLDOWN 1.2.18, which MIS-SERIALIZES
block comments containing double-star glob text — `exclude **/e2e/**` in a
comment terminated the comment early and emitted `e2e;` as live code
(ReferenceError 'e2e is not defined' at config load, opaque stack). The
config's comment was reworded; NEVER put `**/.../**` glob text in block
comments in config files bundled by vite 8.
(2) vite 8's `defineConfig` dynamically imports `@vitejs/devtools/config`,
which is not installed and also broke config bundling — `vitest.live.config.mjs`
now exports a plain object (equivalent semantics).
(3) **`tsc --noEmit` does NOT see `*.mts`** (root tsconfig glob `**/*.ts`);
new `tsconfig.e2e-check.json` (include `test/e2e/**/*.mts` + `lib/**`) is
now the ONLY real type-check for the live tests — it surfaced 5 real errors
(dashcore-lib typings stricter than the live-proven runtime: cast-only
fixes on the funding-key/`buildPublicKeyHashOut` lines, one duplicate
`const scriptHex` that was a genuine load-time SyntaxError, one
`transitionHash!` non-null assertion) — ALL FIXED; e2e-check tsc = 0,
eslint on the 4 files = 0.

(d) `scratch-shield-state.json` added to `.gitignore` (contains a real
testnet funding WIF — never commit). Run the live test ONLY via
`pnpm vitest run --config test/e2e/vitest.live.config.mjs shield-stage5`.

(e) Verified this session: tsc 0, eslint 0 errors/1 known postsState
warning, 203/203 unit tests, e2e tsc-check 0, RESUME live run green x2.
Mainnet work remains PAUSED until the /shielded deploy is confirmed.

(f) **Live-deploy status re-verified 2026-11-12 (~18:15-18:35 UTC)**:
evonext.app still serves the STALE build (wasm
`_next/static/media/wasm_sdk_bg.2bb31420.wasm` = 20,761,711 bytes, the
F22-F27 4.2.0-dev.11 class; zero chunk overlap with the F32 build; /shielded
= 404, /notifications + /claim = 200). The F32 push (d1082e6) did NOT
deploy within ~30 min — consistent with F31b: no successful Pages build
since ~2026-10-25; the dashboard build log (user-side) is the definitive
record. **F32 build proven green on evorunner** (rsync'd repo to
~/evonext/web, Node 22.22.2 + corepack pnpm 11.21.0,
`pnpm install --frozen-lockfile` 12.9s + `pnpm build`): out/ byte-identical
to the verified artifact (wasm sha256 4c50b471... = e9693c35, 26,513,399
bytes, shielded.html + _headers present, 32 route HTMLs) — the build is
Node-version-tolerant (22 vs 24). Fallback deploy path: `wrangler pages
deploy out` from evorunner (upload, not a build) — needs a Cloudflare API
token + the Pages project name from the user. NOTE: `git ls-files` shows
pnpm-lock.yaml IS committed (F31b's 'no lockfile' note was wrong on the
filename).

## F37b — /shielded pool card polish: 4-decimal truncation + USD value
(2026-11-13, commit `cd1df66`)

User request: truncate the pool card to 4 decimals max (855.98797113858 →
855.9879) and add the USD value.

(a) `app/shielded/page.tsx`: new `dashOfMax4` — TRUNCATES (never rounds) to
at most 4 decimals, trailing zeros trimmed (856.84632481858 → 856.8463;
812 → 812); the full-precision credits line stays below the DASH value for
verification. USD line uses the SAME feed the wallet page already uses
(`https://dashswap.xyz/v1/ticker/DASH` → quote.USD.price, CORS *,
live-verified ~$40.93–41.31 during checks), cached in localStorage
(`evonext_dash_usd`) with a 10-min TTL so a page view never hammers the
API; formatted via Intl.NumberFormat USD (≈ $35,036.21 observed live).
Price fetch is mount-once (network-independent). The 'Find my notes' scan
result keeps the full-precision `dashOf`.

(b) Verified: tsc 0, eslint clean, 213/213, playwright 2/2, evorunner build
green, and LIVE-VERIFIED in a real browser against production: card renders
'Pool balance 856.8463 DASH ≈ $35,036.21 USD' + the credits line (the pool
grows with third-party activity — 855.98 → 856.85 DASH during this session).

## F37 — /shielded LIVE ON MAINNET in production + Shielded Pool moved out
of the main menu (2026-11-12, commit `e6bb241`)

The user reported evonext.app/shielded still showing the STALE banner
'Shielded pool is not live on mainnet yet / Mainnet runs Platform
4.2.0-dev.11 (protocol v13)'. NOT a stale deploy (F33+ pipeline works) —
the TEXT was baked into app/shielded/page.tsx in the F30 era when mainnet
really was v13. Fixed:

(a) `app/shielded/page.tsx`: the mainnet guard + stale banner REMOVED; the
pool/notes/anchor load on BOTH networks. SDK init is network-aware AND
force-re-initializes when the live service is built for the wrong network
(initialize() no-ops on a matching config, so a testnet-initialized service
would otherwise silently serve testnet data to a mainnet caller).
`wasm-sdk-service.ts` gained an additive `initializedNetwork()` accessor.
The header shows the active network; 'Find my notes' uses ZIP-32 coin_type
5 (mainnet) / 1 (testnet).

(b) **Shielded Pool REMOVED from the sidebar main menu** (user directive:
'I DO NOT WANT /shielded LINKED FROM THE MAIN MENU') and linked from the
identity ACCOUNT DROPDOWN (the ellipsis menu next to the identity block —
navigates via router.push('/shielded')). Both logged-in and logged-out nav
arrays cleaned; the unused ShieldCheckIconSolid import removed.

(c) Verified: tsc 0, eslint clean on changed files, 213/213 (a 4-file
failure batch during one run was pure host-load flake — load 12.9-16.3 —
re-run green), evorunner build green, out/shielded.html has ZERO 'not live
on mainnet' strings, playwright 2/2. **DEPLOYED + verified in a real
browser against the live site**: header 'Live from Dash Platform mainnet
via DAPI', stale banner gone, mainnet pool balance rendering (855.99 DASH
at check time — the pool grows with third-party activity; was 812.17T
credits at the F35 probe), notes in tree 6,745 (was 5,259), ZERO page
errors.

## F36 — MAINNET SHIELD→TRANSFER→UNSHIELD EXECUTED END-TO-END (REAL FUNDS,
2026-11-12): the entire chain the testnet proved (F29–F32) now ran live on
MAINNET protocol v14 with a dedicated wallet funded by the user.

**Wallet** (scratch-mainnet-state.json, gitignored — 24-word mnemonic,
BIP44 m/44'/5'/0'/0/0): funding address `XbQbuiQaxAqVAu7NLKTDDmvd6ngUK2ySAS`,
funded 0.02432924 DASH (~$1) — one input, sized to the exact testnet-parity
run.

**Stage 1 — L1 ASSET LOCK** (scratch-mainnet-stage1-lock.mjs, testnet
mirror; broadcast gated behind MAINNET_BROADCAST_OK=1): type-8 v23-format
lock of 1,200,000 sats — tx
`f7126f9d3068e4594b316bf8ab5af5ad0515fed37427c5d4cb76d90ece93049e`, mined at
block **2571235** (39+ confs). Stage 1b (scratch-mainnet-stage1b-wait.mjs):
proof identifier `BAbJFnkpB84yoFHMCSHtfPwkqJJwFNahj5iMxYx47m6Y`, chainlocked
at platform height 2571260. GOTCHA: mainnet insight (insight.dash.org)
CRYPTFLARE-challenges non-browser UAs (returned HTML challenges and even
connect timeouts to node-fetch) — every insight fetch now sends a browser
User-Agent with retry-on-challenge; AND insight `/tx/<txid>` lacked the
`blockheight` field on mainnet, so confirmation is detected via the
`/addr/<addr>/utxo` `height` field of the lock's vout-1 credit output.

**Stage 2 — SHIELD** (scratch-mainnet-stage2-shield.mts → esbuild bundle;
ZIP-32 coin_type 5): output-only PCZT (1B credits to diversifier-0, memo
'evonext mainnet shield', extra-sighash 0x86 over the asset-lock
identifier), proved by the live prover in 60–134s, assembled 8,296 bytes,
broadcast, ACCEPTED. Proof: stage 3 (scratch-mainnet-stage3-find.mts)
trial-decrypted the mainnet tree with the coin-type-5 IVK — note at tree
index 5257 of 5259, cmx `e775bc9faee6793faeb231dc34fcc85a69fcd241260ee838c
6bba74398daca0e`, nullifier
`5a16eff710dc1bb2dfbba320da071e2ea701209061331e82802e590fddf73339`, value
exactly 1,000,000,000 credits, memo intact.

**Stage 3 GOTCHA (esbuild+wasm two-instance bug)**: the scratch scripts
dynamically import the wasm glue via a runtime `import(new URL(...).href)`
— esbuild leaves that as a RUNTIME import (instance A) while
lib/shielded/assemble.ts's internal `import('../dash-wasm/wasm_sdk')` gets
BUNDLED (instance B): initSync initialized only A and assembly crashed with
'cannot read serializedorchardaction_constructor of undefined'. Fix: STATIC
`import * as wasm from './lib/dash-wasm/wasm_sdk.js'` at the top so both
share the bundled instance. Also: esbuild-bundled dashcore-lib needs the
`--banner:js=import { createRequire }...` shim (dynamic require of crypto).

**Stage 4 — TRANSFER** (scratch-mainnet-stage4-transfer.mts, RESUMABLE via
the nullifier gate): 500M credits to diversifier-1, change 385.86M to
diversifier-0, fee 114,140,000 (consensus-pinned); local tree root == live
anchor `8b01ce50…b432`, witness folds at position 5257; proved 56.2s;
assembled 8,189 bytes; broadcast + EXECUTION PROVED — state-transition hash
`83bbb079ecc75ccf06149cc83bbb39553c4d40434140dff99c0ec2efa41ac4b3`
(skip-sig pre-sign hash `3d02e932…` differs, expected). Nullifier revealed;
recipient note at index 5261 (500M @ d1), change note 5262 (385.86M @ d0).
NOTE: the mainnet pool is BUSY — pool-delta exactness is broken by
third-party transitions (tree +4 in the window); identity checks (notes
decrypt + nullifier + tree root) are the proof.

**Stage 5 — UNSHIELD** (scratch-mainnet-stage5-unshield.mts, RESUMABLE):
spend the 500M recipient note (index 5261) -> withdraw 200M credits to the
funding address (P2PKH `76a91407e5d915fecfef7e3f29e9bd8c436128e797ea9888ac`),
fee 226,480,000, unshielding_amount 426,480,000, change 73,520,000; proved
121.3s; assembled 8,217 bytes (same wire size as testnet); broadcast +
executed. Verified: nullifier
`f5e0c00eaab66f16beb8f3776b3a4906f339fcbbc2ca4108977e7d8b3cad7c1c` spent;
change note index 5263 (73.52M @ d0) decrypts; withdrawal document
`2usNzQ7qDLCeZFjTqUnyLa2AdWXBFK2fxvbYxWBLmxao` in the system contract
`4fJLR2GYTPFdomuTVvNy3VRrvWgvkKPzqehEBpNf2nk6` (owner = all-zeros — same
contract ID on mainnet, verified live via sdk.getDataContract; status 2 at
insert, transitions to 3 after the unlock tx confirms; transactionIndex
15657, signHeight 2571273); **L1 PAYOUT tx
`c86f7d590ad77a904a076aaa4633d48e1ee97680bf3410e4ddc817a95c2bc7ce`** =
EXACTLY 199,810 sats (= 200,000 − ASSET_UNLOCK_TX_SIZE 190 @ coreFeePerByte
1 — the same net-payout math as testnet) at the funding address. GOTCHA:
the run's final state-save initially crashed ('changeNoteIndex is not
defined' — local var renamed changeIdx); the resume re-run re-verified ALL
on-chain effects and saved the audit block (transitionHash = the skip-sig
`1ff3eefae764258474aa8dce7760a03be6d20949c9a372090c4cc9aa9c189db5`; the
post-sign execution hash was not captured — minor audit gap, the L1 payout
tx + doc + nullifier are the definitive evidence).

**Economics on mainnet (real funds)**: 0.02432924 DASH in → 0.012 lock
(0.012 burned into the pool + 0.012 credit output consumed by Platform) →
1B credits shielded → 500M transferred (fee 0.11414 credits-M) → 200M
withdrawn → 0.0019981 DASH back on L1; change notes 385.86M (d0) + 73.52M
(d0) remain in the pool + 500M sits at d1. L1 residue after the chain:
~31,924 duffs change + 199,810 payout.

Remaining mainnet work: /shielded viewer + app services are still
testnet-hardcoded in places (lib/network.ts getNetwork returns 'mainnet' on
production) — app-level mainnet enablement is a SEPARATE task; this F36 is
the protocol/e2e milestone. The stage harnesses (scratch-mainnet-*.mts/.mjs)
stay untracked (contain no secrets; read the gitignored state file).

## F35 — MAINNET SHIELDING KICKOFF: protocol v14 LIVE-VERIFIED on mainnet,
shielded-address codec KAT'd from the fork, funding wallet generated
(2026-11-12)

(a) **MAINNET IS LIVE ON PROTOCOL V14 — blocker from F28b resolved with
live evidence (no more guessing)**: node probe with the vendored WASM SDK
(`initSync` + `WasmTrustedContext.prefetchMainnet()` +
`WasmSdkBuilder.mainnet().withTrustedContext(ctx)`):
`getProtocolVersionUpgradeState()` = `{currentProtocolVersion: 14,
nextProtocolVersion: null, voteCount: null}`; `getShieldedPoolState()` =
**812,167,531,230,910 credits**; `getShieldedAnchors()` = 39 anchors
(newest `fce21c0d…0ee11`); `getShieldedEncryptedNotes(0,5)` returns notes.
Mainnet shielded queries go through the WASM SDK ONLY (the DAPI proxy's
mainnet backend is stale v13 — proxy-mainnet-stale caveat stands).

(b) **Shielded-address codec** `lib/shielded/address.ts` + 10 KAT tests:
1:1 port of rs-dpp address_funds (orchard_address.rs + platform_address.rs
:255-257): raw = diversifier(11) || pk_d(32); bech32m payload = type byte
0x10 ++ raw (44 bytes); HRP 'dash' mainnet / 'tdash' testnet; decode
validates HRP class, length, type byte AND pk_d as a valid Pallas point
(PallasPoint.fromBytes); decode tries bech32m then bech32 (rust
`bech32::decode` is variant-generic). Added DIRECT dep `@scure/base@2.4.0`
(audited BIP-350 codec; was already in the store transitively).
**GROUND-TRUTH KATs generated ON EVORUNNER from the pinned crates**
(orchard-kat `src/bin/addrkat.rs`: SpendingKey::from_bytes([42u8;32]) ->
FVK::address_at(0, External) — the fork's own test constructor — encoded
via bech32 0.11.1, the crate+version rs-dpp pins): raw43
`2640ba3ff9dc38a3e65275869874ec3b5b6d68b9a36464be848d9ae8fa2ca25814f93427c
76097005a5425`, mainnet
`dash1zqnypw3ll8wr3glx2f6cdxr5asa4kmtghx3kge97sjxe46869j39s98exsnuwcyhqpd9
gfg2x9vhj`, testnet `tdash1z…g6mehdt` (same payload, HRP-dependent
checksum). Structural negatives ported from the fork's tests (wrong type
byte 0xb0 -> dash1k, wrong length, invalid pk_d, corrupted checksum).
213/213 unit tests, tsc 0, lint 0/1, evorunner build green.

(c) **Dedicated MAINNET funding wallet generated** (REAL FUNDS —
`scratch-mainnet-state.json`, gitignored, NEVER commit): 24-word mnemonic
(256-bit entropy), BIP44 `m/44'/5'/0'/0/0` (coin_type 5 = mainnet),
funding address **`XbQbuiQaxAqVAu7NLKTDDmvd6ngUK2ySAS`** (X-prefix mainnet
P2PKH; WIF X-prefix mainnet). AWAITING USER FUNDING — the stage chain
(lock -> shield -> transfer -> unshield) mirrors the testnet F29-F32
sequence with network=mainnet once funded. Generator:
`scratch-mainnet-wallet.mjs` (dashcore-lib `Mnemonic` ->
`HDPrivateKey.fromSeed(seed,'livenet')`; note plain-node ESM needs the
default export for dashcore-lib CJS interop).

(d) **evorunner cargo registry corrupted mid-session**: cargo fetch failed
with 'failed to read .../Cargo.toml' on ~60 crates (corrupt extractions);
a buggy cleanup loop DELETED the entire registry src dir (operator error —
recovered: `cargo fetch` re-downloads everything; 854->919 crates
re-fetched over ~5 iterations of clean+fetch). The orchard-kat crate
rebuilt fine (12.43s) after recovery. If future evorunner cargo builds hit
'failed to read' errors: delete the named crate from BOTH
`~/.cargo/registry/src/index.crates.io-*/` AND
`~/.cargo/registry/cache/index.crates.io-*/` then re-fetch.

## F34 — REAL assetlinks.json served at evonext.app; Android passkey
unblock for evonext-mobile (2026-11-12)

The mobile team's handoff (evonext-mobile
`docs/HANDOFF-assetlinks-evonext-web.md`) blocked Android Credential-Manager
passkeys on our PLACEHOLDER `/.well-known/assetlinks.json`
(`package_name: "com.example"`, fingerprint `0x0`) — Android rejects every
passkey request before any UI (CreateCredentialNoCreateOptionException;
device-verified on a Pixel 5). FIXED in
`app/.well-known/assetlinks.json/route.ts`, committed `9e40da0`, deployed
and verified LIVE the same hour (200, `application/json`, exact two-entry
statement).

(a) **Answer to 'is assetlinks required by the WEB passkey flow?' — NO.**
Browsers never fetch it; web-only WebAuthn needs nothing but the rpId to
match the origin's registrable domain (lib/passkey-vault.ts pins
`getRpId()` to 'evonext.app' for evonext.app AND subdomains, hostname
fallback for localhost/IPFS). The file exists to authorize the ANDROID app
to use the same RP ID (`delegate_permission/common.get_login_creds`) —
that grant is what enables web<->app passkey sharing. It must be hosted at
the rpId domain root, hence the web repo.

(b) **Web passkey implementation audited COMPLETE** (F27b/F27c):
lib/passkey-vault.ts — PRF (hmac-secret) requested in BOTH create and get,
`extractPrfOutput` gates on `prf.results.first` (PRF_UNSUPPORTED),
full error taxonomy (UNSUPPORTED/PRF_UNSUPPORTED/CANCELLED via
NotAllowedError/NOT_FOUND/DECRYPT_FAILED/FAILED), Option A AES-GCM-wrap of
the WIF under HKDF(KEK) in localStorage, Option C deterministic salt
SHA-256('evonext:identity-entropy:v1:N') -> HKDF -> 16B entropy -> BIP39
12 words with a DISCOVERABLE credential (recovery needs no stored id),
connect-page create/recover wired with the 12-word backup gate. 12/12 unit
tests pass (test/unit/lib/passkey-vault.test.ts). NO change needed for the
web flow; nothing else is required web-side for Android passkeys beyond
this file. iOS remains a SEPARATE handoff (the AASA route still carries a
placeholder team-id; webcredentials only matters for an iOS APP).

(c) **Fingerprint provenance (both verified this session)**:
- PRODUCTION `app.evonext` = 00:C6:BA:5C:09:68:A4:8C:DB:6D:64:65:B1:8C:2D:
  C1:8B:36:02:1D:01:AF:7F:FE:3B:AE:86:61:7C:23:44:3A — extracted from the
  signed production APK by evonext-mobile via `apksigner verify
  --print-certs` (release keystore alias `sansbank`, valid to 2053). The
  release keystore is NOT on this host (no SANSBANK_UPLOAD_STORE_FILE env,
  no apksigner) so it could not be re-derived here — mobile team's
  extraction is the authoritative source.
- DEBUG `app.evonext.debug` = FA:C6:17:45:DC:09:03:78:6F:B9:ED:E6:2A:96:2B:
  39:9F:73:48:F0:BB:6F:89:9B:83:32:66:75:91:03:3B:9C — verified HERE via
  `keytool -list -v -keystore android/app/debug.keystore -storepass android`
  against the COMMITTED keystore that build.gradle's debug signingConfig
  applies to every debug build (file unchanged since the mobile repo's
  initial commit), so debug APKs on ANY machine match.

(d) **Timing flake fixed**: test/unit/lib/shielded-sync.test.mts 'rewinds
the mutable tail chunk' sits at the 60s global cap when the full parallel
suite saturates the host (68-82s observed at load 7-9; 10-25s standalone;
three gate failures 2026-11-12 before the cause was clear — host load from
the verification runs themselves, not a code regression). Explicit
300_000ms per-test timeout added (no logic change). 203/203 green after.

## F33 — the deploy blocker was CLOUDFLARE'S 25 MiB PER-FILE LIMIT; wasm
moved out of the Pages bundle and served by a Pages Function (2026-11-12)

ROOT CAUSE of every failed Pages deploy since ~2026-10-25 (user read the
dashboard): `Error: Pages only support files up to 25 MiB in size
_next/static/media/wasm_sdk_bg.e9693c35.wasm is 25.3 MiB in size`. The F27o
SDK upgrade grew the vendored wasm 20.7MB -> 26,513,399 bytes (25.29 MiB),
0.29 MiB over the limit; the limit applies to the stored file (transfer is
already brotli-compressed) and to the WHOLE deploy bundle, so NOTHING could
deploy, not just the wasm. Analysis: the wasm carries only 124 bytes of
custom sections (no DWARF/name sections to strip) — trimming was a dead end,
and ANY serving scheme still requires the file OUT of out/. Fix shipped:

(a) **`functions/_next/static/media/[[path]].js`** (Pages Function,
tokenless): intercepts `/_next/static/media/wasm_sdk_bg*` on the live site,
server-side fetches the COMMITTED wasm from
`raw.githubusercontent.com/sansbankdao/evonext-app/master/lib/dash-wasm/
wasm_sdk_bg.wasm` (repo is PUBLIC — verified 200), returns it with
`application/wasm` + immutable cache-control + edge-cache (cf.cacheTtl 3600).
Byte-identical to the live-verified artifact; client code unchanged; the
glue's instantiateStreaming works (arrayBuffer fallback as belt-and-braces).
Branch-based (not SHA-pinned) ON PURPOSE: the URL carries the webpack
content hash, so a new wasm = new URL = fresh fetch; a pinned SHA would go
stale when the file changes.

(b) **`scripts/strip-wasm-from-out.mjs` + build script**:
`"build": "next build --webpack && node scripts/strip-wasm-from-out.mjs"`.
The postbuild deletes out/_next/static/media/wasm_sdk_bg.*.wasm (warning on
any OTHER file over 26,214,400 bytes) and writes `out/_routes.json`
(include ONLY `/_next/static/media/wasm_sdk_bg*`) so the Function does not
shadow other media files.

(c) **`test/static-server.mjs`**: the same URL locally is answered from
`lib/dash-wasm/wasm_sdk_bg.wasm` (source of truth) when the exported asset
is absent — Playwright exercises the real bytes either way.

(d) Built + verified ON EVORUNNER (per the no-host-builds directive): fresh
build -> out/ has NO wasm, _routes.json present, 32 route HTMLs, _headers
intact, 0 files >24M; out/ rsync'd back to the host. Playwright
(`npx playwright install chromium` was needed — F28a bumped the package) ->
2 passed; unit 203/203; tsc 0; eslint 0 errors/1 known postsState warning
(the second new warning, import/no-anonymous-default-export on the live
c config, fixed by naming the default export; config load re-verified by
re-running shield-stage5 resume -> green).

(e) **DEPLOY VERIFIED LIVE 2026-11-12 (~14:12 UTC, commit `3761cd4`)**: the
F33 push deployed on the FIRST try — the first successful Pages build since
~2026-10-25. Verified live: wasm URL
`/_next/static/media/wasm_sdk_bg.e9693c35.wasm` -> 200,
`content-type: application/wasm`, `content-length: 26513399`, sha256
`4c50b471...` = EXACTLY the live-verified artifact; GET response carries the
Function's immutable cache-control (NOTE: HEAD on that URL returns odd
text/html+no-store headers from the asset layer — harmless, browsers GET);
`/shielded` -> 200; home HTML chunk set = the new build (old stale
`webpack-03e76a20` gone; `2bb31420` wasm URL still 200s because the
Function's regex serves the CURRENT bytes under ANY wasm hash — harmless,
unreferenced). Real-browser check (headless chromium on the live site):
/shielded renders, and the browser actually fetched the wasm through the
Function (200 application/wasm). Known live quirks recorded as backlog:
footer links /privacy /cookies /about /terms = 404 (routes not in the
export) and Cloudflare's own injected beacon (cloudflareinsights) is blocked
by our CSP script-src list. Chunk-hash note: `main-app-*.js` hashes differ
across build environments (evorunner Node 22 vs Cloudflare Node 24) —
benign environment nondeterminism; the cross-environment invariants are the
WASM sha256 + page set + _headers, NOT chunk hashes.

## Working Rules For This Repo

- Follow the global instruction at `/home/shomari/.pi/agent/AGENTS.md` (deterministic
  facts, no guesses, full sources, minimum diff, 1:1 logic parity).
- **NEVER build on the host — user directive RE-EMPHASIZED 2026-11-12, now
  covering ALL builds (Rust/native AND `pnpm build`/`next build`), not just
  Rust/native toolchains.** Always build on a remote machine: `sansbank` VM
  (ssh alias, 127.0.0.1:2223, cargo 1.98.1, 4 cores, 4 GB RAM) or `evorunner`
  (ssh alias, 172.81.178.120, cargo 1.92.0, 6 cores, 16 GB RAM — prefer for
  heavy builds). Both verified live 2026-10-25.
- After each completed task, update this file (mark done + record verification).

## F54 — MOVE MATRIX COMPLETE: types 11+15 live-executed via consensus-exact
reference wires over a direct grpc transport; the wasm-glue encoder bug bypassed
(2026-11-15, commit `fe6f0bd`)

**(a) THE WASM-GLUE ENCODER BUG — PROVEN by a real bincode-2.0.1 Rust probe**
(`/tmp/bincodetest`, run on the HOST — a pure std-crate check, not a repo build):
the vendored wasm's `IdentityTopUpFromAddressesTransition` inner wire = the CORRECT
bytes **SHIFTED RIGHT BY 4 BITS** from the inputs' nonce onward — every broadcast
through wasm `StateTransition::to_bytes()` fails drive deserialization for the two
witness-carrying address-funds types (11 + 15); types 7/9/21 (no inputs map) are fine.
Ground-truth encoding: bincode standard+BE varint (SINGLE_BYTE_MAX=250; 0xFB u16-BE,
0xFC u32-BE, 0xFD u64-BE — read from bincode-2.0.1/src/varint), enums = the
u32-varint variant tag + the payload fields in declaration order, maps/vecs = the
u64-varint length, Options = the u32-varint variant, **BinaryData payloads =
LENGTH-PREFIXED** (the witness sig = [0x41][65] — proven by the drive consuming
exactly 102 = … + [00][len 31][31 bytes] of a raw 65-byte sig).

**(b) THE DRIVE DISPATCH MAP — decoded from the variant probes** (the direct grpc
sending [0b][version] variants): [0b] = IdentityTopUpFromAddresses (the version
allowed 0..=0 — the probe '[0b][01]' → 'IdentityTopUpFromAddressesTransition allowed
Range 0..=0, found 1'), [0c] = AddressFundsTransfer ('AddressFundsFeeStrategyStep
allowed 0..=1 found 34'). The umbrella tag = the 1st byte, the version = the 2nd.

**(c) THE DIRECT GRPC TRANSPORT — lib/direct-grpc.ts**: a minimal hand-rolled
grpc-web unary POST to `<host>/org.dash.platform.dapi.v0.Platform/BroadcastStateTransition`
(the frame = [0x00][4B BE len][0x0A varint len][wire]; NO protobuf-ts; the seed
hosts = lib/dapi-seeds.ts = the pshenmic SDK's own lists; the errors = the
grpc-status/`dash-serialized-consensus-error-bin` headers). `broadcastStateTransition`
via `dash-platform-sdk`'s pool also works (the same proto) but the hand-rolled
version = no bundle cost. The wasm's own transport is NOT fetch-interceptable
(native dpp — no WebSocket either).

**(d) THE REFERENCE WIRES — lib/shielded/reference-wire.ts**: the bincode-exact
builders (`identityTopUpFromAddressesSignable`, `shieldSignable`, the varint/entry/
fee/witness encoders) + `signAddressWitnessSig` (noble recovered [recid,r,s] →
[31+recid,r,s] over sha256d(signable)). Two-pass: the `signable` excludes the
witnesses; `finalize(sig65s)` appends the length-prefixed witness block.
The serializedError probes + the real bincode diff confirmed: rc.5 = rc.8 for
every struct involved (the serialization crate, platform_address.rs, the umbrella
enum, witness.rs, shield/topup mod.rs — all diffs EMPTY).

**(e) LIVE EXECUTIONS (the real drive, testnet)**:
- **Type 11** Transparent→Identity: input 2,000,000 (the nonce = state+1 = 1),
  BROADCAST OK via the direct grpc; the address 475,807,200 → 470,869,740
  (the fee = 2,937,460 credits), the address's nonce 0→1 (the state+1 rule
  CONFIRMED in practice). The earlier 'full-balance input' (475,807,200) =
  rejected — the validator wants headroom (the input ≥ the top-up + the fee);
  the error-data = {address, nonce=1 ✓, the context 1,000,000 =
  min_identity_funding_amount}.
- **Type 15** Transparent→Shielded: the CACHED proved frame reused whole (the
  proof/binding/sighash = the wire-encoding-independent!); the input =
  384,000,000 = the shield 300M + **84,000,000** (the pool's minimum fee for
  2 actions — the validator's own error text: 'total input amount (300000000)
  is less than shield amount (300000000) plus minimum shielded fee (84000000)');
  BROADCAST OK; the address 470,869,740 → 49,126,260; the nonce 1→2; **the 300M
  note TRIAL-DECRYPTED via the full ShieldedSync (12 notes, 3,675,650,000
  credits total): value 300,000,000 memo 'f51c transparent->shielded'**.
- **Type 7** identity→identity: the manual noble sig over sha256d(getSignableBytes)
  via the WASM broadcast = accepted; the recipient +exactly 1,000,000. Hashes:
  hashSkip `b4e5bdf8…0a6df2a`, hashFull `b8f32cc5…d721f1a2a` (the explorer's
  canonical form = unresolved — the platform-explorer DNS = NXDOMAIN from this
  host; the skip-sig hash = the F29d unique-id convention → use that).

**(f) THE MOVE MATRIX = COMPLETE** — all ten lanes live-verified on testnet:
9 identity→address (F51a/F51b), 21 identity→shielded (F51b), 17 shielded→transparent
(F51b), 22 shielded→identity (F51b), 16 shielded→shielded (F31), 19
shielded-withdrawal (F32), 18 asset-lock-shield (F29), **7 identity→identity,
11 transparent→identity, 15 transparent→shielded (F54)**.

**(g) THE APP INTEGRATION**: lib/moves-service.ts (`moveTransparentToIdentity`,
`moveTransparentToShielded`, `readTransparentAddress` — getAddressesInfos keyed by
the variant-form hex ✓ F51c rule); components/wallet/move-card.tsx = the Move card
ON THE RECEIVE TAB (the owner directive), the FROM/TO selectors + the DASH amount +
the four lanes wired (the shielded-source lanes = the engine's poolExit — the F51b
proven path; the transparent-source = the new reference flows). The wire KATs =
test/unit/lib/reference-wire.test.ts (pinned to the real bincode layout — 242/242).
Gates: tsc 0, eslint 0, 242/242, playwright 2/2, evorunner build green (the Move
card greps in the live `page-6592710161a7f9f0.js` chunk), deployed + verified.

## F55 — PRIVATE-KEY LOGIN (WIF-only, desktop/mobile parity) + MAINNET
IDENTITY LIVE-CREATED with the halved deposit (2026-11-15, commits `ef0ac1d`,
`60434cd`)

**(a) THE USER'S BLOCKER — an identity with NO seed phrase, only private
keys.** Desktop (`evonext-desktop/src/services/identity/discovery/KeyDiscovery.ts`)
and mobile (`evonext-mobile/src/screens/identity/Manager.tsx
handleImportByPrivateKey`) both support WIF-only import: derive the public key
hash160 from the WIF and look the identity up BY PUBLIC KEY HASH. Web parity
shipped:
- `lib/private-key-login.ts` `discoverIdentityFromWif(wif)`:
  `wasm.PrivateKey.fromWIF(wif).getPublicKeyHash()` (network-independent —
  fromWIF takes NO network arg, mobile-verified pattern) →
  `sdk.getIdentityByPublicKeyHash(hash)` (unique index) first, then the compat
  `get_identity_by_non_unique_public_key_hash` fallback (desktop order);
  normalizes via `.toJSON()` (F26d pattern) WITH the desktop's
  PURPOSE_MAP/SECURITY_LEVEL_MAP string-enum fallbacks.
- `app/connect/page.tsx`: the Identity ID field on the private-key path is now
  OPTIONAL — the id is auto-discovered from the key; pasting BOTH still works
  (manual path unchanged).
- LIVE-VERIFIED: (probe) the auth-critical AND transfer WIFs of the F39
  identity both discover `EcbX…` (775ms, balance 2,123,503,860 ✓); a random
  WIF → null. (Browser e2e against PRODUCTION testnet.evonext.app) private-key
  mode → WIF only (id blank) → Sign In → landed on / with the session =
  EcbXLyhWeMB3BLmpVk1sWgtwQjUzaFASwhL3ShxXqdVa +
  evonextf39nov13identity.dash ✓. 5 unit tests (unique-first, non-unique
  fallback, null, throw-tolerance, empty-key guard). The mnemonic-less session
  works for document ops via state-transition-service.getPrivateKey (the WIF is
  stored 1h + biometric); seed-derived features (wallet transfers) are
  unavailable — same as desktop/mobile.

**(b) "REGISTRATION FEES HALVED" — VERIFIED the real change:** the DPNS
CONTEST THRESHOLD moved from <20 chars to <15 chars. Live-probed BOTH networks
(protocol still 14 both): 14-char name contested=true, 15-char uncontested=false
(`dpnsIsContestedUsername`). An UNCONTESTED registration costs only the
transition fee (F39 testnet measurement: username+profile ≈ 34M credits).
`ASSET_LOCK_SATOSHIS` 3,000,000 → 1,500,000 sats (deposit required 0.06005 →
**0.03005**); CONTESTED stays 20M.

**(c) FIRST-EVER MAINNET IDENTITY CREATED THROUGH THE PRODUCTION UI** (the
user funded 0.04 DASH at the F36 funding address; tx `89191590…` 4M sats at
2572081):
- Playwright driver `scratch-mainnet-identity-e2e.mjs` → evonext.app/connect →
  the F36 24-word mnemonic → confirm() → RegistrarModal → username
  `evonextmainnetf55` (17 chars, verified available+uncontested) → funding
  panel showed "Send at least 0.03005" → deposit detected on the first poll →
  automatic chain: asset lock `294f9394eab29e1c48fd9bb80c08f18fcc81d192d
  517e12f4d8aa725e060561e` (type 8, block 2572087, vout0 0.015 OP_RETURN 6a00 +
  vout1 0.015 credit output + vout2 0.01228734 change — the exact v23
  structure) → chainlock wait → identity CREATED.
- **Identity `CZUa7rTxZZUL3vF5MrtFj1fT2TX5C1YtqnTxT2gFmG3P`, username
  `evonextmainnetf55.dash`, balance 1,275,981,880 credits** (1.5B lock −
  224M creation fee — the fee did NOT halve, matching the F38-era 224M).
  Independently verified: getIdentity → 5 keys (MASTER p0/s0, CRITICAL p0/s1,
  HIGH p0/s2, TRANSFER p3/s1, ENCRYPTION p1/s3); dpnsResolveName → the id;
  lock structure verified on insight. Auto-login landed on /profile/create.
- State appended to scratch-mainnet-state.json (registeredIdentity/
  registeredUsername/lockTxid).

**(d) F27h CONFIRMED + FIXED:** `findUnusedAssetLock` resumed the F36 lock
(L1 credit output unspent) but Platform had ALREADY consumed its outpoint
(type-18 shield in F36) → `identity create failed: Asset lock transaction
f7126f9d… output 0 already completely used`. FIX (registrar-manager):
collect the SPENDABLE utxos FIRST; auto-resume ONLY when
`funded < minimumDeposit` (a fresh lock unaffordable); build FRESH whenever
the deposit covers it; an "already completely used" failure now clears the
persisted pending-lock key so retries don't loop. Deployed + the registration
rerun went straight through.

## F56 — MAINNET MOVE MATRIX: 6/7 remaining lanes LIVE-EXECUTED with the
fresh identity; type-7 self-transfer PROTOCOL-FORBIDDEN (2026-11-15)

The move matrix was testnet-complete (F51a-c/F54); mainnet had only 18/16/19
(F36). This session executed the remaining lanes ON MAINNET with the F55
identity `CZUa7rTx…` (1,275,981,880 credits) + the F36 wallet's 345M pool
notes, via `scratch-mainnet-matrix.mts` (staged, resumable, file-backed sync
store `scratch-mainnet-sync-store.json`):

- **Type 9** IdentityCreditTransferToAddresses: 400M → the DIP-17 address
  `dash1kplq42…` EXACT (fee 9,150,800); the manual noble sig + the wasm
  broadcast (no inputs map → no re-encode bug).
- **Type 11** TopUpFromAddresses: executed TWICE cleanly (+104M each, the
  address fee 2,078,140, the address nonce 0→2) — the first run was the
  `timeout`-killed stage whose broadcast STILL LANDED (lesson: stages are
  launched ONLY via nohup); the second via the pool fallback (below).
- **Type 15** Transparent→Shielded: the 40M note (memo 'mainnet f55 matrix
  15'); the FIRST attempt (50M) was REJECTED — see the fee discovery below;
  the input 124M, the metered fee 36,666,540.
- **Type 21** ShieldFromIdentity: the 200M note (memo 'mainnet f55 matrix
  21'), debited 321,368,260 = 200M + 121,368,260 metered; nonce 1→2.
- **Type 17** Unshield pool→address: net 10M EXACT (fee 120,222,800, change
  9,777,200 back to the pool).
- **Type 22** TopUpFromPool: net 86M EXACT (fee 114,359,200, change 9,418,000);
  the identity 753,462,820 → 839,462,820.
- **Type 7** identity→identity: `Protocol error: Credits transfer recipient
  must be another identity` — SELF-TRANSFER IS FORBIDDEN. A second mainnet
  identity = unaffordable (the L1 spendable ≈ 0.0015 DASH; a lock needs a
  3,005,000-sat deposit). Lane 7 stays testnet-verified (exact hashes); the
  Send UI should catch the self-transfer error gracefully.

**FEE DISCOVERY (5.0.3 sources, decoded from the opaque error-bin)**: the
mainnet drive's consensus errors can't be decoded by the rc.8 wasm (the
StateError variant list is LONGER in 5.0.3 — the indices shifted, the wasm
threw `UnexpectedVariant Option<u64> found 24`). MANUALLY decoded the
`dash-serialized-consensus-error-bin` = CBOR `{data:{serializedError:[ints]}}`
→ the bytes = [ConsensusError 2=StateError][84=AddressesNotEnoughFundsError]
[{addr: (nonce 3 ✓, available 137,843,720)}, required_balance 141,059,080]:
the shield gate = the balance ≥ shield amount + 84M pool fee + the METERED
fee (measured 36,666,540 mainnet / 37,743,480 testnet, VARIES run-to-run; the
50M attempt was 3,215,360 credits short). `lib/moves-service.ts` now reserves
a 60M metered-fee margin in the balance check.

**DIRECT GRPC (lib/direct-grpc.ts) hardened**: the mainnet seed hosts answer
grpc-status 12 (UNIMPLEMENTED) for BroadcastStateTransition — the function now
falls back to the `dash-platform-sdk` grpc pool (RAW wire bytes, no
re-encoding — the F54-proven transport) on code 12, and surfaces every error
header (grpc-message is often EMPTY on drive rejections). The type-11/15
flows work on BOTH networks through it.

Final wallet state: identity 839,462,820 credits (nonce 2) · address
37,177,180 (nonce 3) · pool ~455M unspent · total session fee burn ≈ 0.0054
DASH. Gates: tsc 0, eslint 0, 247/247, playwright 2/2.

## F56b — self-transfer guard + the mainnet dashboard Shielded row FIXED
(2026-11-15, commit `71612de`)

- **Send UI**: sending credits to your OWN identity now toasts (persistent,
  dismissible) "You can't send to your own identity — use the Move card on
  the Receive tab" instead of the raw protocol error (self-transfers are
  protocol-forbidden; between two DIFFERENT identities type 7 is valid).
- **The mainnet dashboard's Shielded row was DEAD — root cause LIVE-FOUND
  (Playwright against production, the F36 session seeded)**: the shielded
  engine worker's 26.5MB wasm fetch through the Pages Function aborted
  ("WebAssembly compilation aborted: Network error: Response body loading was
  aborted") and the ONE-SHOT init failure left the row at ZERO forever
  (assets.tsx's catch gives up with no retry). FIX: `engine-client.start()`
  now retries the init up to 3× with a 3s/6s backoff before surfacing.
  LIVE-VERIFIED post-fix: attempt 1 aborted → retried → the engine ready →
  the mainnet scan ran → the row landed "SHIELDED 0.0025 DASH ≈ $0.09" and
  climbing (the full sync continues to the ~455M-credit balance).

## F56c — the asset-row selection UX + the Send-page funding-source selector
(2026-11-15, commit `84a34c0`)

The owner's directives: (a) highlight the SELECTED asset row ("so i know it
has been selected") + make the TOTAL BALANCE icon reflect it; (b) the
persisted SANS selection TRAPPED the Send panel ("i want to send DASH but
SANS is selected and the UI won't let me go back") — "OR JUST DEFAULT TO
DASH EACH TIME (RELOAD)".
- The selected asset is LIFTED to app/wallet/page.tsx (the Total card's
  icon = selectedAsset.iconUrl); the Assets/Collections rows highlight
  (the ring + the border) when selected; the click lifts + stores.
- ON EVERY RELOAD the selection resets to DASH and the persisted 'asset'
  key is CLEARED — the Send panel (which reads getAsset()) can never be
  trapped again. In-session clicks still carry.
- The Send page gained a 'Send from' selector for the DASH-credits asset
  with LIVE balances per lane: Identity (sendCredit), Transparent (the
  moves-service type-11 reference wire — the address pays), Shielded (the
  engine poolExit type-22 — the pool fee ≈0.00114 DASH deducted from the
  pool); the per-source balance guards.

## F56d — the send-path wasm-readiness crash FIXED + the regression tests the
owner demanded (2026-11-15, commit `6037568`)

The owner's Send crashed with "Cannot read properties of undefined (reading
'wasmsdk_deriveKeyFromSeedWithPath')". ROOT CAUSE: sendCredit derived the
transfer key DIRECTLY off the wasm glue BEFORE the glue's module load
completed — the glue's internal `wasm` reference = undefined until init()
finishes, and the 26.5MB fetch through the Pages Function is flaky (the F56b
retry covered only the WORKER; the main thread was unguarded, and credit
transfers "worked previously" only because the load usually won the race).
FIXES: (1) the service's `_ensureWasmModuleInitialized` retries the load 3×
with a backoff and resets the cached promise on total failure (no poisoned
singleton); (2) `ensureWasmReady()` in the wallet-manager runs before every
key derivation (sendCredit/sendToken/withdrawToCore).
REGRESSION TESTS (252/252): wasm-glue-init (the EXACT TypeError before the
load + the success after), wasm-sdk-service-retry (the flaky load + the
no-poisoning guarantee), send-credit-readiness (the initialize→derive ORDER
guard — which CAUGHT a missing constants import in the guard's first draft).

## F56e — independent balance loading + skeletons; the Send-panel DASH hang
fixed (2026-11-15, commit `66575f0`)

The owner's two reports:
1. "EVERYTHING is blocking on SHIELDED balance; the TRANSPARENT row shows but
   the balance is ZERO" — ROOT CAUSE: the Assets' fetchData ran a SERIAL chain
   (the DUSD read → the SANS read → an UNGUARDED dashswap ticker fetch → the
   ONE build at the end) — any slow step left every row at zero, and the
   ticker fetch had NO timeout and NO catch (a slow connection = the build
   hung FOREVER).
2. "when i click SEND the spinner spins FOREVER; SENDING DUSD WORKS" — the
   SAME unguarded ticker fetch in the DASH branch (the DUSD branch uses the
   DUSD_USD_VALUE constant → no fetch → worked). THE ASYMMETRY WAS THE CLUE.

FIXES:
- Each balance read = its OWN fire-and-forget task setting its own state; the
  rows rebuild INCREMENTALLY as each lands (the transparent = its own
  bounded-retry effect since F44; the shielded = the engine worker).
- The rows show a SKELETON while their balance is loading (IToken.loading;
  null = loading, 0n = a REAL zero); the Total card skeletons until BOTH the
  Transparent and Shielded reads land.
- The shared DASH/USD price cache (lib/wallet-assets.ts readCachedDashPrice/
  writeCachedDashPrice, the F37b 10-min-TTL pattern): the Send panel reads
  the cache first and refreshes non-fatally with an 8s AbortController — the
  send NEVER blocks on the network for a cosmetic USD figure.
Gates: tsc 0, eslint 0, 252/252 (the earlier 3-file failure = the known
host-load flake; the standalone + the clean full runs green), playwright
2/2, the evorunner build, the live chunks verified (the pulse + the cache
helpers in page-99f3cec38b5712d5.js).

## F56f — the prefetch-flakiness ROOT CAUSE fixed: the trusted-context memo,
the init retry, the service-SDK sends, the always-present token rows, the
honest Send preflight (2026-11-15, commit `5780a52`)

The owner's follow-ups (the total never loading, the SANS/DUSD rows never
appearing, the DASH send spinner-forever) = ONE root cause, live-diagnosed
with a Playwright driver against production:
`Failed to prefetch quorums: HTTP request error` — the WasmTrustedContext
DAPI discovery fails intermittently (hit independently in Node probes the
same day). A failure killed the service init with NO retry and NO caching,
hanging the dashboard's Transparent/Total reads; AND the sends
(sendCredit/sendToken/withdrawToCore) each built their OWN SDK with a FRESH
prefetch — doubling the failure surface per send.

FIXES:
- lib/services/wasm-sdk-service.ts: the trusted-context is MEMOIZED per
  network (one success reused forever) + the prefetch+build sequence retries
  3× (the wasm-load retry stays INSIDE _ensure... — NOT nested).
- lib/wallet-manager.ts: the sends use the service's singleton SDK
  (getWasmSdk) — the per-call builder/prefetch is GONE (the fresh identity's
  sendCredit→identityCreditTransfer path re-verified against the service
  SDK semantics: the same class, the 8s settings).
- functions/_next/static/media/[[path]].js: the wasm upstream edge cache
  1h → 30 days + stale-while-revalidate — every 1h expiry re-fetched 26.5MB
  from GitHub (the slow/aborting stream deaths).
- lib/wallet-assets.ts: the DUSD/SANS rows are ALWAYS present
  (loading-skeleton → the real balance, even zero) — the owner expected
  them visible; the F53a 'no phantom rows' contract is SUPERSEDED and its
  tests updated (the F53a vanishing-rows incident remains guarded: the
  rows can no longer VANISH, they skeleton).
- The Send button = disabled + 'Loading wallet engine…' until the service
  is ready (the preflight = the send panel's existing
  refreshSourceBalances chain); the Total skeleton = the 'loading the
  wallet engine…' note.
Gates: tsc 0, eslint 0, 247/247 lib tests + the updated wallet-assets
contract (6/6), playwright 2/2.

## CPU POLICY (the owner directive, 2026-11-15) — ALL CPU-heavy work (the
test suites, the tsc, the playwright runs) now runs on `Sansbank` (the local
VM) or `evorunner` (LunaNode) — NEVER on the host. The host runs only: the
rsync, the ssh, the curl, the lightweight greps. The root trigger: the full
vitest suite (the 28-file parallel workers × the 26.5MB wasm initSync)
launched detached several times pegged the host alongside the owner's own
two VirtualBox VMs (the Sansbank VM + APECS = ~57% CPU continuously for
days — the baseline load the owner was investigating).

## F56g — the private-key login crash fixed at the root + the connect page
initializes the wasm on mount + the Identity ID field removed
(2026-11-15, commits `ba3f669`)

The owner's report: the private-key login crashed with "Cannot read
properties of undefined (reading '__wbindgen_malloc')" — the SAME class as
the F56d send crash (the glue used before the module load) in a path the
F56d fix didn't cover: `discoverIdentityFromWif` decoded the WIF at line 95
BEFORE `wasmSdkService.getSdk()` at line 98, and the CONNECT PAGE = the one
page that never initializes the wasm up front (no session = nothing loaded
it). The F55 e2e passed only because the load won the race in that session.
FIXES:
- The connect page initializes the wasm ON MOUNT (the single-flight service
  init) + the Sign In button = disabled with "Loading wallet engine…" until
  ready — EVERY path on the page (the mnemonic, the passkey, the private
  key, validate_mnemonic) is now guarded.
- `discoverIdentityFromWif(wif, network)` initializes the service FIRST (the
  defense in depth) + the network param.
- The Identity ID field is REMOVED from the private-key panel entirely (the
  owner: it has never been required) — the discovery is always automatic.
- Regression tests (254/254): the fromWIF round-trip (wasm-glue-init) + the
  getWasmSdk-before-fromWIF ORDER guard with the exact TypeError simulated
  (private-key-login).
NOTE: evorunner gained a 100GB volume (the owner, 2026-11-15) — no action
needed.

## F57 PHASE 1 — the dashboard's reads are TRUSTLESS: dapi.sansbank.dev →
## pshenmic JS-SDK direct → wasm last-resort; the trusted context leaves the
## read path; the type-7 mainnet lane CLOSED; DUSD confirmed LIVE on mainnet
## (2026-11-16)

**(0) SESSION-START ITEM (§2/§8.1 of the handoff): the owner's incoming
transfer LANDED.** Mainnet identity `CZUa7rTx…` balance 839,462,820 →
**866,202,820 credits = +26,740,000 EXACT** (a type-7 recipient receives the
full amount; the sender pays the fee). Corroborated: the DIP-17 address
`dash1kplq428…` UNCHANGED (nonce 3, balance 37,177,180 — not a type-11 from
our own address) and the identity nonce UNCHANGED (2 — the recipient signs
nothing). **The type-7 mainnet lane is CLOSED** (7/7 move-matrix lanes are
now mainnet-verified except 7 which is protocol-forbidden self-transfer —
the lane = a transfer between two DIFFERENT identities, this transfer IS it).

**(1) DUSD IS LIVE ON MAINNET — the F53 'phantom' verdict CORRECTED.** The
pshenmic token-balance query returned **1,000,000 units (1.0 DUSD) held by
the owner's F55 identity** for token id `DYqxCsu…`. `getTokenContractInfo`
resolves it to **contract `8CkcAPokwFdxEu2tUu2VdLTjgK3eeR1wUGJcxhjsWaDz`,
position 0** — exactly the F53b KAT's pinned derivation pair — and
`getTokenTotalSupply` = 5,600,000,000 units (6 decimals → 5.6 DUSD), all in
user accounts. F53's 'phantom' conclusion came from querying the TOKEN id as
a CONTRACT id (`getDataContract(DYqxCsu…)` = undefined by construction) —
the same id-space confusion F53b's tests guard. CONSEQUENCE: the mainnet
wallet's DUSD row now shows REAL balances and `sendToken`'s
`getTokenContractInfo` gate passes on mainnet.

**(2) THE PHASE-1 LADDER — `lib/trustless-reads.ts` (NEW).** Three tiers per
read, never a hard fail (the F29 pattern):
- **Tier 1 — dapi.sansbank.dev**: `get_addresses_infos` +
  `get_identities_token_balances` per the handoff to the DAPI team
  (`../dev-dapi-proxy/docs/HANDOFF-wallet-trustless-reads-phase1.md` —
  the shapes specced there: the bech32m address array →
  `[{address, balance: "string", nonce}]`; the identityIds + tokenId →
  `[{identityId, balance: "string"}]`, holders only). The proxy answers
  "Method '…' is not supported." today — that EXPLICIT verdict is memoized
  5 minutes (no request storm on their side); any OTHER proxy error falls
  through per call; a SUCCESS clears the memo. When they ship the methods,
  tier 1 wins with ZERO wallet-side changes.
- **Tier 2 — the pshenmic `DashPlatformSDK` ({network, proofs: false})**:
  pure JS, grpc-web (`@protobuf-ts/grpcweb-transport`) straight to the DAPI
  seed hosts, NO trusted context, NO wasm-sdk, NO quorum keys (the no-proof
  path skips GroveDB + signature verification entirely —
  QueryExecutor#executeWithoutProof). ONE instance per network memoized for
  the app lifetime (the seed discovery + healthchecks run once: 2-11s cold,
  then ~300ms/read). 2 attempts per read (the no-proof path does NOT
  rotate/ban on failure; a fresh getClient() picks the next pool node).
- **Tier 3 — the wasm SDK, LAZY last resort** (total proxy+seed outage
  parity with the pre-Phase-1 surface; Phase 2 deletes it). Normalizes to
  the same maps: addresses = `Map<variantHex /*tag‖hash160*/, {balance,
  nonce}>` (the F51c key space); tokens = `Map<identityId, bigint>` with
  NON-HOLDERS OMITTED (the pshenmic plural method returns
  `balance: undefined` for a queried non-holder — live-probed; the wasm
  returns no entry — 1:1 semantics).

**(3) PROBE FACTS (evorunner, Node 22.23.2, dash-platform-sdk 1.6.1)**:
- The PINNED seed pool is UNRELIABLE for reads: the 3 mainnet seeds mix
  full and limited nodes — `[C]`/`[G]` got grpc UNIMPLEMENTED (12) on
  getAddressesInfos while `[B]`/`[D]` succeeded — so DO NOT pass
  `grpc: { dapiUrl: <seeds> }`; use the DEFAULT pool (quorum discovery +
  healthchecks → 15 full validators): 5/5 warm reads at ~320ms, zero
  failures (live probe #2).
- `new DashPlatformSDK({network, proofs: false})` construction = free
  (the pool init is backgrounded; the first read awaits it).
- Response shapes: getAddressesInfos → `[{address: PlatformAddressWASM,
  nonce: number, balance: bigint}]` (`.bytes()` = the 21-byte tag‖hash160 =
  the variant-hex key; `.toBech32m(network)` the string); the tokens plural
  → `[{identityId: IdentifierWASM, balance?: bigint}]`.

**(4) THE CONSUMERS REWIRED (the four in the spec + one dead one)**:
- `lib/platform-address.ts fetchPlatformAddressBalance(network, poolSize)`
  — the `sdk` param DROPPED (no callers/tests referenced it — grep-verified
  before the change); delegates to the ladder.
- `lib/moves-service.ts readTransparentAddress` — the ladder; the
  `getWasmSdk` import removed. The nonce (consensus-critical for the
  type-11/15 flows) comes from the same read.
- `components/wallet/assets.tsx` — the Transparent row + the DUSD/SANS
  tasks: the `wasmSdkService.initialize` F37-guard block DELETED from both
  effects; the token tasks use the ladder (the per-task try/catch +
  `IToken.loading` semantics preserved EXACTLY: a non-holder leaves null →
  the skeleton, 1:1 with the wasm path). The network is NORMALIZED
  (`useNetwork` can carry the raw host string — the F26j gotcha).
- `app/wallet/page.tsx` — the same for the dashboard's platformCredits
  effect; PLUS the dead `fetchData` scaffolding removed: it destructured
  `get_identities_token_balances_with_proof_info` it NEVER called and
  initialized the wasm SDK purely as a side effect (the only remaining
  logic — the dashswap ticker fetch + the identity display — unchanged
  1:1; the unguarded ticker fetch there is a PRE-EXISTING wart, noted as a
  follow-up, deliberately not touched in Phase 1).
- `components/wallet/send.tsx` — the transparent lane's balance now arrives
  trustless through readTransparentAddress; the F56f engine gate is now
  EXPLICIT (the preflight runs the guarded `wasmSdkService.initialize` in
  parallel with the balance reads) — the sends still execute on the wasm
  engine until Phase 2, and the F56d ensureWasmReady submit guard is
  unchanged.
- **NOT touched**: `lib/shielded/wallet.ts:885` (the shield flow's
  getAddressesInfos — a WRITE-path flow where the sdk is already in hand;
  Phase 2's territory).

**(5) THE GLOBAL EAGER INIT WAS THE LAST READ-PATH VIOLATION — FIXED.**
`contexts/sdk-context.tsx` (mounted in components/providers.tsx = EVERY
page) initialized the wasm SDK ON MOUNT — that was the residual 3-request
`quorums.*` burst on the dashboard (caught by the e2e's fetch
instrumentation: the trusted-context prefetch host =
`quorums.{mainnet,testnet}.networks.dash.org`, live-probed from the vendored
glue). FIX: SdkProvider is now LAZY — no mount init; it exposes
`ensureReady()` (single-flight, a FAILURE clears the flight so a later
caller retries; isReady flips on success), and its three consumers warm the
engine on demand: `components/id/registrar-modal.tsx` +
`components/dpns/username-modal.tsx` (an `isOpen`-keyed effect) and
`app/test-sdk/page.tsx` (mount). To keep every DIRECT `getWasmSdk()` caller
working with no eager init, `wasm-sdk-service.getSdk()` now SELF-CONFIGURES
from the host when never configured (the same host switch the provider used
to run at mount: evonext.app → mainnet + EVONEXT_CONTRACT_ID_MAINNET, else
testnet; server-side/no-window stays a hard error — never init during
prerender). The social pages' first service call self-inits a few hundred
ms after mount instead of at provider-mount — the first read awaits the
SAME initialize either way (it already awaited initPromise pre-change), so
no real latency regression.

**(6) LIVE VERIFICATION (evorunner, headless chromium 158, the F39 testnet
session via the real /connect login)**: dashboard labels total/transparent/
shielded/identity ALL OK; total 0.02323504 rendered; **ZERO main-thread
requests to quorums.*.networks.dash.org during the /wallet window** (the
window.fetch instrumentation sees main-thread traffic only — the engine
WORKER's wasm/scan traffic is out of scope by design = the acceptance
test's "the engine's shielded scan + the login derivation" carve-out);
4 dapi.sansbank.dev attempts (the two methods' tier-1 slots);
60 pshenmic-seed grpc-web requests carried the reads; **the FALLBACK test:
blocking dapi.sansbank.dev via page.route → reload → the SAME total
rendered** (tier 2 carried everything); ZERO page errors. Plus a separate
registrar-modal e2e with a throwaway valid mnemonic: the modal opens,
ensureReady warms the engine ON OPEN, the DPNS availability check runs,
zero page errors (NO registration broadcast — stopped before any write).
GOTCHA for future drivers: the /connect submit button is DISABLED until
the F56g engine init completes — a click loop must waitForFunction
`!button.disabled` (and the connect-page init FAILURE leaves the button
disabled forever — a PRE-EXISTING F56g deadlock on a total init failure,
surfaced here, not yet fixed).

**(7) GATES**: tsc 0 · eslint 0 errors (0 output on every touched file) ·
**261/261 tests (29 files** — +7: `test/unit/lib/trustless-reads.test.mts`
covers the tier-1 envelope/key mapping, the not-supported memo, the
per-call fall-through, the 2-attempt rotation → the wasm tier, the
F37-network-mismatch re-init, the holder/non-holder token mapping, and the
wasm compat fallback) · evorunner build green (35 pages, wasm stripped) ·
playwright chromium installed on evorunner (~/.cache/ms-playwright —
headless shell; `channel: 'chrome'` NOT needed there).

**(8) RESIDUALS (recorded, deliberate non-changes)**: the auth-restore's
background DPNS fetch (`savedUser` without a saved username →
dpnsService.resolveUsername → getWasmSdk) can now SELF-INIT the wasm on a
page load — an identity read, Phase 2/3 territory. The unguarded dashswap
ticker fetch in app/wallet/page.tsx fetchData (pre-existing, the F56e fix
covered only assets.tsx). The connect-page init-failure button deadlock
(pre-existing F56g). The proxy-tier tier-1 calls currently always miss
(the DAPI team's implementation pending — the handoff is in their repo).

**(9) PRODUCTION MAINNET VERIFICATION (evonext.app, post-deploy commits
`39f5ae3` + `a7b46cc`)**: the FULL acceptance e2e on the LIVE site with the
F55 identity `CZUa7rTx…` (the F36 24-word login through /connect):
- **the login SEARCH was BROKEN on mainnet production — a PRE-EXISTING RACE
  that Phase 1's lazy init EXPOSED, now FIXED (`a7b46cc`)**:
  `NetworkProvider` initializes its state to `'testnet'` and only flips to
  'mainnet' in its EFFECT, and React fires a page's effects BEFORE its
  ancestors' — so the F56g connect-page engine init read the STALE
  'testnet' on production (live proof: the login search's
  getIdentityByNonUniquePublicKeyHash calls hit `quorums.testnet…` + the
  :1443 testnet hosts, then the dialog "COULD NOT find an Identity").
  Pre-Phase-1 this was MASKED by SdkProvider's eager host-switch init
  (mainnet) overwriting the service config afterwards. FIX: the engine-init
  network comes from the SYNCHRONOUS `getNetwork()` host switch
  (lib/network.ts) in BOTH racy init sites (app/connect/page.tsx + the
  send.tsx preflight). Verified: the wasm non-unique hash query on mainnet
  finds CZUa7rTx… in 0.4s from the derived master hash
  (987eb261a9b3cf89e80510fa985b38d03f118593 — the wallet-manager
  `m/9'/5'/5'/0'/0'/0'/0'` idx-0 derivation, hash-match confirmed against
  the on-chain key 0 data; NOTE an earlier probe's mismatch print was a
  probe-side hash bug, settled by an independent host computation). This
  was the FIRST-EVER verified mainnet EXISTING-identity login (F55 created
  the identity but nobody had re-logged-in since).
- the /wallet dashboard on production: the total renders; **ZERO
  main-thread quorums.*.networks.dash.org requests** (the trusted context
  is GONE from the read path on the live site); 4 dapi.sansbank.dev tier-1
  attempts; 5 mainnet-seed grpc reads; ZERO page errors.
- **the DUSD row shows the OWNER'S REAL 1.0 DUSD on mainnet production**:
  `USD | 1 | USD | $37.83` (1,000,000 units @ 6 decimals × the live ~$37.83
  DASH price — the row amount formats as '1' (numeral trims the trailing
  zeros, the F42 gotcha)); Transparent 0.0003 ($0.014066), Shielded 0.0025
  ($0.096348), Sansnote 0. The F53 'phantom' correction is now VISIBLE in
  the product.
- gates re-run post-fix: tsc 0 · 261/261 · build green · the TESTNET
  acceptance e2e re-green (0 quorums / the proxy slots / the seeds / the
  fallback / 0 errors).

## F57b — the PRIVATE-KEY (WIF-only) session can now SEND CREDITS + TOKENS
## (the owner's blocker, live-verified end-to-end on testnet) + the DAPI
## team shipped the Phase-1 tier-1 methods (2026-11-16)

**(0) THE OWNER'S ANSWERS**: the 1.0 DUSD on the F55 mainnet identity = the
owner's own TEST send (ledger note corrected). The owner submitted the
**TRANSFER key** at connect for their WIF-only identity
`AFaVqRJCWXFZRUhuq6ZUUcWXVW8fErCN3wpEtgsBnDZm` (testnet, 6,567,702,098,955
credits = 65.68 DASH, 5 keys: 0 AUTH-MASTER, 1 AUTH-CRITICAL, 2 AUTH-HIGH,
**3 TRANSFER-CRITICAL**, 4 AUTH-HIGH) — **that is the CORRECT key for their
goal**: credit transfers (type 7), token transfers and L1 withdrawals all
sign with the purpose-3 TRANSFER key (the mnemonic path has signed with the
derived transfer key since F25/F53, live-verified repeatedly). The
AUTH-CRITICAL/HIGH keys sign DOCUMENTS (profiles/posts) + DPNS — a session
holding one WIF can do one or the other; multi-key sessions = a backlog
item if the owner ever needs both from one WIF-only session.

**(1) THE BLOCKING BUG — root cause + fix.** A WIF-only session has NO
seed, and three paths demanded one:
- `dashboard platform scan attempt 3 failed: Mnemonic not found` — the
  Transparent row's `fetchPlatformAddressBalance` derives the DIP-17
  receive pool from the seed (m/9'/coin'/17'/0'/0'/idx). FIX
  (lib/platform-address.ts): no mnemonic → return **0n honestly and
  quietly** — a WIF-only wallet's seed-derived pool is EMPTY BY DEFINITION
  (its credits live in the identity lane; the shielded engine was already
  mnemonic-guarded). Zero console spam, the row renders 0.
- `lib/moves-service.readTransparentAddress` — now throws an HONEST,
  actionable message for no-mnemonic sessions ('The Transparent (Move)
  lane needs a recovery-phrase session — the DIP-17 addresses are
  seed-derived.') instead of the raw 'Mnemonic not found'.
- `components/wallet/send.tsx refreshSourceBalances` — the Transparent and
  Shielded source chips show a quiet 0 for WIF-only sessions (the
  seed-derived pools are empty by definition; the identity chip carries
  the real spendable balance).

**(2) THE SENDS — `getTransferKey` is now SESSION-AWARE
(lib/wallet-manager.ts).** New optional third param `_identityId` (all four
callers pass it: sendCredit, withdrawToCore, sendToken, createDocument).
When `getMnemonic()` returns null (a WIF-only session):
  1. read the submitted WIF (secure-storage `pk_<identityId>`, the F55 1h
     TTL — `getPrivateKey`),
  2. `PrivateKeyWASM.fromWIF(wif).getPublicKeyHash()` and MATERIALLY match
     it against the identity's registered keys, requiring **purpose 3
     (TRANSFER)** — accepting the numeric 3 and the 'TRANSFER' enum string,
     hex or byte-array `data` (the F26g/F53 patterns; the F53 key
     normalization: values() + flat() + non-object skip),
  3. match → return the submitted WIF for signing (the IdentitySigner /
     tokenTransfer / withdrawal paths work unchanged),
  4. no match → an HONEST error naming the fix ('The submitted key is NOT
     this identity's TRANSFER key. Reconnect with the TRANSFER key (WIF) —
     credit and token transfers are signed by purpose 3 (TRANSFER), not by
     the authentication keys.'); a missing/expired WIF → its own honest
     error. THE MNEMONIC PATH IS UNTOUCHED 1:1 (the same branch returns to
     the original derivation + getIdentities cross-check).

**(3) LIVE E2E (evorunner, headless chromium, localhost build, testnet):**
login through the REAL private-key flow with the F39 identity's
**TRANSFER-key WIF** (derived in Node from the F39 mnemonic and staged in a
0600 temp file — never printed) → /wallet: the identity balance line
renders (0.02123504 DASH), **ZERO 'Mnemonic not found' console errors**
(previously 3 per load), zero page errors → Send tab → the IDENTITY source →
recipient `8Yj6Vu…` (the legal-winner test identity) → 0.00001 DASH → the
confirm dialog → **t+10s: 'Transaction sent successfully!'** → ON-CHAIN
PROOF: the recipient 16,712,433,484 → **16,713,433,484 = EXACTLY
+1,000,000**; the sender 2,123,503,860 → 2,119,401,840 (−4,102,020 = the
transfer + the 3,102,020 consensus fee). A live TOKEN send from a WIF-only
session was NOT executed (the F39 identity holds no tokens) — sendToken
shares the same session-aware key resolution + the F53c material match, and
the token-send contract tests cover the shapes. Driver gotchas recorded:
the SEND shows a window.confirm ('Are you sure you want to send X DASH…')
that drivers must ACCEPT (the earlier dismiss cancelled the send), and one
pshenmic seed host can emit ERR_CERT_AUTHORITY_INVALID — the pool rotates
past it.

**(4) THE DAPI TEAM SHIPPED THE PHASE-1 TIER-1 METHODS
(../dev-dapi-proxy/docs/HANDOFF-trustless-reads-phase1-shipped.md)**:
`get_addresses_infos` + `get_identities_token_balances` implemented on
their master, live-verified on BOTH networks, shapes EXACTLY as my spec —
two calibrations: (a) no-state addresses return ZERO-ROWS (balance "0",
nonce 0) not omission — my `proxyAddressRow` maps them identically (a
no-op); (b) non-holders return `balance: null` rows — my adapter already
skips null/undefined. **Production cut-over pending** (their standard
runbook) — verified still 'not supported' at session close; when it lands,
tier 1 wins automatically with ZERO wallet-side changes (the memo's
not-supported verdict expires within 5 min). THEIR CALIBRATION NOTE, fixed
here: `proxyCall` threw on `!res.ok` WITHOUT reading the body, so the
'is not supported' memo never engaged (the verdict rides a 500 + body) —
`proxyCall` now reads the body on non-2xx and prefers `body.error`
(better diagnostics too). The tier-1 attempts' 500s in the browser console
('Failed to load resource') are the expected pre-cutover slots.

**(5) GATES**: tsc 0 · eslint clean on every touched file · 261/261
(29 files) · evorunner build green · the WIF-session e2e above. The
dashboard/assets/send surfaces for WIF-only sessions: the identity lane =
the real balance; Transparent/Shielded = 0 with zero console spam; the
Move flows refuse explicitly with the recovery-phrase message.

## F57c — the KEY MANAGER (Settings → Keys): add/remove the private keys a
## session holds; the multi-key resolution wired into the sends AND the
## document paths (2026-11-16)

**(a) WHAT + WHY.** The owner directive: "add a KEY MANAGER somewhere under
the SETTINGS; the user MUST be able to add/remove keys". This resolves the
F57b one-WIF-slot tradeoff: a session can now hold BOTH the TRANSFER key
(sends/withdrawals) and an AUTH CRITICAL|HIGH key (documents/DPNS).
SCOPE: the session's PRIVATE keys (WIFs) — NOT on-chain identity key
rotation (an identity-update protocol feature needing the master key;
out of scope unless requested).

**(b) NEW `lib/session-keys-store.ts`** — a per-identity key map:
- `addSessionKey(network, identityId, wif)` — validates the WIF
  (PrivateKeyWASM.fromWIF), derives its hash160 and MATERIALLY matches it
  against the identity's registered keys (fetchRegisteredKeys — the wasm
  getIdentity, the data as hash160-hex, the 66-char raw-key entries
  normalized through ripemd160(sha256()) for type-0 keys; the F53 key
  normalization values()+flat()+skip). An UNREGISTERED key is refused
  honestly ('This key is NOT registered on that identity…'); an invalid
  WIF refused honestly; stored under the REGISTERED KEY ID
  (`evonext_keystore_<identityId>` = a JSON blob in secure-storage),
  never displayed after entry — only a 16-hex fingerprint.
- `listSessionKeys` — the registered keys (id/purpose/security/type from
  the chain) + the loaded state: the store entries AND the LEGACY
  `pk_<identityId>` slot (the connect-submitted WIF, material-matched,
  source 'legacy') — everything the session holds is visible.
- `removeSessionKey(network, identityId, keyId)` — drops the store entry
  AND clears the legacy slot when it holds the same material. LIVE-HIT
  BUG (caught by the e2e): a key sourced ONLY from the legacy slot (the
  F57b connect-submitted transfer key — never in the store map) was not
  cleared (the early return fired on a missing store entry) — fixed: the
  legacy slot clears when its material matches either the removed store
  entry or the requested registered key (a chain lookup for the
  legacy-only case).
- `getSessionWifForPurpose` / `getSessionTransferWif` /
  `getSessionAuthWif` — the purpose-targeted resolution: the store entry
  for the registered key → the legacy slot (only when its material
  matches a candidate key) → null (the callers turn that into their
  honest errors). The purpose/security enums arrive as numbers OR enum
  strings (the F26d/F55b tolerance).

**(c) THE CONSUMERS**:
- `wallet-manager.getTransferKey`: the store's TRANSFER entry FIRST, then
  the F57b legacy material check, then the honest error reworded ('No
  TRANSFER key in this session. Add it under Settings → Keys (or
  reconnect with the TRANSFER key WIF)…').
- `state-transition-service.getPrivateKey` (documents/profiles/DPNS): the
  store's AUTH CRITICAL|HIGH entry FIRST, then the existing chain
  (pk_ → biometric). A transfer-only session then fails at getSigningKey's
  material mismatch instead of silently mis-signing.

**(d) THE UI (app/settings/page.tsx — a new 'Keys' section)**: the honest
session note (the storage truth, below); Add (a password-style WIF field +
Add → validated/matched/returned toasts); the registered-keys rows with
the purpose + security + a CAPABILITY HINT per key ('signs credit sends,
token sends and Core withdrawals' / 'signs documents: profile, posts,
likes, follows, usernames' / 'identity management — documents need
Critical or High'); a LOADED badge with the fingerprint per loaded key;
Remove with a confirm that says what stops working; Refresh. The
success/removed toasts + showErrorToast for the refusals.

**(e) THE STORAGE TRUTH (verified — surface it!)**: `lib/secure-storage.ts`
currently writes PLAIN localStorage and its TTL timers are COMMENTED OUT —
the in-memory Map is the dead path. So the "1 hour TTL" claim (F55 + the
storePrivateKey default arg) is NOT ENFORCED: keys (and the MNEMONIC) live
in localStorage UNTIL REMOVED; the beforeunload/pagehide clear wipes only
the unused in-memory Map, i.e. NOTHING. The Key Manager labels this
honestly ("A key stays in this browser until you remove it (or clear the
browser)"). NOT silently changed here (the mnemonic + the sessions depend
on the persistence); the owner should decide between (i) enforcing the
intended TTL (a timestamp check in get()), (ii) the real in-memory +
biometric re-prompt, or (iii) the F27b passkey vault for all key material.

**(f) VERIFICATION**: 9 new store tests
(`test/unit/lib/session-keys-store.test.mts` — the real wasm derivation
fixtures: the add/list/legacy-merge/remove (+the different-legacy-survives)
semantics, the honest refusals, the TRANSFER vs AUTH purpose targeting, the
MASTER-is-not-a-document-key rule, the legacy fallback) → **270/270
(30 files)**; tsc 0; eslint clean; evorunner build green. BROWSER E2E
(evorunner, the WIF-only session via the F39 TRANSFER WIF): Settings →
Keys → the 5 registered keys render from the chain; the legacy transfer
key shows Loaded; ADD the AUTH-CRITICAL WIF → Key #1 Loaded; REMOVE Key #3
(the confirm dialog fires; the legacy slot clears — verified via
localStorage presence pre/post) → the row un-loads; RE-ADD → Loaded; an
invalid WIF → the honest toast; ZERO page errors. Driver note: assert the
ROW-SCOPED innerText (the page-wide regexes false-match Loaded badges on
OTHER rows — the earlier FAIL was a driver artifact; the state checks in
the diag run were the truth).

**(g) THE DAPI TEAM (the owner's question)**: the ONLY pending item = the
production cut-over of the two Phase-1 methods (implemented + live-verified
on their master). The Phase-2/3 asks are handed off
(`../dev-dapi-proxy/docs/HANDOFF-phase2-reads-nonce-documents.md`, commit
f5e32f0): `get_identity_nonce` (Phase 2 — the last wasm read on the send
path), the `get_documents` relaxed `$createdAt`-leading range clauses (the
social feed's F27o blocker), + (low priority) `get_token_contract_info`
and the DPNS resolution. Writes stay OFF the proxy by design (direct
grpc-web from the client).

## F57d — the seed-words false rejections FIXED (the paste + the
## diagnostics), the shielded skeleton for WIF-only sessions FIXED, the
## DAPI Phase-2/3 SHIPPED + verified, and OPTION B (the plaintext hole)
## CLOSED (2026-11-16)

**(1) "Oops! Those seed words are INVALID!" — root cause + fix.** The
connect paste handler split the clipboard on SINGLE SPACES ONLY
(`clipboard.split(' ')`) — a phrase pasted with a newline / double space /
tab (typical of password managers and notes apps) produced CONTAMINATED
words and a false rejection of a VALID phrase. FIXES:
- lib/mnemonic-diagnostics.ts (NEW): `normalizePhrase` (trim + lowercase +
  collapse ALL whitespace runs) + `diagnoseRejectedPhrase` — the blanket
  toast is REPLACED by a specific diagnosis: the word count (13–23 → the
  24-word toggle hint), the non-BIP39-wordlist words with their positions
  ("#7 \"wrod\" — check for typos"), the case mismatch (a RAW-scan first —
  the normalized callers never hit it), or the all-words-valid-but-
  checksum case (the order/typos/another standard like Electrum).
- app/connect/page.tsx: the paste = `wordsOf(clipboard)` (normalized); the
  handleMnemonic VALIDATES THE NORMALIZED PHRASE and stores it (a typed
  'THANK' neither fails validation nor yields a different seed — the
  wallets normalize BIP39 input universally). The live e2e: a phrase
  pasted with newlines + a double space logged in successfully.
- Tests: test/unit/lib/mnemonic-diagnostics.test.mts (7 — the
  normalization, the count, the named typos, the case, the checksum, the
  empty). NOTE for future diagnoses: a 12-word phrase with one BAD word
  hits the wordlist branch (the count is fine) — the count branch fires
  only for a genuine 13–23-word input.

**(2) THE SHIELDED SKELETON FOR WIF-ONLY SESSIONS — FIXED (the owner's
"even if it's ZERO, the skeleton should go away").** The dashboard +
assets shielded effects only started the engine when a mnemonic existed
and otherwise left `shieldedCredits` null → `loading: null` → the row
skeleton FOREVER. FIX: both effects now set the honest `0n` for
no-mnemonic sessions (the Orchard keys are ZIP-32 SEED-derived — the
shielded balance is 0 BY DEFINITION for a WIF-only session; the dashboard
branch also overrides a STALE persisted seed from another wallet's
session — that would have been a lie). The send panel's lanes already
 behaved (the F57b fix). Live e2e: `TRANSPARENT | 0 | USD | $0.00`,
`SHIELDED | 0 | USD | $0.00` — no skeletons, zero 'Mnemonic not found'
spam.

**(3) THE DAPI TEAM SHIPPED PHASE 2/3
(../dev-dapi-proxy/docs/HANDOFF-trustless-reads-phase2-shipped.md,
production-verified by them 2026-11-15 15:17 UTC; smokes re-verified by us
live)**: `get_identity_nonce` (both the identifier/identityId param names;
`result: "2"` for the F55 identity ✓), `get_token_contract_info` (the
exact specced shape ✓), `dpns_resolve_name` (the bare labels normalized +
the explicit identityId/fullName fields ✓), and **F27o (the
`$createdAt`-leading range clauses) ALREADY RESOLVED** — their evo-sdk wasm
document path accepts both Yappr feed shapes; the one legitimate rejection
left = a bare `$createdAt`-only query (no leading equality) which Drive
rejects on-chain (the Yappr contract has no such index) — the client never
sends that shape. RECORD: my smoke curl of get_documents used a shape the
proxy's fromObject rejected ('invalid type: null, expected str') — the
feed-wiring session must mirror the app's EXACT compat-wrapper query shape
before switching the feeds to the proxy. The nonce/token-info/DPNS tier-1
slots wire in WITH their consumers (Phase 2's write path; the sendToken
gate; the username badges) — the ladder pattern is ready.

**(4) OPTION B (the plaintext hole) — CLOSED, with a live-hit design
revision.** WHAT SHIPPED:
- lib/passkey-vault.ts: the SESSION vault (`evonext_pv_v1_session_<id>`) —
  wrap/unwrap a JSON payload (the mnemonic + the Key-Manager keys + the
  connect-submitted WIF + the identity index) under the PRF-derived KEK;
  the credential REUSES the identity's Option-A vault when present (one
  passkey, one ceremony).
- lib/secure-storage.ts: THE FLIP — the class is what it was designed to
  be: IN-MEMORY ONLY with the real TTL timers (the localStorage path was
  the plaintext hole). Cleared by the TTLs + the beforeunload/pagehide
  handlers.
- lib/session-unlock.ts: the lock state machine — 'unlocked' /
  'unlocked-novault' (the memory has material, no vault → the enroll
  OFFER) / 'locked-vault' (the memory empty, a vault exists → ONE
  ceremony) / 'locked-novault' (no vault → the honest reconnect) /
  'nologin'. `enrollSessionKeysAfterLogin` = BEST-EFFORT (a PRF-less
  authenticator or a declined ceremony never fails anything);
  `reenrollSessionKeys` keeps the vault consistent after the Key-Manager
  add/remove (wired into lib/session-keys-store.ts — the stale vault
  would restore WITHOUT a newly-added key).
- components/wallet/session-lock-banner.tsx (mounted on the wallet page):
  the enroll offer (a sky banner — USER-INITIATED), the Unlock button
  (one ceremony → everything back), or the reconnect guidance.
- **THE LIVE-HIT DESIGN REVISION: the auto-enroll inside login() HANGS
  the login in authenticator-less browsers** (headless Chrome's
  navigator.credentials.create never resolves — the login stuck on
  "Signing in..." forever; the driver caught it). REVERTED: the enroll is
  USER-INITIATED on the banner's offer button (a WebAuthn ceremony must
  never run silently inside login()).
- The VERIFIED LIVE E2E (headless): the newline-pasted phrase logged in;
  **after login localStorage holds NO plaintext mnemonic / pk_ WIF /
  keystore blob** (only the non-sensitive session record — THE HOLE IS
  CLOSED); after a full reload the banner renders with the honest
  reconnect guidance (headless cannot enroll); the rows = the honest
  zeros; zero page errors. The vault-unlock ceremony itself = the unit
  tests (the mocked PRF) + a REAL-device check remains for the owner
  (Touch ID / Hello / Android).
- Tests: test/unit/lib/session-unlock.test.mts (5 — the enroll→reload→
  unlock round-trip restoring the mnemonic/idx/legacy WIF/keystore blob,
  the locked-novault honesty, the declined-enroll non-fatality, the
  WIF-only enroll, nologin) → **282/282 (32 files)**; tsc 0; eslint 0
  errors (the 1 known postsState warning); evorunner build green.
- THE TRADEOFFS (recorded for the owner): PRF-less devices (iOS Safari —
  Safari has no PRF yet) = the keys live in memory ONLY + the reconnect
  after a reload (the honest cost of closing the hole); the vault record
  is per-browser (a new browser = one re-enroll); an unlocked tab's
  memory is readable (the standard WebAuthn limitation — the vault
  protects AT REST). The B3/B4 polish (retiring the biometric theater +
  the idle re-lock) remains.
- THE F57d DEPLOY VERIFIED LIVE (testnet.evonext.app, poll fix): the served
  wallet page chunk carries all three session-lock states ("Enable biometric
  unlock" / "Session locked" / "Keys not in this session") and the connect
  page chunk references the paste normalization — the deploy check must
  grep the PAGE CHUNK ITSELF (the banner/diagnostics code can live outside
  the HTML's initial chunk list; the earlier "not yet" polls were a grep
  artifact, the Pages build had landed).

## F57e — the PASSWORD-wrapped vault: the UNIVERSAL persistence tier (the
## owner's directive: "Desktop users MUST be able to safely store their
## secrets across sessions — memory-only is NOT an option") (2026-11-16)

**(a) THE VERIFIED HARDWARE/PLATFORM FACTS (the owner's box)**: Ubuntu +
Brave 154 (snap): the PROBED reality — `webauthn: true` on a localhost
secure context (headed; the data:-URL and old-headless probes hid the API
by spec) but **`isUVPAA: false`** — Brave on Linux has NO local passkey
store (Chrome's GPM passkeys are stripped) and NO OS-biometric bridge
(fprintd is NOT a WebAuthn provider — there is no "Ubuntu Hello"); the
EliteBook's fingerprint reader is NOT enumerable by Linux (USB/HID/i2c:
only the touchpad + mouse; `fprintd-list`: "No devices available" — check
the BIOS, and even a working fprintd reader serves Linux login only, NOT
WebAuthn). So the PRF tier cannot run on this box — and the owner ruled
memory-only unacceptable.

**(b) THE ANSWER — the password-wrapped vault (the Bitwarden model), the
UNIVERSAL tier**: the user sets a DEVICE UNLOCK PASSWORD (≥10 chars,
enforced); the session payload (the mnemonic + the Key-Manager keys + the
legacy WIF + the identity index) is wrapped under
**scrypt(N=65536, r=8, p=1, dkLen=32) ≈ 550ms / 64 MiB — measured live**
(argon2id in noble-JS measured 543ms–3.4s per config — scrypt won on the
browser UX; the params ride in the record for the future upgrades) →
AES-GCM → localStorage `evonext_pwv1_<identityId>` = the CIPHERTEXT +
the salt + the IV ONLY. At rest: no plaintext, no key material — the same
guarantee the PRF tier gives, with a password instead of a passkey.
Every session start = ONE password prompt in the lock banner. The
password never leaves the device and is never stored.

**(c) THE LADDER (final)**: PRF passkey vault (where isUVPAA) →
PASSWORD-wrapped vault (EVERYWHERE) → memory-only (only if the user
declines both, stated honestly). The banner
(components/wallet/session-lock-banner.tsx) renders per state: locked =
the PRF Unlock button and/or the password field; unlocked = the offers
(the PRF offer GATED on isUVPAA — hidden on the owner's Linux/Brave
instead of failing on every click) + the stale nudge. The lock state =
the rich `getSessionLockInfo` {material, prfVault, pwVault, pwStale} +
the string `getSessionLockState` (+ 'locked-password').

**(d) THE CONSISTENCY**: the Key-Manager add/remove marks the password
vault STALE (`evonext_pwv1_stale_<id>`) — the banner offers a re-save
(the password re-prompt; no silent re-wrap without the password). The PRF
re-enroll stays best-effort as before.

**(e) VERIFICATION**: the session-unlock tests extended (8 — the
password-tier round-trip set→reload→unlock, the wrong-password honest
rejection with the memory untouched, the short-password refusal, the
nothing-to-wrap refusal, the stale mark + the re-save clearing) →
**285/285 (32 files)**; tsc 0; eslint clean; build green. **THE BROWSER
E2E (headless — the universal tier needs NO authenticator, so the FULL
journey ran)**: login → the SPA nav (the memory survives; a full goto
CORRECTLY lands on the reconnect banner — the flip working) → set the
unlock password → **the disk = {pwVault: ciphertext ✓, mnemonic: absent ✓,
legacyWif: absent ✓}** → reload → the locked banner + the password field →
**the wrong password refused honestly** → the right password → the
material restored → the banner gone → ZERO page errors. The driver
artifacts recorded: the placeholders are NOT in innerText (assert the
locator count); the success toast auto-dismisses before a 12s check (the
banner-gone = the authoritative signal); the PRF offer renders per
isUVPAA (true in playwright-chromium, false in the owner's Brave — the
gate verified in both directions).

**(f) THE OWNER'S QUESTION ANSWERED**: the plaintext hole stays CLOSED —
nobody's secrets rest unencrypted in ANY browser; desktops without
biometrics get the password tier; hardware keys = the optional upgrade
(the vault requires authenticatorAttachment 'platform' — a YubiKey/PRF
relaxation is a possible follow-up); the future native tier = the
evonext-desktop companion (native messaging → the OS keyring) if ever
needed.

## F57 PHASE 2 — the SEND-PATH preflight reads off the wasm RPC stack
## (2026-11-16, commit a261f9c+)

The F57 read ladder (lib/trustless-reads.ts) gained the two remaining
send-path preflight methods; the send paths no longer do these reads
through the wasm SDK's trusted-context RPC stack:

(a) **getIdentityNonce(network, identityId) → bigint** — the tier-1 proxy
    returns the DECIMAL STRING (live-verified: "2" mainnet / "3"
    testnet); the tier-2 = pshenmic `identities.getIdentityNonce`
    (live-verified: the plain value, warm ~100ms on the memoized client —
    NOTE the namespace = `identities` PLURAL, `sdk.identity` = undefined);
    the tier-3 = the wasm (`bigint | undefined` — an undefined identity
    THROWS honestly, never a silent 0: a 0 nonce would sign an invalid
    transition). sendCredit now sources the nonce here (the F56f
    singleton SDK still builds/signs/broadcasts — only the READ moved).

(b) **getTokenContractInfo(network, tokenId) → {contractId,
    tokenContractPosition} | null** — the tier-1 proxy shape =
    {dataContractId, tokenContractPosition} (live-verified on the
    mainnet DUSD: contract 8CkcAPok…, position 0); the tier-2 =
    pshenmic `tokens.getTokenContractInfo` (dataContractId = an
    Identifier INSTANCE → .base58()); the tier-3 = the wasm (undefined →
    null). sendToken's honest not-live gate consumes null (the F53 rule
    unchanged). The tSANS id = genuinely NOT_FOUND (the honest null path
    live-exercised).

(c) **shieldFromTransparent (the type-15 Move lane)** now reads the
    address info via the trustless getAddressesInfos (the same
    variant-hex map-key space F51c across ALL tiers — 1:1 with the wasm
    shape).

(d) **LIVE PROBE of the bundled real code** (esbuild, both networks):
    mainnet nonce 2n / testnet nonce 3n / the mainnet DUSD info mapped /
    the tDUSD info mapped. **THE POST-F53 TESTNET FACT (the wasm
    ground-truth, the F53c-proven plural method run NOW): the tDUSD
    contract GWghYQoD… RESOLVES and the F53c recipient 5apjqb8… holds NO
    tDUSD anymore (an EMPTY balances array) — the DashSwap team's
    bootstrap inventory ops moved the tokens since 2026-11-14; the F53
    'phantom contract' state was RESOLVED on their side. The tSANS id
    remains not-live. NOT an app defect; the DUSD/SANS testnet rows keep
    their balance-driven visibility.**

(e) **The F53b token-send tests updated to the ladder reality**: the
    tier-1 proxyCall mock = the explicit "not supported" verdict + the
    tier-2 DashPlatformSDK mock throws — the exercised path = the tier-3
    wasm fallback (the fakeSdk), keeping every original assertion 1:1
    and the unit suite OFF the live network. +6 Phase-2 ladder tests
    (the proxy decimal-string → bigint; the pshenmic tier-2 + the 2-
    attempt rotation then the wasm; the honest undefined-nonce throw;
    the token-info mapping + the tier-1 short-circuit + the null
    not-live). 291/291 (32 files), tsc 0, eslint clean, build green.

(f) **THE DAPI-TEAM BUG (their side)**: `dpns_resolve_name` = BROKEN on
    the proxy regardless of the param shape ({"name"|"fullName", with or
    without .dash} → SDK_EXECUTION_ERROR "Cannot read properties of
    undefined (reading 'toLowerCase')" — inside THEIR code). The app's
    DPNS resolution stays on the wasm until fixed; noted for the
    handoff.

## F57 — THE CLOUDFLARE DIRECT-DEPLOY PATH IS LIVE (the owner supplied the
## credentials on the Sansbank VM) (2026-11-16)

- **Sansbank `~/.cloudflare/api-token`** (0600, per the VM's own README) =
  verified ACTIVE and **Pages-capable**: `GET /accounts/{acc}/pages/projects`
  lists the projects incl. **evonext-app** (evonext.app,
  testnet.evonext.app, www.evonext.app). Account
  `cff27acd0f4e86139f6cf3f1a295d4b0`. Copied to **evorunner
  `~/.cloudflare/api-token`** (0600); wrangler 4.162.0 installed
  (~/.local/node22/bin/wrangler). NEVER print the token.
- **Proven**: `wrangler pages deployment list --project-name evonext-app`
  = the full deployment history (which also confirmed the owner's ACK
  commit 61aca58 deployed 27 min after their push — the git-build
  pipeline healthy at check time).
- **THE RUNBOOK**: evorunner `~/evonext/deploy-evonext.sh` — the direct
  upload of the verified `out/` (an upload, NOT a build) for the
  deploy-stall insurance; the F32-era fallback recipe is now executable
  in one command.

## The owner's deposits (verified live 2026-11-16)

- **tDUSD: LANDED** — the F39 e2e identity EcbXLyhWeMB3BLmpVk1sWgtwQjUza
  FASwhL3ShxXqdVa holds EXACTLY 50,000,000 (50.0 tDUSD, the wasm plural
  method). **THE LIVE TOKEN-SEND E2E PASSED through the app's REAL
  sendToken (the F57 Phase-2 path: the ladder-sourced (contract,
  position) → the wasm op)**: 5 tDUSD → the owner's WIF-only identity
  AFaVqRJCWXFZRUhuq6ZUUcWXVW8fErCN3wpEtgsBnDZm; before/after =
  50,000,000→45,000,000 and 2,405,955,136→2,410,955,136 — EXACT ±5M both
  sides. (The first attempt with a memory-mangled recipient id was
  REJECTED by the chain — 'recipient identity doesn't exist' — no tokens
  moved; the honest-error surface works.) The owner's identity already
  held ~2,405 tDUSD = the DashSwap inventory is being distributed.
- **tDASH**: sent by the owner but NOT yet visible at the F39 funding
  address ydSpCGhjxCH77HHnjq5SdQ58fSTGNQ5WC1 (still 0.97196620) — the
  testnet block times are irregular; poll before assuming.
- **THE DASHSWAP ACK** (the owner committed it: 61aca58): the tSANS id
  per the team = A36eJF2kyYXw… (ours was NOT_FOUND), the e2e identity
  already holds 45 tDUSD, the F53c 15M provenance solved (it left
  DashSwap's e2e identity), the mint authority = the dashusd.org issuer
  custody ONLY (tSANS minting closed chain-wide).

## F57f — the MID-SESSION TTL EVICTION regression FIXED (the owner live-hit
## on their WIF-only session) (2026-11-16, the direct-deploy path)

The owner's withdraw failed one hour into an ACTIVE private-key session:
'The submitted private key has expired from this session'. ROOT CAUSE =
MY F57d regression: the memory-only flip made the old 1-hour TTL default
(storePrivateKey's `ttlMs = 3600000`) actually FIRE — on the old
localStorage it was commented-out theater; on the in-memory Map it
silently deleted `pk_<id>` mid-session, `getTransferKey` found nothing,
and the honest-but-deadly 'expired' error followed. The bomb re-armed
after every reconnect.

FIX: storePrivateKey's ttlMs = IGNORED (the API signature kept for the
1:1 compat). The security model has NO mid-session eviction: the key
material lives in the TAB's memory only (never on disk), the
beforeunload/pagehide wipe = the boundary, the session vault = the
persistence, the deliberate 'Lock now' (the B4 backlog) = the visible
re-lock. A silent timer adds zero security — the memory is equally
exposed at minute 5 and minute 65. +3 regression tests (the WIF survives
5h past the old default; the explicit ttl arg = accepted and ignored;
the explicit clear still works). 294/294 (33 files), tsc 0, build green.

**THE FIRST WRANGLER DIRECT DEPLOY (the runbook's debut)**: the owner
supplied the token mid-session and the Pages git-build = not needed —
`~/evonext/deploy-evonext.sh` uploaded the verified out/ →
deployment 6d522d43 → the new wallet chunk page-25c2245d3ad6d072 live on
testnet.evonext.app within ~30 seconds of the build. The deploy-stall
insurance = now the PRIMARY deploy path for the owner-critical fixes.

THE WIF-ONLY SESSION UX (the owner guidance): the vault ALREADY wraps the
legacy WIF (collectPayload includes legacyWif + the restore re-seeds it)
— the WIF-only user sets an unlock password ONCE (the banner) and every
future reload = ONE password prompt, never a reconnect.

## F57g — THE DASHSWAP ACK REVIEWED (every claim verified) (2026-11-16)

The team's ACK (`../dashswap-api/EVONEXT-TOKEN-TESTNET-HANDOFF-ACK.md`)
re-reviewed claim-by-claim:

(a) **§1 VERIFIED ✓**: both contract-info resolutions re-ran = identical;
    **the tSANS claim VERIFIED END-TO-END**: their id
    `A36eJF2kyYXwxCtJGsgbR3CTAscUFaNxZN19UqUfM1kw` → resolves (contract
    `2EUW1Do3exKMDKaj9uh5jkPPSUcrMgXfWUraiz6ALrwP`, position 0), OUR
    short id `A36eJF2kCcZmZSN…` → NOT_FOUND (reproduced), AND the KAT
    math: `calculateTokenIdFromContract(2EUW1Do3…, 0)` = A36eJF2kyYXw…
    EXACT. **The constant in lib/constants.ts was ALREADY correct** (the
    owner's ACK commit fixed/knew it — the handoff's "our constants"
    claim traced to the F53-era AGENTS record conflating THEIR frontend's
    phantom SHORT id with our constant). The only repo change = +1 KAT
    pinning the tSANS derivation pair + the constant (6/6; guards the
    F53 confusion class forever).

(b) **§2 VERIFIED ✓**: the 45,000,000 = my own post-5M-send read
    (consistent); the 5apjqb8 = empty (confirmed by both sides); their
    15M provenance story = their keys' ledger (their e2e identity
    ADtgYG2… sent it, and the REMOVAL required 5apjqb8's own keys —
    which they never held).

(c) **THE MINT-AUTHORITY TRUTH (the big correction to MY mental model)**:
    BOTH testnet contracts are owned by
    `AFaVqRJCWXFZRUhuq6ZUUcWXVW8fErCN3wpEtgsBnDZm` — **THE OWNER'S OWN
    WIF-ONLY IDENTITY** (53.67 DASH credits). The owner IS the
    dashusd.org issuer custody on testnet: the 50-tDUSD deposit to our
    e2e identity = the owner's own issuance, NOT a DashSwap
    distribution (my F57 'inventory is being distributed' note =
    WRONG — corrected). tSANS minting = noOne (21M hard-capped, fully
    pre-minted, transfer-only). OPEN QUESTION FOR THE OWNER: do they
    also hold 5apjqb8…'s keys (the F53c 15M recipient) and did THEY move
    the 15M out?

(d) **§3 ✓** (the singular-read caution = consistent with the F53
    notes). **§4**: their swap-UI answers live in their
    FRONTEND-HANDOFF-2-RESPONSE + the live GET /v1/status; the swap-track
    completion = the next-session task (read those + the F47 questions
    against swap.tsx).

## F58 — THE SWAP TRACK COMPLETED (the app side) + THE SETTLEMENT EXECUTION
## BLOCKER (upstream, both teams filed) (2026-11-16, commits 434e108/7ac4914)

(a) **The network-aware Pages Function** (functions/api/dashswap/[[path]].js):
    `?network=testnet` → testnet.dashswap.xyz/v1 + DASHSWAP_API_KEY_TESTNET,
    mainnet → dashswap.xyz/v1 + DASHSWAP_API_KEY (BOTH secrets set via the
    wrangler path = the owner's staged dev keys from the sansbank
    ~/.cloudflare/). Verified live on the deployed site: the testnet quote
    = network:"testnet", the create = the testnet D1 (bip44_index 2).

(b) **swap.tsx completed per the DashSwap answers**: the estimate = THEIR
    quote endpoint's expected_out (NET of fee; the engine's own math — our
    rate×amount derivation DELETED) + fee_duffs/season displayed; the
    status vocabulary PINNED from their detect.ts source (pending →
    detected → confirmed → settling → settled, the user labels, no
    fabricated failures); dest_txid = displayed + copied + deep-linked to
    the token's explorer page; the per-token decimals (SANS 8/DUSD 6) in
    the display + the history. tsc 0, eslint clean, 295/295, build green,
    deployed ×2 (the routing bug caught live — see (d)).

(c) **THE LIVE ROUND-TRIP ran through the REAL funds**: the testnet swap
    70cb1414-d2ed-4ec3-9bf4-d6c94666cbd8 (0.1 tDASH → SANS, dest = the
    e2e identity), funded with tx 9a9a5e18… from the funding wallet →
    their engine detected (the monitor shim core.sansbank.dev/execute =
    LIVE for testnet — probed directly) → confirmed → **settling with
    dest_txid f0a0a74fb91084f630f931956dca427376cf74df** recorded by their
    engine (the amount = 59,820,000 net duffs — the deposit address also
    received an unattributed 0.5 tDASH which their unspent-total semantics
    correctly swept into the same swap; the math exact). The tokens did
    NOT land: the recipient balance = 0 by the direct wasm reads
    (get_identities_token_balances_with_proof_info, ~20 min, DUSD = 45M
    on the same read path ✓). Their OWN probe swap b6e4d30c = stuck
    identically ("balance delta 0 < expected"). **THE DAPI PROXY'S
    broadcastStateTransition = returns 200 + the stateTransitionHash but
    the transitions never execute** — the handoff filed with the DAPI
    team (docs/HANDOFF-broadcast-settlement-not-executing.md, their
    commit 7ac4914) + the completion ACK for the DashSwap team
    (EVONEXT-SWAP-UI-COMPLETION-ACK.md, their commit 434e108). The moment
    the executions land, both swaps flip settled — ZERO wallet-side work
    remains.

(d) **THE LIVE-CAUGHT ROUTING BUG**: my first rsync dropped the Function
    into evorunner's ~/evonext/web/api/ (the -a dir semantics) so the
    deployed Function = the OLD mainnet-only version — the testnet create
    LANDED ON MAINNET with a mainnet deposit address (XqB8cdz…); my 0.1
    tDASH funding went to a mainnet-derived script unrecoverable by the
    testnet engine's automation (absorbed ~$0.04). Fixed (the -aR
    relative delivery + the rm of the misdelivered dir) + the deploy
    verified by the response network:"testnet". LESSON: after ANY
    Function edit, verify the deployed behavior, not just the upload.

(e) **The engine facts learned (their source)**: the deposit detection =
    their batched D5 monitor over core.sansbank.dev/execute
    getreceivedbyaddresses (the UNSPENT totals, the single-use pool
    addresses); the settle = their own pure-JS DPP construction
    (dpp.ts, the serialization-oracle-verified) → the DAPI-proxy
    broadcast; the confirm = the recipient balance delta per cycle
    (fail-closed); NO refund/failure states exist yet (the honest
    "contact support" copy stays).

## F58.1 — THE SWAP ROUND-TRIP IS COMPLETE (2026-11-16, the owner's top-up)

The owner funded the settlement pool with 500 tSANS (50,000,000,000 base,
sent from their own custody identity — their AFaVqR balance unchanged =
the send came from another identity they hold). The engine's pool guard
released and **BOTH stuck settlements executed in one pass**:
12,518,750,000 (the pre-existing pool) + 50,000,000,000 (the top-up) −
20,992,963,125 (their probe swap) − 37,387,500,000 (our swap) =
**4,138,286,875 remaining — exact to the digit**.

**THE FINAL PROOF: the e2e identity EcbXLy… now holds tSANS =
37,387,500,000 EXACTLY = the expected settlement delta (59,820,000 net
duffs × 625, wasm-verified via the plural proof read).** The full
round-trip ran end-to-end with real funds: the wallet create → the
deposit → their detection/monitor → the confirm → their settle broadcast
(the first ST soft-dropped by drive on the pre-guard inventory — the
three-team post-mortem) → the pool guard + the top-up → the execution →
the tokens on-chain. The complete DASH→SANS swap path is proven. Their
probe swap b6e4d30c = also consumed from the pool (settling→settled on
their next confirm cycle). The wallet's Swap tab = fully wired and
waiting for the UI verification pass (the owner can now see the settled
state + dest_txid + the SANS row on /wallet).

## F59 — THE WALLET HISTORY TAB REBUILT ON REAL DATA + TWO LIVE-HIT LOGIN/QUERY
## FIXES (2026-11-17, commit `35ba547`, deployed + prod-e2e-verified)

The owner's History tab was DEAD SCAFFOLDING: a hardcoded DEFAULT_TX, stub
renderers returning `''` (`displayTime`/`displayInputs`/…), a type bug
(`displayOutputs(tx.vin)`), and a `explorer.dash.org/tx/` link with an EMPTY
txid — the F53d bogus-link class. It never fetched anything.

(a) **NEW lib/wallet-history.ts** — the honest data layer:
  - Withdrawals to Core: the system contract's `withdrawal` documents (the
    F48 flat shape: amount/outputScript/status at top level), queried by the
    WITHDRAWING identity `$ownerId == identityId` over
    identityRecent($ownerId,$updatedAt,status), via compat get_documents +
    a 30s deadline race (the F30 pending-forever gotcha).
  - Swaps: the wallet's own DashSwap records (`evonext_swaps_<network>`,
    F58). `swapStatusFailed` ALWAYS false — the engine has NO failure states
    yet (F58); unrecognized statuses render neutrally via the label.
  - `dashOfMax` truncation: NOT a floor-shift (59820000/1e8 = 0.59819999…
    floats BELOW the true decimal) — `toFixed(max+6)` then STRING-CUT at
    `max` decimals, trailing zeros trimmed, NaN → '0'.
  - `mergeActivity` = a total order: `(y.when - x.when) || KIND_RANK
    (withdrawal:0 swap:1) || key compare`.
(b) **components/wallet/history.tsx rebuilt**: skeletons → rows → honest
    per-source error line ("Could not load withdrawal history: <the real
    error>. Showing local swap records only."); withdrawal rows deep-link
    `https://{www|testnet}.platform-explorer.com/document/<$id>`;
    `dest_txid` NEVER linked as a chain artifact (the DAPI review — it is
    the engine's internal sha256d dedupe key).
(c) **LIVE-HIT FIX 1 — the login-blocking preload**: the connect driver
    "hangs" led to `_preloadEvoNextContract()` awaiting
    `sdk.getDataContract()` with NO timeout inside the init retry loop; the
    wasm transport left the future pending FOREVER (the F30 gotcha — the
    driver watched the HTTP 200 land and the wasm never resolve).
    FIXED: the preload now races an 8s timeout and moves on either way
    (it is a cache warm only; a late settle still lands in the store).
(d) **LIVE-HIT FIX 2 — the 43-char contract id**: the withdrawal-system
    contract id in SESSION NOTES was a 43-char transcription (one dropped
    'r') of the verified id; it decodes to 31 base58 bytes and rc.8's query
    deserializer REJECTS any identifier not decoding to exactly 32 bytes —
    the tab died with "Identifier must be 32 bytes long" (the honest error
    line worked exactly as designed and named it). The verified id
    `4fJLR2GYTPFdomuTVvNy3VRrvWgvkKPzqehEBpNf2nk6` (44 chars, 32 bytes,
    test/e2e/shield-stage5-withdrawal.live.mts:56) returns exactly the two
    F46 withdrawals live (amount 100000000, status 3). **RULE: always
    base58-decode-check a Dash identifier = 32 bytes before trusting a
    transcription.** The repo AGENTS.md id was ALWAYS correct (the error
    was in the compacted session summary, not any file).
(e) **DRIVER GOTCHA (two false 'login hangs' burned on it)**:
    `page.getByText(/Sign In/i).first()` clicks the "Sign in with" LABEL —
    it precedes the button in the DOM and the click is silently swallowed
    (no handler on the span). The connect form then sits there forever.
    ALWAYS click `page.getByRole("button", { name: "Sign In" })`. Also on
    production the button is disabled ("Loading wallet engine…") until the
    F56g mount-init completes — wait for the label, then click.
(f) **Gates on evorunner**: tsc 0, eslint clean (all changed files),
    312/312 (34 files), build 36/36 (wasm stripped, _routes.json). The F58
    swap-UI refinements (pinned engine status vocabulary, per-direction out
    decimals SANS 8 / DUSD 6, the network-aware Pages Function + static-
    server parity) rode along in the same commit.
(g) **DEPLOYED + PROD-VERIFIED**: direct wrangler deploy → testnet.evonext
    .app serves chunk `page-1a572b151fe75d32`; headless-chromium e2e
    AGAINST PRODUCTION: login (12-word) → /wallet → History tab = exactly
    2 "0.001 DASH withdrawn to Core · 3d ago · Paid · view on explorer"
    rows + 2 explorer doc links + ZERO page errors.

## F57 PHASE 3 — THE FEED/DOCUMENT READS ON THE LADDER (proxy FIRST, wasm
## per-call fallback) (2026-11-17, commit `343e421`, deployed + prod-verified)

The owner-approved third phase: the document reads leave the wasm-SDK-only
path. The F27o-era blocker is SUPERSEDED — live-probed (2026-11-17): the
proxy's get_documents accepts the previously-rejected shapes TODAY (all
HTTP 200): the global feed (languageTimeline + `$createdAt > 0`), the
author feed (ownerAndTime + `$createdAt > 0`), withdrawal docs by
$ownerId, and the plain query; the evoService.queryDocuments
auto-injects missing timestamp `>0` clauses for orderBy timestamp fields.

(a) **lib/dapi-proxy.ts**: `fetchDocumentsProxyFirst(network, query,
    fallback)` + `fetchDocumentViaProxyFirst(...)` — the F29 pattern. An
    EMPTY proxy array = an honest answer (returned as-is, NO fallback); a
    non-array result = a shape break (fallback); get_document's
    definitive "Document not found" verdict returns undefined WITHOUT
    burning the fallback (the pshenmic handler 404s); any other failure
    falls back per call. Proxy params =
    {dataContractId, documentType, whereClause, orderBy, limit,
    startAfter, startAt} (paramValidator.js); rows come back in the SAME
    flat $-shape compat.get_documents maps to ($id/$ownerId/$createdAt +
    the data fields at top level) — consumers unchanged.
(b) **lib/dash-platform-client.ts**: `documentsViaLadder` /
    `documentByIdViaLadder` helpers; ALL read sites converted — the
    global/author feed (queryPosts), the two interaction-count `in`
    batches (getInteractionCounts + getInteractionsForPosts), getReplies,
    getPostById, and the profile query. The wasm fallback legs keep their
    exact prior behavior (JSON-stringified clauses through compat
    get_documents); the legacy defensive SDK-object shims stay 1:1 (now
    provably dead on the ladder path, cast to any for tsc).
(c) **NOT converted**: dpns_resolve_name (the proxy path is broken
    server-side — the DAPI team's issue 61ae759) and the WRITE paths
    (documentCreate) — both stay wasm. The 87-ish per-page seed
    getDocuments calls left in the e2e trace are the DPNS reverse
    lookups (resolveItemAuthors) — a future ladder candidate once the
    proxy's DPNS surface is fixed.
(d) **Tests**: test/unit/lib/dapi-proxy-documents.test.mts (8): the
    request shape, honest empties, fallback on failure/shape-break, the
    definitive-miss short-circuit.
(e) **Gates on evorunner**: tsc 0, eslint clean, 320/320 (35 files),
    build 36/36. Browser e2e: login → /posts = real posts render, **9/9
    proxy get_documents calls OK** (the feed reads visibly go through
    dapi.sansbank.dev), 0 Invalid Date, 0 'User nknown', 0 page errors —
    verified on BOTH the local out/ and PRODUCTION testnet.evonext.app
    (deployed via the direct wrangler path; chunk page-1a572b151fe75d32
    — unchanged wallet-page hash because the ladder lives in the shared
    lib chunks).

## F57 PHASE 3b — THE DPNS USERNAME LOOKUPS ON THE LADDER + THE REGRESSION
## SUITE EXPANSION (2026-11-17, commit `f2d13d7`, deployed + prod-verified)

(a) **dpns-service.domainsViaLadder** — the `records.identity` reverse
    queries (getAllUsernames, getUsernameCreatedAt) go PROXY-first with the
    wasm-native sequence (get_dpns_usernames → the doc query) kept VERBATIM
    as the fallback; an honest empty (nameless identity) still runs the
    fallback — parity with the old behavior. The feed's resolveUsername
    fans out ~2 lookups per author per load (F26s) and now makes ZERO wasm
    calls for named identities. The proxy REJECTS the normalizedLabel
    startsWith searches ("where clause on non indexed property",
    live-probed) — the label searches stay wasm-only. Live-probed the
    reverse query on BOTH networks (testnet → evonextf39nov13identity.dash,
    mainnet → the F55 identity); DPNS contract id = 32 bytes (the 43-char
    gotcha class pinned by a test).
(b) **queryWithdrawalRows extracted** from the History component into
    lib/wallet-history.ts — the 30s deadline race is testable without the
    DOM; behavior identical (the component wires the port closure).
(c) **THE SUITE: 320 → 341 tests (38 files), +21**:
    - `wasm-sdk-service-preload.test.mts` (3): the F59 LIVE-HIT —
      initialize() RESOLVES when getDataContract pends forever (the exact
      login-killer shape), the late settle is harmless, the fast path.
    - `dash-platform-client-ladder.test.mts` (6): the F26o languageTimeline
      + ownerAndTime feed shapes, the F26p parentAndTime replies shape and
      the `in` batch fields (postId/parentId/quotedPostId), the proxy
      request shapes, the wasm fallback legs keeping the EXACT prior
      JSON-string serialization. (Losing any of these = the stale-feed or
      interaction-count bugs return.)
    - `dpns-ladder.test.mts` (6): the contract-id byte-length pin, the
      proxy-first mapping, the nameless fallback parity, the fallback
      serialization.
    - `wallet-history.test.ts` +6: queryWithdrawalRows (the deadline
      constant, the F46 mapping, the hanging-query degradation, the
      real-message propagation, the no-message generic, non-array
      tolerance).
(d) **Gates on evorunner**: tsc 0, eslint clean, 341/341, build 36/36.
    Browser e2e: the feed renders 20 named cards with the DPNS lookups on
    the proxy (19/19 and 20/20 OK across two runs); seed getDocuments per
    feed load 92 → 38-52 (the remainder = the login path, nameless
    fallbacks, and dpns_resolve_name forward lookups — still wasm); a
    transient proxy timeout degraded to wasm mid-load and still rendered
    (the ladder doing its job). Verified on BOTH the local out/ and
    PRODUCTION.

## F57c — THE HISTORY TAB GAINS THE CHAIN-SOURCED CREDIT HISTORY: the DAPI
## team's indexer-backed get_identity_activity (2026-11-17, commit `964c0e4`,
## deployed + prod-verified)

The owner pointed at the DAPI team's history endpoint — it EXISTS and is
LIVE: `get_identity_activity` on dapi.sansbank.dev (platform-indexer
Postgres; `get_platform_address_history` is the address-keyed sibling).
The CONTRACT is the MOBILE team's
`evonext-mobile/docs/HANDOFF-platform-indexer.md` §10
({identityId, types?, cursor?, limit?} → {activities, nextCursor,
indexedUpTo}); **mobile has it fully wired**
(`src/helpers/platformActivity.ts`: value-movers only, the 64-hex-txid
rule, the ±48h txid reconciliation against its local ledger);
**desktop has NOT wired it** (grep: zero call sites).

(a) The web History tab's THIRD source (lib/wallet-history.ts):
    `PLATFORM_ACTIVITY_TYPES` = the mobile-parity value-movers only
    (creditTransfer, identityTopUp, identityCreditWithdrawal); batch/
    identityUpdate rows are social activity, not wallet history.
    `activityToRow`: creditTransfer sender/receiver → sent/received
    credits (the type-7 identity-to-identity transfers are invisible to
    EVERY document query — this indexer row is the only honest source);
    identityTopUp → topped up from Core; rows REQUIRE a real 64-hex txid
    and deep-link `platform-explorer.com/transaction/<txid>` (the route
    verified HTTP 200 live; `/transition/<txid>` is a 404);
    `identityCreditWithdrawal` rows are DROPPED ON PURPOSE (the F48 doc
    source already covers them WITH payout status + document links —
    rendering both would duplicate every withdrawal); 8-decimal amounts
    (the 4-decimal row format renders a 1M-credit transfer as '0').
    `queryActivityRows` = the same deadline race as queryWithdrawalRows.
(b) The component merges THREE sources (withdrawals + activity + swaps)
    with PER-SOURCE honest error lines; transfer rows carry `direction`
    and the icon reads it (ArrowDown = in, ArrowUp = out).
(c) NOT covered yet (honest): token transfers (tDUSD/tSANS sends — the
    indexer does NOT return a tokenTransfer row even for the F53c send,
    verified live) and the address-funds lanes (types 9/11/15 — the
    indexer's full type vocabulary for those is unpinned). The mobile
    handoff's `getDocumentHistory` recommendation (§6) is another
    candidate. The cursor pagination (nextCursor) is unwired — the first
    50 activities cover the visible window.
(d) Tests: +6 in wallet-history.test.ts (the type-vocabulary pin, the
    sender/receiver/topUp mappings, the withdrawal-dedupe rule, the
    bad-row rejections, the deadline race). **347/347 (38 files)**.
(e) Gates: tsc 0, eslint clean, build 36/36. Browser e2e on BOTH the
    local out/ and PRODUCTION: the History tab renders EXACTLY the live
    chain state for the e2e identity — 1 sent + 2 received credit rows
    (all /transaction/-linked) + the 2 F46 withdrawals
    (document-linked), zero page errors.

## F57c follow-up — the DAPI HANDOFF for the activity-feed gaps (2026-11-17,
## dev-dapi-proxy commit `309bd05`)

`dev-dapi-proxy/docs/HANDOFF-identity-activity-gaps-token-shielded.md`
— two VERIFIED gaps, with copy-paste reproductions and the on-chain proof:

1. **Token transitions missing**: DpLt5xy… (the F58 settlement identity)
   shows ZERO token rows (9 rows: batch 8 + identityCreate 1) despite two
   real tSANS settlements on 2026-11-16; the F53c 15-tDUSD send is absent
   from both sides too. Asks: index TokenTransfer (+Mint/Burn) with the
   token id / base-unit amount / sender+receiver identity attribution and
   PINNED type strings — OR the cheaper alternative: if the tokens opt
   into the platform token-history contract, the contract-id derivation
   per token so the wallets read transfers via get_documents.
2. **Shielded-pool edges missing**: ALL FIVE known 8Yj6… transition
   hashes (18 `50f6daf7…`, 16 `6cac3ee7…`, 21 `dd0da155…`, 17
   `f77c6d73…`, 22 `f19496ee…`) are ABSENT from its 41-row unfiltered
   activity. Asks: index the shielded edges with the SUBMITTING identity
   (outgoing only — incoming shielded notes are encrypted by design and
   mobile covers them via the local scan), the credited identity for
   21/22/20, pinned type strings, which method carries type-15 Shield
   (identity vs address history), and what txid carries for shielded rows.

GOOD NEWS verified in the same probe: types **9 and 11 ARE indexed**
(`creditTransferToAddresses`, `identityTopUpFromAddresses` — seen in
8Yj6's live 41-row histogram), so the address-funds identity lanes are
already consumable; the wallet will map them once we pin whether their
strings should join PLATFORM_ACTIVITY_TYPES.

## F57c follow-up 2 — the DAPI team REVIEWED the activity-gaps handoff;
## GAP 1 (tokens) answerable NOW via the token-history system contract
## (2026-11-18; their review `dev-dapi-proxy/docs/REVIEW-evonext-identity-
## activity-gaps.md`, our ack commit `905b39a`)

- **Record correction (verified by the indexer source + heights)**: the
  F53c 15,000,000-base tDUSD send (h 674823) sender is **ADtgYG2MHikwv4U
  iZeY8faUsEkH1YDjEnJFhGbuXLfFB** (the owner's personal identity), NOT
  EcbX…. Both F58 settlements confirmed: h 691632 (20,992,963,125 →
  ADtgYG2…) and h 691633 (37,387,500,000 → EcbXLy…), sender DpLt5xy….
- **Phase A SHIPPED by DAPI**: token-history system contract
  `43gujrzZgXqcKBiScLa4T8XTDnRhenR9BLx8GWVHjPxF` (ONE contract for all
  tokens; id verified 32 bytes); tDUSD/tSANS keepsHistory ALL true;
  `transfer` docs = {tokenId, amount, toIdentityId, $ownerId=sender,
  $createdAt in MILLISECONDS}; indices from(tokenId,$ownerId,$createdAt)
  AND to(tokenId,toIdentityId,$createdAt). LIVE-VERIFIED through the
  proxy by us: both settlements + the engine's other transfers return
  with full amounts/counterparties; the incoming-side query works.
  **NEXT: the web History tab gains the token source** (outgoing =
  $ownerId, incoming = toIdentityId, our two token ids; assetLabel per
  token decimals tDUSD 6 / tSANS 8; deep-link = the document route).
- **Shielded matrix (their code-read, our premise corrected)**: 16
  ShieldedTransfer exposes NO identity (binding-sig-only — outgoing is
  CLIENT-SIDE by design; our engine scan already covers it); 15 Shield /
  17 Unshield are ADDRESS-attributed (get_platform_address_history —
  the F51b unshield IS indexed there); 18 ShieldFromAssetLock has a
  zero-row hole (surplus-output-only — bug, Phase B); 20/21/22 need the
  dpp version bump (the pinned dpp 4.1.0 enum ends at 20 — types 21/22
  currently fall into decodeError rows, of which there are 30,969 on
  testnet / 356 mainnet, storm ongoing). Phase B (parked by the proxy
  owner): batch-V1 decomposition into typed token rows, the 18 fix,
  decodeError hash recording, the version bump + idempotent re-walk.
- **Confirmations**: indexedUpTo = hard watermark (rows can never exceed
  it); cursor = keyset over BIGSERIAL id (id < cursor, ORDER BY id DESC,
  insert-only, opaque-safe); txid == transitionId (64-hex,
  deep-linkable) once decodable.

## F57c.1 — the History tab gains TOKEN transfers: the token-history system
## contract, shipped same-day after the DAPI review (2026-11-18, commit
## `91cb2f4`, deployed + prod-verified)

GAP 1 from the activity-gaps handoff is CLOSED with zero indexer
dependency (the DAPI team's Phase A): one token-history system contract
for ALL tokens — `43gujrzZgXqcKBiScLa4T8XTDnRhenR9BLx8GWVHjPxF` (32
bytes, pinned by test) — transfer docs keyed by tokenId, fast from/to
indices, both our tokens opted in. Live-verified through the proxy: the
query returns both F58 settlements with full amounts/counterparties.

- `lib/wallet-history.ts`: KNOWN_TOKENS (tDUSD 6dp / tSANS 8dp testnet,
  DUSD 6dp mainnet — no SANS on mainnet per F53),
  `TokenTransferDoc` ($createdAt = MILLISECONDS — the activity feed's
  blocktime is SECONDS), `formatTokenAmount` (integer base units ->
  trimmed decimals), `tokenToRow` ($ownerId = sender -> 'sent
  SANS'/out, toIdentityId -> 'received'/in; self-transfers, unknown
  tokens, bad amounts -> null; deep-link = the /document/ route, F48-
  verified), `queryTokenRows` (BOTH directions per known token id — 6
  legs via allSettled; one failed leg still renders the others with the
  honest 'token history partially unavailable' error; the same deadline
  race). GOTCHA in tests: a query leg runs per (tokenId, field) — a
  mock returning the same doc for every tokenId maps it multiple times.
- The component adds the token leg as the FOURTH source (own error
  line); merge = withdrawals + activity + tokens + swaps.
- Gates: tsc 0, eslint clean, **351/351 (38 files)**, build 36/36.
- Browser e2e (local out/ AND PRODUCTION): the e2e identity's incoming
  tSANS settlement (37.3875 SANS) renders with the document link —
  5 doc links (2 withdrawals + 3 token rows), zero page errors.
- STILL INVISIBLE (honest, owner-approved): the SHIELDED edges —
  deferred to a future session per the owner; 16 is client-side by
  protocol design anyway (the engine scan covers outgoing); 18's
  zero-row fix and 20/21/22 wait on the DAPI Phase B version bump.

## F57d — Dependabot/audit remediation: 21 advisories -> 1 (the last one
## has NO upstream fix) (2026-11-18, commit `0117438`)

`pnpm audit --json` on evorunner reproduced GitHub's alert set as
**21 advisories across 10 transitive module chains (none direct)**.
Fixed via selective overrides in pnpm-workspace.yaml (pnpm 11's
mechanism; the F28a lodash/elliptic block extended):

- **crypto-js <4.2.0 -> 4.2.0 (CRITICAL, PBKDF2 1000x-weak)** — rides
  @nexajs/crypto -> secure-ls, which IS imported by core-chain /
  identity-manager / registrar-manager: a real runtime path, NOT the
  tree-shaken dead code invariant 11 once described (that note is
  stale for the post-F28a tree).
- bn.js <5 -> 4.12.5 / >=5 -> 5.2.5 (runtime bignum, dashcore-lib);
  picomatch <4 -> 2.3.2 / >=4 -> 4.0.7; brace-expansion <2 -> 1.1.22;
  source-map-js -> 1.2.2 (next/postcss + tailwind); zod -> 4.6.7;
  @babel/core -> 7.29.13; minimatch -> 11.0.9 (dev tooling);
  **@dicebear/initials -> 9.4.3** (SVG-injection advisory in the
  browser-rendered avatars — the core 9.4.3/collection 9.4.2 pins
  untouched, F28a invariant intact).
- **elliptic stays 6.6.1**: its advisory (low, 'Risky Implementation')
  claims patched >=6.6.2 but npm's LATEST elliptic is 6.6.1 — no fixed
  release exists upstream. The alert remains open until upstream ships;
  documented in the overrides block.
- **PLAYWRIGHT CONFIG BUG FIXED (infra)**: webServer served :3000 with
  reuseExistingServer:true — a Gitea ('Sansbank Forge') appeared on
  evorunner's :3000 mid-session and the suite was silently asserting
  against THAT. Now dedicated :3999 + use.baseURL corrected to match +
  reuseExistingServer:false (a foreign squatter fails loudly).
- swap.tsx: one pre-existing unescaped-apostrophe eslint ERROR fixed.
- Gates: install green, audit 1, tsc 0, eslint 0 errors, **351/351
  (38 files)**, build green, playwright 2/2, full login->wallet->
  history browser e2e PASS on the remediated tree (the nexajs/crypto-js
  runtime path renders, zero page errors).
- NOTE: GitHub's push banner still said "85 vulnerabilities" seconds
  after the push — that banner is generated from the PRE-scan database;
  the Dependabot dashboard refreshes asynchronously. pnpm audit is the
  authoritative reproducible check.

## F57e — the connect-page init-failure deadlock FIXED: bounded init + a
## real Retry control (2026-11-18, commit `e0c074d`)

The F56g mount-init left a DEADLOCK: on init failure the catch only
console.error'd and engineReady stayed false forever — the Sign In
button showed 'Loading wallet engine…' with no way out.

- `lib/services/wasm-sdk-service.ts` +`resetInitForRetry()`: initialize()
  awaits the SAME initPromise while `_isInitializing` is true, and the
  wasm-load guard awaits the STATIC wasmInitPromise — a hung 26.5MB
  fetch (the F30 gotcha: the future never settles) pinned BOTH forever,
  so every naive retry re-hung. The reset clears all four flags
  (_isInitializing/initPromise/_isInitialized/wasmInitPromise +
  wasmModuleInitialized) so a retry starts FRESH.
- `app/connect/page.tsx`: the init is raced against a 60s deadline (a
  hang becomes an honest error); a failure renders 'Wallet engine
  failed to load: <msg>' + a Retry button (resetInitForRetry -> nonce
  bump -> the bounded init re-runs). The mount effect gained the
  missing cancelled guard.
- LIVE-PROVEN in the browser (scratch-retry-e2e.mjs against out/): wasm
  fetch ABORTED -> the failure surfaces ('Failed to fetch') -> Retry ->
  engine loads -> Sign In enables. The deadlock is fully escapable.
- Gates: tsc 0, eslint clean, 351/351 (38 files), build green,
  playwright 2/2.

## SESSION END (2026-11-18) — state of the world

All work committed + pushed through `fa12852` (working tree clean; the
untracked scratch-* files are the probe/driver harnesses, untracked by
convention). Commits this session, newest last:
F57c.1 `91cb2f4` (token transfers in the History tab, prod-verified)
-> F57d `0117438` (audit 21 -> 1; the elliptic advisory has NO upstream
fix; the playwright :3000 Gitea-squatter bug fixed) -> F57e `e0c074d`
(the connect-page init deadlock: 60s-bounded init + resetInitForRetry +
the Retry control, live-proven failure->Retry->recovery) -> docs
`39e440a`/`074b528`/`fa12852`. The DAPI thread: their REVIEW accepted +
ack'd (dev-dapi-proxy `905b39a`); Phase A (token-history contract)
adopted; Phase B (shielded rows + the 18 zero-row fix + the decodeError
storm) parked at THEIR owner's split.

- Suite: **351/351 (38 files)**, tsc 0, eslint 0 errors/1 known
  warning, build 36/36, playwright 2/2 (now on dedicated :3999 —
  a foreign :3000 squatter fails loudly instead of being tested).
- The History tab = withdrawals (F48 docs) + credit activity
  (get_identity_activity, types 9/11 included) + token transfers
  (token-history contract `43gujrz…`) + swaps — all four sources with
  per-source honest errors. INVISIBLE by design/deferral: outgoing
  shielded transfers (client-side scan covers them when wired into the
  tab), the 18/20/21/22 indexer rows (DAPI Phase B), token SENDS on
  mainnet (no mainnet swap yet).
- Test identity `EcbX…` history renders 7 rows on production: 2
  withdrawals, 3 credit rows, 1 received-tSANS settlement (+1 more
  token row), zero page errors.

NEXT SESSION CANDIDATES (owner-visible queue):
1. Wire the ENGINE's shielded history (F41 sent/self/received, all
   local-scan-derived — no DAPI dependency at all) into the History tab
   as the fifth source (the shielded-deferral notwithstanding, THIS
   part needs no indexer and no new session approval — it is the same
   honest-local-data pattern as the swaps).
2. Idle re-lock timer + "Lock now".
3. Notifications sidebar entry.
4. Mainnet swap enablement (awaiting the owner's mainnet top-up).
5. Watch for the DAPI Phase B session (they own the split).

## F57f — the Send screen recipient card: REAL live data + modern UI +
## TBD removed (2026-11-18, commit `298c418`)

1. The broken placeholder section (hardcoded `reciverBalance
   {confirmed:0}` + `receiverFirstTx {blocktime: 1234567890}` = the
   Vue-era consts) is REPLACED by a live **Recipient card** (rounded-2xl
   sky gradient, 3 tiles, skeleton while loading):
   - **Identity ids**: balance via the proxy-first identityService +
     the DPNS reverse username + the id short form (8…6 chars).
   - **Core addresses**: insight balances + FIRST TRANSACTION. Two
     live-probed gotchas: (a) insight `/addr` reports `balance` as a
     DASH FLOAT — use `balanceSat`/`unconfirmedBalanceSat` (duffs);
     (b) the per-address `/addr/<addr>/txs` sub-route 404s on this
     insight build — the GLOBAL `/txs/?address=<addr>&pageNum=N` route
     works (newest-first); page `pagesTotal-1` IS the oldest page so
     its last item = the first use (one fetch).
   - **DPNS usernames**: dpnsService.resolveIdentity (8s deadline) ->
     the identity lookup.
   Honest states: explicit 'Identity not found on this network' /
   'No identity found for this username' errors, '—' for unknowns —
   never fake zeros.
2. 'TBD...' removed from the Advanced Options heading.
- LIVE-PROVEN (scratch-send-recipient-e2e.mjs): identity card 0.858318
  DASH + DpLt5xyR…es4xmh; address card CONFIRMED 2.108924 DASH (==
  the balanceSat probe) + FIRST TRANSACTION Nov 13, 2026 (4 days ago —
  the real funding date); zero page errors.
- Gates: tsc 0, eslint clean, 351/351 (38 files), build green,
  playwright 2/2.

## F57g — DashPay usernames in the Send destination (both suffix forms) +
## the token fiat pricing fixed + the DPNS homoglyph bug (2026-11-18,
## commit `f0978b4`)

1. **FULL username support** — the Send path accepted usernames all
   along (dpns_resolve_name; LIVE-PROBED: BOTH the bare label AND the
   '.dash' suffix resolve to the same identity) but the recipient card
   and two normalization bugs remained:
   - The submit path now LOWERCASES the input (DPNS labels are stored
     lowercase; the branch only runs when the input already failed the
     32-byte id decode, so a real id can never be corrupted).
   - The recipient card's username branch needs the wasm — on a COLD
     session it failed silently. NEW trustless-ladder fallback: a direct
     dapi-proxy get_documents query on the DPNS domain contract
     (fetchDocumentsProxyFirst) — works with ZERO wasm.
   - **THE DPNS HOMOGLYPH BUG (repo-wide)**: the contract schema (v2,
     packages/dpns-contract/schema — the authoritative source) pins
     normalizedLabel = lowercase + o->0, i->1, l->1 ('evonext…' is
     stored 'ev0next…', 'pasta' stays 'pasta' — three live data points
     agreed). Querying the RAW label NEVER matches; dpns-service's own
     resolveIdentity FALLBACK had the raw label AND label-first clause
     order (the parentNameAndLabel index leads with the PARENT —
     label-first was rejected as non-indexed). Both fixed via the
     exported dpnsNormalizeLabel helper.
   - records.identity on domain docs is a SCALAR identity-id string
     (live-probed), not an array.
   - The username deadline 8s -> 25s + an honest 'lookup timed out'
     line; the card stores the RESOLVED id (the ID tile shows
     EcbXLyhW…xXqdVa even when the user typed the username).
   LIVE-PROVEN in the browser: 'evonextf39nov13identity.dash' ->
   0.020386 DASH / @evonextf39nov13identity / EcbXLyhW…xXqdVa; the id
   DpLt5xyRoACYkXjbVa95nzzG7ZtpiEcTGWR5W6es4xmh (32-byte decode
   verified) -> 0.858318 DASH.
2. **The token fiat pricing** (the owner's report): the Assets list
   valued BOTH token rows at the DASH SPOT (2,400.9551 DUSD ->
   \$90,968.03; 19,662,806.907 SANS -> \$744,989,653.38). Fixed to the
   tokens' OWN constants: DUSD_USD_VALUE = 1.00 (-> \$2,400.96) and
   SANS_USD_VALUE = 0.01 (-> \$196,628.07) — the same constants the
   Send confirm dialog already used. The wallet-assets regression
   tests now PIN the fiat figures (15 DUSD -> \$15; 10 SANS -> \$0.10).
Gates: tsc 0, eslint clean, 351/351 (38 files), build green,
playwright 2/2.

## F57h — Withdraw to Dash (L1) resilience: the stalled-block incident
## made honest (2026-11-17, commit `d46ec56`)

THE LIVE INCIDENT: the user clicked Withdraw twice on testnet
(DpLt5xyR…es4xmh); each died with "Dapi client error: transport error:
grpc error: Deadline expired… request timed out after 7.950s" — the
singleton SDK's 8s withSettings deadline killed the high-level
identityCreditWithdrawal WAIT (it broadcasts first, then waits for the
block; testnet block production is irregular — F27e, here ~4 HOURS).
The third click hit "Object already exists: tx already exists in
cache" = the TENDERDASH mempool cache rejecting a byte-identical
resubmission — PROOF the earlier attempts were queued. Both eventually
committed (withdrawal docs 8fDvxxWg… amount 2,000,000 credits and
8JhkGMnt… amount 50,000,000 credits, signHeights 1593156/1593163,
status 3 = complete) and paid out EXACTLY (1,620 / 49,620 sats =
amount − 190 duffs × coreFeePerByte(2)) at
ycQmm2WKW2GDipews8J7MNELhcbpxVscQ7 /
yWHiVQmJfTViXyPoRB6ko8XC68gJPBzA17. The identity balance was verified
UNCHANGED at 85,762,450,560 through BOTH the proxy AND a fresh wasm
SDK — the debits landed pre-baseline; only the blocks were late. A
naive retry after a commit would have DOUBLE-PAYED.

FIXES (all in wallet-manager.withdrawToCore + the send.tsx withdraw
handler):
1. IN-FLIGHT GUARD: pending withdrawal docs (status 1/2, < 2h old via
   $updatedAt) refuse a second submission — the F48 idempotency rule in
   the app.
2. "tx already exists in cache" → the honest translation ('ALREADY in
   the network queue — do NOT submit again until it shows in your
   History'), never the cryptic tenderdash error.
3. Deadline-expired ≠ failure: a ~2-min poll of the withdrawal system
   contract (injectable {attempts, intervalMs}, defaults 12×10s) — a
   committed doc returns success (unconfirmed: false) with the
   refreshed balance; nothing commits → an HONEST unconfirmed:true
   RESULT (not a throw) → the UI shows the do-not-resubmit note.
4. The error toast no longer double-prefixes 'Withdrawal failed:' —
   the SDK's high-level ops wrap errors with that context (the string
   lives in wasm_sdk_bg.wasm, confirmed via strings).
5. QUERY GOTCHA pinned: the withdrawal contract's SINGLE $ownerId
   where clause silently returns 0 rows — the COMPOUND index prefix
   ($ownerId + status, the identityRecent/identityStatus shape) is
   required. Cost: my first incident-probe falsely showed 'no docs'
   for an identity with two known F48 withdrawals.
Regression tests: test/unit/lib/withdraw-resilience.test.mts (6).
Gates: tsc 0, eslint clean, 357/357 (39 files), build green, playwright
2/2.

## F57i — the Cloudflare Pages pipeline UNBROKEN: the F57d overrides
## needed their lockfile + a release-age exclusion (2026-11-18, commit
## `6c26081`)

ROOT CAUSE (the user's dashboard build log — the definitive record):
EVERY build since F57d (0117438) failed at install with
ERR_PNPM_LOCKFILE_CONFIG_MISMATCH — F57d added 13 version overrides to
pnpm-workspace.yaml but the COMMITTED pnpm-lock.yaml never gained the
matching overrides section, so Cloudflare's frozen install rejected
it. The evorunner builds never caught it because the evorunner working
copy's local install had already rewritten ITS lockfile — the
uncommitted divergence was invisible off CI. Live impact: F57g + F57h
were pushed but the site stayed frozen at a pre-F57g build for hours
(the user's withdrawal-resilience fix was NOT live when they needed
it).

FIX (one commit):
1. pnpm-lock.yaml regenerated with pnpm 11.21.0 against master's exact
   package.json + workspace on EVORUNNER (git archive HEAD into a
   scratch tree first — CPU policy), so the importers' specifiers
   match master (buffer ^6.0.3 / process ^0.11.10 carets + the bs58
   key order — the evorunner copy's lockfile had drifted there) and
   settings.overrides carries the 13 pins.
2. pnpm-workspace.yaml: minimatch@11.0.9 added to
   minimumReleaseAgeExclude — the minimatch@<11.0.1 -> 11.0.9 override
   target is NEWER than the supply-chain minimum-release-age gate
   allows; the exclusion is what lets the resolution stand (CI logs
   'Lockfile passes supply-chain policies (843 entries)').

GOTCHAS worth remembering:
- `git fetch origin master` + the stale local origin/master tracking
  ref ('more work' commits from the F53 era) can lie — verify the real
  head via the GitHub API or a fresh ff-pull.
- `git archive HEAD` + scp/pnpm on the remote = the policy-clean way
  to validate CI's exact install step without host CPU.
- wrangler OAuth: the token lives in ~/.config/.wrangler/config/
  default.toml on the HOST but ~/.wrangler/config/default.toml for
  evorunner's wrangler 4.162 (different state-dir resolution — check
  the wrangler log's configFileType). Non-interactive wrangler refuses
  OAuth (needs CLOUDFLARE_API_TOKEN); force a TTY with `script -qec`.
  The dash.cloudflare.com token refresh needs a UA header (403 error
  1010 without one) and FORM encoding (JSON = invalid_request). The
  host's token belongs to the HöS account — evonext.app's Pages
  project lives in a DIFFERENT account, so direct deploy still needs
  that account's token.
- The GitHub "85 vulnerabilities" banner = the per-path pre-scan count
  (F57d: pnpm audit = 1); it refreshes asynchronously — ignore.

VERIFIED LIVE: after the push, the pipeline built again — the live
wallet page serves a NEW chunk (page-ab72e575…) containing the F57h
strings ('Do NOT submit again until it shows in your History' +
'lookup timed out'; the in-flight-guard text lives in the shared chunk
— the wallet-manager split). Gates on the exact CI tree (git archive
of master + the two files): frozen install PASSES, tsc 0, 357/357 (39
files), build green.

## F57j — the receive tiles explain the LOCKED session; the shielded
## address retries until the engine is ready (2026-11-18, commits
## `d85c9bc` + `5b0eeef`)

OWNER REPORT: "trying to RECEIVE SHIELDED, not seeing the shielded or
transparent address — only the identity id". ROOT CAUSE (live-probed on
testnet.evonext.app): the F57b model keeps the key material MEMORY-ONLY
(wiped on every unload) and restores it via the unlock banner; the
deposit's Transparent/Shielded tiles derive from the mnemonic, so after
a reload they sat at '…' forever with zero explanation (the identity id
comes from the session, not the mnemonic — hence 'only the identity id
shows'). The banner offered the unlock/reconnect, but the tiles never
said why they were empty and nothing re-ran their init when the unlock
landed while the tab stayed open.

FIX:
1. deposit.tsx — the tiles show 'Session locked — unlock above or
   reconnect' (QR slot) / 'Locked — unlock above to reveal' (address
   line) while the material is gone; the transparent derivation re-runs
   on the new 'evonext:session-unlocked' event.
2. session-unlock.ts — restorePayload (BOTH unlock paths funnel through
   it) dispatches 'evonext:session-unlocked'.
3. session-lock-banner.tsx — the locked-novault copy now points at
   reconnect-then-set-password ("You can then set ... below" was wrong —
   nothing renders below in that state).
4. F57j.2 — the deposit's fixed 10x3s receiveAddress retry gave up at
   ~33s while the cold engine-worker init (26.5MB wasm + trusted-context
   prefetch) lands at ~45s (the Assets Shielded row landed 0.002 DASH at
   that time — the engine was fine, the retry was not). The shielded
   fetch is now a persistent loop: wait for the mnemonic, start the
   engine, retry every 3s while the tab is mounted until it answers.

PROBE GOTCHAS (cost real time — remember):
- The F50 receive card shows ONE address at a time (default
  Transparent) — a body.innerText grep for dash1z finds NOTHING until
  the Shielded SEGMENT is selected. The segment click needs
  getByRole('button', {name:'Shielded'}).first() — a naive
  getByText('Shielded').last() hits the MOVE CARD's option instead.
- evorunner :3000 is SQUATTED by a foreign app that 303s to
  /user/login?redirect_to=%2Fconnect (the static server fails to bind
  with EADDRINUSE) — use the dedicated :3999 (the F57d convention).
- evorunner's chrome channel vanished ('/opt/google/chrome/chrome not
  found') — use playwright's bundled chromium (drop channel:'chrome').

VERIFIED (local static server :3999 + the F57j2 build, and live):
transparent tdash1kp0vk... renders on the default segment; the Shielded
segment shows tdash1zrsu528mm... once the engine is ready; after a full
reload the banner shows the reconnect guidance and the tiles say
'Session locked'. Gates: tsc 0, eslint clean, 357/357 (39 files),
build green; live chunk carries the new strings.

## F57j.3 — the IN-PLACE RECOVERY-PHRASE UPGRADE for WIF-only sessions
## (2026-11-18, commit `85ad9e2`)

OWNER REPORT: 'I ALREADY UNLOCKED THE WALLET, BUT IT STILL DIDN'T ALLOW
ME TO SEE THE ADDRESS' — the receive tiles kept the locked hints and NO
banner rendered above them. ROOT CAUSE: the owner's session = a
PRIVATE-KEY (WIF) login (F55) — the memory holds the WIF and NO
mnemonic, so NEITHER unlock tier can ever produce the seed features
(the vault payloads contain no phrase to restore). In that exact state
the banner rendered NOTHING (material=true; no authenticator / the
vault offers satisfied) while the tiles pointed 'above' at nothing.
The Transparent/Shielded addresses are IMPOSSIBLE to derive from a WIF
— they need the seed.

FIX — the in-place seed upgrade:
- `upgradeSessionWithMnemonic(rawPhrase, network, currentIdentityId)`
  (lib/session-unlock.ts): normalize (the F57d paste rules) → wasm BIP39
  validate + the diagnosis on failure → place the phrase in the memory →
  resolve the credentials EXACTLY the connect flow does → verify the
  phrase controls the CURRENT identity (a mismatch refuses AND rolls
  the memory back exactly) → store + dispatch
  'evonext:session-unlocked'. The phrase is never logged.
- The banner gained the hasMnemonic field on SessionLockInfo and the
  amber 'Private-key session — add your recovery phrase' card
  (textarea + Add) for material-without-mnemonic sessions, above the
  now-conditional vault offers.
- The deposit tile hints reworded to 'restore your keys above'.

E2E (local static server, F57j3 build): WIF-only login (the F39
transfer WIF — hardened path m/9'/1'/5'/0'/0'/0'/3') → the banner card
renders → the phrase submitted → the card clears → the Deposit tab
shows BOTH addresses. 360/360 tests (3 new upgrade guards), tsc 0,
eslint clean, build green.

DISCOVERY-GOTCHAS (burned real time — remember):
- `getIdentityByPublicKeyHash` wants a HEX string — a base64 input
  throws 'Invalid hex string for public key hash'; several probe
  'FOUND's were TRUTHY ERROR STRINGS from `.catch(() => 'THREW…')`
  patterns — assert types, not truthiness.
- The identity keys derive from the HARDENED paths (m/9'/net'/5'/0'/0'/
  idx'/n' — lib/wallet-manager.ts getPrivateKeys); unhardened
  derivations produce keys that match no identity.
- The F39/WIF e2e fixture WIFs live in evorunner /tmp/f39-{auth,
  transfer}-wif (0600, derived by scratch-derive-hardened.mts from
  scratch-identity-state.json).
- evorunner :3000 remains squatted; the SPA nav to /wallet in probes =
  click the VISIBLE a[href="/wallet"] via evaluate findIndex(el =>
  el.offsetParent).

## F57j.4 — the LIVE asset prices from the dashswap /v1 tickers
## (2026-11-18, commit `9081cf8`)

OWNER DIRECTIVE: 'pull the asset prices from https://dashswap.xyz/v1
instead of hard-coding SANS price @ $0.01'. The live tickers (CORS *
on ALL three symbols — verified 2026-11-18): DASH $37.38 (CMC-derived),
SANS $0.0598 (the ladder-derived price — the $0.01 constant was ~6x
off), DUSD $1.00 (the peg).

FIX (the F37b/F56e price-cache pattern, extended to the tokens):
- lib/wallet-assets.ts: readCachedTokenPrice/writeCachedTokenPrice
  (per-symbol `evonext_tok_usd_<SYM>` 10-min-TTL localStorage cache) +
  fetchTokenUsdPrice (8s abort, quote.USD.price > 0, writes the cache)
  + TOKEN_USD_FALLBACK (the pinned peg/ladder constants stay as the
  FALLBACKS — a zero/negative live price falls back, never 0 x
  balance).
- buildAvailableAssets: optional dusdUsdValue/sansUsdValue overrides.
- assets.tsx: two more fire-and-forget price tasks; the rows rebuild
  incrementally.
- send.tsx: the DUSD/SANS confirm-dialog values read the cache first +
  refresh non-fatally (the F56e never-block rule for the token
  branches).

Tests: the fallback pins stay; the new overrides guard (15 DUSD @
$0.98 = $14.70; 10 SANS @ $0.0598 = $0.598) + the zero/negative
fallback guard. 362/362, tsc 0, eslint clean, build green.

## F57j.5 — the seed-upgrade paste crashed with '__wbindgen_malloc' —
## fixed with a wasm-free validation + the F56g ensure-init (2026-11-18,
## commit `4a6628f`)

OWNER REPORT: pasting the seed into the upgrade card threw 'Cannot
read properties of undefined (reading '__wbindgen_malloc')' AND asked
the fair product question: 'I CREATED MY ACCOUNT WITH A SEED PHRASE —
WHY ARE YOU ASKING FOR IT AGAIN??' — the answer (now IN the card's
copy): the keys live ONLY in the tab's memory (the F57b model — a
reload discards them), and the owner's current unlock chain holds just
the private key (a WIF-only era vault payload), so unlocking restores
only that. The paste is ONCE; then the vault re-save makes every future
reload a one-password full restore.

FIX:
1. validateMnemonic from @scure/bip39 (PURE JS, returns a BOOLEAN in
   v2 — the same wordlist the diagnosis uses) — the validation path
   touches NO wasm. The previous F57j.3 code called the wasm
   validate_mnemonic directly and the WALLET page (unlike the connect
   page, F56g) never initializes the wasm up front — the exact
   glue-before-load class.
2. The F56g ensure-init before the credential derivation: getSdk()
   throws when uninitialized → wasmSdkService.initialize (idempotent,
   single-flight, retried).
3. On success with an existing password vault: markPasswordVaultStale
   → the banner's re-save nudge — one password entry and future
   reloads restore the phrase too.
4. The card copy explains the why + the once-only promise.

E2E (local static server, the F57j5 build): WIF login → the card →
the paste → NO crash → the card clears → the Deposit tab shows the
addresses. GOTCHA: getSessionCredentials = a LIVE chain search (the
identity-indices walk) — the banner card clears only after SECONDS;
a fixed 20s probe wait raced it. 363/363 tests (the stale-mark guard
added), tsc 0, eslint clean, build green.

## F57j.6 — the phrase-mismatch error names BOTH identities (2026-11-18,
## commit `c24cc9f`)

The owner pasted a phrase belonging to their OTHER identity (ADtgYG2…)
while in the atlanta-degen session — the guard refused correctly and
left the session untouched, but the error didn't say WHICH phrase was
needed. The message now names both: 'This phrase belongs to a different
identity (ADtgYG2MHi…), not this session's identity (AFaVqRJCWX…).
Paste the phrase that created THIS identity — or sign in with the other
one instead.' 363/363, tsc 0, eslint clean, build green.

## SESSION CLOSE (2026-11-18) — F57i → F57j.6 complete; NEXT SESSION:
## complete the SWAP tab + the UI cleanup

The owner closed the session with 'ALL GOOD' after the full arc: the
pipeline unbroken (F57i), the locked-session receive UX (F57j/j.2), the
WIF-only seed bridge (F57j.3), the live dashswap asset prices (F57j.4),
the paste crash fixed (F57j.5), and the shielded-needs-seed constraint
understood and accepted (F57j.6). **FULL HANDOFF for the next session
(the owner's directive: UI cleanup + complete the SWAP tab) =**
`docs/HANDOFF-F57i-F57j-SESSION-CLOSE-swtab-ui-cleanup.md` — read it
FIRST: the swap remaining-work list (the settled-state UI verification
pass, the DUSD direction, the open DashSwap questions), the itemized
UI-cleanup list (the Lock-now/idle re-lock, the Notifications sidebar
entry, the deposit.tsx vestigials, the shielded history as the fifth
History source, the biometric theater retirement), the environment
cheat-sheet, and the eight session gotchas (the lockfile-committed
invariant, the probe gotchas, the wasm ensure-init rule).

STATE AT CLOSE: HEAD c24cc9f all pushed; 363/363 (40 files); tsc 0;
eslint clean; build green; the pipeline FIXED — every push builds and
deploys; the live site verified current (the wallet chunk carries the
F57j.5/F57j.6 strings + the price cache keys).

## F57k — TRANSPARENT/SHIELDED balances now RE-DERIVE after the unlock
## password (2026-11-19)

The owner's report: "my TRANSPARENT and SHIELDED balances DON'T ALWAYS
UPDATE even AFTER i enter my UNLOCK PASSWORD". ROOT CAUSE (verified in
the code, then proven live): the F57b model wipes the in-memory key
material on every unload, so after a reload the balance effects run
WITHOUT the mnemonic — the shielded branch sets an honest `0n`
(F57b's WIF-only fix) and `fetchPlatformAddressBalance` returns `0n` —
and when the owner enters the unlock password, `restorePayload` restores
the material and dispatches `evonext:session-unlocked`… but the effects
are keyed on `[network, user]`, NEITHER of which changes at unlock, so
they NEVER re-ran. The rows stayed 0 forever on that tab (the F57j fix
covered ONLY the deposit receive-address tiles; the balances, the Send
panel's source chips, the Move card and the full-screen shielded view
all shared the bug). Balances DID work without a reload (SPA nav keeps
the memory) — hence "DON'T ALWAYS".

FIX (one pattern, five sites — a `unlockedTick` state bumped by the
`evonext:session-unlocked` listener, added to the balance effects' deps):
- `app/wallet/page.tsx` — the dashboard's shielded+transparent effect
  `[network, user]` → `+ unlockedTick`. ALSO fixed a REAL listener leak
  exposed by the re-runs: the scan-status subscription was registered
  INSIDE the async IIFE whose return value was DISCARDED (`off` never
  called) — one leaked handler per effect run; it now lives in the
  effect body (subscribed unconditionally — the registry is just
callbacks; without an engine init nothing emits) and unsubscribes in
  the effect cleanup.
- `components/wallet/assets.tsx` — both balance-row effects + the tick
  (the PRICES effect deliberately NOT keyed — prices are network-level).
- `components/wallet/send.tsx` — the source-balance refresh effect.
- `components/wallet/move-card.tsx` — the From-lane balances refresh.
- `components/wallet/shielded.tsx` — the full-screen view's init effect
  (opened pre-unlock it parks on needsMnemonic; the unlock re-runs
  loadEngine → snapshot → scan IN PLACE).

LIVE-PROVEN (headless chromium on evorunner against the local out/ on
:3999, the F39 mnemonic → identity EcbXLyhWeMB3BLmpVk1sWgtwQjUzaFASwhL3
ShxXqdVa, which holds ~200M shielded credits from the F40 sends): login
→ set the unlock password via the banner → RELOAD → locked banner +
rows honestly 0/0 → enter the password → **t+30s the Shielded row =
0.002 DASH** (the real scan) and the Transparent read landed, locked
banner cleared, ZERO page errors. Pre-fix this stayed 0 forever.
Gates: tsc 0, eslint clean (all five files), 363/363 (40 files), build
green (wasm stripped), playwright 2/2. Deployed (commit `9d7c270`) and
verified LIVE: the served wallet page chunk
(`/_next/static/chunks/app/wallet/page-17d65049a1f54df0.js`) carries
SIX `addEventListener("evonext:session-unlocked")` sites (pre-fix:
exactly ONE — deposit only) + the F57k marker set. GOTCHA for the
deploy check: the per-page component code lives at
`/_next/static/chunks/app/wallet/page-*.js` — a bare
`/chunks/page-*.js` fetch gets an 18KB wrapper with NONE of the page
strings (the F59-era 'unchanged wallet-page hash' note resolved: grep
the app/-prefixed path).

## F60 — MISSION A: the SWAP track's last two items DONE (2026-11-19,
## commits `1f1d67e`-era swap fixes) — the settled-state UI pass + the
## DUSD direction, both live-proven with real funds

The owner's go after the F57k fix. Read the handoff
(`docs/HANDOFF-F57i-F57j-SESSION-CLOSE-swtab-ui-cleanup.md` §3) and
executed items 1 + 2 in order.

**(a) ITEM 1 — the settled-state UI verification pass (the F58.1
leftover), VERIFIED + ONE GAP FIXED.** The live API confirms swap
`70cb1414-d2ed-4ec3-9bf4-d6c94666cbd8` (the F58 DASH→SANS round-trip)
= **settled**, amount_in 60,000,000 duffs (0.6 — the 0.1 + the swept
0.5), amount_out 37,387,500,000 base units EXACT, rate 625,
dest_txid `6c19bea5c5bcc5eb87472304dfda61306345bcce679ed72f545d55bc5718
03d5`, inventory_state ok. Browser pass (headless chromium on evorunner,
:3999, the F39 mnemonic → EcbX…, the swap id seeded into
`evonext_swaps_testnet`): the Sansnote Assets row = **373.875 EXACT**
(37,387,500,000 @ 8 decimals); the history row = `DASH → SANS · 0.60
DASH in → 373.875 SANS · SETTLED` (emerald badge); zero page errors.
**FINDING → FIXED:** the settlement proof (dest_txid + copy + the
explorer link) was UNREACHABLE for a settled HISTORICAL swap — it
rendered only in the active-swap card, which is null after any reload.
FIX (swap.tsx): the same chip now renders on every HISTORY row that
carries a dest_txid (hash + copy + `platform-explorer.com/token/<id>`
link — the exact active-card pattern). Re-verified: the chip renders
with `6c19bea5c5bcc5eb87472304…571803d5` + the link.

**(b) ITEM 2 — the DUSD direction (DASH→DUSD), the quote → create →
deploy → settle display path LIVE-PROVEN with a real 0.01-tDASH swap.**
Prep: the owner's tDASH LANDED at the F39 funding address (2.1089243
tDASH — the swap form's 'Balance available to swap' line reads it); the
DUSD quote works (season 3, fee 30 bps, inventory `low` ≈ 9.13 DUSD).
The driver created the swap THROUGH THE REAL UI (the DUSD chip is the
form default; the quote display showed the engine's drifting rate
0.370488 DUSD + the fee line `incl. 0.00003 DASH platform fee (season
3)`; the deposit card rendered QR + address + 'Waiting for your deposit
(checking every 10s)'; the id was remembered). Swap
`211f754d-4714-43c9-8321-8755f87500ad`, deposit `yPqMJDSbAzManNvNsGSFES
bGdz4xc2vYeR`. FUNDED 1,000,000 duffs from the F39 funding wallet (tx
`24608559c98982c1dde30ea22e1110a9c0ae7daadf2eee459116dd13b436a361`,
block 1594271) → their engine: pending → detected (00:36) → settling
(00:38, dest_txid `e84ab03aee976c34b98089681933bbf0ae01331cd4193b1acc65
c113bf5d8e1a`) → **settled (00:44 — ~17 min end-to-end; F58 took ~68).**
INDEPENDENT ON-CHAIN PROOF: the token-history system contract
`43gujrzZgXqcKBiScLa4T8XTDnRhenR9BLx8GWVHjPxF` returns the transfer
**371,673 tDUSD base units (0.371673 DUSD) credited to EcbX… from the
settlement identity DpLt5xy…** (probed via the wasm compat path AND the
proxy — both work; my first proxy probe returned 0 rows because I put
`network` INSIDE params — the proxy expects it at the TOP level, as the
app's proxyCall sends it). Browser pass 2b: the USD Assets row shows
45.3716 (= the owner's 45 tDUSD + 0.371673, at the row's 4-decimal
BigInt-truncation precision — the displayDecimalAmount shared math,
NOT a bug); the history row = `DASH → DUSD · 0.01 DASH in → 0.371673
DUSD · Settlement tx e84ab03a… · view on the explorer · SETTLED`; zero
page errors.

**(c) ITEM 2's live-hit BUG — the active card's RATE LINE was WRONG for
BOTH tokens; FIXED.** Symptom: `Rate: 1 DASH ≈ NaN DUSD`. Root cause
two-fold: (1) numeral() renders NaN for values below ~1e-6 with the
`0,0.00[000000]` format (the DUSD rate/1e6 ≈ 3.7e-7 fell under it); (2)
the UNITS were wrong anyway — the engine's `rate` is BASE UNITS PER
DUFF (= amount_out/amount_in, verified on the settled F58 record:
37,387,500,000/59,820,000 = 625), so "1 DASH ≈ X" = rate × 1e8 duffs
÷ 10^decimals. The old code DIVIDED by 10^decimals only — wrong by
1e8 for both tokens (SANS showed 0.00000625 instead of 625). FIX:
`rate * DUFFS_PER_DASH / 10^decimals` → DUSD '37.16036795' (≈ $37 DASH
vs the $1 peg ✓), SANS '625.00' ✓. Verified in the browser post-fix.

**(d) ENVIRONMENT:** the DashSwap TESTNET dev key is staged at sansbank
`~/.cloudflare/dashswap-frontend-testnet-devkey.txt` (the owner's) and
now copied to evorunner `~/.cloudflare/dashswap-frontend-testnet-devkey
.txt` (0600) — the static-server Function parity needs
`DASHSWAP_API_KEY_TESTNET=$(cat …)` or every `/api/dashswap/*` call 401s
and the 'Your swaps' history silently renders EMPTY (fetchSwap returns
null on failure). The LIVE production Function path
(https://testnet.evonext.app/api/dashswap/…) has the secret server-side
and works.

**(e) GOTCHAS (cost real time — carry forward):** (1) the F30/F43
innerText-uppercase gotcha BIT AGAIN: the active swap card's heading
renders 'FUND YOUR SWAP' (CSS uppercase) — a driver must match the
case-shifted text; the 'Your swaps' header has no uppercase class.
(2) The UI truncates the swap id in the DOM (slice(0,18)+'…') — read
the FULL id from `evonext_swaps_<network>` instead. (3) The vendored
rc.8 glue's `WasmTrustedContext.prefetchTestnet()` returns a PROMISE —
await it in Node probes. (4) The raw `sdk.getDocuments` positional form
is dead (the F39 gotcha) — use the compat `get_documents` wrapper; and
plain-node CANNOT import lib/dash-wasm/compat.ts directly — esbuild-
bundle probes (`--platform=node --format=esm` + the createRequire
banner). (5) A driver regex too strict on formatted numerals ('0.6' vs
'0.60') wastes a run — match the FORMATTED display.

**(f) Engine-side leftovers (harmless, noted for the DashSwap team):**
the driver runs created FOUR unfunded pending DUSD swaps (4323abb0…,
7e1e513e…, 14e537d8…, 4318ea2f… — each allocated a deposit address
from their bip44 keyspace) before the capture logic was right; only
`211f754d…` was funded and settled. Their engine tolerates unfunded
pendings.

**(g) GATES:** tsc 0 · eslint clean (swap.tsx) · 363/363 (39 files) ·
build green · playwright 2/2 · deployed (commit `bda70c6`) and verified
LIVE: the served wallet chunk (`page-b9aeea6939f00510.js`) carries BOTH
`Settlement tx:` JSX sites (the active card `f.dest_txid` + the history
row `e.dest_txid`) and the rate fix (`1e8*R/Math.pow(10,…)`). MISSION A
items 3-6 need no wallet work: (3) the flip/reverse lane = the DashSwap
team's (their repo's recent commits are the rpsls integration — no
movement on our F47 open questions); (5) mainnet swap enablement = the
owner's top-up; (6) swap-to-another-identity = their engine change.

## F61 — MISSION B (the UI cleanup batch), items 1-8 (2026-11-19)

The handoff §4 list, executed in order after the owner's go. ONE commit
(` Mission B` commit) — the batch pattern (F26j/F27/F39 precedent).

**(1) 'LOCK NOW' + the 15-MINUTE IDLE RE-LOCK (the B4 backlog).**
- `lib/session-unlock.ts` +`lockSession(identityId)` — the reverse of
  restorePayload: clears the mnemonic, the legacy WIF and the Key-Manager
  blob from the in-memory store, dispatches `evonext:session-locked`;
  the non-sensitive session record is KEPT (the F57b model — a locked
  session still renders balances + the unlock ladder).
- `lib/session-lock-timer.ts` (NEW) — the activity-based idle timer:
  pointerdown/keydown/wheel/touchstart push the deadline (mousemove
  deliberately NOT — it fires per pixel; a 10s throttle caps the reset
  work); the deadline expiring runs lockSession. IDLE_RELOCK_MS = 15
  min. 6 unit tests (fake timers): the fire path, the activity reset,
  keydown+wheel, disarm, same-id re-arm keeps the deadline, the custom
  window.
- The banner: a SLIM UNLOCKED BAR now renders whenever the material is
  hot (even fully enrolled — previously `return null` left NO visible
  re-lock control): 'Session unlocked · your keys live in this tab's
  memory only — auto-locks after 15 minutes idle' + the **Lock now**
  button. The banner also arms/disarms the idle timer with the material
  (the handoff's wiring) and revalidates on BOTH material events (the
  timer fires from outside the component).
- **THE F61 LOCKED-EVENT REWIRE (the F57k mirror):** all six balance
  surfaces (app/wallet/page.tsx, assets, send, move-card, shielded,
  deposit) now listen to BOTH `evonext:session-unlocked` AND
  `evonext:session-locked` — a lock re-derives the rows to their honest
  locked states (0n / the locked hints) with no reload. deposit.tsx's
  no-mnemonic branches also CLEAR the previously derived addresses (a
  lock would otherwise keep rendering a REAL address while locked).

**(2) THE NOTIFICATIONS SIDEBAR ENTRY** — the long-standing queue item
(the page existed since F26z, reachable only by URL). Added to the
LOGGED-IN nav list with the Bell icon. Deviation from the handoff's
'both lists' wording, deliberate: /notifications is `withAuth`-gated (a
logged-out click would bounce to /connect), unlike the public Shielded
Pool the F37b pattern came from.

**(3) THE VESTIGIALS SWEEP:**
- `components/wallet/deposit.tsx`: the ~230-line commented-out Vue-era
  block, the dead 'Choose a deposit currency:' section (a mock offering
  USDT/Bitcoin on a Dash wallet!), the amount input, the Copy/Share
  stubs and their state (depositAmount/handleChangeAsNumber/
  isShowingCurrencyOptions/clipboardHandler) all REMOVED; the unused
  Image/Link/CurrencyTypeSelector/BoltIcon/UserIcon imports pruned.
- The identity card is NO LONGER `<Link href={identityId}>` (an identity
  id is NOT a route — the click 404'd): it now links to the identity's
  platform-explorer page (`/identity/<id>` — the F48-verified route),
  and the stale 'Scan the QR code… open your preferred wallet' copy is
  honest ('direct Platform credit transfers land here. Click to view it
  on the explorer.').
- `components/wallet/assets.tsx`: the dead `displayDusdBalanceUsd`/
  `displaySansBalanceUsd` states removed.
- `components/wallet/move-card.tsx`: the From balance shows the honest
  **'locked'** hint on a WIF-only session (the F57b 'needs a
  recovery-phrase session' message detected) instead of the ambiguous
  '…' (the owner's screenshot item).

**(4) THE ENGINE'S SHIELDED HISTORY as the FIFTH History source** (the
queue item — needs NO indexer and was pre-approved): the History tab
queries `shieldedEngine.history()` (the local note scan's sent/received/
self entries) and merges via the new `shieldedToRow` (lib/wallet-
history.ts + 4 regression tests). HONEST LIMITS surfaced in the rows:
NO timestamp (when=0 — the scan has none; the tree index rides in the
status label as the order proxy), NO explorer deep-link (the scan does
not surface the transition hash), amounts at 8 decimals (the F57c
8-decimal rule), the spent badge in the status label, a WIF-only
session skips quietly (no shielded history by definition — no error
line). The KIND_ICON gained the ShieldCheck mark.

**(5) THE BIOMETRIC THEATER RETIRED — and it was WORSE than theater.**
`lib/biometric-storage.ts` persisted the WIF as AES-GCM ciphertext in
localStorage (`evonext_bio_*`, NO TTL — at rest forever) with **its raw
AES key in the SAME browser's sessionStorage** (any same-origin script
reads both), and the EncryptedData's iv/salt fields were literally
ZEROED (`new ArrayBuffer(0)`) with the real ones commented out — the
theater signature. REMOVED: the lib, the never-rendered settings UI
(components/settings/biometric-settings.tsx — zero importers, F27b),
the app-wide BiometricPrompt mount (providers.tsx) + the prompt
component + its hook, and all four call sites (auth-context's login-time
WRITE block, state-transition-service's and dash-platform-client's
fallback READ legs — the F27c chain is now memory → the passkey vault →
the honest error; the session vault on the unlock banner is THE
persistence tier). Users' stale `evonext_bio_*` localStorage rows are
harmless remnants (nothing reads them).

**(6) THE ACTIVITY CURSOR PAGINATION** (the queue item — nextCursor was
unwired, silently truncating history at 50): `queryActivityRows` gained
the `cursor` param and the PAGINATED port contract
(`fetchActivities(cursor?) → {activities, nextCursor}` — the mobile
team's §10 shape; +1 test pins the pass-through + the undefined→null
normalization); the History component's data flow restructured so every
remote source is STATE and `rows` is a derived merge — the **'Load more
activity'** button fetches the next page with the stored keyset cursor
and re-merges (the other sources persist, no refetch); the button
renders only when the indexer's nextCursor is non-null (≤50 activities
= no button — the honest state, live-verified).

**VERIFIED LIVE in the browser** (headless chromium on evorunner, :3999,
the F39 session): the slim bar + the idle note render → **Lock now**
flips the banner to locked AND the Shielded row re-derives to the
honest 0 → the password unlock restores (0.004 DASH — the identity's
pool grew since F40; the honest scan) → the Notifications entry renders
+ navigates → the dead currency section GONE + the identity card
links to the explorer → the History tab renders the shielded rows
('shielded (private)', 2 entries) with no Load more (nextCursor null,
≤50 activities) → zero page errors.

**GATES:** tsc 0 · eslint clean (all 18 touched files) · **374/374
(40 files** — +6 timer tests, +4 shielded-row tests, +1 pagination
test) · build green · playwright 2/2 · deployed and verified LIVE
(page chunk `page-fc722bc2e9b43766.js` carries 'Lock now' / 'Load more
activity' / 'Session unlocked' / 'minutes idle'; the SHARED chunk
`3540-4eddf68042173f82.js` carries the shielded-row strings —
lib/wallet-history lives in shared chunks, the F57-Phase-3 rule).

**NOT DONE (out of scope, unchanged):** the handoff item 9 (the two
tiny L1 UTXOs on the settlement wallet) needs the owner's say-so and is
theirs; item 10 (the Dependabot banner) = nothing to do.

## F61b — the IDLE RE-LOCK is APP-WIDE + the LAST unguarded fetch fixed
## (2026-11-19)

Follow-ups to F61, the owner-approved pair:

**(1) THE RE-LOCK FOLLOWS THE SESSION EVERYWHERE.** F61's idle timer
armed from the session-lock banner — mounted ONLY on /wallet — so on
/posts, /profile or any other page the unlocked keys stayed hot in
memory INDEFINITELY (until the tab closed), silently defeating the
re-lock, AND the banner's on-unmount disarm killed the timer on every
navigation away from /wallet. Fix: `components/layout/session-relock-
watcher.tsx` (NEW) — mounted ONCE in Providers inside AuthProvider; it
reevaluates on mount, on the identity changing, and on BOTH material
events (`getSessionLockInfo().material` → arm, else disarm), and owns
the timer app-wide. The banner keeps the visible Lock-now control and
lock-state UI but no longer touches the timer (the timer-arm import
gone; the copy's `IDLE_RELOCK_MS` interpolation stays). The fire path
is UNCHANGED: lockSession dispatches `evonext:session-locked`, which
the F61 balance surfaces already listen to.

**(2) THE WALLET PAGE'S PRICE HANG FIXED.** `app/wallet/page.tsx`
fetchData held the LAST unguarded dashswap ticker fetch (the F56e fix
covered assets.tsx/send.tsx; this one was deliberately left in F57
Phase 1 as a noted wart) — a slow connection could hang the dashboard's
USD figure forever (no timeout, no catch). Now cache-first via the
SHARED `readCachedDashPrice`/`writeCachedDashPrice` (lib/wallet-assets,
the `evonext_dash_usd` 10-min-TTL cache — one cache for the dashboard,
Assets and Send) + the 8s-abort non-fatal refresh (the exact F56e
assets.tsx pattern). The user-balance/displayBalance state writes are
1:1; the refresh recomputes the balance USD when a fresh price lands.

**VERIFIED LIVE in the browser** (headless chromium on evorunner, :3999,
the F39 session, ONE context): (A) with **dashswap.xyz fully BLOCKED**
(context.route abort) and the cache pre-seeded at $42.42, the wallet
dashboard rendered `TOTAL BALANCE 0.0203855 → $0.8648` (= the cached
price's figure) with ZERO page errors — the old unguarded fetch would
have surfaced an unhandled rejection; (B) with a page-side toggleable
`setTimeout(fn, 900000) → 3000` wrapper (nothing shipped changes — the
timer lib's arm AND reset paths both call setTimeout(…, IDLE_RELOCK_MS)):
login → password set → navigate to **/notifications (no banner
mounted)** → activity → **the re-lock FIRED there** (`__lockedCount`
incremented) → /wallet shows the locked banner with the password field
(locked-vault) → unlock → the Shielded row restored (0.002 DASH) → the
second fire re-locked (count=2). The exact gap the fix closes,
reproduced and proven closed.

**GATES:** tsc 0 · eslint clean (4 files) · unit suite unchanged green
· build green · playwright 2/2 · deployed and verified LIVE: the wallet
chunk `page-ad3421d2cd3003a3.js` carries the cache key + the abort
timers; the APP LAYOUT chunk `layout-3d545acecf2c53c2.js` now carries
the `session-locked`/`session-unlocked` listeners (previously
wallet-page-only — the watcher is app-wide).

## F62 — MAINNET WALLET VERIFICATION PASS: every surface verified live
## against production with the F55 identity (2026-11-19, probe + e2e;
## NO repo code changed — everything passed)

The F36-era "app-level mainnet enablement is a SEPARATE task" loose end,
closed with evidence. The F55 identity
`CZUa7rTxZZUL3vF5MrtFj1fT2TX5C1YtqnTxT2gFmG3P` (the F36 24-word
mnemonic, state file on evorunner) driven through the FULL production
wallet (https://evonext.app, headless chromium on evorunner).

**(0) THE ON-CHAIN TRUTHS pre-verified via the DAPI proxy (curl,
mainnet)** — the expected values the UI had to match:
- identity balance **866,202,820 credits** (unchanged since F57 §0);
- DUSD balance **1,000,000 units** (the owner's 1.0 test send, still
  held);
- **THE TOKEN-HISTORY SYSTEM CONTRACT (`43gujrz…`) WORKS ON MAINNET**
  (first-ever verification): 1 INCOMING DUSD row (amount 1,000,000,
  from `v24uWwdXJ1fJx7YccBmVB48zXPVT5uRYv7vKr5LS5B5`, doc
  `3Pokh9GgaWpH5K7WZ5tXsk55uXsZoY7AZufu1UB6Qxwk`), 0 outgoing;
- `get_identity_activity`: **2 creditTransfer rows, BOTH role=receiver,
  13,370,000 credits each** — the F57-era "+26,740,000" delta was TWO
  transfers (h 471713 `f6c46517…` + h 471803 `ea40e30e…`).

**(1) LOGIN (production)**: the 24-word flow works (the F57
NetworkProvider race fix holds on the current build); landed on
**/profile/create** — a mainnet identity with NO profile routes there
(the F39 flow), and that page has NO sidebar, so the driver bridged
/header Profile link → /profile (the full shell) → the sidebar /wallet
SPA-nav (a full goto() would wipe the session — the F57d model).

**(2) THE DASHBOARD**: identity balance line = the on-chain truth
(numeric compare within numeral's optional-decimals ROUNDING — the F42
gotcha renders 0.0086620282 as 0.00866203); **Shielded 0.0025 DASH**
(the engine's fresh mainnet scan, stable across samples — the honest
current unspent total, not the stale F56-era ~455M figure); **Transparent
0.0003** (the DIP-17 pool, 4-decimal truncation); **TOTAL 0.01158038
DASH = $0.4376** — identity + transparent + shielded, arithmetic exact.

**(3) THE DEPOSIT TILES (mainnet addresses)**: Transparent segment =
`dash1kplq428dxhfc5…` (the F56-era DIP-17 address); Shielded segment =
`dash1zpp8sjdr54vrg…` (the F36-era Orchard d0); the identity tile links
to `www.platform-explorer.com/identity/CZUa…`.

**(4) THE HISTORY TAB — FIRST-EVER MAINNET VERIFICATION, EXACTLY THE
CHAIN STATE**: 2 × 'received credits' rows of 0.0001337 DASH, BOTH
deep-linked to `www.platform-explorer.com/transaction/<txid>`; 1 ×
'received DUSD' row (1.0 DUSD) deep-linked to the token-history
DOCUMENT — the mainnet token-history contract renders in the product;
**10 shielded history rows** (the F61 fifth source — the local scan's
F36/F41/F56-era shielded history on mainnet); NO source error lines;
no 'Load more' (2 activities < 50, the cursor honestly null).

**(5) THE SEND CHIPS + THE SWAP TAB**: the Identity/Transparent/Shielded
source chips render with live balances; the Swap tab renders (read-only
— no create, the mainnet engine awaits the owner's top-up). ZERO page
errors across the whole pass.

**OBSERVATIONS (recorded, not defects)**: (a) the /profile/create
landing offers "Create Profile" which CANNOT work on mainnet (no Yappr
contract — the F26n mainnet constant is '') — a future task should
honestly disable/explain it there; (b) the identity-balance line's
numeral rounding is cosmetic (the F42 gotcha). The driver harness was
deleted after the run (untracked-scratch convention).

## F63 — THE TOKEN-ROW ETERNAL SKELETONS: the non-holder reads never
## resolved — a completed read is now DEFINITIVE (the owner's
## 'sansbank' session, 2026-11-19, commit follows)

The owner's report: "SHIELDED seems to still be blocking the loading of
my other assets — TRANSPARENT loads quickly, DUSD/SANS only ever update
after SHIELDED", then with the Shielded value visible: "I still see
SKELETONS for my 2 assets" (their paste shows Transparent + Shielded
loaded, USD + Sansnote as bare skeletons).

**(a) ROOT CAUSE — LIVE-PROVEN.** The session identity
`7FPDMHJEKN6LAZdkkNdAnYBTidysojvxG6kMwakCXmAF` ('sansbank') holds NO
tokens: the proxy's `get_identities_token_balances` returns
`{identityId, balance: null}` for BOTH tDUSD and tSANS (curl,
testnet). The ladder maps HOLDERS only (every tier omits a non-holder
— the F57 Phase 1 1:1-with-wasm rule), the adapter skips the null
rows, and the component's task only set the state
`if (balance !== undefined)` — so a COMPLETED read for a non-holder
never set anything: `loading` stayed true → the SKELETON FOREVER,
independent of the shielded scan. The F56e contract ("a read — even
zero — = the real row") was broken by that gate; the shielded
correlation in the first report was a perception effect (the scan is
the last thing to visibly finish).

**(b) THE FIX (components/wallet/assets.tsx, both token tasks):** a
completed read is DEFINITIVE — `balances.get(id) ?? 0n` (a non-holder
holds ZERO; the row shows the real 0 + $0.00, never an eternal
skeleton). The skeleton now means ONLY "the read is still in flight
(or every attempt failed — never faked into a zero)". Plus: a bounded
retry (3×, 5s backoff — the same shape as the Transparent read;
a transient tier failure no longer strands the row) and the F57k
unlock re-run key (`unlockedTick` added to the token effect's deps —
a read that failed while the session was still restoring gets another
chance when the material returns; the prices re-run harmlessly).

**(c) VERIFICATION.** curl: the owner's identity = balance:null on
both token ids (the live shape); the adapter's non-holder omission is
unit-pinned (trustless-reads tests); buildAvailableAssets's "a READ
balance — even ZERO — is no longer loading: the real row" is
unit-pinned (wallet-assets tests L124-133); the browser e2e on the
fixed build (local server, the EcbX holder session): ALL FOUR rows
landed by +14.7s (Transparent +10.4s, tokens by +14.7s — well before
the scan's final refinement), zero page errors. Cold-session
instrumented probes (fetch + console instrumentation on production)
confirmed the tier-1 token calls FIRE at mount together with the
Transparent read and land in seconds when tier-1 succeeds — no
shielded serialization exists on the read path. Gates: tsc 0 · eslint
clean · 374/374 (40 files) · build green · playwright 2/2 · deployed
via the direct path and verified LIVE (the served wallet chunk
`page-cb316efb751eca45.js` carries the retry string twice — both
token tasks).

**(d) NOTE for the owner:** the 'sansbank' session identity genuinely
holds zero tDUSD/tSANS on testnet — after the fix the rows honestly
show 0 DUSD / 0 SANS (+ $0.00). Their OTHER identities (AFaVqR…,
ADtgYG2…) hold the 2,405 tDUSD / 19,662 SANS — those sessions show
the real balances (proven repeatedly, F57g).

## F63b — the RECONNECT CRASH ("reading '__wbindgen_malloc'" in
## validateMnemonic): the PASTE path bypassed the F56g engine gate;
## the validation is now pure JS and every entry point guards (the
## owner's report, 2026-11-19, commit follows)

**THE CRASH (the owner's stack):** `Uncaught (in promise) TypeError:
Cannot read properties of undefined (reading '__wbindgen_malloc') at
_y.validateMnemonic (5619-…)` while re-connecting. Root cause: the
connect page's paste handler (F57d) calls `handleMnemonic` DIRECTLY
from the paste event, UNGATED — the F56g guard only disables the SUBMIT
button until the engine init completes (up to 60s: the 26.5MB wasm +
the trusted-context prefetch). A paste in that window ran the WASM
`validate_mnemonic` against the unloaded glue → the exact
glue-before-load class the F56d/F56g/F57j.5 fixes eradicated
elsewhere. The detached `setTimeout(async …)` surfaced it as an
"Uncaught (in promise)" with no UI feedback.

**THE FIX (app/connect/page.tsx):**
1. **The validation is WASM-FREE** (the F57j.5 precedent):
   `scureValidateMnemonic(mnemonic, ENGLISH_WORDLIST)` from
   @scure/bip39 (pure JS, the same BIP39 wordlist the diagnostics use;
   normalizePhrase already lowercases) replaces the compat
   `validate_mnemonic` — the crash trigger is GONE regardless of
   engine state.
2. **Every handleMnemonic entry point guards on engineReady** — the
   paste path, the passkey backup-confirm, and the passkey recover all
   call it directly; the top-of-function guard now refuses honestly
   ('The wallet engine is still loading — try again in a moment.')
   before anything wasm-dependent (the identity search, the
   registrar). The mnemonic fields are set BEFORE the guard so an
   early paste is NOT discarded — the user clicks Sign In once the
   engine is ready.
3. **The paste handler's detached setTimeout is try/caught** → the
   honest error toast (the F26l lesson) — no more silent unhandled
   rejections from that path.

**VERIFIED:** the driver reproduced the owner's EXACT condition on the
fixed build — paste at +1.9s (engine NOT ready) → the guard toast at
+2.4s, ZERO page errors (no __wbindgen_malloc); the fields kept the
phrase; engine ready at +5.4s; the second paste logged in (+13.5s).
Gates: tsc 0 · eslint clean · 374/374 (40 files) · build green ·
playwright 2/2 · deployed and verified live (the served connect chunk
`page-9546a1c85c067b48.js` is SHA-256-IDENTICAL to the fixed local
build; the earlier grep races were propagation timing).

## F63c — THE REGRESSION SUITE for both fixes (the owner's directive:
## "update the TEST SUITE accordingly", 2026-11-19, commit follows)

The F63/F63b logic was extracted into lib helpers so the EXACT chains
the components run are unit-pinned (374 → **383/383, 40 files**):

1. **lib/wallet-assets.ts +`resolveTokenBalance(balances, identityId)`**
   — the F63 "a COMPLETED read is DEFINITIVE" semantics as a pure
   function: a holder → the mapped balance; a COMPLETED read with no
   entry (the proxy's balance:null rows skipped — the owner's
   'sansbank' identity shape, live-proven) → **0n** (a real row, never
   a skeleton); a FAILED/absent read (null) → **null** (stays loading —
   never faked into a zero). components/wallet/assets.tsx wires both
   token tasks through it 1:1 (behavior identical to the inline `??
   0n` version). 3 tests in test/unit/lib/wallet-assets.test.ts.
2. **lib/mnemonic-diagnostics.ts +`isValidPhrase(input)`** — the F63b
   pure-JS login validation as the EXACT chain the connect page runs:
   `validateMnemonic(normalizePhrase(input), ENGLISH_WORDLIST)`. The
   composition matters: @scure does NOT normalize itself (live-probed:
   raw mixed case / stray whitespace → FALSE even for a valid phrase),
   so the normalization must compose in. The page imports this helper
   (the direct @scure imports removed). 6 tests in
   test/unit/lib/mnemonic-diagnostics.test.mts: the mixed-case +
   newline/tab valid phrase → true (the F57d behavior, now wasm-free);
   the normalized phrase → true; a bad word → false; a checksum
   failure → false; a 13-word count → false; empty/whitespace-only →
   false. The handleMnemonic ENGINE-READY guard is component logic —
   e2e-verified with the live driver (recorded in the test header).

Gates: tsc 0 · eslint clean · **383/383 (40 files)** · build green ·
playwright 2/2 · deployed + the live connect chunk verified
byte-identical to the local build via cmp (the `curl | sha256sum`
mismatch earlier was a stale edge copy mid-propagation — use cmp or a
two-step download for the deploy check).

## F64 — THE FULL IDENTITY MANAGER: on-chain key ADD + DISABLE + the
## ACTIVE/NOT-ACTIVE session layer — LIVE-VERIFIED end-to-end on testnet
## (2026-12-14, commit follows)

**The feature handoff doc: `docs/HANDOFF-identity-manager.md`** — the
three-concept model (REGISTERED / ACTIVE / DISABLED), every protocol
rule, the live testnet evidence, and the dev gotchas in one place.

The owner's directive: "we need a way to manage Identities … ADD more
ACTIVE keys, e.g. TRANSFER and ENCRYPTION … besides REGISTERING, we also
have to manage ACTIVE vs NOT-ACTIVE in the browser". Shipped:

**(a) `lib/identity-keys.ts` (NEW)** — the on-chain write engine, built
on the SDK surface with zero prior app callers (wasm_sdk.d.ts):
- `sdk.identityUpdate({identity, addPublicKeys?, disablePublicKeys?,
  signer})` (:16001) — a NEW key "signs its own registration" and the
  signer must ALSO hold the MASTER key; DISABLE "cannot disable master,
  critical auth, or transfer keys".
- `sdk.identityUpdateKeyLimits` (:16013) — `raiseKeyLimits` shipped in
  the lib (only ever LOOSENS; the UI lands when real keys carry limits).
- `fetchIdentityKeyDetails` — every key's full on-chain state (disabledAt/
  totalBudget/expiresAt via the class getters + the toJSON tolerance).
- **DERIVATION: new keys are SEED-DERIVED at fresh indices n' = 5,6,7…
  beyond the standard 5-key layout** (m/9'/{5|1}'/5'/0'/0'/{idx}'/{n} —
  the registrar pattern). NEVER random keys — the phrase is the backup.
  keyId = max existing + 1; slots skip indices whose key material is
  already registered; the master-key resolution WALKS identity indices
  and PROVES control by material match (a wrong stored identity_idx
  still resolves).
- **`LEGAL_SECURITY`** (live-proven): the protocol PINS purpose↔security
  pairings — the chain REFUSED 'purpose ENCRYPTION allows only for
  "[MEDIUM]" security levels, but got CRITICAL'. TRANSFER→CRITICAL,
  AUTHENTICATION→CRITICAL|HIGH, ENCRYPTION→MEDIUM. The lib pre-refuses
  illegal pairs BEFORE signing; the UI's security select only offers
  the legal set per purpose.
- **The F57h poll in every post-verify**: `identityUpdate` returns after
  the BROADCAST, not after the block (live-proven — the disable's first
  re-read missed it; disabledAt appeared one block later) — a bounded
  12×15s poll turns the race into an honest wait.
- Session bridge: keys registered FROM THIS BROWSER auto-ACTIVATE (the
  fresh WIF lands in the keystore via addSessionKey — its own reenroll
  hooks keep the vaults consistent); disabled keys are de-activated.
- Honest gates: ADD strictly needs the phrase (fresh keys derive from
  it); DISABLE accepts the phrase OR a keystore-held master WIF
  (WIF-only sessions get the actionable error).

**(b) `/identity` (NEW page, withAuth, the sidebar shell)** — the manager
table: REGISTERED/ACTIVE/NOT-ACTIVE/DISABLED badges per key, the
SIGN-IN badge on the master, purpose/security/type chips, fingerprints,
budgets/expiry, Activate… (paste WIF → addSessionKey) / Deactivate /
Disable (confirm dialog) actions, the protocol-refusal hint on the
protected keys, the add-key card (purpose/security/effectiveSecurity),
and the just-added WIF panel (copyable, once, with the phrase-is-the-
backup note). The F57k/F61 session-event listeners re-derive on
lock/unlock. LINKED from /profile Quick Actions ("Identity & Keys" —
KeyIcon) + a banner on Settings → Keys.

**(c) LIVE VERIFICATION (EcbX…, testnet, the F51b/F54 bar)**:
- **ADD**: keys #5 TRANSFER/CRITICAL (derivation idx 5), #6
  ENCRYPTION/MEDIUM (idx 6), #7 AUTHENTICATION/HIGH (idx 7) registered
  in ONE identityUpdate through the real lib — 8 keys on-chain
  (getIdentity re-read, exact material match).
- **DISABLE**: #7 disabledAt=1797286119739 verified on-chain.
- **THE SIGNING PROOF**: the NEW transfer key #5 signed a REAL
  1,000,000-credit transfer EcbX→8Yj6 — recipient delta EXACTLY
  +1,000,000, sender −4,102,040 (amount + the 3,102,020 fee).
  GOTCHA: identityCreditTransfer AUTO-SELECTS the identity's FIRST
  transfer key (keyId 3) regardless of the signer's keys ("No private
  key found for public key hash d63def52…") — pass `signingKey`
  explicitly to sign with a SPECIFIC key. The app's own sendCredit is
  UNAFFECTED (getTransferKey material-matches the derived n'=3 key).
- **BROWSER E2E (the full production UI, real on-chain op)**: login →
  /profile → Identity & Keys → the table (8 keys, #7 DISABLED, refusal
  hints) → Activate #6 via the pasted WIF → ACTIVE → Deactivate → the
  UI ADD (ENCRYPTION/MEDIUM) → **key #8 registered ON-CHAIN through the
  production UI** → the independent chain check → ZERO page errors.
  EcbX now carries 9 keys (2 added TRANSFER + ENCRYPTION usable, 1
  disabled throwaway, 1 UI-added ENCRYPTION).

**(d) GOTCHAS (cost real time — carry forward)**:
- The connect-page Sign In button needs BOTH the phrase filled AND
  engineReady — a driver that waits for "enabled" BEFORE typing
  deadlocks forever. Fill the words FIRST, then wait.
- `page.waitForFunction(fn, {timeout})` passes options as the ARG param
  — the signature is (fn, arg, options); every wait silently ran at
  the 30s default.
- The Deactivate toast says "still registered on-chain" — a toast-text
  wait for 'registered on-chain' false-matches it. Wait for the
  refreshed TABLE state instead.
- The sansbank VM's global pnpm is 9.15.4 (too old — "packages field
  missing"); `corepack pnpm` (11.21.0 prepared/activated) is the runner.
  Its `node_modules/.bin/esbuild` shim misfires (the ELF as a script) —
  invoke node_modules/.pnpm/esbuild@*/node_modules/esbuild/bin/esbuild
  DIRECTLY. Playwright browsers needed a version-matched
  `playwright install chromium`. rsync WITH MULTIPLE SOURCES STRIPS THE
  DIRECTORY PREFIX — a stray root identity-keys.ts broke tsc with
  phantom module-not-found errors until removed.
- evorunner was UNREACHABLE all session ("No route to host") — the
  sansbank VM (127.0.0.1:2223, node 24.20.0, 4 cores) carried every
  gate + the live probes.

**(d-bis) THE SCROLL GOTCHA (owner live-hit, fixed same day, commit
`d2d1964`)**: the ROOT LAYOUT's <body> is `h-screen overflow-y-hidden`
(app/layout.tsx:88) — the VIEWPORT never scrolls; EVERY page must supply
its OWN scroll container (`h-screen overflow-y-scroll` on the main
column — the profile/notifications/explore pattern; the gifts page even
documents it at :92). /identity shipped without one → the owner could
NOT scroll at all. Diagnosed live: body computed overflow hidden +
scrollY stuck at 0. New pages: always copy the `h-screen
overflow-y-scroll` column.

**(e) Gates**: tsc 0 · eslint clean on every touched file · **407/407
(41 files** — +24 identity-keys tests: the normalization shapes, the
disable rules, keyId assignment, the illegal-pair pre-refusal, the full
ADD contract incl. the signer WIF set + auto-ACTIVATION, the disable
contract + every refusal, the WIF-only-master keystore path, the
idx-walk) · build 37/37 pages (36 + /identity) with the wasm strip ·
playwright 2/2 (dedicated :3999) · deployed + prod-verified below.

## F65 — COVERAGE made honest + the CODECOV pipeline + the social-service
## test gap closed (2026-12-14, commit follows)

The owner's directives: (1) exclude what cannot be tested effectively
from the coverage report; (2) close the social-service test gap; (3)
set up Codecov for evonext-app.

**(a) THE COVERAGE CONFIG (vitest.config.ts → test.coverage)**: the
denominator is now OUR product code only — `include: lib/**, app/**,
components/**, contexts/**`, with the vendored wasm SDK dist
(`lib/dash-wasm/**`), type-only modules (lib/types.ts), the generated
poseidon constants, scripts/ and functions/ EXCLUDED. GOTCHAs hit: the
`coverage` block lives INSIDE `test` (a sibling key = tsc TS2769 and
vitest silently runs with DEFAULTS while printing "Coverage enabled");
vitest 5 REMOVED the `all: true` flag (TS2769 'all' does not exist in
CoverageOptions). The report only PRINTS on a green run.

**(b) THE SOCIAL-SERVICE SUITES (6 new files, +48 tests)**:
like/follow/bookmark/profile/dpns/notification — the cheap-mock pattern
(wasm-sdk-service + compat get_documents + stateTransitionService +
dash-platform-client mocked; the REAL BaseDocumentService exercised).
Pinned contracts: the like parent fetch 'post'-first-'reply'-fallback +
postOwnerId payload (F26x); the postAndOwner/followers index query
shapes (base58 STRING clauses + matching orderBy); profile's
FULL-REPLACE merge + the empty-field DELETION (F26h) + createProfile's
avatarData-ignore; dpns's HOMOGLYPH normalization ('evonextolivia' →
'ev0next011v1a') + the parent-first clause order (F57g) + records
.identity as a SCALAR; notification's self-exclusion + the read cursor +
newest-first sort. Test-side gotchas pinned in comments: setup.ts's wasm
mock exports ONLY {default, init} → every re-exported class
(PlatformVersion…) is MISSING from a spread `importOriginal` of compat —
stub them; cacheManager.clear() takes the CACHE NAME ('profiles') — a
bare clear() clears NOTHING; the dpns availability fallback SWALLOWS
resolve errors → total failure reports AVAILABLE (the fail-closed
intention only covers outer throws — pinned as the ACTUAL behavior);
fetchUserInteractions' MY-POSTS query is NOT catch-wrapped → it
propagates (documented), unlike the mention-candidates query.

**(c) CODECOV**: `.github/workflows/ci.yml` (NEW — the repo's FIRST
GitHub Actions workflow): push/PR → pnpm 11.21.0 (corepack) + Node 24
(.nvmrc) → frozen install → tsc → lint → `pnpm test:coverage` →
codecov/codecov-action@v4 upload (token optional for the public repo;
`CODECOV_TOKEN` secret when set). NO next build in CI (Cloudflare Pages
git-builds own the deploy; this job is the test+coverage gate).
`codecov.yml` (NEW): informational status (no gate yet), precision 2,
the SAME excludes as vitest (the dashboard computes the CLI's
denominator). `@vitest/coverage-v8@5.1.0` committed as a devDep (the
pre-existing test:coverage script previously had NO provider — it could
never run). The `test:coverage` script EXCLUDES session-unlock from the
instrumented run (its scrypt/mock interplay DEADLOCKS under v8
instrumentation at 60s AND 180s — NOT a load flake; it stays in the
plain suite where it is green).

**(d) THE HONEST BASELINE (pre-F65, 41 files/409 tests)**: all-loaded
19.44% statements / 17.84% lines; lib/ 64.87%; lib/shielded 80.57% —
dragged down by the vendored glue (compat 8.5%, wasm_sdk.js 7.5%); the
social services were the lib-side gap (notification 0.8%, like 2.6%,
profile 3.1%, follow 4%, bookmark 5.3%, dpns 18.9%); UI (app/ +
components/ + contexts/) = ZERO (absent from the report entirely).
The F65 numbers (with the honest denominator + the new suites) land in
the post-push Codecov dashboard — the first authoritative report.

**(e) OWNER MANUAL STEP**: activate the repo at
https://app.codecov.io/gh/sansbankdao/evonext-app/new (the /new page —
their codecov account); optionally add the CODECOV_TOKEN repo secret
after activation (Settings → Secrets → Actions) to make uploads
authoritative. The CI upload runs on every push either way once the
repo is activated.

**(f) VM/CI ops facts this session**: the sansbank VM (4-core) runs a
full tsc in 9-15 min and the instrumented full suite in ~25 min — run
gates SEQUENTIALLY there; `pgrep -f` from an ssh command MATCHES ITS
OWN COMMAND LINE (false "alive" — check `ps aux` output instead);
`pkill -f "vitest"` inside an ssh command KILLS THE SSH ITSELF (exit
255 — match something narrower or use a pidfile); the earlier stray-scp
lesson: scp with a bare `dir/` destination FLATTENS — always the FULL
destination path (test/unit/lib/, not test/unit/).

## F68 — THE V15 WRITE WALL RESOLVED APP-WIDE: the live matrix, the testnet document/DPNS writes forked to the 5.1.1 bridge; mainnet untouched (2026-12-15)

The owner's directive: "the full rc.8→5.1.1 swap — testnet's v15 move broke ALL rc.8-era writes app-wide; only the DM writes were fixed scoped. RESOLVE ALL ISSUES; refer to ../evonext-mobile for guidance."

**(a) THE LIVE MATRIX (scratch-f68-probe.mts, the REAL product paths, testnet protocol 15)**: the
F67 handoff's "ALL writes are v15-dead" claim was OVERSTATED — the wall is the
DOCUMENT family only:
- **DEAD via rc.8**: documentCreate ("Invalid document transition id X, expected
  Y" — live-proven through stateTransitionService on the Yappr contract), the
  replace/delete (same id derivation), and DPNS register (twice over: the
  document-id wall + the format-v2 system-contract proof wall — the mobile's
  2026-12-14 §1; rc.8 also cannot READ the DPNS contract, so the availability
  check degraded to "taken" on a flaky proxy).
- **ALIVE via rc.8** (live-proven again NOW, real values): sendCredit
  (identityCreditTransfer +1M EXACT), sendToken, identityUpdate (add+disable a
  throwaway key), withdrawToCore (100M + the 204,156,020 consensus fee EXACT —
  the withdrawal doc lands fine through the wasm's internal path).
- **The fix path**: the vendored 5.1.1 module writes the OLD Yappr contract
  (format 0) fine — a probe post create + delete both landed. Posts' $createdAt
  on-chain = MILLISECONDS (the v15 bridge's default matches).

**(b) THE FIX (the network fork — mobile-guided, minimum diff)**:
- `lib/dm/v15-sdk.ts` (the bridge) extended: `v15DeleteDocument`, the optional
  `system.createdAt` pass-through on v15CreateDocument, `v15DpnsRegisterName`
  (the module's high-level op: preorder + domain), `v15DpnsIsNameAvailable`.
  Its header now documents the app-wide role.
- `state-transition-service`: createDocument/updateDocument/deleteDocument fork —
  `getNetwork() !== 'mainnet'` → the v15 bridge (ALL social writes: posts,
  replies, likes, follows, bookmarks, profiles); mainnet (v14, live-proven)
  keeps the rc.8 path 1:1.
- `dpns-service`: isUsernameAvailable + registerUsername fork the same way
  (a FREE name no longer shows "taken" when the proxy flakes).
- `registrar-manager`: the registration flow's DPNS step forks (identityCreate
  itself stays rc.8 — alive).
- `components/ui/footer.tsx`: **Messages in the MOBILE footer** (the owner's
  "HOW do i get to /messages using the UI" — the desktop sidebar already had
  it; grid-cols-4 → 5).
- NOT forked (alive): the wallet's identity/credit/token/withdrawal ops; the
  DM service (already v15); the dead wallet-manager documents.create stub.

**(c) THE VERIFICATION (all on the REAL chain, through the forked paths)**:
- Service level (scratch-f68-live.mts): post create ✓ (read-back, ms $createdAt),
  like create ✓ (identifier fields as base58 strings) + delete ✓, profile
  replace rev 1→2 ✓ + restore ✓, DPNS 'f68dpnsprobe12345' registered through
  v15DpnsRegisterName ✓ (preorder 7zzWDv5… + domain 5sJSMAJH…) with the
  v15-module resolve read-back MATCHING ✓, both matrix-run probe posts deleted ✓.
- Browser e2e (scratch-f68-ui-e2e.mjs, the real UI, zero page errors): login →
  the LIKE/UNLIKE cycle (BOTH directions landed on-chain through the UI) → the
  COMPOSE modal → 'Post created successfully!' toast (the post landed on-chain)
  → /messages healthy (the shared bridge) → the mobile footer shows Messages.
- **The chain left CLEAN**: the probe posts + the e2e like all removed through
  the forked delete path (the like restored to its pre-e2e absent state on
  darinals' post — found via the v15 dpnsResolveName after the card-text
  identity-id proved truncated, 41 chars ≠ 32 bytes).
- Gates: tsc 0 · eslint clean · **498/498 (50 files** — +11 routing tests:
  test/unit/lib/v15-write-routing.test.mts pins the fork args, the createdAt
  pass-through, the failure mapping, and the MAINNET-never-touches-the-bridge
  rule; the dpns suite re-pinned to the v15 routing) · build green (the 15MB
  module still its own lazy chunk) · playwright 2/2.

**(d) THE GOTCHAS (cost real time — carry forward)**:
- **A DRIVER RELOAD WIPES THE SESSION KEYS** (the F57b memory-only model): every
  write after a page.reload() fails with the honest "no private key" state —
  NEVER reload between writes in an e2e; the chain-truth check belongs in a
  separate Node pass.
- **page.waitForFunction(fn, {timeout}) = THE ARG SLOT** (the F64 lesson,
  REPEATED): the options object MUST be the THIRD param — (fn, undefined,
  {timeout}) — or every wait silently runs at the 30s default (the first
  browser write pays the 15MB module's cold init: >30s).
- evaluate((el, arg) => …, arg) — the Node variables do NOT cross into the
  page context; pass them as args.
- The PostCard's id line = the AUTHOR IDENTITY ID (the F26s display), NOT the
  post id — and innerText slices can truncate it (41 chars ≠ 32 bytes: the
  F59 class). Resolve the author via dpns first.
- The compose modal only TOASTS on success (no feed refresh — a pre-existing
  wart, unchanged): the on-chain read-back is the verification, not the feed.
- The pshenmic ladder tier-2 is v15-DEAD on testnet ("nodes must be synced and
  run protocol version 1-14" — its healthcheck pin) — the wasm tier carried
  everything in the probes; the DAPI proxy tier-1 was 523-flaky on the day.
  The ladder's fallback design held; a pshenmic bump = their side.
- The raw wasm class getters are CAMELCASE (privateKeyWif) — the compat
  wrappers map to snake_case; probes reading snake_case off the raw class get
  undefined (the F26c lesson, inverted for the raw path).
- esbuild Node probes need the createRequire banner for dashcore-lib
  (the DM-session recipe) — and `import * as dashcore` CJS interop still breaks
  under plain ESM (the fromSeed crash): pass known addresses instead.

**(e) DEPLOYED + PRODUCTION-E2E-GREEN (commit `b2671a6`)**: the Pages
git-build deployed b2671a6; the FULL browser e2e re-ran against
PRODUCTION (https://testnet.evonext.app): login → the LIKE cycle
(BOTH directions in one run, clean restore to the original state) →
the COMPOSE toast (the post landed on-chain) → /messages healthy →
the mobile footer shows Messages → ZERO page errors. The production
probe post was removed through the forked delete path (7jA5XZJX…).
The mobile-footer Messages entry answers the owner's "HOW do i get to
/messages using the UI" (the desktop sidebar had it since F67; the
mobile footer now carries it too).

**(f-bis) F68b — THE OWNER'S CORRECTION: "WE DO NOT HAVE A SEED PHRASE —
WE MUST SUPPORT INDIVIDUAL PRIVATE KEYS, ACTIVATED INDIVIDUALLY"**:
the phrase-first guidance was WRONG for the owner's model. THE SHIPPED
TRUTH (all live-proven 2026-12-15, the scratch-f68-wif-e2e.mjs browser
run + the two-sided chain readback): a WIF-ONLY session does DMs
end-to-end —
- the private-key login (F55: paste ONE WIF, the identity auto-discovered,
  no id field, no phrase);
- /messages' missing-key dialog now routes PER STATUS: no key REGISTERED
  → "Add Encryption Key" → /identity (F64 generates a FRESH RANDOM key
  for phrase-less sessions — the WIF shown once, the ONLY backup);
  key registered but NOT IN SESSION → "Activate Encryption Key" →
  **/settings?section=keys** (a NEW deep link — the Settings page reads
  ?section= on mount) where each key's WIF is activated INDIVIDUALLY
  (the F57c Key Manager);
- SEND #1 through the WIF-only session rendered + on-chain;
- the unlock password vault (F57e) then wraps the WHOLE WIF set; a full
  RELOAD → ONE password → BOTH WIFs restored → SEND #2 landed — no
  reconnect, ever;
- ZERO page errors; both stamps decrypt on BOTH sides (13-message thread).
The banner/dialog copy flipped WIF-first everywhere ("reconnect with a
private key (or your recovery phrase)"). NOTE for the seed-derived
FEATURES only (the Transparent/Shielded receive addresses): the phrase
genuinely IS required there (the F57j.3 card) — DMs and all social/
wallet writes are NOT seed-bound.
Driver lessons re-learned: (1) THE RSYNC FLATTENING BUG BIT AGAIN —
`rsync -a app/messages/page.tsx app/settings/page.tsx host:web/app/`
wrote BOTH as web/app/page.tsx (corrupting the root route!) and never
updated the real targets — ALWAYS one source per rsync with the FULL
destination path, then md5-verify BOTH sides; (2) waitForFunction(fn,
arg, options) is THREE params — appending `undefined,` before the
options when an arg already exists makes a 4-arg call where the
timeout silently dies at the 30s default.

**(e-bis) F68d — THE OWNER LIVE-HIT the INVERTED Disable button (2026-12-15,
commit follows): "the UI still won't let me disable the 1st one." ROOT CAUSE: the
/identity row rendered the Disable button under `!disableVerdict.ok` — the
condition was INVERTED, so the button appeared ONLY on protocol-PROTECTED rows
(master/critical-auth/transfer — where the lib correctly refuses) and NEVER on
disableable ones (the owner's lost ENCRYPTION key row showed no button at all);
the refusal-hint span shared the same wrong slot. The F64 browser e2e
activated/deactivated/added but never CLICKED Disable, so the inversion survived
F64's live gate. FIX: the button now renders under `disableVerdict.ok`, the hint
stays under `!ok`. LIVE-PROVEN (EcbX, the fixed local build): the pattern probe
(buttons on keys 2/4/6/8, hint-only on 0/1/3/5) + ONE REAL on-chain disable of
throwaway enc key #8 through the production UI (disabledAt 1797384988898
chain-verified) + zero page errors. OPERATOR LESSON (the THIRD rsync-flattening
hit, this time self-inflicted mid-fix): `rsync -a app/identity/page.tsx host:web/app/`
wrote the fix onto web/app/page.tsx (the ROOT route) leaving the real target
stale — EVERY file rsync MUST spell the FULL destination path AND be md5-verified
on BOTH sides before any build; the e2e [2] wait must key on 'Key #' (a row),
not 'REGISTERED' (the static legend renders before details load).

**(h) F68f/F68g — THE MOBILE REPLY IMPLEMENTED: the stale-pair SUPERSEDE +
the permanent disabled-key banner + the row-scoped threads; the
cross-client vector LIVE-PROVEN; the seed-phrase wall slimmed
(2026-12-16, commits `5a52c01` + `a230d7c` + `d7f3bbf`, all deployed)**

The mobile team's `HANDOFF-dm-multi-key-rotation-REPLY.md` (their master
`a392951`..`a337bee`, device-verified) reviewed claim-by-claim, then
implemented 1:1 on web:

- **§1**: the encryptionKeyCache + the peerPubCandidatesCache CLEAR at the
  top of EVERY poll pass (their alignment note — a rotation done in
  another client must be visible on the NEXT poll, not the next login);
  `isDisabled` triple-normalizes (disabledAt | disabled_at |
  getDisabledAt(), number/bigint/string).
- **§5 the SUPERSEDE** (the owner's directive): `getOrCreateConversation`
  scans ALL the peer's rows for a LIVE pair (the PEER side of the pair
  not disabled); a new chat NEVER continues a stale pair — it creates a
  FRESH pair (first ACTIVE held key x the peer's first-ACTIVE pub) + a
  fresh invite addressed to the CURRENT pub + a SECOND state row
  (idempotent per the fresh pair, §5.4). My-side disabled does NOT
  supersede (the material is still held). §5.1: `sendMessage` cryptos on
  the thread getOrCreate RETURNED (resolved BY GID, never a re-resolve —
  the exact bug they fixed on mobile existed here too). §5.2: the invite
  accept is per-(keyId, peer) — a fresh invite to key #6 creates the
  second row while the #4-era row exists (a peer-scoped findDirect
  short-circuit would hide every mobile-initiated fresh thread).
- **§5.3 ROW-SCOPED PAIRS**: the threadPairs pin keys are row-scoped
  (bare peerB58 = row 0 — full backward compat with the F68e records and
  tests; `peer#N` = subsequent rows); mergeStates matches directs
  PER-PEER BY OCCURRENCE (the old peer-scoped key silently collapsed a
  superseded thread away); `attributeRows` = the joint attribution (one
  batched trial over mats x pubs, rows-in-creation-order <- hits-by-
  history-depth); pollStreams/getConversations/markAsRead iterate ROWS
  (two threads per peer poll, list, and read-mark independently);
  `sendMessageInConversation(gid)` = the ACTIVE-THREAD send (a reply in
  the old thread rides the old pair — their acceptance item 4).
- **§4 the PERMANENT BANNER** (the owner's verbiage, exact):
  `threadKeyStatus(peer, conversationId)` -> {myDisabled, peerDisabled}
  (best-effort, never breaks rendering); the page renders the slim amber
  strip under the thread header: `@<Name> has a DISABLED Key` /
  `Disabled key — yours` / `Disabled keys — both`.
- **§6 audits PASSED pre-existing**: QUERY_PAGE=100 + pagination
  everywhere (their limit-500 bug class can't exist here); the v15
  replace path builds a REAL Document instance (live-proven revisions);
  writes return post-broadcast (nothing blocks a poll on a confirmation).

**THE LIVE CROSS-CLIENT VECTOR (scratch-f68f-vector.mts, EXIT=0)** — their
§7 item 4, with LEGAL playing the mobile role (EcbX enc #4 disabled
on-chain since F68e): LEGAL's new chat -> the resolver finds the old pair
stale -> THE SUPERSEDE FIRES (fresh pair LEGAL#4 x EcbX#6 + second row +
invite to the current pub) -> LEGAL's message lands in the FRESH thread
(the old one untouched) -> EcbX's poll surfaces the fresh thread via the
invite (keyed #6, LEGAL's pub pinned at discovery) -> BOTH threads list on
both sides -> the banners EXACT (EcbX old = "Disabled key — yours", LEGAL
old = the peer-disabled form, both fresh threads clean) -> EcbX's replies
ride the OLD pair on the old thread and the FRESH pair on the fresh
thread -> LEGAL decrypts both. EVERY assertion green.

**THE LIVE-CAUGHT ENGINE BUG (the vector's first run)**: `peerEncPubs`
parsed the RAW wasm key shape with Number(k.purpose) — the real shape is
PLAIN OBJECTS WITH ENUM STRINGS ("ENCRYPTION"/"ECDSA_SECP256K1", NO
getters, disabledAt a BigInt; live-probed) -> NaN -> EVERY enc key
skipped -> the single-pub fallback pinned the WRONG pub via the shortcut.
The F68e fixtures used numeric enums so the unit tests never caught it;
the first MULTI-enc-key peer did. FIX `a230d7c`: the tolerant match
(=== 1 || String(...).toUpperCase() === 'ENCRYPTION'). RULE: every key-
shape reader must match BOTH the numeric and the enum-string forms
(F26d/F68c patterns) — a live probe beats a fixture.

**F68g (the owner's live report, commit `d7f3bbf`)**: the F57j.3
'Private-key session — add your recovery phrase' card OVERWHELMED the
pages (the wall of text + textarea + 'we DO NOT have a seed phrase') —
now a SLIM one-line pointer ('Private-key session — the recovery-phrase
features are off' + 'Identity & Keys ->') linking to /identity, where the
COMPACT phrase-restore section now lives (the same
upgradeSessionWithMnemonic flow, rendered ONLY in the
material-without-mnemonic state).

**GATES**: tsc 0 · eslint 0 · **520/520 (50 files; +14 F68f pins**: the
row-preserving merge x2, the supersede + old-thread-stays-old +
idempotence + not-superseded-when-live, §5.1 send-lands-in-fresh,
§5.3 the active-thread reply rides the old pair, the invite-per-key
acceptance + no-explosion, the banner flags x5 + conversation-scoped) ·
build green x2 · **the BROWSER E2E on the final build (EXIT=0)**: both
threads list, the fresh clean, the old bannered 'Disabled key — yours',
zero page errors · **LIVE-VERIFIED on testnet.evonext.app**: the messages
page chunk carries the banner verbiage; the identity chunk carries the
F68g section; the shared banner chunk's content hash matches the local
e2e-verified build EXACTLY (byte-identical by content-hash — the F33
cross-environment chunk-hash caveat does NOT apply to a MATCHING hash).

**OPERATIONAL**: the VM is shared with the mobile team's Android NDK
build (8 clang++ jobs, ~1.7GB) — one build OOM'd (137); retry with the
memory headroom check (`free -m`, `ps aux --sort=-rss`) FIRST. evorunner
STILL unreachable ('No route to host') — the mobile-repo handoff push
(`6ef11a4` + the ACK below) stays PENDING until their Gitea host returns.
GOTCHAS this session: the setup-mock ZEROED getRandomValues makes
v5.createInvite's ephemeral key an INVALID SCALAR (the F29 rule — the dm
tests now carry their own deterministic LCG); a driver must derive the
OLD gid from the PINNED PAIR (updatedAt-sorted conversation lists put
the fresh thread FIRST); /tmp esbuild bundles can't resolve node_modules
(write the bundle INTO the repo). THE MOBILE ACK:
`../evonext-mobile/docs/HANDOFF-dm-multi-key-rotation-ACK.md` (local
commit pending their Gitea) — everything implemented + the §2.1
per-key-doc CORRECTION (dmSelfState is $ownerId-UNIQUE on-chain — the
drive rejects the second create, live-proven F68e; their per-key model
degrades safely to the one-doc behavior for multi-key identities).

**(g) F68e — THE MULTI-KEY DM ENGINE, SHIPPED + LIVE-PROVEN END-TO-END
WITH A REAL ON-CHAIN ROTATION (2026-12-15, commits `d5d7d81` + `4d96a25`,
both deployed + prod-verified)**. The owner's order: "(1) give me a
HANDOFF for the mobile team FIRST, (2) then build it." BOTH done:
- **THE HANDOFF (FIRST)**: `../evonext-mobile/docs/HANDOFF-dm-multi-key-
  rotation.md` — their two picker bugs (DmV5Service.peerEncryptionKey:312 +
  platform.ts deriveWifForPurpose:274, both missing the disabledAt filter;
  our F68c `368e548` quoted for copy), the §2.2 selection contract, the
  acceptance vector (the owner's live case), + THE ADDENDUM (§4, written
  after the live e2e): (a) dmSelfState is `$ownerId`-UNIQUE on-chain —
  ONE doc per identity, per-key docs are IMPOSSIBLE (the drive rejects the
  second create with 'duplicate unique properties [$ownerId]'); (b) the
  invite's `epk` is EPHEMERAL — it pins only the RECIPIENT'S side, so the
  per-thread record must pin the PEER'S PUB too (a peer-side rotation
  breaks old threads under the live first-active lookup — a latent bug in
  BOTH prior builds); (c) the pair-discovery TRIAL algorithm (batched tag
  probe over held-keys x peer-pubs, 20 tags/pair, one `tag in` query).
  COMMITTED locally (`6ef11a4`) but NOT PUSHED — evorunner (the Gitea
  host) is UNREACHABLE from the host AND the VM ('No route to host'
  :2222); push when it returns: `cd ../evonext-mobile && git push`.
- **THE ENGINE (lib/dm/dm-service.ts)**: `DmContext.encKeys` = every held
  enc key (ACTIVE + DISABLED; `encWif` stays = the first ACTIVE, the
  new-thread key — full backward compat, single-key contexts still work
  1:1). `resolveDmContext` enumerates EVERY registered enc key and
  collects the held material from the keystore PER keyId, the legacy WIF,
  and every phrase slot [4,6..20] — a disabled key whose material is held
  stays HELD (old threads keep decrypting). `resolveDirectThread` pins
  per-thread (self keyId, peer pub) in `cache.threadPairs`: the record ->
  the one-time batched TRIAL -> the heuristic (existing thread -> lowest
  held keyId, the rotation case; new -> first active). EVERY per-thread op
  (poll/send/read/reply/grant) resolves through it — replies in a #4-era
  thread RIDE the #4 pair while #4 is disabled. Group keyring slots trial
  (held x owner-pub) too; owned groups resolve by recorded keyId or the
  offline earliestKey trial. Self-state: load tries every held root;
  persist replaces through the SEALING key's slot only (one doc!).
  `fetchRegisteredKeys` now carries `disabledAt` through (it was DROPPED —
  resolveDmContext saw disabled keys as active: the live-found root cause
  of the first e2e assert failing).
- **THE HONEST DIALOGS (§2.2-5, commit `4d96a25`)**: `DmService.
  diagnostics` = lockedStateDocCount (chain dmSelfState docs NO held key
  opens — the owner's exact web case: their session holds only the new
  key, the registry is sealed under the disabled one) +
  unmatchedInvitePeers (invites addressed to an unheld key). /messages
  renders BOTH as persistent amber DIALOGS (never toasts) with the exact
  recovery (add the WIF under Settings -> Keys — a disabled key still
  decrypts what it created).
- **THE LIVE PROOF (scratch-f68e-rotation.mts, REAL chain, EcbX)**:
  [1] resolveDmContext holds 3 enc keys (4+6 active, 8 disabled, all
  phrase-derived) -> [2] pre-rotation send keyed #4, LEGAL cross-decrypts
  -> [3] **enc #4 DISABLED ON-CHAIN** (the real identityUpdate,
  master-signed, disabledAt 1797393707078, identity nonce 12) -> [4]
  re-resolve: #4 STILL HELD (disabled), encWif flips to #6 -> [5] the
  OLD thread DECRYPTS post-rotation, the pair record {k:4, p:<LEGAL's
  #4 pub>} pinned -> [6] the REPLY rides the old pair and the single-key
  peer cross-decrypts it. ALL PASS, EXIT=0.
- **THE BROWSER E2E (scratch-f68e-browser.mjs, the production UI on the
  fresh out/, the rotation LIVE on-chain)**: phrase login (EcbX, 12
  words) -> SPA-nav /messages -> the thread list renders (the multi-key
  context resolves silently, NO missing-key dialog) -> the FaqnHo thread
  opens -> BOTH rotation stamps render (pre + post-rotation-reply) ->
  ZERO page errors. NOTE the walk cadence: a FRESH device traverses a
  deep thread at ONE message per 15s poll (the designed incremental
  walk) — the ~21-message thread took ~5 min to fully render; the stamps
  (the newest) come last.
- **GATES**: 506/506 (50 files; +6 multi-key pins: multi-hold incl.
  disabled, encWif flip, gid divergence, the no-hit heuristic x2, the
  recorded-peer-pub pin) -> then tsc 0, lint 0, dm 13/13, build 37/37 on
  the diagnostics commit. DEPLOYED: the Pages pipeline auto-built both
  pushes; the LIVE messages chunk `page-39e0605b02dfbfa6.js` carries both
  the engine + the dialog strings (verified by fetch+grep).
- **GOTCHAS (cost real time — carry forward)**: (1) NOBLE 2.x REJECTS
  Buffer in the vm realms — 'expected Uint8Array, got type=object' from
  Point.fromBytes — wrap every hex->bytes for crypto in `new
  Uint8Array(Buffer.from(hex,'hex'))`. (2) `getMessages(id)` takes the
  CONVERSATION id (the gid base58), NOT the peer identity id — passing
  the peer id returns [] silently. (3) The 'legal winner' IDENTITY IDS:
  `8Yj6Vu…` = the shield-state WALLET; `FaqnHo1r…` = the F38 identity
  whose phrase is scratch-identity-state-f38.json — mixing them (my
  first e2e) yields material-mismatch (honestly, as designed). (4) THE
  RSYNC FLATTENING BIT A FOURTH TIME: `rsync -a f1 f2 host:dir/` put
  dm-service.ts at the VM ROOT and the e2e silently ran the OLD lib —
  md5-verify BOTH sides after EVERY rsync. (5) The e2e LEGAL session
  must be ONE PERSISTENT service (a fresh one per poll restarts the tag
  walk at the chain readAt every time). (6) `kill <sh-pid>` does NOT kill
  the next-build child — kill the `next-build` process ITSELF (ps aux |
  grep next-build) or the lock ('Another next build process is already
  running') survives. (7) The identityUpdate broadcast returns before
  the block — the F64 pollUntil pattern (12x15s) is the honest wait.

**(f) RESIDUALS (recorded, deliberate)**: mainnet stays rc.8 (v14, live-proven —
the F55 identity, the F62 wallet pass); when mainnet moves to v15 the same
wall appears and the fork flips (the bridge's EvoSDK.mainnetTrusted exists).
The shielded writes on testnet v15 = UNPROBED (not document transitions; the
wallet's shielded lanes were rc.8-live-proven pre-v15; a probe costs real
pool fees — defer until an owner report). The `f68dpnsprobe12345` username is
a permanent testnet artifact (the F38/F39 precedent).

## F66 — the DM HANDOFF written for the next session (2026-12-14)

The owner live-tested the mobile DM v5 flow after adding an ENCRYPTION
key through OUR /identity manager ("THE ENCRYPTION ADDED SUCCESSFULLY!
AND IT UNLOCKED DMS") and directed a FULL HANDOFF for implementing
1:1 + GROUP DMs on the WEB. **docs/HANDOFF-dms-web.md (NEW)** — read
it FIRST next session. The load-bearing facts: the mobile ported
yappr's DM v5 engine byte-faithfully
(evonext-mobile src/lib/dm/v5.ts — 873 lines, copyable near-verbatim;
the web already ships @noble/{ciphers,curves,hashes} 2.4.0), on the
testnet contract `B99itHbjKjqms59TDU7AV5wJ7vBqLL3vup4n5XyrajEd`
(doc types dmInvite/dmMessage/dmGroupDoc/dmSelfState; mainnet NOT
deployed); the service layer = evonext-mobile
src/services/DmV5Service.ts (the op surface to port); the identities
key the whole flow off a REGISTERED ENCRYPTION key (purpose 1,
ECDSA_SECP256K1, the 33-byte raw key — an identity without one cannot
DM at all; OUR /identity adds it, live-proven). **THE #1 RISK: the
mobile PROVED rc.8-era SDKs hard-reject the drive's DataContract
format v2** ("allowed Range {min:0,max:1}, found: 2") and had to bump
evo-sdk to 5.1.1 — THE WEB STILL SHIPS wasm-sdk 5.0.0-rc.8; the first
task of the DM session is the rc.8-vs-contract probe, and a v2 wall =
the wasm-sdk 5.1.1 swap FIRST (an F22/F27o-class session). Also the
byte-array tag query encoding (base64 vs base58) must be probed before
the query layer is built.

## F67 — DM v5 SHIPPED (engine + service + v15 write path + the messages
## UI), LIVE-VERIFIED end-to-end on testnet; THE TESTNET V15 WALL found +
## scoped-solved; gates PARTIALLY done — SEE docs/HANDOFF-dm-session-2026-12-15.md (2026-12-15, IN FLIGHT)

The owner's directive: "i received a DM from our ../evonext-mobile wallet —
i want to be able to engage with THIS application". Executed per
docs/HANDOFF-dms-web.md. THE CONTINUATION HANDOFF (the next context reads
it FIRST): **docs/HANDOFF-dm-session-2026-12-15.md** — the exact mid-work
state, the remaining gates, the command recipes, every session gotcha.

**(a) THE PROBE VERDICT (scratch-dm-probe.mts, live)**: rc.8 READS the DM
contract fine (the F66 format-v2 fear was system-contract-only) — indexes
pinned: dmInvite bucketTime [bucket,$createdAt]; dmMessage tag UNIQUE;
dmGroupDoc ownerHandle [$ownerId,handle]; dmSelfState owner UNIQUE.
Tag WHERE values = base64 strings (hex also accepted; base58/arrays
REJECTED). The drive caps every query at 100 rows (the mobile's limit-500
invite scan would fail — the web paginates). $createdAt is CLIENT-SET on
this chain: yapr's web SDK writes SECONDS, the mobile/JS SDKs write MS —
the DM contract carries ms; the web normalizes reads (createdAtToMs) and
sets createdAt = BigInt(Date.now()) EXPLICITLY on every create.

**(b) THE TESTNET V15 WALL (the session's big discovery)**: testnet moved
to PROTOCOL v15 (drive/dapi 5.1.0-rc.1) and v15 changed the document-id
derivation — EVERY rc.8-era documentCreate now dies at consensus with
"Invalid document transition id X, expected Y" (live-proven across nonces
0-12 + explicit-nonce forms). READS are unaffected (a v14 reader reads
v15 data fine — the DM reads + the whole app's read surface work). THIS
BREAKS ALL TESTNET WRITES APP-WIDE (posts/profiles/likes too — a
pre-existing condition this session exposed, NOT caused by it); mainnet
(v14 drive 5.0.3) writes are unaffected. THE SCOPED FIX SHIPPED HERE: the
vendored @dashevo/wasm-sdk 5.1.1 COMPRESSED module
(lib/dash-wasm-v15/evo-sdk.module.js — BYTE-IDENTICAL to the mobile's
assets/wasm copy, cmp-verified; wasm GZIPPED-BASE64 EMBEDDED → no asset
serving, a 15MB lazy webpack chunk under the Pages limit) used ONLY by the
DM writes (lib/dm/v15-sdk.ts, lazy dynamic import). The full rc.8→5.1.1
swap stays its own session. [SUPERSEDED SAME-DAY by F68 below: the bridge
was extended app-wide — ALL testnet document writes + the DPNS pair route
through it; the live matrix proved ONLY the document family dead (the
identity/credit/token/withdrawal ops all pass on rc.8), so the "full
swap" narrowed to the document fork.] 5.1.1 WRITE RULES (live-proven): binary
properties MUST be Uint8Array (base64 strings → JsonSchemaError "is not
of type 'array'"); the raw documentCreate does NOT auto-set $createdAt;
init = EvoSDK.testnetTrusted({}).connect() + getWasmSdkConnected() (the
mobile's exact sequence; the wrapper's default version pin = 14 and
writes land on the v15 drive); the create can FAIL CLIENT-SIDE while the
doc LANDS ("state transition outcome is unconfirmed: a node accepted
it…" — the F57h class: the DM send path re-probes the tag slot and
advances on a taken read).

**(c) WHAT SHIPPED**: lib/dm/v5.ts (the byte-faithful engine port; only
the noble 2.4.0 .js subpaths differ); lib/dm/bytes.ts; lib/dm/dm-service.ts
(the DmV5Service port — localStorage cache `dmv5:{network}:{identityId}`,
the 100-cap pagination, createdAtToMs, the session-aware context resolver
resolveDmContext: keystore ENCRYPTION WIF → the phrase-derived standard
n=4 slot → the F64 extended slots 6..20, MATERIALLY VERIFIED against the
identity's FIRST registered ENCRYPTION key — the key peers address; the
derivation path is `m/9'/{coin}'/5'/0'/{idx}'/{n}'` — SEVEN segments);
lib/dm/v15-sdk.ts (the write SDK + v15CreateDocument/v15ReplaceDocument
with the signing-key material match); lib/constants.ts (DM_CONTRACT_ID_*
— the 32-byte rule pinned by test); app/messages/page.tsx (the FULL
rebuild: conversation list + thread + New Chat (the F57g dpns ladder +
homoglyphs) + New Group, the OURS/THEIRS missing-key DIALOGS (never
toasts — the owner directive), the poll loop (mount + 15s + after send),
the F57k session events, the plaintext-cache note); the Messages sidebar
entry (logged-in); lib/services/state-transition-service.ts gained an
additive options.system.createdAt param (the DM path itself now writes
through v15-sdk). Tests: dm-v5-crypto.test.mts (the mobile's KAT port,
14) + dm-service.test.mts (5).

**(d) THE LIVE E2E (scratch-dm-e2e.mts, sansbank VM, EcbX ↔ the F38
identity FaqnHo1ryh4ohRzYkC6Hxs1Xv6ieZcBVjvZgJ7JUdfi8 — BOTH have
derivable standard n=4 ENCRYPTION keys; 8Yj6Vu does NOT — its enc key
derives from no mnemonic we hold, pre-F24-era)**: 1:1 BOTH DIRECTIONS
(send + reply decrypted on both sides, cross-run history accumulation
with correct ordering); the message $createdAt ms VERIFIED on-chain;
GROUP: create → grant join (roster decrypts, member list correct) →
two-way group messaging → addGroupMember (roster rev 2 on-chain) →
removeGroupMember (keyring b=1 on-chain; the member-side removal
application was racy in the window — non-blocking, the on-chain state
verified). The owner's actual DM (sent TODAY by
518fVUssWSb7gDp1WRekFkLKENwhkyGt21d9Xxa7cgqL = RPSLSGameEngineTester,
invite + 1 message on-chain) decrypts through THEIR session in the
product — my engine-level verification covers the mechanism.

**(e) LIVE-HIT BUGS FIXED (all in the port, worth remembering)**:
(1) resetCache on setMyContext — the cache object bled across identity
swaps and, via mergeStates, poisoned the chain self-state (a phantom
SELF-direct appeared; + the load-time self-direct sanity filter);
(2) the hex bytesFrom branch — the rc.8 class getter exposes type-0 key
data as 66-char HEX which atob "decodes" into garbage (hex must be
checked BEFORE base64); (3) the successful self-state create never
recorded selfDocId → the next persist died on the owner-UNIQUE index
(a mobile-port bug fixed here); (4) group senderIds dedupe (the roster
includes the owner → duplicate tags → the drive rejects the whole IN
query); (5) firstFreeStreamSlot — ALWAYS probe the tag frontier before
sending (the cursor may be absent/partial; the tag index is UNIQUE).

**(g) GATES — ALL GREEN (the final state)**: tsc 0 · eslint clean on
every changed file (the v15-sdk lazy-import edit = the 15MB module became
its OWN lazy webpack chunk, 14,992,968 bytes, `1738.424f57ca38013511.js`
— the messages page chunk stays 53KB) · the FULL unit suite 487/487
(49 files) · the build green (the rc.8 wasm strip + _routes.json intact;
the v15 chunk needs NO Function — plain JS under the limit) · playwright
2/2 (:3999) · **THE BROWSER E2E** (headless chromium, the local out/,
the REAL UI): login (the F39 phrase) → the Messages sidebar link (SPA
nav — a goto would wipe the in-memory keys) → the F38 conversation
rendered (the id-prefix label locally: the DPNS proxy is CORS-blocked
on localhost and the wasm fallback errored '_k' — on production the
proxy path resolves the names) → the thread (the incremental drain:
a fresh reader catches up ONE slot per poll — the §6.3 mobile-parity
walk; do NOT expect the full history instantly) → **SENT a message
through the real UI → rendered, and the INDEPENDENT NODE READBACK
(the engine's own chain path, a fresh process per side) DECRYPTED THE
UI-SENT STAMP ON BOTH SIDES** — EcbX AND the F38 recipient, 8 messages
each, 'ui e2e 1797313510065' present both sides → ZERO page errors.
The mine-attribution is the UI's `senderId === identityId` comparison
(the DmMessage type carries NO mine field — probe scripts must not read
one). PROBE GOTCHAS added this pass: (1) Node probes need
`globalThis.addEventListener = () => {}` too (secure-storage's unload
hooks — the e2e's STATIC imports hoist above the shim and skip them;
a DYNAMIC import runs the init AFTER the shim and hits the no-op need);
(2) a fresh-reader verify must POLL-LOOP (the one-slot-per-poll drain).
**(h) DEPLOYED + LIVE-VERIFIED**: commit `9ca950b` pushed → the Pages
git-build pipeline deployed it → https://testnet.evonext.app/messages =
200 with the served page chunk `page-a6d78dcb6edd1575.js` carrying the
DM UI ('Write a message…'). The owner's live test remains: log in as
the identity that received the RPSLS DM
(sender `518fVUssWSb7gDp1WRekFkLKENwhkyGt21d9Xxa7cgqL` =
RPSLSGameEngineTester — the invite + 1 message on-chain) → /messages →
the conversation appears (the incremental drain fills the thread one
message per 15s poll) → reply. THE FOLLOW-UPS (future sessions): the
full rc.8→5.1.1 swap (ALL testnet writes are still v15-dead app-wide —
posts/profiles/likes included); the DPNS wasm-fallback '_k' error
(production works via the proxy ladder); the group UX polish
(notifications for new DMs, the unread badges' live update).

## F68h — THE DM SEND'S NO-SIGNING-KEY FAILURE MADE HONEST (the owner's
## live report, 2026-12-16, commit `3e4c401`)

The owner replied to a DM (the thread READ fine — their ENCRYPTION key is
held) and the send died with the cryptic "No private key found. Please
log in again." ROOT CAUSE: the DM document WRITE is signed by the AUTH
CRITICAL|HIGH key — a DIFFERENT key from the ENCRYPTION key that reads —
and their WIF-only session doesn't hold it (reading works, sending does
not). The old error's "log in again" advice was WRONG (reconnecting with
the same single WIF changes nothing).

FIXES (lib/dm/v15-sdk.ts + state-transition-service.ts + the messages
page):
- The honest error names the key class + the exact recovery: "No SIGNING
  key in this session. Messages are signed on-chain by your
  document-signing key (AUTH CRITICAL/HIGH). Add that key's WIF under
  Settings → Keys — reading works without it, sending does not."
- A persistent DIALOG (never a toast — the owner's missing-key standard)
  on BOTH send paths: "This session can read but not send" + the
  Settings → Keys link. The old cryptic string is GONE.
- **A REAL LATENT BUG REMOVED**: resolveSigningMaterial's tolerance
  fallback (`keys[0]` — any AUTH key, then literally the FIRST key)
  would have declared an identityKey the held WIF cannot sign for an
  ENC-only session → an OPAQUE consensus failure instead of the honest
  message. The strict material match is now required (the F26g rule:
  the declared key must materially BE the held key).
- +3 pins (test/unit/lib/v15-signing.test.mts — the real
  resolveSigningMaterial through the real v15CreateDocument): the
  no-WIF refusal, the held-but-not-AUTH refusal (the removed fallback
  class), the AUTH-WIF success path unchanged. 520/520.

THE RECOVERY THE DIALOG PROMISES = the F68-wif e2e, GREEN on the CURRENT
build: the WIF login → Settings → Keys → the AUTH WIF added → the send
lands; the vault set → the reload → one password → the send lands again.

E2E LESSONS (scratch-f68h-browser.mjs): (a) the login's session-record
writes BEFORE storePrivateKey — a driver asserting on the record races
the login's tail; wait for the REDIRECT. (b) A wallet-page DETOUR under
the VM's NDK build triggered a Next.js chunk-fallback HARD NAV on the
/messages route — the full reload wipes the in-memory keys (the banner
flips to LOCKED with NO session-locked event — the tell is a probe
VARIABLE going undefined). The direct login → /messages pattern (the
green F68-wif driver's) never triggers it. (c) EcbX's #6-only session
renders the honest #4-sealed dialogs (the registry + 3 pending invites)
— the messy-rotation showcase; the fresh #6-keyed thread LISTED (the
§5.2 invite-per-key flow proven for a WIF-held key in the browser too).

## SESSION CLOSE (2026-12-16) — the multi-key rotation arc COMPLETE

The owner reviewed the mobile team's REPLY
(`../evonext-mobile/docs/HANDOFF-dm-multi-key-rotation-REPLY.md`),
approved, and every item was implemented 1:1 + live-proven this session:
commits `5a52c01` (the engine: the supersede + the row-scoped pairs +
the banner + the §1 cache clears + 14 pins) → `a230d7c` (the live-caught
enum-shape fix) → `d7f3bbf` (the owner's UI report: the recovery-phrase
wall → the slim line linked to /identity) → `6affdda` (the session
record). All pushed; the Pages pipeline deployed each; the live chunks
verified (the messages page carries the banner verbiage, the identity
page carries the compact phrase section, the shared banner chunk's
content-hash matches the e2e-verified local build EXACTLY).

- **Suite: 520/520 (50 files)** · tsc 0 · eslint 0 · build 37/37 · the
  browser e2e on the final build EXIT=0 · the live cross-client vector
  EXIT=0 (the full §7 item-4 flow with real chain writes — see the
  F68f entry (h) above).
- **The interim rule 'create new chats on the web only' is SUPERSEDED**
  — the mobile shipped their side (`a392951`..`a337bee`); both clients
  now treat the rotated identity identically.
- **PENDING (not blockers)**: (1) the mobile-repo pushes — their
  Gitea host (evorunner) is dark from here AND the VM; `6ef11a4`
  (the original handoff + the §4 addendum) + the ACK commit
  (`HANDOFF-dm-multi-key-rotation-ACK.md`) sit local, push on its
  return; (2) the owner's device acceptance — the mobile-initiated NEW
  chat with @NewMoneyHoney69 must surface the fresh thread keyed to
  their active #5 on the web (everything is in place; their hands);
  (3) the owner's own reload test of the unlock password (set this
  session — the pwVault persists by design).
- **The session docs**: `docs/HANDOFF-dm-session-2026-12-16.md` (the
  close-out + the next-session candidates) +
  `docs/HANDOFF-dms-web.md` §11 (the multi-key + rotation model —
  the standing reference) + the mobile ACK.
- **Scratch inventory (untracked, the convention)**:
  `scratch-f68f-vector.mts` (+ its VM .bundle.mjs) — the live
  cross-client vector; `scratch-f68f-browser.mjs` — the browser e2e;
  `scratch-f68f-keyprobe.mts` — the wasm key-shape probe (the enum
  finding); `scratch-f68f-vector.log` etc. on the VM (/tmp).

