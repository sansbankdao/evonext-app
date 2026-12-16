// test/unit/lib/dm-service.test.mts
//
// The DM service unit pins (the mock-free surface). The heavy integration
// surface (poll/scan/send/groups) is LIVE-verified end-to-end against the
// real chain (scratch-dm-e2e.mts, 2026-12-15: 1:1 both directions + the
// full group lifecycle) and the crypto layer is pinned by
// dm-v5-crypto.test.mts — this file pins the wire-adjacent constants.

import { describe, it, expect, vi } from 'vitest'
import bs58 from 'bs58'
import { createdAtToMs, DmService, resolveDmContext, mergeStates } from '@/lib/dm/dm-service'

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

/* The setup mock ZEROES crypto.getRandomValues — a zeroed ephemeral key is
 * an INVALID secp256k1 scalar and createInvite throws ('invalid scalar:
 * out of range'). Give THIS file a deterministic-but-valid source (the F29
 * explicit-randomness rule): an LCG emitting nonzero bytes < 0xFB keeps any
 * 32-byte draw strictly below the curve order. */
{
    let c = 0x2b
    ;(globalThis.crypto as any).getRandomValues = (arr: Uint8Array) => {
        for (let i = 0; i < arr.length; i++) {
            c = ((c * 31 + 7) % 251) || 1
            arr[i] = c
        }
        return arr
    }
}

/* §5/§4 pins (the mobile's reply): the DM write/query layer is mocked —
 * every assertion below runs against the REAL v5 crypto + the row-scoped
 * resolution ladder. The holders are lazily dereferenced (call-time) so
 * the hoisted vi.mock factories never hit a TDZ. */
const docsHolder: { value: any[] } = { value: [] }
vi.mock('@/lib/dash-wasm/compat', () => ({
    get_documents: async () => docsHolder.value,
}))
vi.mock('@/lib/dm/v15-sdk', () => ({
    v15CreateDocument: async () => ({ success: true, document: { $id: `doc-${Math.random()}`, $revision: 1 } }),
    v15ReplaceDocument: async () => ({ success: true, document: { $id: 'doc-repl', $revision: 2 } }),
}))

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

/* The fixture context: BOTH registered enc keys held (#4 DISABLED + #5
 * ACTIVE) — the owner's rotated layout; the PEER's pubs share the same
 * identity fixture (the wasm mock is identity-agnostic). */
async function rotatedContext() {
    setFixture(true)
    const res = await resolveDmContext('testnet', MY_ID)
    if (!res.ok) throw new Error('resolution failed')
    const svc = new DmService()
    svc.setMyContext(res.context)
    ;(svc as any).state = v5.emptySelfState()
    ;(svc as any).loaded = true
    return { svc, ctx: res.context }
}

const K4_PUB_HEX = Buffer.from(KEYS.k4.pub).toString('hex')
const K5_PUB_HEX = Buffer.from(KEYS.k5.pub).toString('hex')
const freshPairGid = () => bs58.encode(
    v5.deriveDirectKeys(KEYS.k5.priv, KEYS.k5.pub, MY_BYTES, bs58.decode(PEER_ID)).gid)
const oldPairGid = () => bs58.encode(
    v5.deriveDirectKeys(KEYS.k4.priv, KEYS.k4.pub, MY_BYTES, bs58.decode(PEER_ID)).gid)

describe('F68f: mergeStates preserves superseded rows (§5.3)', () => {
    const row = (peer: Uint8Array, since: number, readAt = 0): v5.DirectConversation =>
        ({ peer, since, readAt, hiddenAt: 0 })

    it('a local-only second row for the same peer survives the merge', () => {
        const peer = bs58.decode(PEER_ID)
        const chain = v5.emptySelfState()
        chain.directs.push(row(peer, 5))
        const local = v5.emptySelfState()
        local.directs.push(row(peer, 5), row(peer, 5, 111))
        const merged = mergeStates(chain, local)
        expect(merged.directs).toHaveLength(2)
    })

    it('read-marking merges into the OCCURRENCE-matched row, not across rows', () => {
        const peer = bs58.decode(PEER_ID)
        const chain = v5.emptySelfState()
        chain.directs.push(row(peer, 5), row(peer, 5))
        const local = v5.emptySelfState()
        local.directs.push(row(peer, 5, 0), row(peer, 5, 222))
        const merged = mergeStates(chain, local)
        expect(merged.directs).toHaveLength(2)
        expect(merged.directs[0].readAt).toBe(0)
        expect(merged.directs[1].readAt).toBe(222)
    })
})

describe('F68f: the stale-pair SUPERSEDE (§5)', () => {
    it('a new chat NEVER continues a peer-disabled pair: a FRESH thread + row + pin', async () => {
        const { svc } = await rotatedContext()
        /* Row 0 = the #4-era thread, its pair's PEER side (k4.pub) DISABLED. */
        ;(svc as any).state.directs.push({ peer: bs58.decode(PEER_ID), since: 1, readAt: 0, hiddenAt: 0 })
        svc.threadKeyMap[PEER_ID] = { k: 4, p: K4_PUB_HEX }
        const created = await svc.getOrCreateConversation(PEER_ID)
        expect(created.isNew).toBe(true)
        expect(created.conversationId).toBe(freshPairGid())
        expect(created.conversationId).not.toBe(oldPairGid())
        /* TWO rows + the fresh row pinned (k=5, p=k5.pub) at index 1. */
        expect((svc as any).state.directs).toHaveLength(2)
        expect(svc.threadKeyMap[`${PEER_ID}#1`]).toEqual({ k: 5, p: K5_PUB_HEX })
    })

    it('the old thread stays resolved on the OLD pair (it is superseded, not re-keyed)', async () => {
        const { svc } = await rotatedContext()
        ;(svc as any).state.directs.push({ peer: bs58.decode(PEER_ID), since: 1, readAt: 0, hiddenAt: 0 })
        svc.threadKeyMap[PEER_ID] = { k: 4, p: K4_PUB_HEX }
        await svc.getOrCreateConversation(PEER_ID)
        const r0 = await (svc as any).resolveRowThread(PEER_ID, 0)
        expect(r0.mat.keyId).toBe(4)
        expect(bs58.encode(r0.keys.gid)).toBe(oldPairGid())
    })

    it('§5.4 idempotence: a repeated start-chat returns the SAME fresh thread, no third row', async () => {
        const { svc } = await rotatedContext()
        ;(svc as any).state.directs.push({ peer: bs58.decode(PEER_ID), since: 1, readAt: 0, hiddenAt: 0 })
        svc.threadKeyMap[PEER_ID] = { k: 4, p: K4_PUB_HEX }
        const first = await svc.getOrCreateConversation(PEER_ID)
        const second = await svc.getOrCreateConversation(PEER_ID)
        expect(second.isNew).toBe(false)
        expect(second.conversationId).toBe(first.conversationId)
        expect((svc as any).state.directs).toHaveLength(2)
    })

    it('an EXISTING thread whose peer side is ACTIVE is NOT superseded (no new row)', async () => {
        const { svc } = await rotatedContext()
        ;(svc as any).state.directs.push({ peer: bs58.decode(PEER_ID), since: 1, readAt: 0, hiddenAt: 0 })
        /* The pair's peer side = k5.pub — ACTIVE: live, no supersede. */
        svc.threadKeyMap[PEER_ID] = { k: 4, p: K5_PUB_HEX }
        const created = await svc.getOrCreateConversation(PEER_ID)
        expect(created.isNew).toBe(false)
        expect((svc as any).state.directs).toHaveLength(1)
        const expected = v5.deriveDirectKeys(KEYS.k4.priv, KEYS.k5.pub, MY_BYTES, bs58.decode(PEER_ID))
        expect(created.conversationId).toBe(bs58.encode(expected.gid))
    })

    it('§5.1 sendMessage cryptos on the thread GET-OR-CREATE returned (lands in the FRESH thread)', async () => {
        const { svc } = await rotatedContext()
        ;(svc as any).state.directs.push({ peer: bs58.decode(PEER_ID), since: 1, readAt: 0, hiddenAt: 0 })
        svc.threadKeyMap[PEER_ID] = { k: 4, p: K4_PUB_HEX }
        const sent = await svc.sendMessage(PEER_ID, 'fresh after rotation')
        expect(sent).not.toBeNull()
        expect(sent!.conversationId).toBe(freshPairGid())
        /* The OLD thread received NOTHING. */
        expect((svc.localThreads[oldPairGid()] ?? [])).toHaveLength(0)
        expect((svc.localThreads[freshPairGid()] ?? []).map((m) => m.content))
            .toEqual(['fresh after rotation'])
    })

    it('§5.3 the ACTIVE-THREAD send rides the OLD pair (a reply in a superseded thread)', async () => {
        const { svc } = await rotatedContext()
        ;(svc as any).state.directs.push(
            { peer: bs58.decode(PEER_ID), since: 1, readAt: 0, hiddenAt: 0 },
            { peer: bs58.decode(PEER_ID), since: 2, readAt: 0, hiddenAt: 0 })
        svc.threadKeyMap[PEER_ID] = { k: 4, p: K4_PUB_HEX }
        svc.threadKeyMap[`${PEER_ID}#1`] = { k: 5, p: K5_PUB_HEX }
        const sent = await svc.sendMessageInConversation(oldPairGid(), 'reply on the old pair')
        expect(sent!.conversationId).toBe(oldPairGid())
        expect(svc.localThreads[freshPairGid()] ?? []).toHaveLength(0)
    })
})

describe('F68f: the invite-per-key row assignment (§5.2)', () => {
    const inviteDoc = () => {
        const invite = v5.createInvite({
            recipientPublicKey: KEYS.k5.pub,
            recipientId: MY_BYTES,
            senderId: bs58.decode(PEER_ID),
            bucketLevel: 0,
        })
        return {
            bucket: invite.bucket, epk: invite.epk, check: invite.check,
            $ownerId: PEER_ID, $createdAt: Date.now(), $id: 'inv-' + Math.random(),
        }
    }

    it('an invite addressed to the NEW key creates the SECOND row while the #4-era row exists', async () => {
        const { svc } = await rotatedContext()
        ;(svc as any).state.directs.push({ peer: bs58.decode(PEER_ID), since: 1, readAt: 0, hiddenAt: 0 })
        svc.threadKeyMap[PEER_ID] = { k: 4, p: K4_PUB_HEX }
        docsHolder.value = [inviteDoc(), inviteDoc()]
        await (svc as any).scanInvites()
        /* BOTH invites matched key #5: the first created row #1 (pinned to
         * the sender's current pub); the second found the row + re-recorded
         * — NO third row (the fresh-device explosion guard). */
        expect((svc as any).state.directs).toHaveLength(2)
        expect(svc.threadKeyMap[`${PEER_ID}#1`]).toEqual({ k: 5, p: K5_PUB_HEX })
    })
})

describe('F68f: the permanent disabled-key banner (§4)', () => {
    const seedRow = (svc: DmService) => {
        ;(svc as any).state.directs.push({ peer: bs58.decode(PEER_ID), since: 1, readAt: 0, hiddenAt: 0 })
    }

    it('my disabled key → { myDisabled: true, peerDisabled: false }', async () => {
        const { svc } = await rotatedContext()
        seedRow(svc)
        svc.threadKeyMap[PEER_ID] = { k: 4, p: K5_PUB_HEX }
        expect(await svc.threadKeyStatus(PEER_ID)).toEqual({ myDisabled: true, peerDisabled: false })
    })

    it("the peer's disabled pub → { myDisabled: false, peerDisabled: true }", async () => {
        const { svc } = await rotatedContext()
        seedRow(svc)
        svc.threadKeyMap[PEER_ID] = { k: 5, p: K4_PUB_HEX }
        expect(await svc.threadKeyStatus(PEER_ID)).toEqual({ myDisabled: false, peerDisabled: true })
    })

    it('both sides disabled → both flags', async () => {
        const { svc } = await rotatedContext()
        seedRow(svc)
        svc.threadKeyMap[PEER_ID] = { k: 4, p: K4_PUB_HEX }
        expect(await svc.threadKeyStatus(PEER_ID)).toEqual({ myDisabled: true, peerDisabled: true })
    })

    it('a fully-live pair → no flags (no banner)', async () => {
        const { svc } = await rotatedContext()
        seedRow(svc)
        svc.threadKeyMap[PEER_ID] = { k: 5, p: K5_PUB_HEX }
        expect(await svc.threadKeyStatus(PEER_ID)).toEqual({ myDisabled: false, peerDisabled: false })
    })

    it('the banner check is conversation-scoped (two threads, one peer)', async () => {
        const { svc } = await rotatedContext()
        ;(svc as any).state.directs.push(
            { peer: bs58.decode(PEER_ID), since: 1, readAt: 0, hiddenAt: 0 },
            { peer: bs58.decode(PEER_ID), since: 2, readAt: 0, hiddenAt: 0 })
        svc.threadKeyMap[PEER_ID] = { k: 4, p: K4_PUB_HEX }      /* the OLD pair: BOTH disabled */
        svc.threadKeyMap[`${PEER_ID}#1`] = { k: 5, p: K5_PUB_HEX } /* the FRESH pair: both live */
        expect(await svc.threadKeyStatus(PEER_ID, oldPairGid())).toEqual({ myDisabled: true, peerDisabled: true })
        expect(await svc.threadKeyStatus(PEER_ID, freshPairGid())).toEqual({ myDisabled: false, peerDisabled: false })
    })
})
