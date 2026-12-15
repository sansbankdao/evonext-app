// test/unit/lib/dm-v5-crypto.test.mts
/*
 * DM v5 crypto (lib/dm/v5.ts) — the byte-faithful port of yapr's lib/dm/
 * modules. Pins the key schedule, invite discovery, stream tags/bodies,
 * group keyrings/rosters and the self-state encoding.
 *
 * Ported from evonext-mobile __tests__/lib/dmV5Crypto.test.ts (their
 * jest suite — the same engine, the same vectors). The noble import
 * paths differ (this repo ships @noble 2.4.0: sha256 lives in sha2.js).
 */

import { describe, it, expect } from 'vitest'
import bs58 from 'bs58'
import { sha256 } from '@noble/hashes/sha2.js'
import * as v5 from '@/lib/dm/v5'
import { wifToPublicKey, concatBytes } from '@/lib/dm/bytes'

/* setup.ts mocks crypto.getRandomValues to return ZEROED arrays (the F29
 * note) — the env RNG is useless for key material here (a modRandom-derived
 * "random" key is DETERMINISTIC under it, and randomBytes(32) is the invalid
 * zero scalar). The suite derives every key from a sha256 counter instead:
 * deterministic, VARIED per call, and always a valid scalar. */
let scalarCounter = 0
const randomScalar = () => sha256(new Uint8Array([scalarCounter++]))

const ME = bs58.decode('4fqxvGp2mhjGDYnjPbYZX2bAdCGjUx1bYqvMfxdRqr8v')
const PEER = bs58.decode('ADtgYG2MHikwv4UiZeY8faUsEkH1YDjEnJFhGbuXLfFB')

const wifOf = (priv: Uint8Array): string => {
    // Compressed-pub WIF: 0xEF (testnet) + key + 0x01 + checksum(double sha).
    const body = concatBytes(new Uint8Array([0xef]), priv, new Uint8Array([0x01]))
    const hash = sha256(sha256(body))
    return bs58.encode(concatBytes(body, hash.slice(0, 4)))
}

describe('DM v5 1:1 keys (§4.3)', () => {
    it('both sides derive the same gid and key', () => {
        const myPriv = randomScalar()
        const peerPriv = randomScalar()
        const myPub = wifToPublicKey(wifOf(myPriv))
        const peerPub = wifToPublicKey(wifOf(peerPriv))

        const mine = v5.deriveDirectKeys(myPriv, peerPub, ME, PEER)
        const theirs = v5.deriveDirectKeys(peerPriv, myPub, PEER, ME)
        expect(mine.gid).toEqual(theirs.gid)
        expect(mine.key).toEqual(theirs.key)
        expect(mine.gid).toHaveLength(10)
    })

    it('refuses a conversation with yourself', () => {
        const priv = randomScalar()
        const pub = wifToPublicKey(wifOf(priv))
        expect(() => v5.deriveDirectKeys(priv, pub, ME, ME)).toThrow(/two different identities/)
    })
})

describe('DM v5 invites (§5.1)', () => {
    it('recognises my invites and rejects others', () => {
        const myPriv = randomScalar()
        const myPub = wifToPublicKey(wifOf(myPriv))
        const strangerPriv = randomScalar()

        const invite = v5.createInvite({
            recipientPublicKey: myPub,
            recipientId: ME,
            senderId: PEER,
            bucketLevel: 0,
            ephemeralPrivateKey: randomScalar(), // the env RNG is zeroed — explicit rand (the F29 rule)
        })
        expect(invite.bucket).toBe(1) // k = 0 → (1 << 0) | nothing
        expect(invite.epk).toHaveLength(33)
        expect(invite.check).toHaveLength(16)

        expect(v5.isInviteForMe(myPriv, invite, PEER)).toBe(true)
        expect(v5.isInviteForMe(strangerPriv, invite, PEER)).toBe(false)
        // A re-posted copy under another sender id fails the check.
        expect(v5.isInviteForMe(myPriv, invite, ME)).toBe(false)
    })

    it('bucket levels: three levels, the first always 1', () => {
        const levels = v5.bucketLevels(ME)
        expect(levels).toHaveLength(3)
        expect(levels[0]).toBe(1)
        expect(levels[1]).toBeGreaterThanOrEqual(2)
        expect(levels[1]).toBeLessThanOrEqual(3)
        expect(levels[2]).toBeGreaterThanOrEqual(4)
        expect(levels[2]).toBeLessThanOrEqual(7)
        expect(new Set(levels).size).toBe(3)
    })
})

describe('DM v5 streams (§6.1, §6.2)', () => {
    const streamKey = v5.deriveStreamKey(randomScalar(), v5.directOwnerId(), ME)

    it('tags never repeat within a stream and restart weekly', () => {
        const t00 = v5.messageTag(streamKey, 100, 0)
        const t01 = v5.messageTag(streamKey, 100, 1)
        const t10 = v5.messageTag(streamKey, 101, 0)
        expect(t00).toHaveLength(16)
        expect(t00).not.toEqual(t01)
        expect(t00).not.toEqual(t10)
    })

    it('encrypts and decrypts a text message with prev + type', () => {
        const position = { streamKey, senderId: ME, w: 100, j: 0 }
        const plain = {
            prev: { w: 99, b: 0, r: 3, j: 12 },
            content: { type: 'text' as const, text: 'hello v5' },
        }
        const { tag, body } = v5.encryptMessage(position, plain)
        expect(tag).toEqual(v5.messageTag(streamKey, 100, 0))
        expect(body.length).toBeGreaterThanOrEqual(128 + v5.AES_GCM_IV_LENGTH + 16) // padded class + GCM

        const back = v5.decryptMessage(position, body)
        expect(back.prev).toEqual(plain.prev)
        expect(back.content).toEqual({ type: 'text', text: 'hello v5' })

        // Tampering fails.
        const tampered = new Uint8Array(body)
        tampered[tampered.length - 1] ^= 1
        expect(v5.tryDecryptMessage(position, tampered)).toBeNull()
    })

    it('prev encodes and decodes; zero is null', () => {
        const p = { w: 5, b: 2, r: 7, j: 9 }
        expect(v5.decodePrev(v5.encodePrev(p))).toEqual(p)
        expect(v5.decodePrev(v5.encodePrev(null))).toBeNull()
        expect(v5.encodePrev(null)).toHaveLength(12)
    })

    it('splits long text across messages within the class bound', () => {
        const long = 'x'.repeat(v5.MAX_TEXT_BYTES * 2 + 50)
        const pieces = v5.splitText(long)
        expect(pieces.length).toBeGreaterThan(1)
        for (const piece of pieces) {
            expect(new TextEncoder().encode(piece).length).toBeLessThanOrEqual(v5.MAX_TEXT_BYTES)
        }
        expect(pieces.join('')).toBe(long)
    })
})

describe('DM v5 group keys (§4.4, §4.5)', () => {
    it('ratchets one-way per add', () => {
        const secret = randomScalar()
        const k00 = v5.deriveEpochKey(secret, 0, 0)
        const k01 = v5.ratchetKey(k00, 0, 1)
        const k02 = v5.ratchetKey(k01, 0, 2)
        expect(k01).not.toEqual(k00)
        expect(v5.ratchetTo(k00, 0, 0, 2)).toEqual(k02)
        expect(() => v5.ratchetTo(k02, 0, 2, 1)).toThrow(/backwards/)
        expect(v5.keyCheck(k01)).toHaveLength(8)
        expect(v5.keyCheck(k01)).not.toEqual(v5.keyCheck(k02))
    })

    it('wraps a new base key into member slots; the removed member finds none', () => {
        const ownerPriv = randomScalar()
        const memberPriv = randomScalar()
        const removedPriv = randomScalar()
        const memberPub = wifToPublicKey(wifOf(memberPriv))
        const gid = v5.deriveGroupId(v5.deriveSelfRoot(ownerPriv), 0)
        expect(gid).toHaveLength(10)

        const secret = v5.deriveGroupSecret(ownerPriv, gid)
        const keyring = v5.buildKeyring({
            ownerPrivateKey: ownerPriv,
            ownerId: ME,
            gid,
            b: 1,
            groupSecret: secret,
            members: [
                { id: PEER, publicKey: memberPub },
            ],
        })
        expect(keyring.baseKey).toHaveLength(32)
        expect(keyring.blob.length).toBe(16 + 8 + v5.keyringSlotCount(1) * 32)

        // The surviving member unwraps the new base key.
        const memberKey = v5.openKeyringSlot(keyring.blob, {
            myPrivateKey: memberPriv,
            otherPublicKey: wifToPublicKey(wifOf(ownerPriv)),
            gid, ownerId: ME, memberId: PEER, b: 1,
        })
        expect(memberKey).toEqual(keyring.baseKey)

        // The removed member has no slot.
        const removedKey = v5.openKeyringSlot(keyring.blob, {
            myPrivateKey: removedPriv,
            otherPublicKey: wifToPublicKey(wifOf(ownerPriv)),
            gid, ownerId: ME, memberId: ME, b: 1,
        })
        expect(removedKey).toBeNull()

        // The owner re-derives from S + nonce.
        expect(v5.ownerKeyringBaseKey(secret, 1, keyring.blob)).toEqual(keyring.baseKey)
    })
})

describe('DM v5 roster (§5.4)', () => {
    it('encodes, decrypts at the current epoch and ratchets open', () => {
        const secret = randomScalar()
        const gid = v5.deriveGroupId(v5.deriveSelfRoot(secret), 1)
        const k03 = v5.deriveEpochKey(secret, 0, 3)
        const roster: v5.RosterContent = {
            b: 0, r: 3, name: 'Dash people', avatarRef: '',
            members: [ME, PEER],
            ended: false,
            epochLog: [{ b: 0, r: 0, startWeek: 90 }, { b: 0, r: 3, startWeek: 100 }],
        }
        const blob = v5.encryptRoster(k03, gid, roster)

        // Opening from an older held key ratchets forward (maxSteps).
        const k01 = v5.deriveEpochKey(secret, 0, 1)
        const opened = v5.openRoster({ blob, gid, known: { b: 0, r: 1, key: k01 }, maxSteps: 5 })
        expect(opened).not.toBeNull()
        expect(opened!.content.name).toBe('Dash people')
        expect(opened!.content.r).toBe(3)
        expect(opened!.content.members).toHaveLength(2)
        expect(opened!.key).toEqual(k03)

        // Zero steps with the exact key also works.
        expect(v5.openRoster({ blob, gid, known: { b: 0, r: 3, key: k03 }, maxSteps: 0 })!.content.b).toBe(0)
    })

    it('the epoch log appends only on change and keeps at most 16', () => {
        const log = v5.logEpoch([{ b: 0, r: 0, startWeek: 1 }], { b: 0, r: 0 }, 5)
        expect(log).toHaveLength(1)
        const grown = v5.logEpoch(log, { b: 1, r: 0 }, 9)
        expect(grown).toHaveLength(2)
        let big = grown
        for (let i = 0; i < 20; i++) big = v5.logEpoch(big, { b: 2 + i, r: 0 }, 10 + i)
        expect(big).toHaveLength(16)
        expect(big[big.length - 1].b).toBe(21)
    })
})

describe('DM v5 self-state (§5.5)', () => {
    it('encodes, seals and reopens the cross-device state', () => {
        const encPriv = randomScalar()
        const selfRoot = v5.deriveSelfRoot(encPriv)
        const state = v5.emptySelfState()
        state.directs.push({ peer: PEER, since: 100, readAt: 123456, hiddenAt: 0 })
        state.groups.push({
            gid: v5.deriveGroupId(selfRoot, 0), owner: ME,
            earliestEpoch: { b: 0, r: 2 }, earliestKey: randomScalar(),
            since: 101, readAt: 999, hiddenAt: 0, anchorChangedAt: 55,
        })
        state.blocks.push({ id: PEER, blocked: true, changedAt: 77 })
        state.inviteScanCursor = 1734000000000
        state.nextGroupNumber = 3

        const fields = v5.sealSelfState(selfRoot, state)
        expect(fields.length).toBeLessThanOrEqual(3)
        const back = v5.openSelfState(selfRoot, fields)
        expect(back.directs).toHaveLength(1)
        expect(back.groups).toHaveLength(1)
        expect(back.blocks[0].blocked).toBe(true)
        expect(back.inviteScanCursor).toBe(1734000000000)
        expect(back.nextGroupNumber).toBe(3)

        expect(v5.isBlockedInState(back, PEER)).toBe(true)
        expect(v5.isBlockedInState(back, ME)).toBe(false)

        // A wrong key does not open it.
        expect(() => v5.openSelfState(v5.deriveSelfRoot(randomScalar()), fields)).toThrow()
    })
})

describe('DM v5 grant messages (§6.2)', () => {
    it('0x05 grants encode and decode with the group key', () => {
        const grant = { gid: v5.deriveGroupId(v5.deriveSelfRoot(randomScalar()), 2), b: 1, r: 0, key: randomScalar() }
        const decoded = v5.decodeGrant(v5.encodeGrant(grant))
        expect(decoded).toEqual(grant)

        const position = { streamKey: v5.deriveStreamKey(randomScalar(), v5.directOwnerId(), ME), senderId: ME, w: 50, j: 2 }
        const { tag, body } = v5.encryptMessage(position, { prev: null, content: { type: 'grant', grant } })
        const back = v5.decryptMessage(position, body)
        expect(back.content).toEqual({ type: 'grant', grant })
        expect(tag).toHaveLength(16)
    })
})
