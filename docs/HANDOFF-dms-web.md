<!-- docs/HANDOFF-dms-web.md -->

# THE WEB DM v5 HANDOFF — one-on-one + group DMs in evonext-app
# (written 2026-12-14, after the owner's live testnet success)
#
# STATUS 2026-12-15 (the F67 session): IMPLEMENTED + LIVE-VERIFIED —
# see AGENTS.md F67 + docs/HANDOFF-dm-session-2026-12-15.md. §5 below is
# ANSWERED: the format-v2 wall is system-contract-only (rc.8 READS the DM
# contract fine — the probe passed); the REAL wall was testnet's move to
# PROTOCOL v15, which kills every rc.8 documentCREATE (id-derivation
# change) — solved scoped with the vendored 5.1.1 compressed module for
# the DM writes only.
#
# STATUS 2026-12-15 (F68, same day): THE WALL RESOLVED APP-WIDE — the
# lib/dm/v15-sdk.ts bridge now carries ALL testnet document writes
# (stateTransitionService create/update/delete = posts/likes/follows/
# bookmarks/profiles) + the DPNS availability/register pair + the
# registrar's DPNS step; the live matrix proved ONLY the document family
# dead (identity/credit/token/withdrawal ops all pass on rc.8); MAINNET
# (v14) untouched 1:1. Messages ALSO joined the MOBILE footer (the
# desktop sidebar carried it since F67). See AGENTS.md F68 for the full
# matrix + the production e2e record.
#
# STATUS 2026-12-16 (F68b-F68g, the multi-key arc — COMPLETE): the WIF-
# first session model + the multi-key DM engine + the disabled-key
# rotation story SHIPPED ON BOTH PLATFORMS and LIVE-PROVEN: the mobile
# team's `docs/HANDOFF-dm-multi-key-rotation-REPLY.md` (their commits
# a392951..a337bee) was implemented 1:1 on web (`5a52c01` + `a230d7c` +
# `d7f3bbf`) and the §7 item-4 cross-client vector ran LIVE with real
# chain writes (EXIT=0). The owner's standing interim rule “create new
# chats on the web only” is SUPERSEDED — both clients now treat the
# rotated identity identically. §11 below = the multi-key model + the
# rotation rules (the next session's reference). See AGENTS.md
# F68b-F68g for the full record.

**The mission:** implement DMs in the WEB app (1:1 + groups) on the
same on-chain engine the MOBILE app just shipped (DM v5), so the owner
can view, in the browser, the messages they sent from another identity.

**The owner's live proof this session:** they added an ENCRYPTION key to
their identity through the web's F64 Identity Manager
(`/identity` — "THE ENCRYPTION ADDED SUCCESSFULLY! AND IT UNLOCKED DMS"),
then sent a DM. An identity WITHOUT a registered ENCRYPTION key can
neither send nor receive DMs — the whole flow keys off it.

---

## 1. The authoritative references (READ IN THIS ORDER)

1. **The mobile engine (COPY THIS FILE — it IS the spec)**:
   `/Workspace/sansbank/evonext-mobile/src/lib/dm/v5.ts` (873 lines) —
   the byte-faithful port of yapr's `lib/dm/` (yappr master 8ab44f7),
   §-annotated against the protocol design doc
   (**yapr repo `docs/DM_V5.md`** — the yapr repo is NOT on this host;
   the §-references inside v5.ts are the local spec). The web can adopt
   this file NEAR-VERBATIM: the mobile's only deltas are noble-lib
   choices, and the web ALREADY SHIPS all three (`@noble/ciphers`,
   `@noble/curves`, `@noble/hashes` — all 2.4.0 in package.json).
2. **The mobile service layer (the op surface to port)**:
   `/Workspace/sansbank/evonext-mobile/src/services/DmV5Service.ts`
   (1,184 lines) — poll/scan/send/groups + the local cache model.
3. **The mobile session records** (their repo):
   - `docs/HANDOFF-session-2026-12-14-sdk-dmkeys-dashqt.md` — the SDK
     5.1.1 bump + the missing-key UX directives (§2 below).
   - `AGENTS.md` → "DM v5 (2026-12-13, commit 89510d0)".
   - `src/screens/ChatScreen.tsx` + `src/screens/CommunityCenterScreen.tsx`
     (the UX shapes) + `src/config/platformContracts.ts` (the registry).

## 2. The contract + the doc types

- **Contract (testnet): `B99itHbjKjqms59TDU7AV5wJ7vBqLL3vup4n5XyrajEd`**
  (the registered `dm` contract, swapped from the v3 `J7MP9YU1…`).
  **Mainnet: NOT deployed** (the registry carries `dm: null`).
- **Four document types**: `dmInvite`, `dmMessage`, `dmGroupDoc`,
  `dmSelfState`.
- The engine is **network-aware + identity-scoped**: one context per
  `{identityId, network}`; the self-state doc is per-identity.

## 3. The protocol at a glance (from v5.ts — the §-map)

- **kdf**: `HKDF-SHA256(ikm, salt="yappr/dm/v5", info=label\0||fields)`,
  32 bytes; `weekOf(ms) = floor(ms / 604_800_000)`.
- **keys (§4.2–4.4)**: 1:1 = ECDH + both identity ids mixed →
  `{gid(10B), key}`; groups = owner-side `deriveGroupId(selfRoot, n)`
  + `deriveGroupSecret(ownerEncPriv, gid)` → base/ratchet/epoch keys
  (`ratchetKey(prev, b, r)` — forward secrecy), `keyCheck` 8B.
- **padding/seal (§4.5)**: `FIELD_MAX = 5120`, message size classes
  128…4096; `sealPadded/openPadded` = AES-256-GCM.
- **invite (§5.1)**: first contact = a `dmInvite` doc; bucketed by the
  RECIPIENT id (`bucketFor`), `MAX_BUCKET_LEVEL = 2`; the recipient
  scans their own buckets; `isInviteForMe` proves it via ECDH check
  (EPK 33B, check 16B) — the sender is NOT in the clear.
- **streams (§6.1)**: per-SENDER weekly streams; slot `(w, j)`;
  `tag(16B) = messageTag(streamKey, w, j)` is the on-chain INDEX — the
  recipient queries `['tag','in',[…]]` pages of 100 and advances the
  cursor only on hits (§6.3 DRAIN). `prev` back-links (12B) chain the
  slots. `MessageType`: TEXT 0x01, LEAVE 0x02, GRANT 0x05.
  `directOwnerId()` = the all-zero identity id (1:1 "owner").
- **groups (§5.2–5.4, §6.2, §6.4)**: roster + keyring `dmGroupDoc`s by
  10-byte handle (`rosterHandle(gid)`, `keyringHandle(gid, b)`); member
  slots (32B, 8..128 slots), ≤100 members, `MAX_EPOCH_LOG 16`;
  **add = roster replace THEN grant; remove = keyring THEN roster**;
  grants travel as 0x05 messages on the owner's 1:1 stream with the
  member.
- **self-state (§5.5)**: ONE encrypted `dmSelfState` doc per identity —
  the cross-device state (directs, groups, blocks, settings, read
  cursors), sealed to `deriveSelfRoot(encPriv)`, split across up to 3
  fields; loaded on boot, saved on change.
- **mobile v1 documented skips** (parity decisions, keep or port):
  deletion sweep/retention (§5.6), blockFollow inheritance, §9 full
  rescan recovery, §6.3 full epoch-log walk.

## 4. The service contract (port `DmV5Service` → the web)

- **Context**: `setMyContext({identityId, encWif, signWif, signKeyId})`
  — the ENCRYPTION WIF (message crypto + self-state) and an
  AUTHENTICATION CRITICAL|HIGH WIF (document signatures, via the proven
  `stateTransitionService.createDocument` path).
- **Key derivations (web parity ALREADY EXISTS)**: the standard layout
  `m/9'/{5|1}'/5'/0'/{idx}'/{n}` — n=4 ENCRYPTION/MEDIUM
  (ECDSA_SECP256K1 raw), n=1/2 AUTH CRITICAL/HIGH. The web's
  `lib/wallet-manager.ts` derives these; the F64 `lib/identity-keys.ts`
  + `lib/session-keys-store.ts` resolve in-session WIFs
  (`getSessionWifForPurpose`) for WIF-only sessions.
- **`peerEncryptionKey(identityId)`**: the peer's REGISTERED ENCRYPTION
  public key = the identity's publicKeys entry with
  `type === 0 (ECDSA_SECP256K1) && purpose === 1 (ENCRYPTION)` — the
  33-byte COMPRESSED key. On the web, `normalizeKeyDetails` already
  surfaces this (`rawKeyHex`, F57g) — reuse the identity read ladder.
- **poll() = single-flight**: `scanInvites` (dmInvite buckets) +
  `pollGroups` (roster/keyring docs + grants) + `pollStreams`
  (the tag-'in' queries). Run on inbox mount / a timer / after a send.
- **Local cache** (mobile: AsyncStorage → web: localStorage, keyed
  `dmv5:{network}:{identityId}`): the sealed self-state, `streamCur`
  (per-streamKey newest {w,j}), `threads` (last 200 decrypted messages
  per gid — PLAINTEXT, same as the mobile's AsyncStorage; a product
  call to revisit), `ownedGroups`, `memberRosters`. The in-memory keys
  NEVER persist (the F57 model).
- **Ops**: `getOrCreateConversation` (invite + keys), `sendMessage` /
  `sendGroupMessage` (j = cursor+1 on the sender's stream),
  `createGroup` / `addGroupMember` / `removeGroupMember`, `markAsRead`,
  `getConversations`, `getMessages`.

## 5. THE #1 RISK — the web's wasm SDK vs the format-v2 drive

The mobile PROVED (their 2026-12-14 handoff §1): **rc.8-era SDKs
hard-reject `DataContractInSerializationFormat` v2** ("allowed Range
{min:0,max:1}, found: 2") at proof verification — they had to bump
`@dashevo/evo-sdk` rc.8 → **5.1.1** on-device. **The web still ships
the vendored wasm-sdk `5.0.0-rc.8` (`lib/dash-wasm/`)** — the same
class of reader.

**FIRST TASK of the new session**: live-probe the web's rc.8 against
the DM contract on testnet — `getDataContract('B99itHbj…')` + one
`getDocuments` per type. If it hard-rejects v2, the web needs the
**wasm-sdk 5.1.1 swap FIRST** (an F22/F27o-class migration: the whole
`lib/dash-wasm/` dist + `compat.ts` surface re-verified — budget a
session for it; do NOT attempt DMs through a broken reader).

## 6. The UI plan (the web surfaces)

- **`app/messages/page.tsx` EXISTS but is a 359-line Vue-era MOCK**
  (hardcoded conversations) — rebuild it as the DM home: the
  conversation list (directs + groups from the self-state + the
  unread/last-message), a chat view (the thread), New Chat (username
  via the F57g dpns ladder or raw identity id), New Group
  (owner flow). `withAuth` + the sidebar shell + the
  `h-screen overflow-y-scroll` main column (the F64 scroll rule).
- **The missing-key UX (owner directives, from the mobile handoff)**:
  a send against a missing ENCRYPTION key = a **bottom-sheet-equivalent
  dialog, NEVER a toast**, EXPLICIT about whose key is missing:
  OURS → "Your identity needs an encryption key" + **Add Encryption
  Key → `/identity`** (the F64 manager does this TODAY, live-proven);
  THEIRS → "You CANNOT communicate with this identity until an
  ENCRYPTION key is added to it — only that identity's owner can" +
  View Identity (read-only) + Close.
- **Session requirements**: a phrase session derives BOTH keys; a
  WIF-only session needs the ENCRYPTION + AUTH WIFs loaded
  (Settings → Keys / the unlock banner). Surface this in the empty
  state.
- **THE POST-REFRESH UX — THE WIF-FIRST MODEL (the owner's correction
  2026-12-15: "WE DO NOT HAVE A SEED PHRASE — individual private keys,
  activated individually"; live-proven end-to-end the same day)**: a
  page refresh wipes the in-memory key material BY DESIGN (the F57b
  memory-only model). The recovery for an individual-keys user:
  (1) reconnect on /connect with ANY registered private key (the
  Private Key tab — the identity is auto-discovered, no id, no phrase);
  (2) /messages' dialog now routes PER STATUS: "Activate Encryption
  Key" → /settings?section=keys (the F68 deep link) — add each needed
  key's WIF there (the Key Manager validates + material-matches every
  one against the identity's registered keys); a session that wants a
  NEW registered key with no phrase uses /identity (F64 generates a
  fresh RANDOM key and shows its WIF once — THE ONLY backup, copy it);
  (3) SET THE UNLOCK PASSWORD on the banner ONCE — the vault wraps the
  whole activated key set, so every future reload is ONE password and
  every key comes back. DMs need exactly TWO keys in-session: the
  ENCRYPTION key (encrypt/decrypt) + an AUTH CRITICAL|HIGH key (signs
  the on-chain message document — the connect-submitted WIF counts).
  LIVE-PROVEN: WIF-only login → activate the enc WIF → SEND #1 → vault
  password → full reload → ONE password unlock → SEND #2 — both stamps
  decrypt on both sides, zero page errors.
  (A recovery-phrase session — if the user HAS one — derives
  everything automatically; the phrase is ONLY genuinely required for
  the seed-derived wallet FEATURES: the Transparent/Shielded receive
  addresses, the shielded balance — NOT for DMs or social writes.)
- **Navigation** (the owner's live question): the Messages entry = the
  DESKTOP left sidebar (between Wallet and Notifications) AND the MOBILE
  bottom footer (F68; grid-cols-5). The page is withAuth-gated.

## 7. "View the message I sent from another identity"

The 1:1 conversation is ONE gid (sorted id pair → ECDH), and the
stream scan queries BOTH senders (`wantFor(..., senders: [me, peer])`).
So: **log in AS the sending identity on the web** (its ENCRYPTION key
in-session), open the conversation with the recipient — the engine
decrypts the outbound messages exactly like the inbound ones. No
special "sent items" surface exists or is needed; the thread IS the
history. (The message the owner sent post-key-add is already on-chain
in the DM contract's streams — the web will render it as soon as the
engine + the contract read work.)

## 8. Gotchas pinned (from this repo's records — all apply)

- **Byte-array query encoding**: the mobile sends the tag values as
  **base64** through its bridge (`bytesToBase64`). The web's compat
  `get_documents` JSON-stringifies where clauses; identifier fields
  take base58 STRINGS (F26n) but `tag` is byteArray16 — **pin the exact
  accepted encoding with a live probe before building the query layer**
  (the F51a probe pattern), or the sync silently returns nothing.
- The wasm-glue-before-load class (F56d/F63b): every wasm-touching
  entry point guards on engine readiness.
- The documentCreate path = the proven
  `stateTransitionService.createDocument` (CRITICAL|HIGH AUTH key).
- The DM docs carry BINARY fields (body/tag/epk/check/roster/keyring) —
  the F26n "not an array of bytes" class: construct via the wasm
  documentCreate with the SDK-accepted binary field form (probe first).
- Testnet block times are irregular — the post-verify poll pattern
  (F57h) for every write; the invite/stream reads are eventually
  consistent by design.
- `dpnsNormalizeLabel` homoglyphs (F57g: o→0, i→1, l→1) for username
  lookups in New Chat.

## 9. The verification bar (the F51b/F54 standard — live on testnet)

1. The rc.8-vs-v2 probe (§5) — the gate for everything.
2. 1:1: identity A ↔ B, both with ENCRYPTION keys (add via
   `/identity`), BOTH directions, decrypted on both sides.
3. **The interop proof**: a message sent from the MOBILE app must
   decrypt in the WEB app and vice versa (the same contract, byte-
   identical engine — this is the strongest possible test).
4. Groups: create (owner) → add member → group message → remove member
   (the ordering: add = roster THEN grant; remove = keyring THEN
   roster).
5. The owner's actual sent message: logged in as the sending identity,
   the thread shows it.
6. Gates: tsc 0 · eslint 0 · the suite green + the new DM suites ·
   build on the sansbank VM · deploy + live verify.

## 10. Scope notes

- Keep the mobile's v1 skips unless the owner asks (retention sweep,
  blockFollow, §9 rescan).
- Mainnet DMs: BLOCKED on the contract's mainnet deployment (the
  registry's `dm: null`) — not a web task.
- The message cache's plaintext-in-localStorage parity with mobile is
  a deliberate v1 call — flag it in the UI copy ("history is stored in
  this browser").

## 11. THE MULTI-KEY + ROTATION MODEL (F68b-F68g — both platforms, live)

The owner's identity model: **WIF-only sessions** ("we DO NOT have a
seed phrase; individual private keys, activated individually") +
identities that rotate their ENCRYPTION keys (disable the old, register
a new one). The rules that make that work (agreed with the mobile team
in `../evonext-mobile/docs/HANDOFF-dm-multi-key-rotation-REPLY.md` —
the authoritative cross-platform contract):

### 11.1 The session holds EVERY ENCRYPTION key it has material for

`resolveDmContext` collects active AND disabled enc keys (the keystore
per keyId, the legacy connect WIF, every phrase slot). A DISABLED key
whose material is held stays LOAD-BEARING — the threads it created
keep decrypting. `encWif` = the first ACTIVE (the new-thread key);
'' when only disabled keys are held (reads work, new threads refuse
honestly).

### 11.2 Every thread is permanently keyed to its (self key, peer pub)

- Local pins in `cache.threadPairs`: the BARE peerB58 = row 0 (the
  legacy single-thread shape); `peerB58#N` = subsequent rows. A peer
  can carry MULTIPLE state rows — one per thread (post-supersede).
- Resolution ladder per row (`resolveRowThread`): the recorded pin →
  the single-mat/single-pub shortcut → the one-time batched TRIAL
  (probe each mat × pub gid's stream tags; memoized) → the heuristics
  (row 0 of an existing silent thread → the LOWEST held keyId; later
  rows + brand-new → the first ACTIVE pair).
- Fresh-device multi-row peers: `attributeRows` = the JOINT trial —
  all hitting pairs at once, rows-in-creation-order ← hits-by-history-
  depth (the deepest pair is the oldest thread).
- mergeStates matches directs PER-PEER BY OCCURRENCE (peer-scoped
  keying collapses a superseded thread away).

### 11.3 The SUPERSEDE (new chats never ride a stale pair)

In `getOrCreateConversation`: scan ALL the peer's rows for a pair
whose PEER side is not disabled — that's the live thread. None live →
create a FRESH pair (first ACTIVE held key × the peer's first-ACTIVE
pub) + a fresh invite addressed to the CURRENT pub + a new row
(idempotent per the fresh pair). **My-side disabled does NOT
supersede** (the material is still held). The old thread stays listed
forever — banner-marked, history intact. `sendMessage` (the new-chat
path) cryptos on the thread getOrCreate RETURNED (never a re-resolve);
`sendMessageInConversation(gid)` (the open-thread path) rides the
thread's OWN pair — a reply in an old thread stays on the old pair.

### 11.4 The invite-per-key accept (§5.2)

An invite is addressed to exactly ONE registered key. The scan
try-decrypts with EVERY held key, finds the row already keyed to the
matched key, and accepts (+ creates the row + pins the sender's
CURRENT pub at discovery) only when NO row rides that key — a fresh
supersede invite from the mobile surface lands as a NEW thread while
the #4-era row stays.

### 11.5 The permanent banner + the honest dialogs

- `threadKeyStatus(peer, conversationId)` → {myDisabled, peerDisabled}
  (best-effort, never breaks rendering). The page renders the slim
  amber strip with the owner-approved verbiage: `@<Name> has a DISABLED
  Key` / `Disabled key — yours` / `Disabled keys — both`.
- The missing-key DIALOGS (never toasts): lockedStateDocCount (chain
  self-state sealed under an unheld key) + unmatchedInvitePeers
  (invites addressed to an unheld key) — each with the exact recovery
  (add the WIF under Settings → Keys; a disabled key still decrypts
  what it created).

### 11.6 The self-state doc is $ownerId-UNIQUE on-chain

The drive rejects a second dmSelfState per identity (`duplicate unique
properties ["$ownerId"]`, live-proven). Per-key docs are IMPOSSIBLE;
the ONE doc is sealed under one self-root; the load side opens it with
whichever held key matches; the persist replaces through the sealing
key's slot. (The mobile's per-key-doc model degrades safely to this.)

### 11.7 The key-shape gotcha (live-caught)

`getIdentity().publicKeys` = plain objects with ENUM STRINGS
(purpose: "ENCRYPTION", keyType: "ECDSA_SECP256K1", NO getters,
disabledAt a BigInt). `Number(purpose)` = NaN skips every enc key.
Every key-shape reader must match BOTH the numeric AND the enum-string
forms (F26d/F68c).

### 11.8 Reading vs SENDING: the two DIFFERENT keys a DM session needs

- **READING** a thread: the ENCRYPTION key's material (purpose 1).
- **SENDING** a reply: the dmMessage document write is signed by the
  AUTH CRITICAL|HIGH key (purpose 0, security 1|2) — a DIFFERENT key.
- A WIF-only session holding just the ENCRYPTION key therefore READS
  fine and CANNOT send — the honest dialog (F68h) says exactly this and
  points to Settings → Keys; the signing resolution's material match is
  STRICT (the declared identityKey must materially be the held WIF —
  the old keys[0] fallback mis-signed with an unusable key and failed
  at consensus opaquely).
