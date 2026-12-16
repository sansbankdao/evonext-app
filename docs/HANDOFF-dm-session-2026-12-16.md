# THE 2026-12-16 DM SESSION CLOSE — the multi-key rotation arc COMPLETE

> **Read order for the next session:** AGENTS.md (F68 → F68b → … → F68g
> → the SESSION CLOSE block) → this doc → `docs/HANDOFF-dms-web.md`
> (§11 = the multi-key model). The mobile channel:
> `../evonext-mobile/docs/HANDOFF-dm-multi-key-rotation.md` (our spec) →
> `…-REPLY.md` (their implementation + the owner's directives) →
> `…-ACK.md` (our completion + the findings).

## 1. What this session delivered (all live-verified)

1. **The mobile team's reply implemented 1:1** (commits `5a52c01` +
   `a230d7c` + `d7f3bbf`, deployed + prod-verified): the per-poll cache
   clears (§1), the stale-pair SUPERSEDE (§5), the row-scoped thread
   pairs + the row-preserving merge (§5.3), the conversation-scoped send
   (§5.1/§5.3), the invite-per-key accept (§5.2), the idempotence guard
   (§5.4), and the PERMANENT disabled-key banner (§4, the owner's
   verbiage).
2. **The §7 item-4 cross-client vector LIVE** (`scratch-f68f-vector.mts`,
   EXIT=0): the "mobile" side (LEGAL, our keys) started a new chat →
   the supersede fired (the old pair's peer pub disabled on-chain) →
   the fresh thread surfaced on the web side via the invite → both
   threads listed on both sides → the banners exact → replies rode the
   correct pair per thread → cross-decrypt both ways.
3. **A live-caught engine bug fixed** (`a230d7c`): the raw wasm returns
   ENUM-STRING key shapes; `Number("ENCRYPTION")` = NaN made
   `peerEncPubs` skip every enc key — the first multi-enc-key peer
   pinned the wrong pub. The unit fixtures (numeric enums) never caught
   it; the live vector did.
4. **The owner's UI report fixed** (`d7f3bbf`): the F57j.3
   recovery-phrase card (the wall of text + textarea) → a SLIM one-line
   pointer to `/identity`, where the compact phrase-restore section now
   lives.

## 2. The verification record

**LATE ADDITION — F68h (commit `3e4c401`, same day): the owner's
first live reply attempt failed with the cryptic "No private key
found. Please log in again."** Diagnosis: the thread READS with the
held ENCRYPTION key, but the reply WRITE is signed by the AUTH
CRITICAL|HIGH key — a different key the WIF-only session doesn't
hold. Fixed: the honest error names the key class + the recovery; a
persistent dialog (never a toast) on both send paths; the dangerous
keys[0] tolerance fallback REMOVED from the DM signing resolution (an
ENC-only WIF would have declared an identityKey it cannot sign — an
opaque consensus failure); +3 pins (520/520). THE USER FIX: add the
AUTH CRITICAL/HIGH key's WIF under Settings → Keys — no reconnect
needed. See AGENTS.md F68h.

- **Gates**: tsc 0 · eslint 0 · **520/520 tests (50 files; +14 F68f
  pins)** · build green (37 pages) · the browser e2e on the final build
  EXIT=0 (both threads list; the fresh clean; the old bannered
  "Disabled key — yours"; zero page errors).
- **Production**: testnet.evonext.app serves the banner verbiage
  (messages chunk), the F68g identity section (identity chunk), and the
  shared banner chunk's content-hash MATCHES the local e2e-verified
  build exactly (byte-identical).
- The owner set their unlock password (the pwVault persists by design)
  and will test the reload + the mobile-initiated new chat on the next
  visit.

## 3. State at close

- HEAD `6affdda` — everything committed + pushed; the working tree
  clean except the untracked scratch harnesses (the convention).
- The owner's identity `34vkjde…` (#4 enc disabled `1797385668493`, #5
  active): BOTH clients now treat it identically — the standing interim
  rule "create new chats on the web only" is **SUPERSEDED** (the mobile
  shipped the disabled-key filter + the supersede on their side,
  commits `a392951`..`a337bee`).
- EcbX (`EcbXLyhWeMB3BLmpVk1sWgtwQjUzaFASwhL3ShxXqdVa`) carries enc #4
  disabled + #6 active + #8 disabled on-chain (the live rotation
  fixtures) and TWO threads with LEGAL (the old #4-keyed pair
  banner-marked + the fresh #6-keyed pair) — the live demo of the whole
  model.

## 4. Pending (NOT blockers)

1. **The mobile-repo pushes** — their Gitea host (evorunner,
   172.81.178.120) is unreachable from here AND from the VM ('No route
   to host'). Committed locally, push when it returns:
   `6ef11a4` (the original handoff + the §4 addendum) + the ACK commit
   (`HANDOFF-dm-multi-key-rotation-ACK.md`).
2. **The owner's device test** — the mobile-initiated NEW chat with
   @NewMoneyHoney69 → the web must surface the fresh thread keyed to
   #5. Everything is in place; their hands.
3. Mainnet DMs stay blocked on the contract's mainnet deployment (the
   registry's `dm: null`) — unchanged, not a web task.

## 5. Next-session candidates

- The mobile-initiated fresh-chat acceptance on the owner's device (§4.2
  above) — verify + close the loop with the mobile team.
- Mainnet DM enablement IF the contract deploys.
- DM UX polish backlog (deferred by the owner, unchanged): the
  shielded-history-in-History-tab wiring, idle re-lock tuning, the
  notifications surface.

## 6. The session's operational notes (carry forward)

- The sansbank VM is shared with the mobile team's Android NDK build —
  check `free -m` + `ps aux --sort=-rss` BEFORE any build there (one
  build OOM'd at 137 this session).
- evorunner/Gitea dark: all remote pushes to THEIR repo pending.
- The setup-mock ZEROED `getRandomValues` makes `v5.createInvite`'s
  ephemeral key an invalid scalar — the dm test file carries its own
  deterministic LCG (the F29 rule).
- A driver derives the OLD gid from the PINNED PAIR, never from the
  updatedAt-sorted conversation list (the fresh thread sorts first).
- esbuild bundles must live IN the repo (a /tmp outfile can't resolve
  node_modules).
