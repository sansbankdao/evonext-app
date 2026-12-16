// test/unit/lib/dm-service.test.mts
//
// The DM service unit pins (the mock-free surface). The heavy integration
// surface (poll/scan/send/groups) is LIVE-verified end-to-end against the
// real chain (scratch-dm-e2e.mts, 2026-12-15: 1:1 both directions + the
// full group lifecycle) and the crypto layer is pinned by
// dm-v5-crypto.test.mts — this file pins the wire-adjacent constants.

import { describe, it, expect, vi } from 'vitest'
import bs58 from 'bs58'
import { createdAtToMs, DmService, resolveDmContext } from '@/lib/dm/dm-service'

/* F68c: the lost-key rotation pin — peers must address the first ACTIVE
 * encryption key (a DISABLED first key is skipped). The mocked SDK shape
 * mirrors getIdentity().publicKeys with a disabledAt marker. */
const peerIdentity: { value: any } = { value: null }
vi.mock('@/lib/services/wasm-sdk-service', () => ({
    getWasmSdk: async () => ({ getIdentity: async () => peerIdentity.value }),
    /* rawEncryptionKeyHex's dynamic-import singleton (ready + testnet so
     * the resolveDmContext chain never tries a real init). */
    wasmSdkService: {
        isReady: () => true,
        initializedNetwork: () => 'testnet',
        initialize: async () => {},
    },
}))
import { DM_CONTRACT_ID_TESTNET, DM_CONTRACT_ID_MAINNET } from '@/lib/constants'
import { bytesToBase64, base64ToBytes, wifToPrivateKey, wifToPublicKey } from '@/lib/dm/bytes'
import { secp256k1 } from '@noble/curves/secp256k1'
import { sha256 } from '@noble/hashes/sha2.js'
import * as v5 from '@/lib/dm/v5'

/* F68e MULTI-KEY fixtures: real secp256k1 keypairs wrapped as testnet
 * WIFs (0xEF || key || 0x01 || sha256d-checksum, base58) — the exact
 * format wifToPrivateKey/wifToPublicKey parse. */
const toWif = (priv: Uint8Array) => {
    const body = new Uint8Array([0xef, ...priv, 0x01])
    const checksum = sha256(sha256(body)).slice(0, 4)
    return bs58.encode(new Uint8Array([...body, ...checksum]))
}
const mkKey = (seed: number) => {
    const priv = new Uint8Array(32).fill(seed)
    priv[31] = 1
    const wif = toWif(priv)
    return { wif, priv, pub: wifToPublicKey(wif) }
}
const MY_ID = 'EcbXLyhWeMB3BLmpVk1sWgtwQjUzaFASwhL3ShxXqdVa'
const MY_BYTES = bs58.decode(MY_ID)
const PEER_ID = 'FaqnHo1ryh4ohRzYkC6Hxs1Xv6ieZcBVjvZgJ7JUdfi8'

vi.mock('@/lib/session-keys-store', () => ({
    /* The registered keys mirror the identity fixture (setFixture sets it
     * before each resolveDmContext call). */
    fetchRegisteredKeys: async () => peerIdentity.value?.publicKeys ?? [],
    getSessionKeyWif: async (_identityId: string, keyId: number) =>
        keyId === 4 ? KEYS.k4.wif : keyId === 5 ? KEYS.k5.wif : null,
    getSessionWifForPurpose: async () => null,
}))
const KEYS = { k4: mkKey(0x04), k5: mkKey(0x05), peer: mkKey(0x99) }

/* F68e: the MY-side identity fixture — TWO registered ENCRYPTION keys,
 * #4 DISABLED (the lost one) and #5 ACTIVE — exactly the owner's rotated
 * layout. Shares the single wasm-sdk-service mock holder above. */
const setFixture = (withK4: boolean) => {
    peerIdentity.value = {
        publicKeys: [
            ...(withK4
                ? [{ id: 4, keyId: 4, keyType: 0, purpose: 1, data: Buffer.from(KEYS.k4.pub).toString('hex'), disabledAt: 1797385668493 }]
                : []),
            { id: 5, keyId: 5, keyType: 0, purpose: 1, data: Buffer.from(KEYS.k5.pub).toString('hex') },
        ],
    }
}

describe('the DM contract identifiers (the F59 43-char class)', () => {
    it('the testnet DM contract id decodes to exactly 32 bytes', () => {
        expect(bs58.decode(DM_CONTRACT_ID_TESTNET)).toHaveLength(32)
        expect(DM_CONTRACT_ID_TESTNET).toBe('B99itHbjKjqms59TDU7AV5wJ7vBqLL3vup4n5XyrajEd')
    })
    it('mainnet is NOT deployed (the honest empty state)', () => {
        expect(DM_CONTRACT_ID_MAINNET).toBe('')
    })
})

describe('createdAtToMs (the mixed-unit chain)', () => {
    it('normalizes seconds to ms and keeps ms', () => {
        // yapr's web SDK writes seconds; the mobile/5.1.1 + the web write ms.
        expect(createdAtToMs(1797309897)).toBe(1797309897000)
        expect(createdAtToMs(1797309897664)).toBe(1797309897664)
        expect(createdAtToMs(0)).toBe(0)
    })
})

describe('the bytes helpers (the DM wire encodings)', () => {
    it('base64 round-trips (the READ-side form + the on-chain query encoding)', () => {
        const tag = new Uint8Array(16).fill(0x5a)
        expect(base64ToBytes(bytesToBase64(tag))).toEqual(tag)
    })
    it('wifToPrivateKey takes the 32-byte key slice', () => {
        // A real testnet WIF (the F39 fixture path derives this shape).
        const wif = bs58.encode(new Uint8Array([
            0xef, ...new Uint8Array(32).fill(7), 0x01,
            ...new Uint8Array(4).fill(1),
        ]))
        expect(wifToPrivateKey(wif)).toHaveLength(32)
        expect(wifToPrivateKey(wif)).toEqual(new Uint8Array(32).fill(7))
    })
})

describe('peerEncryptionKey skips DISABLED keys (the F68c rotation rule)', () => {
    it('addresses the first ACTIVE encryption key after a lost-key rotation', async () => {
        const DEAD = '11'.repeat(33) // the lost/disabled first ENCRYPTION key
        const LIVE = '22'.repeat(33) // the freshly-registered replacement
        peerIdentity.value = {
            publicKeys: [
                { keyType: 'ECDSA_SECP256K1', purpose: 'ENCRYPTION', data: DEAD, disabledAt: 1797286119739n },
                { keyType: 'ECDSA_SECP256K1', purpose: 'ENCRYPTION', data: LIVE },
            ],
        }
        const svc = new DmService()
        const key = await svc.peerEncryptionKey('FaqnHo1ryh4ohRzYkC6Hxs1Xv6ieZcBVjvZgJ7JUdfi8')
        expect(key).not.toBeNull()
        expect(Buffer.from(key!).toString('hex')).toBe(LIVE)
    })
    it('still returns the first key when nothing is disabled (the normal case)', async () => {
        const FIRST = '33'.repeat(33)
        const SECOND = '44'.repeat(33)
        peerIdentity.value = {
            publicKeys: [
                { keyType: 'ECDSA_SECP256K1', purpose: 'ENCRYPTION', data: FIRST },
                { keyType: 'ECDSA_SECP256K1', purpose: 'ENCRYPTION', data: SECOND },
            ],
        }
        const svc = new DmService()
        const key = await svc.peerEncryptionKey('FaqnHo1ryh4ohRzYkC6Hxs1Xv6ieZcBVjvZgJ7JUdfi8')
        expect(Buffer.from(key!).toString('hex')).toBe(FIRST)
    })
})

describe('F68e: the MULTI-KEY DM engine', () => {
    it('resolveDmContext holds BOTH enc keys (active + disabled) with encWif = the first ACTIVE', async () => {
        setFixture(true)
        const res = await resolveDmContext('testnet', MY_ID)
        expect(res.ok).toBe(true)
        if (!res.ok) return
        expect(res.context.encKeys).toHaveLength(2)
        expect(res.context.encKeys!.map((k) => k.keyId)).toEqual([4, 5])
        expect(res.context.encKeys!.find((k) => k.keyId === 4)!.active).toBe(false)
        expect(res.context.encWif).toBe(KEYS.k5.wif)
    })

    it('a session holding ONLY the disabled key still resolves (reads work; encWif empty for new threads)', async () => {
        setFixture(true)
        const res = await resolveDmContext('testnet', MY_ID)
        expect(res.ok).toBe(true)
        if (!res.ok) return
        /* keystore mock holds both; simulate the disabled-only session: */
        const encKeys = res.context.encKeys!.filter((k) => !k.active)
        const ctx = { identityId: MY_ID, encWif: '', encKeys }
        const svc = new DmService()
        svc.setMyContext(ctx)
        expect((svc as any).encMats().map((m: any) => m.keyId)).toEqual([4])
    })

    it('two different held keys derive DIFFERENT gids for the same peer (the per-thread divergence)', () => {
        const peerBytes = bs58.decode(PEER_ID)
        const g4 = v5.deriveDirectKeys(KEYS.k4.priv, KEYS.peer.pub, MY_BYTES, peerBytes)
        const g5 = v5.deriveDirectKeys(KEYS.k5.priv, KEYS.peer.pub, MY_BYTES, peerBytes)
        expect(bs58.encode(g4.gid)).not.toBe(bs58.encode(g5.gid))
        expect(bs58.encode(g4.key)).not.toBe(bs58.encode(g5.key))
    })

    it('resolveDirectThread: the no-hit heuristic picks the LOWEST keyId for an EXISTING thread, memoizes the record', async () => {
        setFixture(true)
        const res = await resolveDmContext('testnet', MY_ID)
        if (!res.ok) throw new Error('resolution failed')
        const svc = new DmService()
        svc.setMyContext(res.context)
        /* Seed the state with an EXISTING direct (the #4-era thread). */
        ;(svc as any).state = v5.emptySelfState()
        ;(svc as any).state.directs.push({ peer: bs58.decode(PEER_ID), since: 1, readAt: 0, hiddenAt: 0 })
        ;(svc as any).loaded = true
        const resolved = await (svc as any).resolveDirectThread(PEER_ID)
        expect(resolved).not.toBeNull()
        expect(resolved.mat.keyId).toBe(4) /* the lowest held keyId — the rotation case */
        expect(svc.threadKeyMap[PEER_ID].k).toBe(4) /* memoized */
        expect(svc.threadKeyMap[PEER_ID].p).toMatch(/^[0-9a-f]{66}$/) /* the peer pub pinned */
        /* The recorded path now resolves without re-trialing. */
        const again = await (svc as any).resolveDirectThread(PEER_ID)
        expect(again.mat.keyId).toBe(4)
        expect(again.keys.gid).toEqual(resolved.keys.gid)
    })

    it('resolveDirectThread: a brand-new thread picks the first ACTIVE mat', async () => {
        setFixture(true)
        const res = await resolveDmContext('testnet', MY_ID)
        if (!res.ok) throw new Error('resolution failed')
        const svc = new DmService()
        svc.setMyContext(res.context)
        ;(svc as any).state = v5.emptySelfState()
        ;(svc as any).loaded = true
        const resolved = await (svc as any).resolveDirectThread(PEER_ID)
        expect(resolved.mat.keyId).toBe(5)
        expect(svc.threadKeyMap[PEER_ID].k).toBe(5)
    })

    it('the recorded PEER pub is used even when the live first-ACTIVE differs (peer-side rotation)', async () => {
        setFixture(true)
        const res = await resolveDmContext('testnet', MY_ID)
        if (!res.ok) throw new Error('resolution failed')
        const svc = new DmService()
        svc.setMyContext(res.context)
        /* Seed a record: thread keyed to my #4 against the PEER'S FIRST pub
         * (k4.pub in this fixture — the disabled-marked one). */
        svc.threadKeyMap[PEER_ID] = { k: 4, p: Buffer.from(KEYS.k4.pub).toString('hex') }
        const resolved = await (svc as any).resolveDirectThread(PEER_ID)
        /* The recorded pub (k4.pub) MUST win — NOT the live first-active
         * (k5.pub): derive the expected gid with the recorded pair. */
        const expected = v5.deriveDirectKeys(
            (res.context.encKeys!).find((x) => x.keyId === 4)!.priv,
            KEYS.k4.pub, MY_BYTES, bs58.decode(PEER_ID))
        expect(bs58.encode(resolved.keys.gid)).toBe(bs58.encode(expected.gid))
        expect(bs58.encode(resolved.keys.key)).toBe(bs58.encode(expected.key))
    })
})
