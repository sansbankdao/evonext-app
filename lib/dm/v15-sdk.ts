// lib/dm/v15-sdk.ts
//
// The TESTNET v15 WRITE SDK — the vendored @dashevo/evo-sdk 5.1.1
// compressed module (lib/dash-wasm-v15/, protocol-v15-aware). F68
// (2026-12-15, live-proven) routes EVERY testnet document write through
// this bridge: the social writes (stateTransitionService), the DPNS
// registration pair (the registrar + claim flows) AND the DM service.
// The live-probed matrix: rc.8 documentCreate/Replace/Delete + DPNS are
// DEAD on the v15 drive ("Invalid document transition id X, expected Y"
// on any contract; DPNS additionally hit the system-contract format-v2
// proof-verification wall) while identityCreate/Update/TopUp,
// identityCreditTransfer, tokenTransfer and identityCreditWithdrawal
// all still pass through rc.8 — so ONLY the document + DPNS writes fork.
//
// WHY A PARALLEL SDK (2026-12-15, live-proven): the testnet drive moved
// to protocol v15 (drive 5.1.0-rc.1) and v15 CHANGED the document-id
// derivation — every rc.8-era documentCreate now fails consensus with
// "Invalid document transition id X, expected Y" (the id is committed to
// the identity contract nonce; rc.8 derives v14 ids at any nonce). READS
// still work through rc.8 (a v14 reader reads v15 data fine — the DM
// reads are verified live, INCLUDING docs written through this module),
// so the DM service keeps the app's standard rc.8 read path and writes
// through THIS module. The mobile hit the same wall and bumped to
// evo-sdk 5.1.1 (their 2026-12-14 handoff §1).
//
// Live verification (sansbank VM, 2026-12-15, the F38 probe identity):
// EvoSDK.testnetTrusted({}).connect() + getWasmSdkConnected() +
// documentCreate with Uint8Array binary properties + the explicit ms
// $createdAt ALL LAND on the current v15 drive (doc GdDRvvnjH8Quik2b…,
// $createdAt 1797309712004 ms, read back through rc.8). The raw 5.1.1
// dist build REJECTS base64-string byteArray property values
// (JsonSchemaError "is not of type 'array'") — binary properties MUST
// be Uint8Array (the bytes on-chain are identical either way; the READ
// side still returns base64 strings through rc.8). The raw build also
// does NOT auto-set $createdAt — every create sets it explicitly (ms,
// the mobile parity — the whole DM timeline rides ms values).
//
// Serving: the COMPRESSED artifact is vendored (evo-sdk.module.js — the
// byte-identical module the mobile ships, wasm GZIPPED-BASE64 EMBEDDED):
// no separate wasm asset, no Pages Function, no strip-script changes — it
// loads as a lazy webpack chunk under the 25 MiB limit. The RAW dist
// build was REJECTED in favor of it for a second reason: the raw 5.1.1
// documentCreate REFUSES base64-string byteArray property values
// (JsonSchemaError "is not of type 'array'", live-probed) while the
// compressed build accepts them — the mobile's every DM write proves it.
// In BOTH Node and the browser init() (no args) decompresses + compiles
// + initializes the module on its own.

import type { WasmSdk, IdentityPublicKey } from '../dash-wasm-v15/wasm_sdk'

import { getPrivateKey } from '../secure-storage'
import { getSessionAuthWif } from '../session-keys-store'
import { PrivateKeyWASM } from 'pshenmic-dpp'

/* The 15MB compressed module loads LAZILY (a dynamic import → its own
 * webpack chunk): the DM READ path (the rc.8 SDK) never pulls it in —
 * only the first WRITE does. */
let modulePromise: Promise<typeof import('../dash-wasm-v15/evo-sdk.module.js')> | null = null
function loadV15Module() {
    return (modulePromise ??= import('../dash-wasm-v15/evo-sdk.module.js'))
}

/* ---------------- the lazy single-flight SDK ---------------- */

let v15Sdk: WasmSdk | null = null
let initPromise: Promise<WasmSdk> | null = null

/**
 * The DM write SDK (testnet). Single-flight; retries the connect 3x with
 * the F56f ladder (the trusted-context quorum prefetch is the flaky
 * step — the same lesson as the rc.8 service). The EvoSDK wrapper does
 * the wasm decompress/compile + the quorum prefetch internally — the
 * MOBILE's exact init sequence (bridge.html: EvoSDK.testnetTrusted()
 * + connect() + getWasmSdkConnected()).
 */
export async function getV15Sdk(): Promise<WasmSdk> {
    if (v15Sdk) return v15Sdk
    if (initPromise) return initPromise
    initPromise = (async () => {
        const MAX = 3
        let lastError: unknown
        const m = await loadV15Module()
        for (let attempt = 1; attempt <= MAX; attempt++) {
            try {
                const wrapper = m.EvoSDK.testnetTrusted({})
                await wrapper.connect()
                const sdk = await wrapper.getWasmSdkConnected()
                v15Sdk = sdk
                return sdk
            } catch (e) {
                lastError = e
                if (attempt < MAX) await new Promise((r) => setTimeout(r, 2000 * 2 ** (attempt - 1)))
                else throw lastError
            }
        }
        throw lastError
    })()
    try {
        return await initPromise
    } catch (e) {
        /* A total failure clears the flight so a later caller retries. */
        initPromise = null
        throw e
    }
}

/* ---------------- the DM document write path ---------------- */

export interface V15WriteResult {
    success: boolean
    document?: any
    error?: string
}

/** The signing key for the owner: the session's AUTH CRITICAL|HIGH WIF
 * (the keystore first, then the legacy pk_ slot — the same chain
 * stateTransitionService uses), MATERIALLY matched against the
 * identity's registered keys (a document transition requires
 * CRITICAL|HIGH; MASTER is refused by consensus). */
async function resolveSigningMaterial(
    sdk: WasmSdk,
    identityId: string,
    network: 'mainnet' | 'testnet',
): Promise<{ identityKey: IdentityPublicKey; signer: any }> {
    let wif: string | null = null
    try {
        wif = await getSessionAuthWif(network, identityId)
    } catch { /* keystore lookup failed — fall through */ }
    if (!wif) wif = getPrivateKey(identityId)
    if (!wif) throw new Error('No SIGNING key in this session. Messages are signed on-chain by your document-signing key (AUTH CRITICAL/HIGH). Add that key\u2019s WIF under Settings \u2192 Keys \u2014 reading works without it, sending does not.')

    const identity: any = await sdk.getIdentity(identityId)
    if (!identity) throw new Error(`Identity not found: ${identityId}`)
    const rawKeys = (identity as any).publicKeys
    const keys: any[] = Array.isArray(rawKeys) ? rawKeys : Object.values(rawKeys ?? {}).flat()

    /* The material match (the stateTransitionService.getSigningKey rule):
     * hash160 for ECDSA_HASH160 keys, the compressed key for type-0. */
    const privKey = PrivateKeyWASM.fromWIF(wif)
    const hashHex = String(privKey.getPublicKeyHash()).toLowerCase()
    const hashB64 = Buffer.from(hashHex, 'hex').toString('base64')
    let compressedHex: string | undefined
    try {
        compressedHex = Buffer.from(privKey.getPublicKey().bytes()).toString('hex')
    } catch { /* type-0 matching unavailable */ }
    const isHash160 = (k: any) => k.keyType === 'ECDSA_HASH160' || k.keyTypeNumber === 2 || k.type === 2
    const isSecp = (k: any) => k.keyType === 'ECDSA_SECP256K1' || k.keyTypeNumber === 0 || k.type === 0
    const isAuthCritOrHigh = (k: any) =>
        String(k.purpose).toUpperCase() === 'AUTHENTICATION' || k.purpose === 0
            ? (String(k.securityLevel).toUpperCase() === 'CRITICAL' || k.securityLevel === 1
                || String(k.securityLevel).toUpperCase() === 'HIGH' || k.securityLevel === 2)
            : false
    const matched = keys.find((k: any) => !k.disabledAt && isAuthCritOrHigh(k) && (
        (isHash160(k) && (String(k.data).toLowerCase() === hashHex || k.data === hashB64))
        || (isSecp(k) && compressedHex !== undefined
            && (String(k.data).toLowerCase() === compressedHex || k.data === Buffer.from(compressedHex, 'hex').toString('base64')))
    ))
    /* F68h — the tolerance fallback (any AUTH key, then keys[0]) is REMOVED:
     * a WIF-only session holding ONLY the ENCRYPTION key would otherwise
     * declare an identityKey it CANNOT sign — an opaque consensus failure
     * instead of the honest message. The held WIF must materially BE an
     * enabled AUTH CRITICAL|HIGH key, or the send refuses up front with
     * the exact recovery (the same class-aware dialog on the page). */
    if (!matched) {
        throw new Error('No SIGNING key in this session. Messages are signed on-chain by your document-signing key (AUTH CRITICAL/HIGH) — this session holds a key that is NOT one. Add the signing key\u2019s WIF under Settings \u2192 Keys — reading works without it, sending does not.')
    }

    const m = await loadV15Module()
    const signer = new m.IdentitySigner()
    signer.addKeyFromWif(wif)
    return { identityKey: matched as IdentityPublicKey, signer }
}

/**
 * Create a DM document through the v15 SDK. Sets $createdAt = now (ms)
 * explicitly — the raw 5.1.1 does NOT auto-set it (live-proven: a create
 * without the set lands with $createdAt null) and the whole DM timeline
 * (the mobile's scan cursor, the unread math) rides ms values.
 */
export async function v15CreateDocument(
    network: 'mainnet' | 'testnet',
    contractId: string,
    documentType: string,
    ownerId: string,
    properties: Record<string, unknown>,
    /* F68: the caller's explicit system fields (the DM engine's ms $createdAt
     * pin). Unset = now in ms — the chain convention (every Yappr post
     * $createdAt on testnet is ms-valued, live-probed). */
    system?: { createdAt?: bigint },
): Promise<V15WriteResult> {
    try {
        const sdk = await getV15Sdk()
        const { identityKey, signer } = await resolveSigningMaterial(sdk, ownerId, network)
        const entropy = new Uint8Array(32)
        if (typeof window !== 'undefined' && window.crypto) {
            window.crypto.getRandomValues(entropy)
        } else {
            const { randomBytes } = await import('@noble/hashes/utils.js')
            entropy.set(randomBytes(32))
        }
        const m = await loadV15Module()
        const document = new m.Document({
            properties,
            documentTypeName: documentType,
            dataContractId: contractId,
            ownerId,
            entropy,
        })
        document.createdAt = system?.createdAt ?? BigInt(Date.now())
        await sdk.documentCreate({ document, identityKey, signer })
        return { success: true, document: document.toJSON(m.PlatformVersion.current()) }
    } catch (error: any) {
        return { success: false, error: error?.message || String(error) }
    }
}

/**
 * Replace a DM document (revision = the CURRENT on-chain revision; the
 * transition carries current + 1).
 */
export async function v15ReplaceDocument(
    network: 'mainnet' | 'testnet',
    contractId: string,
    documentType: string,
    documentId: string,
    ownerId: string,
    properties: Record<string, unknown>,
    currentRevision: number,
): Promise<V15WriteResult> {
    try {
        const sdk = await getV15Sdk()
        const { identityKey, signer } = await resolveSigningMaterial(sdk, ownerId, network)
        const m = await loadV15Module()
        const document = new m.Document({
            properties,
            documentTypeName: documentType,
            dataContractId: contractId,
            ownerId,
            id: documentId,
            revision: BigInt(currentRevision) + BigInt(1),
        })
        await sdk.documentReplace({ document, identityKey, signer })
        return { success: true, document: document.toJSON(m.PlatformVersion.current()) }
    } catch (error: any) {
        return { success: false, error: error?.message || String(error) }
    }
}

/**
 * F68 — Delete a document through the v15 SDK (the unlikes/unfollows/
 * bookmark-removals/profile-deletes). Live-proven 2026-12-15: the probe
 * post's delete landed on the v15 drive through the exact shape below.
 */
export async function v15DeleteDocument(
    network: 'mainnet' | 'testnet',
    contractId: string,
    documentType: string,
    documentId: string,
    ownerId: string,
): Promise<V15WriteResult> {
    try {
        const sdk = await getV15Sdk()
        const { identityKey, signer } = await resolveSigningMaterial(sdk, ownerId, network)
        await sdk.documentDelete({
            document: {
                id: documentId,
                ownerId,
                dataContractId: contractId,
                documentTypeName: documentType,
            },
            identityKey,
            signer,
        })
        return { success: true }
    } catch (error: any) {
        return { success: false, error: error?.message || String(error) }
    }
}

/**
 * F68 — Register a DPNS username through the v15 SDK (the module's own
 * high-level op: preorder + domain documents, both with the v15 id
 * derivation). rc.8's dpnsRegisterName is DEAD on testnet twice over:
 * the format-v2 system-contract proof wall AND the document-id wall.
 * The options shape is the compat wrapper's 1:1 (the callers unchanged).
 */
export async function v15DpnsRegisterName(
    network: 'mainnet' | 'testnet',
    label: string,
    identityId: string,
    publicKeyId: number,
    privateKeyWif: string,
    preorderCallback?: (() => void) | null,
): Promise<any> {
    const sdk = await getV15Sdk()
    const identity: any = await sdk.getIdentity(identityId)
    if (!identity) {
        throw new Error(`Identity not found: ${identityId}`)
    }
    const identityKey = (identity as any).getPublicKeyById?.(publicKeyId)
    if (!identityKey) {
        throw new Error(`Identity public key not found: ${publicKeyId}`)
    }
    const m = await loadV15Module()
    const signer = new m.IdentitySigner()
    signer.addKeyFromWif(privateKeyWif)
    return sdk.dpnsRegisterName({
        label,
        identity,
        identityKey,
        signer,
        ...(preorderCallback ? { preorderCallback } : {}),
    })
}

/**
 * F68 — DPNS name availability through the v15 SDK. rc.8's
 * dpnsIsNameAvailable reads the format-v2 DPNS system contract and
 * hard-fails on testnet v15; the old fallback (resolve-then-guess)
 * degrades to "taken" whenever the proxy ladder is flaky — a free name
 * would show as unavailable and block the registration UX.
 */
export async function v15DpnsIsNameAvailable(
    _network: 'mainnet' | 'testnet',
    label: string,
): Promise<boolean> {
    const sdk = await getV15Sdk()
    return sdk.dpnsIsNameAvailable(label)
}
