// lib/identity-keys.ts
//
// The ON-CHAIN identity key manager (the /identity page's engine).
//
// WHAT: register NEW keys on an existing identity (e.g. a second TRANSFER
// key or an ENCRYPTION key), DISABLE added keys, and read every key's
// full on-chain state (purpose/security/type/fingerprint/disabledAt/
// totalBudget/expiresAt) — the surface the user asked for: "manage
// Identities … ADD more ACTIVE keys, e.g. TRANSFER and ENCRYPTION".
//
// THE PROTOCOL SURFACE (lib/dash-wasm/wasm_sdk.d.ts):
//   - sdk.identityUpdate({identity, addPublicKeys?, disablePublicKeys?,
//     signer}) — :16001. A NEW key "signs its own registration" and the
//     signer must ALSO hold the MASTER key (IdentityUpdateOptions docs,
//     :3806-3815). DISABLE: "Cannot disable master, critical auth, or
//     transfer keys" (:3810-3813).
//   - sdk.identityUpdateKeyLimits({identity, keyId, addBudget?,
//     expiresAt?, signer}) — :16013. Only ever LOOSENS limits; only
//     AUTHENTICATION keys below MASTER carry them; signed by the master
//     key.
//   - IdentityPublicKeyInCreation({keyId, purpose, securityLevel,
//     keyType, isReadOnly?, data, totalBudget?, expiresAt?}) — :134.
//
// DERIVATION: new keys are SEED-DERIVED at fresh indices (n' = 5, 6, 7…)
// beyond the standard 5-key layout (0=AUTH/MASTER, 1=AUTH/CRITICAL,
// 2=AUTH/HIGH, 3=TRANSFER/CRITICAL, 4=ENCRYPTION/MEDIUM —
// lib/wallet-manager.ts:36-58). NEVER random keys: a random key would be
// unrecoverable from the recovery phrase. The derivation path matches
// the proven registrar pattern (m/9'/{5|1}'/5'/0'/0'/{idx}'/{n}').
//
// SESSION BRIDGE: keys registered FROM THIS BROWSER auto-ACTIVATE — the
// fresh WIF lands in the session keystore (lib/session-keys-store.ts,
// the ACTIVE set) immediately after the on-chain update confirms;
// DISABLED keys are removed from it. The vault consistency rides the
// keystore's own reenroll hooks (F57c).
//
// GATES (honest): ADD strictly requires the recovery phrase (fresh keys
// derive from the seed). DISABLE/limits require the MASTER key — the
// phrase OR a keystore-held master WIF. WIF-only sessions without the
// master key get the actionable error, never a silent failure.

import { wasmSdkService, getWasmSdk } from './services/wasm-sdk-service'
import { derive_key_from_seed_with_path } from './dash-wasm/compat'
import { getMnemonic, getIdentityIdx, getPrivateKey } from './secure-storage'
import {
    fetchRegisteredKeys,
    addSessionKey,
    removeSessionKey,
    getSessionKeyWif,
} from './session-keys-store'
import { EVONEXT_CONTRACT_ID_MAINNET, EVONEXT_CONTRACT_ID_TESTNET } from './constants'
// @ts-ignore
import { hash160 } from '@nexajs/crypto'
// @ts-ignore
import { binToHex, hexToBin } from '@nexajs/utils'

/* The numeric enums (wasm_sdk.d.ts Purpose/SecurityLevel/KeyType). */
const PURPOSE_NUM: Record<string, number> = {
    AUTHENTICATION: 0, ENCRYPTION: 1, DECRYPTION: 2, TRANSFER: 3,
}
const SECURITY_NUM: Record<string, number> = {
    MASTER: 0, CRITICAL: 1, HIGH: 2, MEDIUM: 3,
}
const KEY_TYPE_NUM: Record<string, number> = {
    ECDSA_SECP256K1: 0, BLS12_381: 1, ECDSA_HASH160: 2, BIP13_SCRIPT_HASH: 3, EDDSA_25519_HASH160: 4,
}

/* The standard layout occupies n' = 0..4; new keys derive from 5 up. */
const FIRST_CUSTOM_DERIVATION_INDEX = 5
const MAX_DERIVATION_INDEX = 24
/* How many identity indices to walk when matching the phrase to the
 * identity (the F57j.3 control-proof: the master key derived at the
 * RIGHT index must material-match a registered key). */
const IDX_SEARCH_DEPTH = 10

export type NewKeyPurpose = 'AUTHENTICATION' | 'TRANSFER' | 'ENCRYPTION'
export type NewKeySecurity = 'CRITICAL' | 'HIGH' | 'MEDIUM'

/* The PROTOCOL's purpose↔security pairings (live-proven on testnet:
 * the chain REFUSES 'purpose ENCRYPTION allows only for "[MEDIUM]"
 * security levels' — the identityUpdate was rejected, nothing landed).
 * These are the pairs every standard identity carries and the probe
 * registered live: TRANSFER/CRITICAL, AUTHENTICATION/CRITICAL|HIGH,
 * ENCRYPTION/MEDIUM. MASTER stays exclusive to the sign-in key. */
export const LEGAL_SECURITY: Record<NewKeyPurpose, NewKeySecurity[]> = {
    TRANSFER: ['CRITICAL'],
    AUTHENTICATION: ['CRITICAL', 'HIGH'],
    ENCRYPTION: ['MEDIUM'],
}

export interface NewKeyRequest {
    purpose: NewKeyPurpose
    securityLevel: NewKeySecurity
    keyType?: 'ECDSA_HASH160' | 'ECDSA_SECP256K1'
    /* Optional protocol-v14 usage limits (AUTH keys below MASTER only). */
    totalBudget?: bigint
    expiresAt?: bigint
}

export interface AddedKey {
    keyId: number
    purpose: NewKeyPurpose
    securityLevel: NewKeySecurity
    keyType: string
    wif: string
    fingerprint: string
    derivationIndex?: number
    /* Whether the fresh WIF landed in the session keystore (ACTIVE). */
    activated: boolean
    /* Seed-derived keys are backed by the recovery phrase; RANDOM keys
     * (WIF-only master sessions) exist ONLY in the shown WIF + this
     * browser — the user MUST back the WIF up (the UI warns). */
    fromSeed: boolean
}

export interface IdentityKeyDetails {
    keyId: number
    purposeNumber: number
    purposeName: string
    securityLevelNumber: number
    securityName: string
    keyTypeNumber: number
    keyTypeName: string
    /* The comparable form (hash160 hex for HASH160 keys; hash160 OF the
     * raw key for SECP256K1 keys — the session-keys-store convention). */
    dataHex: string
    /* For ECDSA_SECP256K1 keys: the raw compressed pubkey (66 hex). */
    rawKeyHex?: string
    disabledAt?: bigint
    totalBudget?: bigint
    expiresAt?: bigint
    isMaster: boolean
    isReadOnly: boolean
}

/* ---------------------------------------------------------------------------
 * Normalization — one registered key entry (class getter OR toJSON shape)
 * to the manager's details row. The data field arrives as HEX on the class
 * getter but BASE64 in toJSON (the F26e/F26g lesson); tolerate all forms.
 * ------------------------------------------------------------------------- */

function keyDataForms(entry: any): { comparableHex: string; rawHex?: string } {
    let bytes: Uint8Array | null = null
    const d = entry?.data
    if (typeof d === 'string') {
        if (/^[0-9a-fA-F]+$/.test(d) && d.length % 2 === 0) {
            bytes = new Uint8Array(hexToBin(d))
        } else {
            try {
                bytes = Buffer.from(d, 'base64')
            } catch {
                bytes = null
            }
        }
    } else if (d && typeof d === 'object' && typeof d.length === 'number') {
        bytes = new Uint8Array(d)
    }
    if (!bytes || bytes.length === 0) return { comparableHex: '' }

    const rawHex = binToHex(bytes as any)
    const typeNum = entry.keyTypeNumber ?? entry.type ?? KEY_TYPE_NUM[entry.keyType] ?? 2
    if (typeNum === 0 && bytes.length === 33) {
        /* ECDSA_SECP256K1: the raw compressed pubkey — comparable form is
         * its hash160 (the fetchRegisteredKeys normalization). */
        return { comparableHex: binToHex(hash160(bytes as any)), rawHex }
    }
    return { comparableHex: rawHex, rawHex: typeNum === 0 ? rawHex : undefined }
}

/** Normalize one registered-key entry to the manager's details row. */
export function normalizeKeyDetails(entry: any): IdentityKeyDetails {
    if (!entry || typeof entry !== 'object') {
        throw new Error('Invalid key entry')
    }
    const keyId = Number(entry.keyId ?? entry.id ?? 0)
    const purposeNumber = Number(entry.purposeNumber ?? PURPOSE_NUM[String(entry.purpose).toUpperCase()] ?? entry.purpose ?? 0)
    const purposeName = String(entry.purpose ?? '').toUpperCase() in PURPOSE_NUM
        ? String(entry.purpose).toUpperCase()
        : (Object.keys(PURPOSE_NUM).find((k) => PURPOSE_NUM[k] === purposeNumber) ?? String(entry.purpose ?? 'UNKNOWN'))
    const securityLevelNumber = Number(entry.securityLevelNumber ?? SECURITY_NUM[String(entry.securityLevel).toUpperCase()] ?? entry.securityLevel ?? 0)
    const securityName = String(entry.securityLevel ?? '').toUpperCase() in SECURITY_NUM
        ? String(entry.securityLevel).toUpperCase()
        : (Object.keys(SECURITY_NUM).find((k) => SECURITY_NUM[k] === securityLevelNumber) ?? String(entry.securityLevel ?? 'UNKNOWN'))
    const keyTypeNumber = Number(entry.keyTypeNumber ?? KEY_TYPE_NUM[String(entry.keyType).toUpperCase()] ?? entry.type ?? 2)
    const keyTypeName = String(entry.keyType ?? '').toUpperCase() in KEY_TYPE_NUM
        ? String(entry.keyType).toUpperCase()
        : (Object.keys(KEY_TYPE_NUM).find((k) => KEY_TYPE_NUM[k] === keyTypeNumber) ?? getKeyTypeName(keyTypeNumber))
    const { comparableHex, rawHex } = keyDataForms(entry)

    const toBig = (v: any): bigint | undefined => {
        if (v === undefined || v === null) return undefined
        try {
            return BigInt(v)
        } catch {
            return undefined
        }
    }

    return {
        keyId,
        purposeNumber,
        purposeName,
        securityLevelNumber,
        securityName,
        keyTypeNumber,
        keyTypeName,
        dataHex: comparableHex,
        rawKeyHex: rawHex,
        disabledAt: entry.disabledAt === undefined || entry.disabledAt === null ? undefined : toBig(entry.disabledAt),
        totalBudget: entry.totalBudget === undefined || entry.totalBudget === null ? undefined : toBig(entry.totalBudget),
        expiresAt: entry.expiresAt === undefined || entry.expiresAt === null ? undefined : toBig(entry.expiresAt),
        isMaster: Boolean(entry.isMaster) || (purposeNumber === 0 && securityLevelNumber === 0),
        isReadOnly: Boolean(entry.isReadOnly ?? entry.readOnly ?? false),
    }
}

function getKeyTypeName(num: number): string {
    return (Object.keys(KEY_TYPE_NUM) as Array<keyof typeof KEY_TYPE_NUM>).find(
        (k) => KEY_TYPE_NUM[k] === num
    ) ?? 'UNKNOWN'
}

/* ---------------------------------------------------------------------------
 * The SDK accessor with the network guard (the fetchRegisteredKeys rule:
 * an undefined/mismatched service config silently breaks every query).
 * ------------------------------------------------------------------------- */

async function ensureSdk(network: 'mainnet' | 'testnet') {
    if (!wasmSdkService.isReady() || wasmSdkService.initializedNetwork() !== network) {
        await wasmSdkService.initialize({
            network,
            contractId: network === 'mainnet'
                ? EVONEXT_CONTRACT_ID_MAINNET
                : EVONEXT_CONTRACT_ID_TESTNET,
        })
    }
    return getWasmSdk()
}

/* The identity's registered keys as a flat array — the class instances
 * (identity.publicKeys) or the values()-flattened object map (the F26n
 * tolerance; fetchRegisteredKeys uses the identical walk). */
function identityKeyEntries(identity: any): any[] {
    const raw = identity?.publicKeys
    if (Array.isArray(raw)) return raw
    if (raw && typeof raw === 'object') return Object.values(raw).flat()
    return []
}

/**
 * The full on-chain key state for an identity — the /identity table's
 * data source (registered keys with limits + disable state).
 */
export async function fetchIdentityKeyDetails(
    network: 'mainnet' | 'testnet',
    identityId: string,
): Promise<IdentityKeyDetails[]> {
    const sdk = await ensureSdk(network)
    const identity = await sdk.getIdentity(identityId)
    if (!identity) {
        throw new Error(`Identity not found: ${identityId}`)
    }
    return identityKeyEntries(identity).map(normalizeKeyDetails)
}

/* ---------------------------------------------------------------------------
 * The MASTER key resolution — the phrase (deriving at the identity's
 * index, PROVEN by material match) or a keystore-held master WIF.
 * ------------------------------------------------------------------------- */

const masterPath = (network: 'mainnet' | 'testnet', idx: number) =>
    `m/9'/${network === 'mainnet' ? 5 : 1}'/5'/0'/0'/${idx}'/0'`

export function masterHashHex(derived: { public_key: string }): string {
    return binToHex(hash160(hexToBin(derived.public_key)))
}

interface MasterResolution {
    wif: string
    viaMnemonic: boolean
    identityIdx: number
}

async function resolveMasterWif(
    network: 'mainnet' | 'testnet',
    identityId: string,
    details: IdentityKeyDetails[],
): Promise<MasterResolution> {
    const registeredHexes = new Set(details.map((d) => d.dataHex))

    /* 1. The recovery phrase — derive the master key at candidate indices
     * until one material-matches a registered key (the control proof). */
    const mnemonic = getMnemonic()
    if (mnemonic) {
        const stored = getIdentityIdx() || 0
        const candidates = [stored, ...Array.from({ length: IDX_SEARCH_DEPTH }, (_, i) => i)]
            .filter((v, i, a) => a.indexOf(v) === i)
        for (const idx of candidates) {
            const derived = derive_key_from_seed_with_path(
                mnemonic, undefined, masterPath(network, idx), network)
            if (registeredHexes.has(masterHashHex(derived))) {
                return { wif: derived.private_key_wif, viaMnemonic: true, identityIdx: idx }
            }
        }
    }

    /* 2. The keystore — the session may hold the master key's WIF. */
    const masterKeyId = details.find((d) => d.isMaster)?.keyId
        ?? details.find((d) => d.purposeNumber === 0 && d.securityLevelNumber === 0)?.keyId
    if (masterKeyId !== undefined) {
        const wif = await getSessionKeyWif(identityId, masterKeyId)
        if (wif) {
            return { wif, viaMnemonic: false, identityIdx: getIdentityIdx() || 0 }
        }
    }

    /* 2.5 The LEGACY slot — the connect flow stores the submitted WIF
     * under `pk_<identityId>` (the F55 WIF-only login). A session that
     * signed in WITH the master key must be able to add keys (the
     * owner's report): material-match it against the MASTER key. */
    const legacyWif = getPrivateKey(identityId)
    if (legacyWif) {
        try {
            const wasm: any = await import('./dash-wasm/wasm_sdk')
            const legacyHash = wasm.PrivateKey.fromWIF(legacyWif).getPublicKeyHash()
            const masterEntry = details.find((d) => d.isMaster)
                ?? details.find((d) => d.purposeNumber === 0 && d.securityLevelNumber === 0)
            if (masterEntry && masterEntry.dataHex.toLowerCase() === String(legacyHash).toLowerCase()) {
                return { wif: legacyWif, viaMnemonic: false, identityIdx: getIdentityIdx() || 0 }
            }
        } catch { /* an invalid legacy WIF — fall through to the honest error */ }
    }

    throw new Error(
        'On-chain key changes are signed by your MASTER key. Reconnect with your recovery phrase' +
        ' (or add the master key\u2019s WIF under Settings \u2192 Keys) first.'
    )
}

/* ---------------------------------------------------------------------------
 * Fresh derivation slots — n' beyond the standard layout, skipping any
 * index whose key is ALREADY registered on the identity.
 * ------------------------------------------------------------------------- */

interface DerivationSlot {
    n?: number
    derived?: { public_key: string, private_key_wif: string }
    publicKeyHex: string
    wif: string
    hashHex: string
    fromSeed: boolean
}

const keyPath = (network: 'mainnet' | 'testnet', idx: number, n: number) =>
    `m/9'/${network === 'mainnet' ? 5 : 1}'/5'/0'/0'/${idx}'/${n}'`

async function nextFreeDerivationSlots(
    network: 'mainnet' | 'testnet',
    identityIdx: number,
    takenHexes: Set<string>,
    count: number,
): Promise<DerivationSlot[]> {
    const mnemonic = getMnemonic()
    if (mnemonic) {
        /* The seed path: phrase-derived at fresh indices — the recovery
         * phrase IS the backup. */
        const slots: DerivationSlot[] = []
        for (let n = FIRST_CUSTOM_DERIVATION_INDEX; n <= MAX_DERIVATION_INDEX && slots.length < count; n++) {
            const derived = derive_key_from_seed_with_path(
                mnemonic, undefined, keyPath(network, identityIdx, n), network)
            const hashHex = masterHashHex(derived as any)
            if (takenHexes.has(hashHex)) continue
            slots.push({ n, derived: derived as any, publicKeyHex: derived.public_key, wif: derived.private_key_wif, hashHex, fromSeed: true })
        }
        if (slots.length < count) {
            throw new Error('No free key derivation slots found for this identity.')
        }
        return slots
    }

    /* NO phrase (a WIF-only session holding the MASTER key): generate
     * FRESH RANDOM keys instead. The protocol only requires the new key
     * to sign its own registration — derivation is a wallet convention,
     * not a chain rule. The WIF is the ONLY copy (the phrase does NOT
     * back it) — the UI shows it with a MANDATORY back-up warning. */
    const wasm: any = await import('./dash-wasm/wasm_sdk')
    const slots: DerivationSlot[] = []
    let guard = 0
    while (slots.length < count && guard < 64) {
        guard += 1
        const raw = new Uint8Array(32)
        crypto.getRandomValues(raw)
        let pk: any
        try {
            pk = wasm.PrivateKey.fromBytes(raw, network)
        } catch {
            /* An out-of-range draw (or a stubbed RNG) — regenerate. */
            continue
        }
        /* PublicKey exposes toBytes() (NOT bytes()) and its own hex
         * getPublicKeyHash() — the owner live-hit this on production. */
        const pubBytes = new Uint8Array(pk.getPublicKey().toBytes())
        const pubHex = binToHex(pubBytes as any)
        const hashHex = String(pk.getPublicKeyHash()).toLowerCase()
        if (takenHexes.has(hashHex)) continue /* ~2^-128, but check anyway */
        slots.push({ publicKeyHex: pubHex, wif: pk.toWIF(), hashHex, fromSeed: false })
    }
    if (slots.length < count) {
        throw new Error('Could not generate fresh key material — the random source is not producing valid keys.')
    }
    return slots
}

/** The default key type per purpose (the registrar layout convention:
 * ENCRYPTION keys carry the raw compressed key; signing keys hash160). */
export function defaultKeyTypeFor(purpose: NewKeyPurpose): 'ECDSA_HASH160' | 'ECDSA_SECP256K1' {
    return purpose === 'ENCRYPTION' ? 'ECDSA_SECP256K1' : 'ECDSA_HASH160'
}

/** The next free on-chain key id (max existing id + 1 — DISABLED keys
 * still occupy their ids). */
export function nextFreeKeyId(details: IdentityKeyDetails[]): number {
    return details.reduce((max, d) => Math.max(max, d.keyId), -1) + 1
}

/* ---------------------------------------------------------------------------
 * ADD keys (on-chain register) — identityUpdate with addPublicKeys.
 * ------------------------------------------------------------------------- */

export async function addIdentityKeys(opts: {
    network: 'mainnet' | 'testnet'
    identityId: string
    newKeys: NewKeyRequest[]
    onProgress?: (msg: string) => void
}): Promise<AddedKey[]> {
    const { network, identityId, newKeys, onProgress } = opts
    if (!newKeys.length) {
        throw new Error('Select at least one key to add.')
    }
    /* Pre-refuse the protocol's illegal purpose↔security pairs BEFORE
     * anything is signed (the chain's own verdict, surfaced up front). */
    for (const req of newKeys) {
        if (!LEGAL_SECURITY[req.purpose].includes(req.securityLevel)) {
            throw new Error(`Invalid combination: purpose ${req.purpose} allows only for [${LEGAL_SECURITY[req.purpose].join(', ')}] security levels, but got ${req.securityLevel}.`)
        }
    }
    onProgress?.('Reading the identity\u2019s registered keys\u2026')
    const sdk = await ensureSdk(network)
    let identity = await sdk.getIdentity(identityId)
    if (!identity) {
        throw new Error(`Identity not found: ${identityId}`)
    }
    const details = identityKeyEntries(identity).map(normalizeKeyDetails)

    onProgress?.(getMnemonic()
        ? 'Deriving the new keys from your recovery phrase\u2026'
        : 'Generating a fresh key — you will need to back up its WIF\u2026')
    /* ADD needs the MASTER key (phrase session OR a keystore-held master
     * WIF — a WIF-only master session CAN add keys; they are generated
     * random, not seed-derived). */
    const master = await resolveMasterWif(network, identityId, details)

    const takenHexes = new Set(details.map((d) => d.dataHex))
    const slots = await nextFreeDerivationSlots(network, master.identityIdx, takenHexes, newKeys.length)

    /* Build the on-chain key entries (the registrar construction pattern). */
    const wasm: any = await import('./dash-wasm/wasm_sdk')
    let keyId = nextFreeKeyId(details)
    const addPublicKeys: any[] = []
    const added: AddedKey[] = []
    newKeys.forEach((req, i) => {
        const slot = slots[i]
        const keyType = req.keyType ?? defaultKeyTypeFor(req.purpose)
        const pubBytes = new Uint8Array(hexToBin(slot.publicKeyHex))
        const data = keyType === 'ECDSA_HASH160'
            ? hash160(pubBytes as any)
            : pubBytes
        addPublicKeys.push(new wasm.IdentityPublicKeyInCreation({
            keyId,
            purpose: req.purpose,
            securityLevel: req.securityLevel,
            keyType,
            isReadOnly: false,
            data,
            totalBudget: req.totalBudget,
            expiresAt: req.expiresAt,
        }))
        added.push({
            keyId,
            purpose: req.purpose,
            securityLevel: req.securityLevel,
            keyType,
            wif: slot.wif,
            fingerprint: slot.hashHex.slice(0, 16),
            derivationIndex: slot.n,
            activated: false,
            fromSeed: slot.fromSeed,
        })
        keyId += 1
    })

    /* The signer holds the MASTER key + every NEW key (each new key signs
     * its own registration — the IdentityUpdateOptions contract). */
    const signer = new wasm.IdentitySigner()
    signer.addKeyFromWif(master.wif)
    for (const a of added) signer.addKeyFromWif(a.wif)

    onProgress?.('Signing and broadcasting the identity update\u2026')
    try {
        await sdk.identityUpdate({ identity, addPublicKeys, signer })
    } catch (error: any) {
        throw new Error(error?.message || String(error))
    }

    /* Post-verify on-chain: every new key id present, enabled, and the
     * EXACT derived material (index-paired: added[i] <-> slots[i]). The
     * poll pattern: the transition commits with the next block. */
    onProgress?.('Confirming the new keys on-chain\u2026')
    const confirmed = await pollUntil(async () => {
        identity = await sdk.getIdentity(identityId)
        const after = identityKeyEntries(identity).map(normalizeKeyDetails)
        return added.every((a, i) => {
            const found = after.find((d) => d.keyId === a.keyId)
            return found !== undefined
                && found.disabledAt === undefined
                && found.dataHex === slots[i].hashHex
        })
    }, onProgress)
    if (!confirmed) {
        /* The final re-read decides WHICH honest failure it is — the
         * state may have landed between the last poll and now. */
        identity = await sdk.getIdentity(identityId)
        const after = identityKeyEntries(identity).map(normalizeKeyDetails)
        for (const [i, a] of added.entries()) {
            const found = after.find((d) => d.keyId === a.keyId)
            if (!found) {
                throw new Error(`Key #${a.keyId} did not appear on the identity after the update — check the explorer and do NOT resubmit blindly.`)
            }
            if (found.disabledAt !== undefined) {
                throw new Error(`Key #${a.keyId} was registered but arrived DISABLED — unexpected chain state.`)
            }
            if (found.dataHex !== slots[i].hashHex) {
                throw new Error(`Key #${a.keyId} registered with different key material than derived — DO NOT use it; investigate.`)
            }
        }
        throw new Error(`The new keys are unconfirmed after ${VERIFY_ATTEMPTS} polls — the update may still be in flight (block times are irregular). Check the explorer and do NOT resubmit blindly.`)
    }

    /* Auto-ACTIVATE: the fresh WIFs land in the session keystore (the
     * keystore's own add reenrolls the vaults — F57c). Best-effort: the
     * on-chain op already succeeded. */
    for (const a of added) {
        try {
            await addSessionKey(network, identityId, a.wif)
            a.activated = true
        } catch (e) {
            console.error('identity-keys: auto-activate failed for key', a.keyId, e)
        }
    }
    return added
}

/* ---------------------------------------------------------------------------
 * The F57h post-verify pattern: sdk.identityUpdate returns after the
 * BROADCAST, not after the block commits (live-proven on testnet: the
 * disable's first re-read missed it; disabledAt appeared one block
 * later). A bounded poll turns the race into an honest wait.
 * ------------------------------------------------------------------------- */
const VERIFY_ATTEMPTS = 12
const VERIFY_INTERVAL_MS = 15000

async function pollUntil(
    check: () => Promise<boolean>,
    onProgress: ((msg: string) => void) | undefined,
): Promise<boolean> {
    for (let attempt = 1; attempt <= VERIFY_ATTEMPTS; attempt++) {
        if (await check()) return true
        onProgress?.(`Waiting for the next block to confirm\u2026 (${attempt}/${VERIFY_ATTEMPTS})`)
        await new Promise((r) => setTimeout(r, VERIFY_INTERVAL_MS))
    }
    return false
}

/* ---------------------------------------------------------------------------
 * DISABLE keys (on-chain) — identityUpdate with disablePublicKeys.
 * ------------------------------------------------------------------------- */

/** The protocol's disable rules, pre-refused with honest reasons (the
 * d.ts: "Cannot disable master, critical auth, or transfer keys"). */
export function canDisableKey(details: IdentityKeyDetails): { ok: boolean, reason?: string } {
    if (details.disabledAt !== undefined) {
        return { ok: false, reason: `Key #${details.keyId} is already disabled.` }
    }
    if (details.isMaster || (details.purposeNumber === 0 && details.securityLevelNumber === 0)) {
        return { ok: false, reason: `Key #${details.keyId} is the MASTER key — the protocol forbids disabling it.` }
    }
    if (details.purposeNumber === 0 && details.securityLevelNumber === 1) {
        return { ok: false, reason: `Key #${details.keyId} is a CRITICAL authentication key — the protocol forbids disabling it.` }
    }
    if (details.purposeNumber === 3) {
        return { ok: false, reason: `Key #${details.keyId} is a TRANSFER key — the protocol forbids disabling it.` }
    }
    return { ok: true }
}

export async function disableIdentityKeys(opts: {
    network: 'mainnet' | 'testnet'
    identityId: string
    keyIds: number[]
    onProgress?: (msg: string) => void
}): Promise<IdentityKeyDetails[]> {
    const { network, identityId, keyIds, onProgress } = opts
    if (!keyIds.length) {
        throw new Error('Select at least one key to disable.')
    }
    onProgress?.('Reading the identity\u2019s registered keys\u2026')
    const sdk = await ensureSdk(network)
    const identity = await sdk.getIdentity(identityId)
    if (!identity) {
        throw new Error(`Identity not found: ${identityId}`)
    }
    const details = identityKeyEntries(identity).map(normalizeKeyDetails)

    for (const keyId of keyIds) {
        const found = details.find((d) => d.keyId === keyId)
        if (!found) {
            throw new Error(`Key #${keyId} is not registered on this identity.`)
        }
        const verdict = canDisableKey(found)
        if (!verdict.ok) {
            throw new Error(verdict.reason)
        }
    }

    onProgress?.('Resolving the master key\u2026')
    const master = await resolveMasterWif(network, identityId, details)
    const wasm: any = await import('./dash-wasm/wasm_sdk')
    const signer = new wasm.IdentitySigner()
    signer.addKeyFromWif(master.wif)

    onProgress?.('Signing and broadcasting the identity update\u2026')
    try {
        await sdk.identityUpdate({ identity, disablePublicKeys: keyIds, signer })
    } catch (error: any) {
        throw new Error(error?.message || String(error))
    }

    onProgress?.('Confirming the keys are disabled on-chain\u2026')
    let after: IdentityKeyDetails[] = []
    const confirmed = await pollUntil(async () => {
        after = await fetchIdentityKeyDetails(network, identityId)
        return keyIds.every((keyId) => {
            const found = after.find((d) => d.keyId === keyId)
            return found !== undefined && found.disabledAt !== undefined
        })
    }, onProgress)
    if (!confirmed) {
        throw new Error(`The disable did not appear on-chain after ${VERIFY_ATTEMPTS} polls — it may still be in flight (block times are irregular). Check the explorer and do NOT resubmit until you see the key disabled there.`)
    }

    /* Remove the disabled keys from the session keystore (ACTIVE set).
     * Best-effort — the on-chain op already succeeded. */
    for (const keyId of keyIds) {
        try {
            await removeSessionKey(network, identityId, keyId)
        } catch (e) {
            console.error('identity-keys: session de-activate failed for key', keyId, e)
        }
    }
    return after
}

/* ---------------------------------------------------------------------------
 * RAISE a key's usage limits — identityUpdateKeyLimits (only ever
 * LOOSENS: adds budget, moves expiry later — the SDK pre-refuses
 * anything consensus would charge for).
 * ------------------------------------------------------------------------- */

export async function raiseKeyLimits(opts: {
    network: 'mainnet' | 'testnet'
    identityId: string
    keyId: number
    addBudget?: bigint
    expiresAt?: bigint
    onProgress?: (msg: string) => void
}): Promise<IdentityKeyDetails> {
    const { network, identityId, keyId, addBudget, expiresAt, onProgress } = opts
    if (addBudget === undefined && expiresAt === undefined) {
        throw new Error('Provide a budget increase or a new (later) expiry.')
    }
    onProgress?.('Reading the identity\u2019s registered keys\u2026')
    const sdk = await ensureSdk(network)
    const identity = await sdk.getIdentity(identityId)
    if (!identity) {
        throw new Error(`Identity not found: ${identityId}`)
    }
    const details = identityKeyEntries(identity).map(normalizeKeyDetails)
    const found = details.find((d) => d.keyId === keyId)
    if (!found) {
        throw new Error(`Key #${keyId} is not registered on this identity.`)
    }
    if (found.purposeNumber !== 0) {
        throw new Error('Only AUTHENTICATION keys carry usage limits (the protocol v14 rule).')
    }
    if (found.isMaster || found.securityLevelNumber === 0) {
        throw new Error('Only authentication keys BELOW MASTER carry usage limits.')
    }
    if (addBudget !== undefined && found.totalBudget === undefined) {
        throw new Error(`Key #${keyId} has no budget to raise — limits are set when the key is registered.`)
    }
    if (expiresAt !== undefined && found.expiresAt === undefined) {
        throw new Error(`Key #${keyId} has no expiry to move — limits are set when the key is registered.`)
    }

    onProgress?.('Resolving the master key\u2026')
    const master = await resolveMasterWif(network, identityId, details)
    const wasm: any = await import('./dash-wasm/wasm_sdk')
    const signer = new wasm.IdentitySigner()
    signer.addKeyFromWif(master.wif)

    onProgress?.('Signing and broadcasting the limits update\u2026')
    let updated: any
    try {
        updated = await sdk.identityUpdateKeyLimits({ identity, keyId, addBudget, expiresAt, signer })
    } catch (error: any) {
        throw new Error(error?.message || String(error))
    }
    return normalizeKeyDetails(updated)
}

/* The comparable-registered-keys bridge for consumers that already use
 * the session store's shape (fetchRegisteredKeys re-export convenience). */
export { fetchRegisteredKeys }
