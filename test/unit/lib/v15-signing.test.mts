/* test/unit/lib/v15-signing.test.mts — F68h regression pins
 *
 * The owner's live report (2026-12-16): a WIF-only session holding the
 * ENCRYPTION key could READ DMs but the reply failed with the cryptic
 * "No private key found. Please log in again." — the DM document write
 * needs the AUTH CRITICAL|HIGH signing key, a DIFFERENT key from the
 * ENCRYPTION key that reads.
 *
 * Pins (the real lib/dm/v15-sdk resolveSigningMaterial through the real
 * v15CreateDocument):
 *   1. NO held WIF at all (the owner's exact vault-restored state) → the
 *      honest "No SIGNING key" error with the Settings → Keys recovery —
 *      never the old cryptic "log in again" (logging in again with the
 *      same single WIF would NOT fix it).
 *   2. A held WIF that is NOT an AUTH CRITICAL|HIGH key (an ENCRYPTION
 *      key — the class the old keys[0] tolerance fallback silently
 *      mis-signed with) → the same honest refusal naming the mismatch.
 *   3. The held AUTH-CRITICAL WIF materially matches → the create
 *      proceeds to documentCreate (the success path unchanged).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

/* The identity's registered keys (the F68e raw-wasm shape: plain
 * objects, enum/number tolerant, data as hex). */
const AUTH_KEY = { keyId: 1, keyType: 'ECDSA_HASH160', keyTypeNumber: 2, purpose: 'AUTHENTICATION', securityLevel: 'CRITICAL', data: 'aa11bb22cc33dd44ee55ff66778899aabbccddeeff', disabledAt: undefined }
const ENC_KEY = { keyId: 4, keyType: 'ECDSA_SECP256K1', keyTypeNumber: 0, purpose: 'ENCRYPTION', securityLevel: 'MEDIUM', data: '02f00dbab5103ea0b1f9c9ef7a94c18d5b1f6c8e0b2f30a9a3b6c9d2f6a8b4c6d2', disabledAt: undefined }

const IDENTITY_ID = 'EcbXLyhWeMB3BLmpVk1sWgtwQjUzaFASwhL3ShxXqdVa'

/* The held-WIF holders, swapped per test. */
let keystoreWif: string | null = null
let legacyWif: string | null = null

vi.mock('@/lib/session-keys-store', () => ({
    getSessionAuthWif: async () => keystoreWif,
}))
vi.mock('@/lib/secure-storage', () => ({
    getPrivateKey: () => legacyWif,
}))

/* PrivateKeyWASM (pshenmic-dpp): the material-match inputs per WIF. */
vi.mock('pshenmic-dpp', () => ({
    PrivateKeyWASM: {
        fromWIF: (wif: string) => ({
            getPublicKeyHash: () => (wif === 'wif-auth' ? AUTH_KEY.data : 'ff' + AUTH_KEY.data),
            getPublicKey: () => ({ bytes: () => new Uint8Array(Buffer.from(ENC_KEY.data, 'hex')) }),
        }),
    },
}))

/* The 15MB module + the SDK chain — inert until a WRITE, then faked. */
const documentCreate = vi.fn(async () => ({})
)
vi.mock('@/lib/dash-wasm-v15/evo-sdk.module.js', () => ({
    EvoSDK: {
        testnetTrusted: () => ({
            connect: async () => {},
            getWasmSdkConnected: async () => ({
                getIdentity: async () => ({ publicKeys: [AUTH_KEY, ENC_KEY] }),
                documentCreate,
            }),
        }),
    },
    IdentitySigner: class {
        wif: string | null = null
        addKeyFromWif(wif: string) { this.wif = wif }
    },
    Document: class {
        createdAt: bigint | undefined
        constructor(public opts: unknown) {}
        toJSON() { return { $id: 'doc-ok', ...this.opts as object } }
    },
    PlatformVersion: { current: () => ({}) },
}))

import { v15CreateDocument } from '@/lib/dm/v15-sdk'

describe('the DM write signing resolution (F68h — the honest no-SIGNING-key refusals)', () => {
    beforeEach(() => {
        keystoreWif = null
        legacyWif = null
        documentCreate.mockClear()
    })

    it('NO held WIF anywhere → the honest error naming the key class + the recovery (never "log in again")', async () => {
        const res = await v15CreateDocument('testnet', 'contract', 'dmMessage', IDENTITY_ID, {})
        expect(res.success).toBe(false)
        expect(res.error).toMatch(/No SIGNING key in this session/)
        expect(res.error).toMatch(/AUTH CRITICAL\/HIGH/)
        expect(res.error).toMatch(/Settings → Keys/)
        expect(res.error).not.toMatch(/log in again/)
        expect(documentCreate).not.toHaveBeenCalled()
    })

    it('a held WIF that is NOT an AUTH CRITICAL|HIGH key (the ENCRYPTION key) → the honest refusal (the removed keys[0] mis-sign fallback)', async () => {
        legacyWif = 'wif-enc'
        const res = await v15CreateDocument('testnet', 'contract', 'dmMessage', IDENTITY_ID, {})
        expect(res.success).toBe(false)
        expect(res.error).toMatch(/No SIGNING key in this session/)
        expect(res.error).toMatch(/NOT one/)
        expect(documentCreate).not.toHaveBeenCalled()
    })

    it('the held AUTH-CRITICAL WIF materially matches → the create proceeds (the success path unchanged)', async () => {
        legacyWif = 'wif-auth'
        const res = await v15CreateDocument('testnet', 'contract', 'dmMessage', IDENTITY_ID, { body: 'hi' })
        expect(res.success).toBe(true)
        expect(documentCreate).toHaveBeenCalledTimes(1)
    })
})
