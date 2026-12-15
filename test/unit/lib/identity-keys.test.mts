/* test/unit/lib/identity-keys.test.mts
 * The ON-CHAIN identity key manager (lib/identity-keys.ts):
 *  - normalizeKeyDetails (class-getter AND toJSON shapes, limits,
 *    the SECP256K1 raw-key -> hash160 comparable normalization)
 *  - the protocol's DISABLE rules (canDisableKey: master / critical-auth /
 *    transfer / already-disabled refused; HIGH-auth + ENCRYPTION allowed)
 *  - keyId assignment + the per-purpose default key type
 *  - addIdentityKeys: the FULL contract — fresh derivation at n'>=5,
 *    IdentityPublicKeyInCreation payloads (hash160 / raw pubkey), the
 *    signer holding MASTER + every new key, keyId = max+1, post-verify,
 *    auto-ACTIVATION into the real session keystore
 *  - disableIdentityKeys: the ok path + every refusal
 *  - the master-key resolution walk (a WRONG stored identity index still
 *    resolves; an uncontrolled phrase + no keystore master = honest error)
 * The fixtures derive REAL keys (the compat wasm, initSync'd) from the
 * e2e test mnemonic — the session-keys-store test pattern. */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/* The fake-recording state — vi.hoisted runs BEFORE the mock factories
 * (the canonical no-TDZ pattern for factory-referenced values). */
const fakes = vi.hoisted(() => ({
    signerWifs: [] as string[],
    pkicInstances: [] as any[],
}))

/* The REAL wasm glue (initSync) with FAKE IdentitySigner +
 * IdentityPublicKeyInCreation classes layered on top (the add/disable
 * paths construct them; the fakes record their payloads). All other
 * exports stay real (compat's derive needs them). */
vi.mock('@/lib/dash-wasm/wasm_sdk.js', async (importOriginal) => {
    const actual = await importOriginal<any>()
    actual.initSync({ module: readFileSync(join(process.cwd(), 'lib/dash-wasm/wasm_sdk_bg.wasm')) })
    return {
        ...actual,
        IdentitySigner: class {
            constructor() { /* empty */ }
            addKeyFromWif(wif: string) { fakes.signerWifs.push(wif) }
            addKey() { /* unused here */ }
        },
        IdentityPublicKeyInCreation: class {
            options: any
            constructor(options: any) {
                this.options = options
                fakes.pkicInstances.push(this)
            }
        },
    }
})

/* The service: skip initialize; getWasmSdk returns the fake SDK. */
vi.mock('@/lib/services/wasm-sdk-service', async (importOriginal) => {
    const actual = await importOriginal<any>()
    return {
        ...actual,
        getWasmSdk: async () => fakeSdk,
        wasmSdkService: Object.assign(actual.wasmSdkService ?? {}, {
            isReady: () => true,
            initializedNetwork: () => 'testnet',
            initialize: vi.fn(async () => { }),
        }),
    }
})

/* secure-storage: in-memory backend. */
const memory = new Map<string, string>()
vi.mock('@/lib/secure-storage', async (importOriginal) => {
    const actual = await importOriginal<any>()
    const backend = {
        set: (k: string, v: any) => { memory.set(k, String(v)) },
        get: (k: string) => memory.get(k) ?? null,
        delete: (k: string) => { memory.delete(k); return true },
    }
    return {
        ...actual,
        default: backend,
        secureStorage: backend,
        getMnemonic: () => memory.get('mnemonic') ?? null,
        getIdentityIdx: () => Number(memory.get('identity_idx')) || 0,
        storeIdentityIdx: (idx: number) => { memory.set('identity_idx', String(idx)) },
        /* The real getPrivateKey reads `pk_<id>` from the store — map it
         * to the same backend the tests write to (the legacy-slot test
         * depends on it). */
        getPrivateKey: (id: string) => memory.get(`pk_${id}`) ?? null,
    }
})

import { derive_key_from_seed_with_path } from '../../../lib/dash-wasm/compat.js'
import {
    normalizeKeyDetails,
    canDisableKey,
    nextFreeKeyId,
    defaultKeyTypeFor,
    addIdentityKeys,
    disableIdentityKeys,
    IdentityKeyDetails,
} from '../../../lib/identity-keys'
import { listSessionKeys } from '../../../lib/session-keys-store'

const MNEMONIC = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
/* A DIFFERENT VALID phrase — controls none of this identity's keys. */
const OTHER_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const ID = '8Yj6VuAEr5VMRhYeume9fNgCueYNv2oUJmWeBqX5UUXy'
const NETWORK = 'testnet' as const

/* ---- REAL derived keys (idx 0, the standard 5-key layout) ---- */
const deriveAt = (path: string) =>
    derive_key_from_seed_with_path(MNEMONIC, undefined, path, NETWORK)
const k0 = deriveAt("m/9'/1'/5'/0'/0'/0'/0'") // AUTH / MASTER
const k1 = deriveAt("m/9'/1'/5'/0'/0'/0'/1'") // AUTH / CRITICAL
const k2 = deriveAt("m/9'/1'/5'/0'/0'/0'/2'") // AUTH / HIGH
const k3 = deriveAt("m/9'/1'/5'/0'/0'/0'/3'") // TRANSFER / CRITICAL
const k4 = deriveAt("m/9'/1'/5'/0'/0'/0'/4'") // ENCRYPTION / MEDIUM (raw key)
/* Fresh slots beyond the standard layout. */
const k5 = deriveAt("m/9'/1'/5'/0'/0'/0'/5'")
const k6 = deriveAt("m/9'/1'/5'/0'/0'/0'/6'")

const { sha256 } = require('@noble/hashes/sha2.js')
const { ripemd160 } = require('@noble/hashes/legacy.js')
const { hexToBytes } = require('@noble/hashes/utils.js')
const hashOf = (pub: string) =>
    Buffer.from(ripemd160(sha256(hexToBytes(pub)))).toString('hex')

const H0 = hashOf(k0.public_key)
const H1 = hashOf(k1.public_key)
const H2 = hashOf(k2.public_key)
const H3 = hashOf(k3.public_key)
const H4 = hashOf(k4.public_key) // comparable form of the raw-key entry
const H5 = hashOf(k5.public_key)
const H6 = hashOf(k6.public_key)

/* A registered-key entry in the CLASS-GETTER shape. */
const entry = (
    keyId: number, purposeNum: number, securityNum: number, typeNum: number, dataHex: string,
    extra: Record<string, any> = {},
): any => ({
    keyId,
    purposeNumber: purposeNum,
    purpose: ['AUTHENTICATION', 'ENCRYPTION', 'DECRYPTION', 'TRANSFER'][purposeNum],
    securityLevelNumber: securityNum,
    securityLevel: ['MASTER', 'CRITICAL', 'HIGH', 'MEDIUM'][securityNum],
    keyTypeNumber: typeNum,
    keyType: ['ECDSA_SECP256K1', 'BLS12_381', 'ECDSA_HASH160'][typeNum],
    data: dataHex,
    ...extra,
})

/* The standard 5-key identity (on-chain shape). */
const standardFixture = (): any[] => [
    entry(0, 0, 0, 2, H0, { isMaster: true }),
    entry(1, 0, 1, 2, H1),
    entry(2, 0, 2, 2, H2),
    entry(3, 3, 1, 2, H3),
    /* ENCRYPTION keys carry the RAW compressed pubkey (66 hex). */
    entry(4, 1, 3, 0, k4.public_key),
]

/* The mutable on-chain state behind the fake SDK. */
let chain: any[] = []
const fakeSdk = {
    getIdentity: vi.fn(async () => ({ publicKeys: chain })),
    identityUpdate: vi.fn(async (opts: any) => {
        for (const pkic of opts.addPublicKeys ?? []) {
            const o = pkic.options ?? pkic
            chain.push(entry(
                o.keyId,
                ['AUTHENTICATION', 'ENCRYPTION', 'DECRYPTION', 'TRANSFER'].indexOf(o.purpose),
                ['MASTER', 'CRITICAL', 'HIGH', 'MEDIUM'].indexOf(o.securityLevel),
                ['ECDSA_SECP256K1', 'BLS12_381', 'ECDSA_HASH160'].indexOf(o.keyType),
                Buffer.from(o.data).toString('hex'),
            ))
        }
        for (const keyId of opts.disablePublicKeys ?? []) {
            const found = chain.find((k) => k.keyId === keyId)
            if (found) found.disabledAt = 1730000000000
        }
    }),
}

beforeEach(() => {
    memory.clear()
    memory.set('mnemonic', MNEMONIC)
    memory.set('identity_idx', '0')
    chain = standardFixture()
    fakeSdk.getIdentity.mockClear()
    fakeSdk.identityUpdate.mockClear()
    fakes.signerWifs.length = 0
    fakes.pkicInstances.length = 0
})

/* ------------------------------------------------------------------ */

describe('normalizeKeyDetails', () => {
    it('passes through hash160 data and names a master key', () => {
        const d = normalizeKeyDetails(entry(0, 0, 0, 2, H0, { isMaster: true }))
        expect(d.dataHex).toBe(H0)
        expect(d.purposeName).toBe('AUTHENTICATION')
        expect(d.securityName).toBe('MASTER')
        expect(d.keyTypeName).toBe('ECDSA_HASH160')
        expect(d.isMaster).toBe(true)
    })

    it('normalizes a SECP256K1 raw-key entry to its hash160 comparable', () => {
        const d = normalizeKeyDetails(entry(4, 1, 3, 0, k4.public_key))
        expect(d.dataHex).toBe(H4)
        expect(d.rawKeyHex).toBe(k4.public_key)
        expect(d.keyTypeName).toBe('ECDSA_SECP256K1')
        expect(d.isReadOnly).toBe(false)
    })

    it('accepts the toJSON shape (base64 data, limits as strings)', () => {
        /* A hash160-type key's data IS the 20-byte hash — the toJSON
         * shape carries it base64-encoded (the F26e lesson). */
        const raw = Buffer.from(hexToBytes(H2)).toString('base64')
        const d = normalizeKeyDetails({
            id: 2, purpose: 0, securityLevel: 2, type: 2, readOnly: true,
            data: raw, totalBudget: '1500000', expiresAt: 1893456000000,
        })
        expect(d.keyId).toBe(2)
        expect(d.dataHex).toBe(H2)
        expect(d.isReadOnly).toBe(true)
        expect(d.totalBudget).toBe(1500000n)
        expect(d.expiresAt).toBe(1893456000000n)
    })

    it('keeps a disabled key\'s disabledAt as a bigint', () => {
        const d = normalizeKeyDetails(entry(5, 0, 2, 2, H2, { disabledAt: 1730000000000 }))
        expect(d.disabledAt).toBe(1730000000000n)
    })
})

describe('canDisableKey (the protocol rules)', () => {
    const mk = (e: any): IdentityKeyDetails => normalizeKeyDetails(e)
    it('refuses the master key', () => {
        expect(canDisableKey(mk(entry(0, 0, 0, 2, H0, { isMaster: true }))).ok).toBe(false)
    })
    it('refuses a critical authentication key', () => {
        expect(canDisableKey(mk(entry(1, 0, 1, 2, H1))).ok).toBe(false)
    })
    it('refuses a transfer key', () => {
        expect(canDisableKey(mk(entry(3, 3, 1, 2, H3))).ok).toBe(false)
    })
    it('refuses an already-disabled key', () => {
        const v = canDisableKey(mk(entry(5, 0, 2, 2, H2, { disabledAt: 1 })))
        expect(v.ok).toBe(false)
        expect(v.reason).toContain('already disabled')
    })
    it('allows a high authentication key and an encryption key', () => {
        expect(canDisableKey(mk(entry(2, 0, 2, 2, H2))).ok).toBe(true)
        expect(canDisableKey(mk(entry(4, 1, 3, 0, k4.public_key))).ok).toBe(true)
    })
})

describe('keyId assignment + key-type defaults', () => {
    it('assigns max+1 (disabled keys still occupy ids)', () => {
        expect(nextFreeKeyId(standardFixture().map(normalizeKeyDetails))).toBe(5)
        const withAdded = [...standardFixture(), entry(7, 0, 2, 2, H2, { disabledAt: 1 })]
        expect(nextFreeKeyId(withAdded.map(normalizeKeyDetails))).toBe(8)
    })
    it('starts at 0 for an empty identity', () => {
        expect(nextFreeKeyId([])).toBe(0)
    })
    it('defaults ENCRYPTION to the raw-key type, signing keys to hash160', () => {
        expect(defaultKeyTypeFor('ENCRYPTION')).toBe('ECDSA_SECP256K1')
        expect(defaultKeyTypeFor('TRANSFER')).toBe('ECDSA_HASH160')
        expect(defaultKeyTypeFor('AUTHENTICATION')).toBe('ECDSA_HASH160')
    })
})

describe('addIdentityKeys (the on-chain ADD contract)', () => {
    it('adds a RANDOM key from a WIF-only MASTER session (the legacy pk_ slot) — with the back-up flag', async () => {
        /* The owner's report: signed in with the AUTH MASTER key (no
         * phrase) — the master WIF sits in the LEGACY connect slot. The
         * new key is generated FRESH (random), registers on-chain, and is
         * flagged fromSeed=false so the UI shows the BACK-UP warning. */
        memory.delete('mnemonic')
        memory.set(`pk_${ID}`, k0.private_key_wif)
        const origRandom = (globalThis as any).crypto.getRandomValues
        let calls = 0
        ;(globalThis as any).crypto.getRandomValues = (a: Uint8Array) => {
            calls += 1
            for (let i = 0; i < a.length; i++) a[i] = (calls + i) % 251 + 1 /* valid scalars */
            return a
        }
        try {
            const added = await addIdentityKeys({
                network: NETWORK, identityId: ID,
                newKeys: [{ purpose: 'TRANSFER', securityLevel: 'CRITICAL' }],
            })
            expect(added).toHaveLength(1)
            expect(added[0].fromSeed).toBe(false)
            expect(added[0].keyId).toBe(5)
            expect(added[0].wif).toBeTruthy()
            expect(added[0].wif).not.toBe(k5.private_key_wif) /* random, NOT derived */
            /* The signer holds the LEGACY MASTER WIF + the new key. */
            expect(fakes.signerWifs[0]).toBe(k0.private_key_wif)
            expect(fakes.signerWifs).toContain(added[0].wif)
            /* Registered on the fake chain with the hash160 data. */
            expect(fakeSdk.identityUpdate).toHaveBeenCalledTimes(1)
            const onChain = chain.find((k) => k.keyId === 5)
            expect(onChain).toBeDefined()
            /* Auto-ACTIVATED into the session keystore. */
            const { loaded } = await listSessionKeys(NETWORK, ID)
            expect(loaded.get(5)).toBeDefined()
        } finally {
            ;(globalThis as any).crypto.getRandomValues = origRandom
        }
    })

    it('refuses honestly when the session holds NO master key (no phrase, no WIF)', async () => {
        memory.delete('mnemonic')
        await expect(addIdentityKeys({
            network: NETWORK, identityId: ID,
            newKeys: [{ purpose: 'TRANSFER', securityLevel: 'CRITICAL' }],
        })).rejects.toThrow('MASTER')
        expect(fakeSdk.identityUpdate).not.toHaveBeenCalled()
    })

    it('pre-refuses the protocol\'s illegal purpose/security pairs BEFORE signing', async () => {
        /* Live-proven on testnet: the chain rejects ENCRYPTION+CRITICAL
         * with 'purpose ENCRYPTION allows only for [MEDIUM]'. */
        await expect(addIdentityKeys({
            network: NETWORK, identityId: ID,
            newKeys: [{ purpose: 'ENCRYPTION', securityLevel: 'CRITICAL' }],
        })).rejects.toThrow('allows only for')
        expect(fakeSdk.identityUpdate).not.toHaveBeenCalled()
    })

    it('derives fresh keys at n>=5, signs with master + new keys, and auto-ACTIVATES', async () => {
        const added = await addIdentityKeys({
            network: NETWORK,
            identityId: ID,
            newKeys: [
                { purpose: 'TRANSFER', securityLevel: 'CRITICAL' },
                { purpose: 'ENCRYPTION', securityLevel: 'MEDIUM' },
            ],
        })

        /* keyIds = max+1, in order; derivation indices = 5, 6. */
        expect(added.map((a) => a.keyId)).toEqual([5, 6])
        expect(added.map((a) => a.derivationIndex)).toEqual([5, 6])

        /* The signer holds the MASTER WIF + both NEW WIFs (each new key
         * signs its own registration; the master signs the update). */
        expect(fakes.signerWifs).toEqual([k0.private_key_wif, k5.private_key_wif, k6.private_key_wif])

        /* The on-chain payloads: hash160 (20 bytes) for the TRANSFER key;
         * the raw compressed pubkey (33 bytes) for the ENCRYPTION key. */
        expect(fakeSdk.identityUpdate).toHaveBeenCalledTimes(1)
        const opts = fakeSdk.identityUpdate.mock.calls[0][0]
        expect(opts.addPublicKeys.length).toBe(2)
        const [pkicTransfer, pkicEnc] = fakes.pkicInstances.map((i) => i.options)
        expect(pkicTransfer.keyId).toBe(5)
        expect(Buffer.from(pkicTransfer.data).length).toBe(20)
        expect(Buffer.from(pkicTransfer.data).toString('hex')).toBe(H5)
        expect(pkicTransfer.purpose).toBe('TRANSFER')
        expect(pkicEnc.keyId).toBe(6)
        expect(Buffer.from(pkicEnc.data).toString('hex')).toBe(k6.public_key)
        expect(pkicEnc.keyType).toBe('ECDSA_SECP256K1')

        /* The chain state the fake recorded matches the derived material. */
        const onChain = chain.find((k) => k.keyId === 5)
        expect(onChain.data).toBe(H5)

        /* AUTO-ACTIVATED: the real session keystore holds both new keys. */
        expect(added.every((a) => a.activated)).toBe(true)
        const { loaded } = await listSessionKeys(NETWORK, ID)
        expect(loaded.get(5)?.fingerprint).toBe(H5.slice(0, 16))
        expect(loaded.get(6)?.fingerprint).toBe(H6.slice(0, 16))
    })

    it('respects a raised keyId ceiling', async () => {
        chain.push(entry(7, 0, 2, 2, H2))
        const added = await addIdentityKeys({
            network: NETWORK, identityId: ID,
            newKeys: [{ purpose: 'AUTHENTICATION', securityLevel: 'HIGH' }],
        })
        expect(added[0].keyId).toBe(8)
    })

    it('refuses a WIF-only session honestly (no phrase -> no derivation)', async () => {
        memory.delete('mnemonic')
        await expect(addIdentityKeys({
            network: NETWORK, identityId: ID,
            newKeys: [{ purpose: 'TRANSFER', securityLevel: 'CRITICAL' }],
        })).rejects.toThrow('recovery phrase')
    })

    it('resolves the master key by WALKING identity indices when the stored idx is wrong', async () => {
        memory.set('identity_idx', '1')
        const added = await addIdentityKeys({
            network: NETWORK, identityId: ID,
            newKeys: [{ purpose: 'TRANSFER', securityLevel: 'CRITICAL' }],
        })
        /* The master WIF found at idx 0 (the stored idx 1 is wrong). */
        expect(fakes.signerWifs[0]).toBe(k0.private_key_wif)
        /* The new key derived at the RESOLVED index (0), n=5. */
        expect(added[0].derivationIndex).toBe(5)
        expect(added[0].fingerprint).toBe(H5.slice(0, 16))
    })

    it('refuses honestly when the phrase controls no key of this identity', async () => {
        memory.set('mnemonic', OTHER_MNEMONIC)
        await expect(addIdentityKeys({
            network: NETWORK, identityId: ID,
            newKeys: [{ purpose: 'TRANSFER', securityLevel: 'CRITICAL' }],
        })).rejects.toThrow('MASTER')
    })
})

describe('disableIdentityKeys (the on-chain DISABLE contract)', () => {
    const withAddedHigh = () => {
        chain.push(entry(5, 0, 2, 2, H5))
    }

    it('disables an added key on-chain and de-activates it from the session', async () => {
        withAddedHigh()
        /* The session HOLDS the key (ACTIVE) before the disable. */
        const { addSessionKey } = await import('../../../lib/session-keys-store')
        await addSessionKey(NETWORK, ID, k5.private_key_wif)
        const before = await listSessionKeys(NETWORK, ID)
        expect(before.registered.length).toBe(6)
        expect(before.loaded.has(5)).toBe(true)

        const after = await disableIdentityKeys({
            network: NETWORK, identityId: ID, keyIds: [5],
        })
        expect(fakeSdk.identityUpdate).toHaveBeenCalledWith(
            expect.objectContaining({ disablePublicKeys: [5] })
        )
        const disabled = after.find((d) => d.keyId === 5)
        expect(disabled?.disabledAt).toBeDefined()
        /* De-activated from the session keystore. */
        const { loaded } = await listSessionKeys(NETWORK, ID)
        expect(loaded.has(5)).toBe(false)
    })

    it('refuses the master key', async () => {
        await expect(disableIdentityKeys({
            network: NETWORK, identityId: ID, keyIds: [0],
        })).rejects.toThrow('MASTER')
        expect(fakeSdk.identityUpdate).not.toHaveBeenCalled()
    })

    it('refuses a critical authentication key', async () => {
        await expect(disableIdentityKeys({
            network: NETWORK, identityId: ID, keyIds: [1],
        })).rejects.toThrow('CRITICAL')
        expect(fakeSdk.identityUpdate).not.toHaveBeenCalled()
    })

    it('refuses a transfer key', async () => {
        await expect(disableIdentityKeys({
            network: NETWORK, identityId: ID, keyIds: [3],
        })).rejects.toThrow('TRANSFER')
        expect(fakeSdk.identityUpdate).not.toHaveBeenCalled()
    })

    it('refuses an unknown key id', async () => {
        await expect(disableIdentityKeys({
            network: NETWORK, identityId: ID, keyIds: [99],
        })).rejects.toThrow('not registered')
    })

    it('works for a WIF-only session holding the MASTER WIF in the keystore', async () => {
        memory.delete('mnemonic')
        /* Place the master WIF in the keystore via the REAL addSessionKey
         * path (material-matched against the chain). */
        const { addSessionKey } = await import('../../../lib/session-keys-store')
        await addSessionKey(NETWORK, ID, k0.private_key_wif)
        withAddedHigh()
        const after = await disableIdentityKeys({
            network: NETWORK, identityId: ID, keyIds: [5],
        })
        expect(after.find((d) => d.keyId === 5)?.disabledAt).toBeDefined()
        /* The signer used the keystore-held master WIF. */
        expect(fakes.signerWifs).toEqual([k0.private_key_wif])
    })
})
