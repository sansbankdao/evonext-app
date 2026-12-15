// test/unit/lib/dm-service.test.mts
//
// The DM service unit pins (the mock-free surface). The heavy integration
// surface (poll/scan/send/groups) is LIVE-verified end-to-end against the
// real chain (scratch-dm-e2e.mts, 2026-12-15: 1:1 both directions + the
// full group lifecycle) and the crypto layer is pinned by
// dm-v5-crypto.test.mts — this file pins the wire-adjacent constants.

import { describe, it, expect } from 'vitest'
import bs58 from 'bs58'
import { createdAtToMs } from '@/lib/dm/dm-service'
import { DM_CONTRACT_ID_TESTNET, DM_CONTRACT_ID_MAINNET } from '@/lib/constants'
import { bytesToBase64, base64ToBytes, wifToPrivateKey } from '@/lib/dm/bytes'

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
