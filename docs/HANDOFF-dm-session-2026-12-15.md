# THE DM SESSION HANDOFF (2026-12-15) — CLOSED
# (was the mid-work continuation doc; the session COMPLETED the same day)

**The mission (the owner's words):** "i received a DM from our
../evonext-mobile wallet — i want to be able to engage with THIS
application. please review their work and begin the orchestration of
one-on-one and group DMs."

**SESSION CLOSED 2026-12-15 — ALL GATES GREEN, DEPLOYED, PRODUCTION-
VERIFIED.** The permanent record is AGENTS.md F67 (the feature) + F68
(the follow-up mission: the same v15 wall resolved app-wide — the
lib/dm/v15-sdk.ts bridge this session built was extended to carry ALL
testnet document writes + the DPNS pair; see AGENTS F68 for the live
matrix). The original plan doc is docs/HANDOFF-dms-web.md. The sections
below are the historical continuation state, kept for the operational
detail (the gotchas, the probe recipes, the e2e findings).

---

## 1. EXACTLY WHERE THE WORK STANDS

### SHIPPED (code complete, live-verified):
- `lib/dm/v5.ts` — the byte-faithful engine port (only the noble 2.4.0
  `.js` subpaths differ from the mobile file).
- `lib/dm/bytes.ts` — base64/bytes/WIF helpers (+ the hex-safe reading
  rule lives in dm-service).
- `lib/dm/dm-service.ts` — the DmV5Service port (reads via the rc.8
  compat `get_documents`; writes via v15-sdk; localStorage
  `dmv5:{network}:{identityId}`; 100-cap pagination; createdAtToMs;
  resolveDmContext; resetCache; the self-heal self-direct filter;
  firstFreeStreamSlot; the dedupes).
- `lib/dm/v15-sdk.ts` — the LAZY (dynamic-import) 5.1.1 write SDK:
  `getV15Sdk()` + `v15CreateDocument` / `v15ReplaceDocument`.
  [F68 same-day: extended with `v15DeleteDocument` + the DPNS pair +
  the `system.createdAt` pass-through — now the APP-WIDE testnet write
  bridge (stateTransitionService + dpns-service + registrar-manager all
  route through it); AGENTS F68.]
- `lib/dash-wasm-v15/` — evo-sdk.module.js (15MB compressed, byte-identical
  to the mobile's), wasm_sdk.d.ts (the raw types),
  evo-sdk.module.d.ts (the module declaration + the EvoSDK wrapper types).
- `lib/constants.ts` — DM_CONTRACT_ID_TESTNET
  'B99itHbjKjqms59TDU7AV5wJ7vBqLL3vup4n5XyrajEd' + MAINNET ''.
- `lib/services/state-transition-service.ts` — +additive
  `options.system.createdAt` param (the DM path itself no longer uses it).
- `app/messages/page.tsx` — the FULL rebuild (was a Vue-era mock).
- `components/layout/sidebar.tsx` — the Messages nav entry (logged-in).
- Tests: `test/unit/lib/dm-v5-crypto.test.mts` (the mobile KAT port, 14)
  + `test/unit/lib/dm-service.test.mts` (5).

### LIVE-VERIFIED (scratch-dm-e2e.mts, run on the sansbank VM):
- 1:1 BOTH DIRECTIONS: EcbX ↔ F38 (FaqnHo1ryh4…): send + reply decrypted
  on both sides; cross-run history accumulates with correct ordering
  (5 messages seen in the thread).
- Message `$createdAt` = ms verified ON-CHAIN (1797309897664).
- GROUP: create → grant-join (roster decrypts, members correct) →
  two-way group messaging → addGroupMember (roster rev 2 on-chain) →
  removeGroupMember (keyring b=1 on-chain; the member-side apply was
  racy in the wait window — re-verify in the next run, non-blocking).
- The probe artifacts on-chain (all SELF-HEALED or harmless): EcbX's
  dmSelfState CEPian2Y (garbage blob replaced by the real state ✓),
  F38's dmSelfState AbWbJ76t (same ✓), a few probe dmMessages
  (tag 0x5a×16 etc. — inert).

### DONE (the continuation pass, 2026-12-15 — ALL GATES GREEN):
1. ~~Re-verify the gates~~ ✓ tsc 0 · eslint clean · **487/487 (49
   files)** after the lazy-import edit (one more tsc fix on the way: the
   `signer: IdentitySigner` return type → `any`).
2. ~~The build~~ ✓ green on the sansbank VM: the rc.8 wasm strip +
   _routes.json intact; **the 15MB v15 module = its OWN lazy chunk**
   (1738.424f57ca38013511.js); the messages page chunk = 53KB; NO
   Function needed (plain JS under the limit).
3. ~~Playwright~~ ✓ 2/2 (:3999).
4. ~~The browser e2e~~ ✓ **THE FULL PRODUCT FLOW**: login → the Messages
   sidebar → the F38 conversation → **SENT through the real UI → the
   independent Node readback DECRYPTED the stamp on BOTH sides** (EcbX +
   the F38 recipient, 8 messages each, zero page errors). Fresh readers
   catch up ONE SLOT PER POLL (§6.3 mobile-parity) — poll-loop in probes.
5. ~~Commit + push~~ ✓ **commit `9ca950b`** pushed → the Pages
   git-build DEPLOYED it → **https://testnet.evonext.app/messages = 200**,
   the served chunk `page-a6d78dcb6edd1575.js` carries the DM UI.
6. **The owner's live test remains**: log in AS THE IDENTITY THAT
   RECEIVED the RPSLS DM (sender
   `518fVUssWSb7gDp1WRekFkLKENwhkyGt21d9Xxa7cgqL` = RPSLSGameEngineTester
   — the invite + 1 message are ON-CHAIN) → /messages shows the
   conversation → REPLY. The mobile↔web direct exchange = owner-device
   verification (the engine is byte-identical; both sides read the same
   chain docs).

### BROWSER-E2E FINDINGS (the continuation pass):
- The conversation items are `<button>`s with `<span>` labels — a
  driver clicking `<p>` never fires. Locally the DPNS proxy is
  CORS-blocked (localhost origin) and the wasm-native fallback errored
  the cryptic '_k' — the items show the identity-id PREFIX
  ('FaqnHo1ryh…'); on production the proxy resolves the real names.
- THE DRAIN: a fresh browser lists conversations as soon as the
  self-state decrypts, but the THREAD fills in one message per poll
  (15s) — protocol design (§6.3), not a bug. Probe scripts must
  poll-loop (the scratch-dm-ui-verify.mts pattern: up to 40 polls).
- The DmMessage type has NO `mine` field — the UI derives it
  (`m.senderId === user.identityId`, page :516); probes reading
  `m.mine` get undefined (my first readback mislabeled everything).
- Node-probe shims: window=globalThis AND `addEventListener = no-op`
  (secure-storage's unload hooks; static imports hoist above the shim
  and skip them, dynamic imports run after and need the no-op).

---

## 2. THE TESTNET V15 WALL (the session's key discovery)

- **Testnet = protocol v15 NOW** (drive/dapi 5.1.0-rc.1, tenderdash
  2.0.0-dev.3 — via `sdk.getProtocolVersionUpgradeState()`).
- **EVERY rc.8-era documentCreate FAILS on testnet**: "Invalid document
  transition id X, expected Y" (the id commits to the identity contract
  nonce; v15 changed the derivation — proven across nonces 0-12 AND the
  explicit `identityContractNonce` DocumentOptions form). This breaks
  posts/profiles/likes too — a PRE-EXISTING app-wide testnet condition
  this session exposed. MAINNET (drive 5.0.3, v14) writes are unaffected.
- **Reads are fine** (rc.8 reads v15 data — the DM reads + the app's
  whole read surface verified).
- **The scoped fix**: the vendored 5.1.1 (the compressed module) for the
  DM WRITES only. The full rc.8→5.1.1 swap = its own future session
  (it would fix the app-wide testnet write breakage).

### 5.1.1 WRITE RULES (live-proven, all in lib/dm/v15-sdk.ts):
- Init: `EvoSDK.testnetTrusted({}).connect()` → `getWasmSdkConnected()`
  (the mobile bridge's exact sequence; the default version pin = 14 and
  writes LAND on the v15 drive).
- Binary properties MUST be `Uint8Array` (base64 strings → JsonSchemaError
  "is not of type 'array'" — BOTH the raw and compressed builds; the
  on-chain bytes are identical either way).
- The raw 5.1.1 does NOT auto-set `$createdAt` — set
  `document.createdAt = BigInt(Date.now())` explicitly (ms; the DM
  timeline rides ms).
- The create can FAIL CLIENT-SIDE while the doc LANDS
  ("state transition outcome is unconfirmed: a node accepted it or may
  have received it; reconcile the original operation…") — the DM send
  path handles it by RE-PROBING the tag slot (firstFreeStreamSlot): a
  slot that reads TAKEN after our refused attempt = our doc landed.

---

## 3. THE CHAIN FACTS (the DM contract)

- `B99itHbjKjqms59TDU7AV5wJ7vBqLL3vup4n5XyrajEd` — 32 bytes ✓ (test-only;
  mainnet NOT deployed). Doc types: dmInvite / dmMessage / dmGroupDoc /
  dmSelfState. Schema minimums: message body ≥ 156 bytes (iv+128-class+
  tag); invites: bucket/epk(33)/check(16); groups: handle(10)/blob.
- Indexes: dmInvite bucketTime [bucket,$createdAt]; dmMessage **tag
  UNIQUE**; dmGroupDoc ownerHandle [$ownerId,handle]; dmSelfState
  **owner UNIQUE** (one per identity).
- Query encoding: tag/binary WHERE values = base64 STRINGS through rc.8
  (hex also accepted; base58 + nested arrays REJECTED). **Every query
  capped at 100 rows** — paginate (startAfter = the last $id).
- `$createdAt` is CLIENT-SET: yapr web writes SECONDS, the mobile/JS SDKs
  write MS. The DM docs are ms. The web normalizes reads
  (`createdAtToMs`: <1e12 → ×1000) and writes ms explicitly.
- The on-chain DM docs: 2 invites by third parties (yapr-pv15 2026-11-14;
  RPSLSGameEngineTester TODAY) + 37 messages (34 yapr-pv15, 2 other,
  1 RPSLS TODAY) + the e2e's artifacts.

## 4. THE IDENTITY/KEY FACTS

- The DM key = the identity's FIRST registered ENCRYPTION key
  (purpose 1, ECDSA_SECP256K1, the 33-byte compressed key) — peers address
  IT (ECDH requires your private key to BE that key's).
- The standard derivation: `m/9'/{coin}'/5'/0'/{idx}'/{n}'` — n=4
  ENCRYPTION (SEVEN path segments — dropping the /0'/ breaks it).
  resolveDmContext: keystore ENCRYPTION WIF → phrase n=4 → the F64
  extended slots (6..20), MATERIALLY VERIFIED vs the first registered.
- EcbX (EcbXLyhWeMB3BLmpVk1sWgtwQjUzaFASwhL3ShxXqdVa): enc key id 4 =
  the derived n=4 ✓ (probe-proven material match). 8Yj6Vu's enc key
  (id 4, 0383ae27…) derives from NO mnemonic we hold (pre-F24-era) —
  use EcbX + the F38 identity FaqnHo1ryh4ohRzYkC6Hxs1Xv6ieZcBVjvZgJ7JUdfi8
  (enc 02957a39… = derived n=4 ✓) for the e2e parties.
- RPSLSGameEngineTester (the DM sender) has enc keys at ids 2 AND 8 —
  the FIRST (id 2) is what peers address; its wallet derives n=4
  (mobile-side quirk of non-standard identities; not our problem).

## 5. THE ENVIRONMENT + RECIPES (this session's)

- **evorunner DARK all session** ("No route to host"). **The sansbank VM**
  (ssh sansbank, 127.0.0.1:2223, node 24.20.0, `corepack pnpm` 11.21.0)
  carried EVERYTHING (CPU policy). The repo sync lives at
  `~/evonext/web` (rsync'd, --delete, excluding node_modules/out/.git).
- **esbuild on the VM** (the pshenmic .plist bundling wall):
  `node_modules/.pnpm/esbuild@0.27.2/node_modules/esbuild/bin/esbuild
  <file> --bundle --platform=node --format=esm --packages=external
  --outfile=<file>.bundle.mjs` — `--packages=external` is REQUIRED
  (bundling pshenmic-dpp chokes on its native .plist payloads).
- **THE NODE-PROBE SHIM RULE (cost real time)**: in Node probes,
  `globalThis.window` MUST BE `globalThis` ITSELF
  (`window === globalThis`) — the wasm's RNG (js-sys global() →
  window.crypto) reads `window.crypto`; a PARTIAL window shim hides
  Node's webcrypto → "from_entropy failed: Web Crypto API is
  unavailable" PANIC. The F46 probe's shim set ONLY localStorage (no
  window) and worked; my first e2e shim set a partial window and died.
- **rsync WITH MULTIPLE SOURCES FLATTENS** (the F64 lesson — HIT AGAIN):
  always one source dir per rsync with the full destination path.
- **The e2e harness**: `scratch-dm-e2e.mts` (repo root, untracked) —
  seeds BOTH identities' AUTH WIFs + mnemonics into the shimmed
  secure-storage, initSync's the rc.8 wasm, runs resolveDmContext for
  both, then the full 1:1 + group flow with waitFor-loops (10s intervals,
  generous windows — testnet blocks). The localStorage shim is
  PER-PROCESS (each run = fresh local state; the chain state persists).
- **setup.ts's zeroed RNG** breaks noble modRandom (deterministic
  "random" keys!) and createInvite's internal randomBytes — the test
  suites use a sha256-counter scalar source + explicit
  ephemeralPrivateKey (the F29 explicit-rand rule).
- The wasm d.ts notes + the probe logs live in the scratch-dm-* files
  (untracked, both host + VM).

## 6. THE SESSION GOTCHAS (one-liners)

- The v15 module has NO default export (ensureInitialized/initSync/start
  instead) — the init is the EvoSDK wrapper, not `init()`.
- `Buffer.from(hexString)` on a wasm-derived publicKey gives the HEX OF
  THE ASCII — publicKey comes back as a hex STRING from the wasm
  derivations; compare as strings or via wifToPublicKey (bytes).
- dmMessage CANNOT be queried by $ownerId (the tag index is the only
  one) — probe by tag; bare limit-only queries DO work.
- The v15 read path REJECTED the base64 tag-in where on the v15 reader
  (Uint8Array needed there too? — unprobed; the reads stay on rc.8
  which accepts base64 — do NOT move DM reads to v15 without re-probing).
- The e2e asserts must be HISTORY-AWARE (re-runs accumulate thread
  history — assert on the run's unique stamp, not "the last message").
- The F38 self-state doc was garbage-sealed by an early probe → the
  engine's loadSelfStateFromChain catch handles it (falls back) and the
  next persist REPLACED it (selfDocId adoption + revision bump) ✓
  self-healing proven.
