<!-- docs/HANDOFF-identity-manager.md -->

# THE IDENTITY MANAGER — on-chain keys + the ACTIVE session layer
# (F64 handoff, 2026-12-14)

**Feature:** manage an identity's REGISTERED keys on-chain (add new
TRANSFER / ENCRYPTION / AUTHENTICATION keys, disable added keys) and
manage which keys are ACTIVE in this browser — the owner's directive:
*"we need a way to manage Identities … ADD more ACTIVE keys, e.g.
TRANSFER and ENCRYPTION … besides REGISTERING, we also have to manage
ACTIVE vs NOT-ACTIVE in the browser."*

**Shipped:** commit `9d3e25d` (master), live on BOTH networks
(`/identity`), verified end-to-end on testnet with real on-chain
operations (evidence in §5).

---

## 1. Where everything lives

| Surface | Path |
|---|---|
| The manager page | `app/identity/page.tsx` (withAuth, sidebar shell) |
| The on-chain engine | `lib/identity-keys.ts` |
| The session (ACTIVE) store | `lib/session-keys-store.ts` (F57c — unchanged) |
| The session key panel (legacy) | `app/settings/page.tsx` → Keys (now links to /identity) |
| Entry links | `/profile` → Quick Actions → "Identity & Keys"; Settings → Keys banner |
| Tests | `test/unit/lib/identity-keys.test.mts` (24 tests) |
| The engineering log | `AGENTS.md` → the F64 entry |

## 2. The three concepts (the page's data model)

- **REGISTERED** — the key exists on-chain on the identity (Platform).
  Read live via `fetchIdentityKeyDetails` (purpose/security/type,
  fingerprint, `disabledAt`, `totalBudget`, `expiresAt`, `readOnly`).
- **ACTIVE** — THIS BROWSER holds the key's private key (WIF), so it
  can sign here. The ACTIVE set IS the session keystore
  (`evonext_keystore_<identityId>`). Per the F57b/e security model the
  material lives in TAB MEMORY + the encrypted vault (password- or
  passkey-wrapped) only — **never plaintext localStorage**.
  "Activate…" pastes a WIF (material-matched against the registered
  keys at add time — a foreign key is refused); "Deactivate" removes it.
- **DISABLED** — `disabledAt` set on-chain; the key can never sign
  again anywhere. Irreversible.

Keys REGISTERED from this browser **auto-ACTIVATE** (the lib derives
them, so it holds the fresh WIFs; they land in the keystore immediately
after the on-chain update confirms — and the keystore's own hooks keep
the vaults consistent).

## 3. The protocol rules (all enforced client-side BEFORE signing)

- **Purpose ↔ security pairings are FIXED** (`LEGAL_SECURITY` in
  `lib/identity-keys.ts`, live-proven — the chain rejects anything else):
  - `TRANSFER` → `CRITICAL` only
  - `AUTHENTICATION` → `CRITICAL` or `HIGH`
  - `ENCRYPTION` → `MEDIUM` only
  The UI's security select only offers the legal set for the chosen
  purpose; the lib pre-refuses illegal pairs with the chain's own
  wording before anything is signed.
- **Disable rules** (the d.ts contract): the MASTER key, CRITICAL
  authentication keys, and TRANSFER keys can NEVER be disabled. Added
  AUTH/HIGH and ENCRYPTION keys can. The UI hides the Disable button for
  protected keys and shows the reason inline.
- **New keys are SEED-DERIVED at fresh indices** `n' = 5, 6, 7…` beyond
  the standard 5-key layout (path `m/9'/{5|1}'/5'/0'/0'/{idx}'/{n}'`,
  the registrar pattern). Never random keys — the recovery phrase is
  the backup for every added key. `keyId = max(existing) + 1`.
- **Every on-chain change is signed by the MASTER key**: a new key signs
  its own registration AND the signer must also hold the master key.
- **Gates (honest errors, never silent failures):**
  - ADD strictly requires a recovery-phrase session (fresh keys derive
    from the seed).
  - DISABLE / limits accept the phrase OR a keystore-held MASTER WIF
    (a WIF-only session holding the master key CAN disable).
  - The master-key resolution WALKS identity indices and proves control
    by material match (a wrong/stale stored `identity_idx` still
    resolves; an uncontrolled phrase is refused).
- **Post-verification polls** (the F57h pattern): `sdk.identityUpdate`
  returns after the BROADCAST, not after the block — every add/disable
  is confirmed by a bounded 12×15s on-chain re-read before success is
  reported (testnet block times are irregular).

## 4. Usage limits (budgets/expiry)

- The table RENDERS `totalBudget` (credits) + `expiresAt` per key.
- `raiseKeyLimits` (lib) wraps `sdk.identityUpdateKeyLimits` — only ever
  LOOSENS (adds budget, moves expiry later); only AUTH keys below
  MASTER carry limits; initial limits are set at registration
  (`NewKeyRequest.totalBudget` / `expiresAt`). UI for raising lands when
  real keys carry limits — the lib surface is ready.

## 5. Live verification (testnet, identity `EcbXLyhWeMB3BLmpVk1sWgtwQjUzaFASwhL3ShxXqdVa`)

- **ADD**: keys `#5 TRANSFER/CRITICAL` (derivation idx 5), `#6
  ENCRYPTION/MEDIUM` (idx 6), `#7 AUTH/HIGH` (idx 7) registered in ONE
  `identityUpdate` through the real lib — 8 keys on-chain, exact
  material match on re-read.
- **DISABLE**: `#7` `disabledAt = 1797286119739` verified on-chain.
- **THE SIGNING PROOF**: the NEW transfer key `#5` signed a REAL
  1,000,000-credit transfer → the recipient gained EXACTLY +1,000,000;
  sender −4,102,040 (amount + the 3,102,020 fee).
- **BROWSER E2E (the production UI, real on-chain op)**: login →
  /profile → Identity & Keys → the table (8 keys, `#7` DISABLED,
  protocol-refusal hints on the protected keys) → Activate `#6` via the
  pasted WIF → ACTIVE → Deactivate → the UI ADD (ENCRYPTION/MEDIUM) →
  **key `#8` registered ON-CHAIN through the UI** → independent chain
  check → ZERO page errors.
- Gates: tsc 0 · eslint clean · 407/407 (41 files) · build 37/37 ·
  playwright 2/2 · live chunks verified on testnet.evonext.app.

## 6. Dev notes / gotchas

- `sdk.identityCreditTransfer` AUTO-SELECTS the identity's FIRST
  transfer key regardless of which keys the signer holds ("No private
  key found for public key hash …") — pass `signingKey` explicitly to
  sign with a SPECIFIC key. The app's own `sendCredit` is unaffected
  (its `getTransferKey` material-matches the derived `n'=3` key).
- The connect-page Sign In button requires BOTH the phrase filled AND
  `engineReady` — e2e drivers must fill the words FIRST, then wait for
  the enabled button.
- `page.waitForFunction(fn, {timeout})` passes options as the ARG
  parameter — the signature is `(fn, arg, options)`.
- Toast text can false-match ("…still registered on-chain" on the
  Deactivate toast) — wait for the refreshed TABLE state instead.

---

## 7. Addendum (2026-12-14, post-launch commits `2120f95`–`1c7eca0`)

- **WIF-only MASTER sessions can ADD keys** (the owner's live-hit): the
  protocol only requires master-signs-update + new-key-self-signs — seed
  derivation was a wallet convention, not a chain rule. With no phrase
  in the session, new keys generate as FRESH RANDOM WIFs
  (`AddedKey.fromSeed === false`) and the just-added panel shows the
  MANDATORY red back-up warning (the phrase does NOT back these — the
  WIF is the only copy besides the browser's key vault). The master
  signer resolves from the phrase → the keystore → **the LEGACY
  connect-submitted `pk_<identityId>` slot** (the live bug: the resolver
  originally missed the legacy slot and refused valid master sessions).
- **Page order** (the owner's final word): key LIST first → the KEY DESC
  explainer card → the registration form.
- **The scroll rule** (`d2d1964`): every page MUST supply its own
  `h-screen overflow-y-scroll` main column — the root layout's
  `<body>` is `h-screen overflow-y-hidden` (see AGENTS F64 d-bis).
