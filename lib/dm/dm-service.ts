// lib/dm/dm-service.ts
//
// The DM v5 engine service for the WEB — the port of evonext-mobile's
// src/services/DmV5Service.ts (the yapr engine service, master 8ab44f7),
// built on lib/dm/v5.ts (the byte-faithful crypto port).
//
// Web adaptations (all probe-verified 2026-12-15, scratch-dm-probe.mts):
//   - Reads: the compat get_documents wrapper over the vendored wasm SDK
//     (rc.8 READS the DM contract fine — the format-v2 wall is
//     system-contract-only). The drive caps queries at 100 rows — the
//     invite scan PAGINATES (the mobile's limit-500 would fail here).
//     Tag WHERE values are base64 strings (hex also accepted; base58 and
//     nested arrays are rejected by the v1 query surface).
//   - Writes: the VENDORED wasm-sdk 5.1.1 (lib/dash-wasm-v15 + lib/dm/
//     v15-sdk.ts) — the testnet drive moved to protocol v15 and v15
//     changed the document-id derivation, so rc.8-era documentCreate is
//     REFUSED by consensus ('Invalid document transition id X, expected
//     Y' — live-proven 2026-12-15). Reads still work through rc.8 (the
//     standard app path); every DM write goes through v15CreateDocument /
//     v15ReplaceDocument (CRITICAL|HIGH AUTH key, material-matched).
//     $createdAt is CLIENT-SET on this chain: the mobile's evo-sdk 5.1.1
//     bridge writes MILLISECONDS, yapr's web SDK writes seconds, and the
//     RAW 5.1.1 wasm does NOT auto-set it (live-proven: a create without
//     the set lands with $createdAt null). The web therefore sets
//     createdAt = BigInt(Date.now()) EXPLICITLY on every create (mobile
//     parity) and normalizes reads via createdAtToMs (<1e12 = seconds).
//   - v15ReplaceDocument takes the CURRENT revision and adds 1 internally
//     — pass cache.revision, never the target.
//   - Storage: localStorage (AsyncStorage's role on mobile), keyed
//     `dmv5:{network}:{identityId}` — the mobile's exact key format.
//     The threads cache is PLAINTEXT, the mobile's deliberate v1 parity;
//     the UI surfaces this.
//   - The context: the mobile takes {identityId, encWif, signWif,
//     signKeyId}; the web resolves the ENCRYPTION WIF from the session
//     (keystore ENCRYPTION key → mnemonic-derived standard n=4 slot, with
//     the F64 extended slots 6..20 as fallback) and MATERIALLY VERIFIES it
//     against the identity's FIRST registered ENCRYPTION key (the key
//     peers address — a mismatched key breaks the ECDH both ways). The
//     signing key is resolved by the v15 write path (the keystore-first,
//     material-matched rule — the same chain stateTransitionService uses).
//
// Contract: testnet B99itHbjKjqms59TDU7AV5wJ7vBqLL3vup4n5XyrajEd
// (dmInvite/dmMessage/dmGroupDoc/dmSelfState; mainnet NOT deployed).
// Verified indexes: dmInvite bucketTime [bucket,$createdAt];
// dmMessage tag UNIQUE [tag]; dmGroupDoc ownerHandle [$ownerId,handle];
// dmSelfState owner UNIQUE [$ownerId].

import bs58 from 'bs58'
import { getWasmSdk } from '../services/wasm-sdk-service'
import { get_documents } from '../dash-wasm/compat'
import { v15CreateDocument, v15ReplaceDocument } from './v15-sdk'
import { DM_CONTRACT_ID_TESTNET, EVONEXT_CONTRACT_ID_MAINNET, EVONEXT_CONTRACT_ID_TESTNET } from '../constants'
import { getMnemonic, getIdentityIdx } from '../secure-storage'
import { getSessionWifForPurpose, getSessionKeyWif, fetchRegisteredKeys } from '../session-keys-store'
import { bytesToBase64, base64ToBytes, wifToPrivateKey, wifToPublicKey } from './bytes'
import * as v5 from './v5'

export interface DmMessage {
    id: string
    senderId: string
    recipientId: string
    conversationId: string
    content: string
    createdAt: number
    decryptionFailed?: boolean
}

export interface DmConversation {
    /** Base58 gid (10 bytes) — directs and groups alike. */
    id: string
    participantId: string
    lastMessage: DmMessage | null
    unreadCount: number
    updatedAt: number
    /** Group extras (absent on 1:1). */
    isGroup?: boolean
    groupName?: string
    groupOwner?: string
    memberIds?: string[]
    ended?: boolean
}

export interface DmContext {
    identityId: string
    /** The FIRST ACTIVE held ENCRYPTION WIF — the NEW-thread key (message
     * crypto for new conversations + the backward-compat single-key field).
     * '' when the session holds only DISABLED enc keys (reads still work;
     * new threads are honestly refused). */
    encWif: string
    /** F68e MULTI-KEY: every held ENCRYPTION key (active AND disabled) —
     * each thread is permanently keyed to the pair (self key, peer key)
     * that created it, so a rotated identity reads old threads through the
     * old key and new threads through the active one. */
    encKeys?: EncKeyMat[]
}

/** One held ENCRYPTION key with its private material resolved. */
export interface EncKeyMat {
    keyId: number
    wif: string
    priv: Uint8Array
    active: boolean
}

export type DmContextResolution =
    | { ok: true; context: DmContext }
    | { ok: false; reason: 'no-identity' | 'no-registered-encryption-key' | 'no-session-encryption-key' | 'material-mismatch'; detail?: string }

interface LocalCache {
    /** encodeSelfState bytes, base64. */
    state: string | null
    selfDocId: string | null
    selfRevision: number
    /** streamKeyB64 -> newest (w, j) held, per sender stream. */
    streamCur: Record<string, { w: number; j: number }>
    /** gid base58 -> decrypted messages (append-only, last 200). */
    threads: Record<string, DmMessage[]>
    /** gid base58 -> owner-side group bookkeeping. */
    ownedGroups: Record<string, { name: string; members: string[]; b: number; r: number; docId: string; revision: number; keyId?: number }>
    /** gid base58 -> member-side roster snapshot. */
    memberRosters: Record<string, { name: string; members: string[]; b: number; r: number; ended: boolean; docId: string; revision: number }>
    /** F68e MULTI-KEY, §5.3 ROW-SCOPED: the (self keyId, peer pub) pair a
     * direct thread row is keyed to. k from the invite-scan match / the
     * trial / creation; p = the peer's 33-byte pub hex ('' = self side
     * known, peer side still to trial). The KEY is row-scoped: the bare
     * peerB58 = the peer's FIRST state row (the legacy single-thread
     * shape); `${peerB58}#${rowIdx}` = subsequent rows — a superseded peer
     * carries ONE row PER thread. Absent = unresolved (trial on next use). */
    threadPairs?: Record<string, { k: number; p: string }>
    /** F68e MULTI-KEY: keyId -> the per-key self-state doc (each enc key
     * seals the SAME merged state under its OWN self-root; a single-key
     * client still sees the full registry). */
    selfDocs?: Record<string, { docId: string; revision: number }>
}

const MAX_THREAD = 200
const STORAGE_PREFIX = 'dmv5:'
/** The drive's per-query row cap (probe: 'limit greater than max limit 100'). */
const QUERY_PAGE = 100

/** Normalize a raw $createdAt to milliseconds. This chain carries BOTH
 * units: yapr's web SDK writes seconds, the mobile's 5.1.1 writes ms. */
export function createdAtToMs(raw: number): number {
    return raw > 0 && raw < 1e12 ? raw * 1000 : raw
}

export class DmService {
    private network: 'mainnet' | 'testnet' = 'testnet'
    private ctx: DmContext | null = null

    /** Decoded self-state (null until loaded). */
    private state: v5.SelfState | null = null
    private cache: LocalCache = {
        state: null, selfDocId: null, selfRevision: 0,
        streamCur: {}, threads: {}, ownedGroups: {}, memberRosters: {},
    }
    private loaded = false
    private inFlight: Promise<void> | null = null
    /* F68e honest-state diagnostics (the §2.2-5 promise): signals for the
     * UI DIALOGS — never silent emptiness for a key the session lacks. */
    private diag = {
        /** Chain self-state docs exist that NO held key opens (history sealed
         * under a rotated-away key — the owner's exact case). */
        lockedStateDocCount: 0,
        /** Invites in my bucket that NO held key opens (a peer addressed me
         * at a key I no longer hold). */
        unmatchedInvitePeers: [] as string[],
    }
    private encryptionKeyCache = new Map<string, Uint8Array>()
    /** F68e: peerId base58 -> ALL the peer's enc pubs (active + disabled). */
    private peerPubCandidatesCache = new Map<string, Array<{ pub: Uint8Array; hex: string; active: boolean }>>()

    /* ---------------- wiring ---------------- */

    setNetwork(network: 'mainnet' | 'testnet') {
        this.network = network
        this.loaded = false
        this.state = null
        this.resetCache()
    }

    setMyContext(ctx: DmContext | null) {
        this.ctx = ctx
        this.loaded = false
        this.state = null
        this.diag = { lockedStateDocCount: 0, unmatchedInvitePeers: [] }
        /* CRITICAL (live-proven 2026-12-15): the cache MUST reset with the
         * context — loadCache merges over `this.cache`, so a stale
         * previous-identity cache (threads/streamCur/state bytes) would
         * BLEED into the new identity's local state and, through
         * mergeStates(chain, local), poison the in-memory self-state (a
         * phantom self-direct appeared exactly this way in the e2e). The
         * mobile never swaps contexts in one process; the web service
         * must survive it (tests + multi-identity sessions). */
        this.resetCache()
    }

    private resetCache(): void {
        this.cache = {
            state: null, selfDocId: null, selfRevision: 0,
            streamCur: {}, threads: {}, ownedGroups: {}, memberRosters: {},
            threadPairs: {}, selfDocs: {},
        }
    }

    get identityId(): string | null {
        return this.ctx?.identityId ?? null
    }

    private get contractId(): string | null {
        return this.network === 'testnet' ? DM_CONTRACT_ID_TESTNET : null
    }

    private get me(): Uint8Array | null {
        return this.ctx ? bs58.decode(this.ctx.identityId) : null
    }

    /* ---------------- F68e MULTI-KEY ---------------- */

    /** Every held ENCRYPTION key with its private material (the explicit
     * multi-key set, or the legacy single-key context as a one-element
     * fallback — full backward compat for every existing caller/test). */
    private encMats(): EncKeyMat[] {
        if (!this.ctx) return []
        if (this.ctx.encKeys && this.ctx.encKeys.length > 0) return this.ctx.encKeys
        if (!this.ctx.encWif) return []
        return [{ keyId: -1, wif: this.ctx.encWif, priv: wifToPrivateKey(this.ctx.encWif), active: true }]
    }

    /** The NEW-thread key: the first ACTIVE held mat (registered keyId
     * order); null when the session holds only disabled keys. */
    private activeEncMat(): EncKeyMat | null {
        return this.encMats().find((m) => m.active) ?? null
    }

    /** The cache key of a row's pin: row 0 keeps the legacy BARE peer key
     * (every pre-supersede record + the single-thread tests); rows 1+ ride
     * `peer#N` — one thread per row (§5.3). */
    private pinKeyFor(peerB58: string, rowIdx: number): string {
        return rowIdx === 0 ? peerB58 : `${peerB58}#${rowIdx}`
    }

    /** The state's direct rows for a peer, in array order (= creation
     * order: the oldest thread first, supersede-fresh rows appended). */
    private rowsForPeer(peerB58: string): v5.DirectConversation[] {
        if (!this.state) return []
        const peer = bs58.decode(peerB58)
        return this.state.directs.filter((c) => v5.bytesEqual(c.peer, peer))
    }

    private recordThreadPair(peerB58: string, k: number, p: string, rowIdx = 0): void {
        if (!this.cache.threadPairs) this.cache.threadPairs = {}
        const key = this.pinKeyFor(peerB58, rowIdx)
        const prev = this.cache.threadPairs[key]
        /* Never clobber a resolved peer side with an unknown one. */
        const peerHex = p || prev?.p || ''
        this.cache.threadPairs[key] = { k, p: peerHex }
    }

    /** Is the peer's PINNED pub a registered-DISABLED key? An unregistered
     * or unknown pub is NOT provably stale → false (best-effort, §4). */
    private async peerPubDisabled(peerB58: string, pubHex: string): Promise<boolean> {
        if (!pubHex) return false
        const pubs = await this.peerEncPubs(peerB58)
        const hit = pubs.find((x) => x.hex === pubHex)
        return hit ? !hit.active : false
    }

    /** ALL the peer's registered ENCRYPTION pubs (ACTIVE + DISABLED — an
     * existing thread may be keyed to a pub the peer has since disabled). */
    private async peerEncPubs(peerB58: string): Promise<Array<{ pub: Uint8Array; hex: string; active: boolean }>> {
        const cached = this.peerPubCandidatesCache.get(peerB58)
        if (cached) return cached
        const sdk = await getWasmSdk()
        const identity: any = await sdk.getIdentity(peerB58)
        const out: Array<{ pub: Uint8Array; hex: string; active: boolean }> = []
        for (const k of identity?.publicKeys ?? []) {
            /* The RAW wasm shape (live-probed 2026-12-16): plain objects with
             * ENUM STRINGS (purpose: "ENCRYPTION", keyType: "ECDSA_SECP256K1";
             * Number("ENCRYPTION") = NaN would skip EVERY enc key — the first
             * multi-enc-key peer pinned the wrong pub through the single-pub
             * fallback). Tolerant match, both forms (F26d/F68c patterns). */
            const purposeRaw: any = k.purpose ?? (typeof k.getPurpose === 'function' ? k.getPurpose() : undefined)
            const keyTypeRaw: any = k.keyType ?? (typeof k.getKeyType === 'function' ? k.getKeyType() : undefined)
            const isEnc = purposeRaw === 1 || String(purposeRaw).toUpperCase() === 'ENCRYPTION'
            const isSecp = keyTypeRaw === 0 || String(keyTypeRaw).toUpperCase() === 'ECDSA_SECP256K1'
            if (!isEnc || !isSecp) continue
            let dataHex: unknown = k.data
            if (typeof dataHex !== 'string' && typeof k.getData === 'function') dataHex = k.getData()
            if (typeof dataHex !== 'string') continue
            const hex = dataHex.toLowerCase()
            if (hex.length !== 66) continue /* hash160-normalized or unknown form */
            /* isDisabled triple-normalizes the transport shapes (§1). */
            /* noble 2.x rejects Buffer (cross-realm Uint8Array check) — copy to a plain view. */
            out.push({ pub: new Uint8Array(Buffer.from(hex, 'hex')), hex, active: !isDisabled(k) })
        }
        this.peerPubCandidatesCache.set(peerB58, out)
        return out
    }

    /**
     * Resolve a direct thread's (mat, keys): the thread is keyed to the
     * (self key, peer key) pair that CREATED it, permanently.
     *   1. the recorded mapping (invite-scan match / creation / a previous
     *      trial) — the fast path;
     *   2. a one-time TRIAL: for each held mat, derive the gid + probe the
     *      peer's message stream (20 tags: 5 weeks x j0..3) — the mat whose
     *      gid has on-chain messages is the thread key;
     *   3. no hit anywhere: an EXISTING state entry is an old/silent thread
     *      → the LOWEST-keyId held mat (the oldest key created it, the
     *      rotation case); a thread with no state entry is brand-new → the
     *      first ACTIVE mat.
     * Every resolution is memoized in the cache (one trial per thread).
     * §5.3 ROW-SCOPED: a superseded peer carries ONE row PER thread — the
     * rowIdx selects which; resolveDirectThread = the peer's row 0 (the
     * legacy single-thread view every pre-supersede caller uses).
     */
    private async resolveDirectThread(peerB58: string): Promise<{ mat: EncKeyMat; keys: v5.DirectKeys } | null> {
        const r = await this.resolveRowThread(peerB58, 0)
        return r ? { mat: r.mat, keys: r.keys } : null
    }

    private async resolveRowThread(peerB58: string, rowIdx: number): Promise<{ mat: EncKeyMat; keys: v5.DirectKeys; pair: { k: number; p: string } } | null> {
        if (!this.ctx || !this.me) return null
        const mats = this.encMats()
        if (mats.length === 0) return null
        const rows = this.rowsForPeer(peerB58)
        if (rowIdx > 0 && rowIdx >= rows.length) return null
        const peer = bs58.decode(peerB58)

        /* §5.3: an unpinned row on a MULTI-row peer needs the joint
         * attribution (fresh device / a row added by another client). */
        let recorded = this.cache.threadPairs?.[this.pinKeyFor(peerB58, rowIdx)]
        if (!recorded && rows.length > 1) {
            await this.attributeRows(peerB58)
            recorded = this.cache.threadPairs?.[this.pinKeyFor(peerB58, rowIdx)]
        }

        /* The peer's pub candidates: the recorded pub first, then ALL the
         * peer's registered enc pubs (a thread keyed to a since-disabled
         * peer key must keep using THAT pub). */
        const pubs = await this.peerEncPubs(peerB58)
        if (pubs.length === 0 && !recorded?.p) {
            /* No enc keys on-chain and none recorded — the pre-F68e shape
             * (the peerEncryptionKey cache may still hold a stale entry). */
            const live = await this.peerEncryptionKey(peerB58)
            if (!live) return null
            pubs.push({ pub: live, hex: Buffer.from(live).toString('hex'), active: true })
        }
        const keysFor = (m: EncKeyMat, pub: Uint8Array): v5.DirectKeys =>
            v5.deriveDirectKeys(m.priv, pub, this.me!, peer)

        /* 1. The recorded pair (creation / invite scan / a previous trial). */
        if (recorded) {
            const m = mats.find((x) => x.keyId === recorded.k) ?? (recorded.k === -1 ? mats[0] : undefined)
            if (m) {
                const pub = recorded.p ? new Uint8Array(Buffer.from(recorded.p, 'hex')) : undefined
                if (pub) return { mat: m, keys: keysFor(m, pub), pair: { k: m.keyId, p: recorded.p } }
                /* Self side known (invite match), peer side to trial below. */
                const hit = await this.trialThreadPair(peerB58, [m], pubs)
                if (hit) {
                    this.recordThreadPair(peerB58, m.keyId, hit.pubHex, rowIdx)
                    return { mat: m, keys: keysFor(m, hit.pub), pair: { k: m.keyId, p: hit.pubHex } }
                }
                const livePub = pubs.find((p) => p.active) ?? pubs[0]
                if (!livePub) return null
                this.recordThreadPair(peerB58, m.keyId, livePub.hex, rowIdx)
                return { mat: m, keys: keysFor(m, livePub.pub), pair: { k: m.keyId, p: livePub.hex } }
            }
        }

        /* 2. Single mat + single pub: no trial needed. */
        if (mats.length === 1 && pubs.length === 1) {
            this.recordThreadPair(peerB58, mats[0].keyId, pubs[0].hex, rowIdx)
            return { mat: mats[0], keys: keysFor(mats[0], pubs[0].pub), pair: { k: mats[0].keyId, p: pubs[0].hex } }
        }

        /* 3. The one-time pair trial: probe each (mat x pub) gid for real
         * messages on the peer's stream — the pair that checks out is the
         * thread's true key pair (memoized forever after). */
        const hit = await this.trialThreadPair(peerB58, mats, pubs)
        if (hit) {
            const m = mats.find((x) => x.keyId === hit.keyId) ?? mats[0]
            this.recordThreadPair(peerB58, m.keyId, hit.pubHex, rowIdx)
            return { mat: m, keys: keysFor(m, hit.pub), pair: { k: m.keyId, p: hit.pubHex } }
        }

        /* 4. No on-chain signal: an EXISTING row 0 is an old/silent thread →
         * (lowest held keyId x first ACTIVE peer pub) — the rotation case;
         * later rows are supersede-fresh → the first ACTIVE pair; a thread
         * with no state entry is brand-new → the first ACTIVE mat. */
        const existing = rowIdx < rows.length
        const m = existing
            ? (rowIdx === 0
                ? mats.slice().sort((a, b) => a.keyId - b.keyId)[0]
                : this.activeEncMat() ?? mats.slice().sort((a, b) => a.keyId - b.keyId)[0])
            : (this.activeEncMat() ?? mats[0])
        const livePub = pubs.find((p) => p.active) ?? pubs[0]
        if (!livePub) return null
        this.recordThreadPair(peerB58, m.keyId, livePub.hex, rowIdx)
        return { mat: m, keys: keysFor(m, livePub.pub), pair: { k: m.keyId, p: livePub.hex } }
    }

    /**
     * §5.3 (the mobile's pair-discovery): attribute a superseded peer's
     * ROWS to (self key, peer pub) pairs JOINTLY — the recorded pairs
     * first, then ONE batched trial over all candidate pairs, assigning
     * rows (creation order) to hits (history depth: the oldest row gets
     * the deepest pair). Leftover rows fall to the heuristics at resolve
     * time. Only the UNPINNED rows are attributed.
     */
    private async attributeRows(peerB58: string): Promise<void> {
        const rows = this.rowsForPeer(peerB58)
        if (rows.length <= 1) return
        const mats = this.encMats()
        if (mats.length === 0) return
        const pinned: Array<{ k: number; p: string } | undefined> =
            rows.map((_, i) => this.cache.threadPairs?.[this.pinKeyFor(peerB58, i)])
        const todo: number[] = []
        rows.forEach((_, i) => { if (!pinned[i]) todo.push(i) })
        if (todo.length === 0) return
        const pubs = await this.peerEncPubs(peerB58)
        if (pubs.length === 0) return /* unresolvable now — the row resolver retries */
        const hits = await this.trialThreadPairs(peerB58, mats, pubs)
        const taken = new Set(pinned.filter(Boolean).map((x) => `${x!.k}:${x!.p}`))
        const byDepth = hits
            .filter((h) => !taken.has(`${h.keyId}:${h.pubHex}`))
            .sort((a, b) => b.hits - a.hits)
        for (const rowIdx of todo) {
            const hit = byDepth.shift()
            const m = hit ? mats.find((x) => x.keyId === hit.keyId) : null
            if (hit && m) {
                this.recordThreadPair(peerB58, m.keyId, hit.pubHex, rowIdx)
            } else {
                /* No on-chain evidence for this row: row 0 is the old/silent
                 * thread (lowest held keyId); later rows are supersede-fresh
                 * (the first ACTIVE pair). */
                const mat = rowIdx === 0
                    ? mats.slice().sort((a, b) => a.keyId - b.keyId)[0]
                    : this.activeEncMat() ?? mats.slice().sort((a, b) => a.keyId - b.keyId)[0]
                const livePub = pubs.find((p) => p.active) ?? pubs[0]
                if (livePub) this.recordThreadPair(peerB58, mat.keyId, livePub.hex, rowIdx)
            }
        }
    }

    /** The (mat x peer-pub) gid trial — the FIRST hitting pair in candidate
     * order (the single-thread probe; §3 of the mobile's ladder). */
    private async trialThreadPair(
        peerB58: string,
        mats: EncKeyMat[],
        pubs: Array<{ pub: Uint8Array; hex: string; active: boolean }>,
    ): Promise<{ keyId: number; pub: Uint8Array; pubHex: string } | null> {
        const hits = await this.trialThreadPairs(peerB58, mats, pubs)
        return hits[0] ?? null
    }

    /** §5.3: ALL hitting pairs with their tag-hit counts (the joint
     * attribution's depth signal — a pair with more on-chain tags is the
     * older thread). Candidates batch at the drive's per-query cap. Tags
     * are unique per (key, sender, week, j); one query per 5 candidates. */
    private async trialThreadPairs(
        peerB58: string,
        mats: EncKeyMat[],
        pubs: Array<{ pub: Uint8Array; hex: string; active: boolean }>,
    ): Promise<Array<{ keyId: number; pub: Uint8Array; pubHex: string; hits: number }>> {
        if (!this.me) return []
        const peer = bs58.decode(peerB58)
        const week = v5.weekOf(Date.now())
        type Cand = { keyId: number; pub: Uint8Array; pubHex: string; tags: Set<string> }
        const cands: Cand[] = []
        for (const m of mats) {
            for (const p of pubs) {
                let keys: v5.DirectKeys
                try {
                    keys = v5.deriveDirectKeys(m.priv, p.pub, this.me!, peer)
                } catch { continue }
                const streamKey = v5.deriveStreamKey(keys.key, v5.directOwnerId(), peer)
                const tags = new Set<string>()
                for (let w = Math.max(0, week - 4); w <= week; w++) {
                    for (let j = 0; j <= 3; j++) tags.add(bytesToBase64(v5.messageTag(streamKey, w, j)))
                }
                cands.push({ keyId: m.keyId, pub: p.pub, pubHex: p.hex, tags })
            }
        }
        if (cands.length === 0) return []
        /* One batched query per 5 candidates (each carries 20 tags; the
         * batch caps at the drive's per-query limit). */
        const out = new Map<number, { keyId: number; pub: Uint8Array; pubHex: string; hits: number }>()
        const BATCH = Math.max(1, Math.floor(QUERY_PAGE / 20))
        for (let base = 0; base < cands.length; base += BATCH) {
            const slice = cands.slice(base, base + BATCH)
            const allTags = slice.flatMap((c) => [...c.tags])
            if (allTags.length === 0) continue
            try {
                const rows = await this.bridgeQuery('dmMessage', [['tag', 'in', allTags]], [['tag', 'asc']], allTags.length)
                if (rows.length === 0) continue
                for (const [i, c] of slice.entries()) {
                    const n = rows.filter((r: any) => c.tags.has(String(r.tag))).length
                    if (n > 0) out.set(base + i, { keyId: c.keyId, pub: c.pub, pubHex: c.pubHex, hits: n })
                }
            } catch { /* probe failure — fall to the heuristic */ }
        }
        /* Candidate-order list (mats x pubs iteration order). */
        return [...out.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v)
    }

    /**
     * F68e: the ENCRYPTION private key an OWNED group was created under
     * (the group secret + epoch keys derive from it). Resolution:
     *   1. the recorded creating keyId (createGroup / a previous resolve);
     *   2. an OFFLINE trial: the group's earliestKey == deriveEpochKey(
     *      deriveGroupSecret(mat.priv, gid), b, r) — the match is exact;
     *   3. the first ACTIVE held mat (a group created this session).
     */
    private async resolveOwnedGroupMat(gidB58: string): Promise<Uint8Array> {
        const mats = this.encMats()
        if (mats.length === 0) throw new Error('DM context not set')
        const owned = this.cache.ownedGroups[gidB58]
        const conv = this.findGroup(gidB58)
        if (owned?.keyId !== undefined) {
            const m = mats.find((x) => x.keyId === owned.keyId)
            if (m) return m.priv
        }
        if (owned && conv) {
            const gid = bs58.decode(gidB58)
            for (const m of mats) {
                const secret = v5.deriveGroupSecret(m.priv, gid)
                const keyTry = v5.deriveEpochKey(secret, owned.b, owned.r)
                if (conv.earliestKey && v5.bytesEqual(keyTry, conv.earliestKey)) {
                    owned.keyId = m.keyId
                    return m.priv
                }
            }
        }
        const active = this.activeEncMat() ?? mats[0]
        return active.priv
    }

    /* ---------------- storage ---------------- */

    private get storeKey(): string | null {
        if (!this.ctx) return null
        return `${STORAGE_PREFIX}${this.network}:${this.ctx.identityId}`
    }

    private loadCache(): void {
        if (this.loaded || !this.storeKey || typeof window === 'undefined') return
        try {
            const raw = window.localStorage.getItem(this.storeKey)
            if (raw) this.cache = { ...this.cache, ...JSON.parse(raw) }
        } catch { /* fresh start */ }
        this.loaded = true
    }

    private saveCache(): void {
        if (!this.storeKey || typeof window === 'undefined') return
        try {
            window.localStorage.setItem(this.storeKey, JSON.stringify(this.cache))
        } catch (e: any) {
            console.error('[DmV5] cache save failed', e?.message || e)
        }
    }

    /** Load the local cache then merge the on-chain self-state (cross-device).
     * F68e MULTI-KEY: an identity with several held ENCRYPTION keys has ONE
     * self-state doc PER KEY (each sealed under its own self-root — a
     * single-key client still reads the full registry from ITS doc). Load
     * EVERY owner doc, open each with every held root, and merge them all. */
    private async loadSelfStateFromChain(): Promise<void> {
        if (!this.contractId || !this.ctx || !this.me) return
        try {
            const docs = await this.bridgeQuery('dmSelfState', [['$ownerId', '==', this.ctx.identityId]], null, QUERY_PAGE)
            if (docs.length === 0) {
                // No chain state yet: adopt the local one, or start empty.
                this.state = this.cache.state ? v5.decodeSelfState(base64ToBytes(this.cache.state)) : v5.emptySelfState()
                if (!this.cache.state) await this.persistSelfState(false)
                return
            }
            const mats = this.encMats()
            const localState = this.cache.state ? v5.decodeSelfState(base64ToBytes(this.cache.state)) : null
            let chainState: v5.SelfState | null = null
            for (const doc of docs) {
                const fields = [
                    this.bytesFrom(doc.blob),
                    doc.blob2 ? this.bytesFrom(doc.blob2) : null,
                    doc.blob3 ? this.bytesFrom(doc.blob3) : null,
                ].filter((f): f is Uint8Array => f !== null)
                let opened: v5.SelfState | null = null
                for (const m of mats) {
                    const selfRoot = v5.deriveSelfRoot(m.priv)
                    try {
                        opened = v5.openSelfState(selfRoot, fields)
                    } catch { opened = null }
                    if (opened) {
                        /* This doc belongs to this key — remember the
                         * create-or-replace handle per key. */
                        if (!this.cache.selfDocs) this.cache.selfDocs = {}
                        this.cache.selfDocs[String(m.keyId)] = { docId: doc.$id, revision: Number(doc.$revision) || 1 }
                        /* The compat single-key slot mirrors the FIRST
                         * ACTIVE held key's doc (the pre-F68e flow). */
                        if (m.active && !this.cache.selfDocId) {
                            this.cache.selfDocId = doc.$id
                            this.cache.selfRevision = Number(doc.$revision) || 1
                        }
                        break
                    }
                }
                if (opened) chainState = chainState ? mergeStates(chainState, opened) : opened
            }
            if (!chainState) {
                /* None of our held keys open ANY doc — a foreign-key state
                 * (another device sealed under a key we do not hold): start
                 * from the local state; the persist re-seals under ours. */
                this.state = localState ?? v5.emptySelfState()
                this.cache.state = this.state ? bytesToBase64(v5.encodeSelfState(this.state)) : null
                this.diag.lockedStateDocCount = docs.length
                return
            }
            this.diag.lockedStateDocCount = Math.max(0, docs.length - 1)
            this.state = mergeStates(chainState, localState)
            /* Sanity + self-heal: a direct with peer == me is
             * protocol-impossible (deriveDirectKeys refuses it) and can only
             * be corruption (the e2e's context-swap cache-bleed produced
             * exactly one before the resetCache fix) — drop it at load; the
             * next persist rewrites the clean state to the chain. */
            if (this.me) {
                this.state.directs = this.state.directs.filter(
                    (c) => !v5.bytesEqual(c.peer, this.me!))
            }
            this.cache.state = bytesToBase64(v5.encodeSelfState(this.state))
        } catch (e: any) {
            console.error('[DmV5] self-state load failed', e?.message || e)
            this.state = this.cache.state
                ? v5.decodeSelfState(base64ToBytes(this.cache.state))
                : v5.emptySelfState()
        }
    }

    private async ensureLoaded(): Promise<void> {
        if (this.loaded) return
        this.loadCache()
        await this.loadSelfStateFromChain()
        this.loaded = true
    }

    /** Write the self-state doc (create or replace), then cache it. */
    private async persistSelfState(saveLocal = true): Promise<void> {
        if (!this.state || !this.contractId || !this.ctx) return
        /* F68e MULTI-KEY + THE CHAIN'S $ownerId-UNIQUE CONSTRAINT (live-proven
         * 2026-12-15): dmSelfState allows EXACTLY ONE doc per identity — per-key
         * docs are IMPOSSIBLE. The one doc is sealed under exactly one self-
         * root; the LOAD side opens it with whichever held key matches. The
         * PERSIST side therefore:
         *   - replaces the EXISTING doc through the key slot that opened it
         *     at load (that key can re-seal — any other seal would strand the
         *     devices still holding the sealing key);
         *   - creates ONE doc under the first ACTIVE held key when none of
         *     ours opened the existing one (or none exists) — a foreign-key
         *     state is then superseded (the registry is reconstructible:
         *     invites re-scan, streams are on-chain — a wrong-key device
         *     degrades to a re-scan, never to data loss). */
        if (!this.cache.selfDocs) this.cache.selfDocs = {}
        const mats = this.encMats()
        const sealed = mats.filter((m) => this.cache.selfDocs![String(m.keyId)]?.docId)
        const writers = sealed.length > 0 ? sealed : [this.activeEncMat() ?? mats[0]].filter(Boolean) as EncKeyMat[]
        for (const m of writers) {
            const selfRoot = v5.deriveSelfRoot(m.priv)
            const fields = v5.sealSelfState(selfRoot, this.state)
            const properties: Record<string, unknown> = {
                blob: fields[0],
                ...(fields[1] ? { blob2: fields[1] } : {}),
                ...(fields[2] ? { blob3: fields[2] } : {}),
            }
            const slot = this.cache.selfDocs[String(m.keyId)]
            if (slot?.docId) {
                // v15ReplaceDocument takes the CURRENT revision and adds 1 internally.
                const result = await v15ReplaceDocument(
                    this.network, this.contractId, 'dmSelfState', slot.docId, this.ctx.identityId, properties, slot.revision)
                if (!result.success) {
                    console.warn('[DmV5] self-state replace rejected (stale revision?):', result.error)
                }
                slot.revision += 1
            } else {
                const result = await v15CreateDocument(
                    this.network, this.contractId, 'dmSelfState', this.ctx.identityId, properties)
                if (result.success) {
                    /* Record the doc id NOW (a mobile-port fix): without it
                     * every later persist in the same session tries another
                     * CREATE and dies on the owner-UNIQUE index — the state
                     * would only ever reach the chain once per session. */
                    this.cache.selfDocs[String(m.keyId)] = { docId: result.document?.$id ?? '', revision: 1 }
                } else if (/duplicate|unique/i.test(String(result.error ?? ''))) {
                    /* Another device (or key) owns the one doc and we cannot
                     * open it: adopt-by-supersede is impossible without the
                     * doc id — re-load next poll tries every held root. */
                    console.warn('[DmV5] self-state doc exists under another key — re-scanning on next poll.')
                } else {
                    // Two devices racing the first create: adopt theirs on the next load.
                    console.warn('[DmV5] self-state create rejected (another device?):', result.error)
                }
            }
            if (m.active) {
                const slotNow = this.cache.selfDocs[String(m.keyId)]
                if (slotNow) {
                    this.cache.selfDocId = slotNow.docId
                    this.cache.selfRevision = slotNow.revision
                }
            }
        }
        this.cache.state = bytesToBase64(v5.encodeSelfState(this.state))
        if (saveLocal) this.saveCache()
    }

    /* ---------------- query helpers ---------------- */

    /**
     * Query DM documents (the mobile's bridgeQuery). Where/orderBy take the
     * clause arrays; values ride as base64 strings (the probe-verified
     * encoding). Returns [] on contract-absent (mainnet).
     */
    private async bridgeQuery(
        documentType: string,
        where: any,
        orderBy: Array<[string, string]> | null,
        limit: number,
        startAfter?: string | null,
    ): Promise<any[]> {
        if (!this.contractId) return []
        const sdk = await getWasmSdk()
        const result = await get_documents(
            sdk, this.contractId, documentType,
            where ? JSON.stringify(where) : null,
            orderBy ? JSON.stringify(orderBy) : null,
            limit, startAfter ?? null, null,
        )
        return Array.isArray(result) ? result : []
    }

    /** A byte field from a document row or identity key data: Uint8Array,
     * number array, HEX string (the rc.8 IdentityPublicKey class getter
     * exposes ECDSA_SECP256K1 key data as 66-char hex — a live-probe
     * finding; decoding it as base64 produced garbage), base64 string
     * (the document-row form) or base58. */
    private bytesFrom(value: any): Uint8Array | null {
        if (!value) return null
        if (value instanceof Uint8Array) return value
        if (Array.isArray(value)) return new Uint8Array(value)
        if (typeof value !== 'string') return null
        /* Hex first: hex chars are a subset of the base64 alphabet, so a hex
         * string "successfully" atobs into garbage — check hex BEFORE base64. */
        if (/^[0-9a-fA-F]+$/.test(value) && value.length % 2 === 0) {
            return new Uint8Array(value.match(/.{2}/g)!.map((h) => parseInt(h, 16)))
        }
        try {
            return base64ToBytes(value)
        } catch {
            try {
                const b = bs58.decode(value)
                if (b.length >= 10) return b
            } catch { /* not base58 */ }
        }
        return null
    }

    /* ---------------- state helpers ---------------- */

    private findDirect(peerB58: string): v5.DirectConversation | null {
        if (!this.state || !this.ctx) return null
        const peer = bs58.decode(peerB58)
        return this.state.directs.find((c) => v5.bytesEqual(c.peer, peer)) ?? null
    }

    private findGroup(gidB58: string): v5.GroupConversation | null {
        if (!this.state || !this.ctx) return null
        const gid = bs58.decode(gidB58)
        return this.state.groups.find((g) => v5.bytesEqual(g.gid, gid)) ?? null
    }

    /** The conversation key of a 1:1 (both sides derive the same) — F68e:
     * through the thread's OWN key (resolveDirectThread). */
    private async directKeys(peerB58: string): Promise<v5.DirectKeys> {
        if (!this.ctx) throw new Error('DM context not set')
        const resolved = await this.resolveDirectThread(peerB58)
        if (!resolved) throw new Error('Peer has no ENCRYPTION key')
        return resolved.keys
    }

    /** An identity's first ACTIVE ENCRYPTION public key (purpose 1,
     * ECDSA_SECP256K1 — the 33-byte compressed key), cached. F68c: DISABLED
     * keys are now SKIPPED — the lost-key rotation (disable the first enc
     * key + register a new one) only works if peers address the survivor.
     * Divergence note: mobile's v5.ts find() still picks the first match
     * without a disabled filter — filed with their team; addressing a
     * disabled key can never be decrypted by a rotated recipient, so the
     * filter is the strictly-safer direction for senders on both clients. */
    async peerEncryptionKey(identityId: string): Promise<Uint8Array | null> {
        const cached = this.encryptionKeyCache.get(identityId)
        if (cached) return cached
        try {
            const sdk = await getWasmSdk()
            const identity: any = await sdk.getIdentity(identityId)
            if (!identity) return null
            const rawKeys = (identity as any).publicKeys
            const publicKeys: any[] = Array.isArray(rawKeys)
                ? rawKeys
                : Object.values(rawKeys ?? {}).flat()
            const pick = (p: any) => ({
                keyType: p.keyType ?? p.getType?.() ?? p.type,
                keyTypeNumber: p.keyTypeNumber ?? p.getType?.(),
                purpose: p.purpose ?? p.getPurpose?.(),
                data: p.data ?? p.getData?.(),
                disabledAt: p.disabledAt ?? p.disabled_at ?? p.getDisabledAt?.(),
            })
            const enc = publicKeys.map(pick).find((p: any) =>
                (p.keyType === 'ECDSA_SECP256K1' || p.keyTypeNumber === 0 || p.keyType === 0)
                && (p.purpose === 1 || p.purpose === 'ENCRYPTION')
                && !isDisabled(p))
            if (!enc?.data) return null
            const bytes = this.bytesFrom(enc.data)
            if (!bytes || bytes.length !== 33) return null
            this.encryptionKeyCache.set(identityId, bytes)
            return bytes
        } catch {
            return null
        }
    }

    /* ---------------- the poll loop (§6.3) ---------------- */

    /**
     * One pass: invite scan + group apply + stream polling. Runs
     * single-flight; safe to call from the inbox mount, a timer, or after
     * a send.
     */
    async poll(): Promise<void> {
        if (this.inFlight) return this.inFlight
        this.inFlight = (async () => {
            try {
                /* §1 (the mobile's alignment note): the picker/candidate caches
                 * clear at the TOP of every pass — a rotation done in another
                 * client (or on another device) must be visible on the NEXT
                 * poll, not the next login. */
                this.encryptionKeyCache.clear()
                this.peerPubCandidatesCache.clear()
                await this.ensureLoaded()
                if (!this.state || !this.ctx || !this.me) return
                await this.scanInvites()
                await this.pollGroups()
                await this.pollStreams()
            } catch (e: any) {
                console.error('[DmV5] poll failed', e?.message || e, process.env.DM_DEBUG ? (e as any)?.stack : '')
            } finally {
                this.inFlight = null
            }
        })()
        return this.inFlight
    }

    /** §5.1 discovery: invites in my buckets at/after the cursor. */
    private async scanInvites(): Promise<void> {
        if (!this.ctx || !this.state || !this.me) return
        const levels = v5.bucketLevels(this.me)
        const since = this.state.inviteScanCursor || 0
        /* F68e: try EVERY held key — an invite addressed to a now-disabled
         * key still opens with that key's material, and the match RECORDS
         * which key the thread is keyed to. */
        const mats = this.encMats()

        // The drive caps queries at 100 rows — paginate until exhausted.
        const docs: any[] = []
        let startAfter: string | null = null
        for (let page = 0; page < 10; page++) {
            const batch = await this.bridgeQuery(
                'dmInvite',
                [['bucket', 'in', levels], ['$createdAt', '>=', since]],
                [['bucket', 'asc'], ['$createdAt', 'asc']],
                QUERY_PAGE, startAfter,
            )
            docs.push(...batch)
            if (batch.length < QUERY_PAGE) break
            startAfter = batch[batch.length - 1].$id
        }

        let newest = since
        let changed = false
        for (const doc of docs) {
            const epk = this.bytesFrom(doc.epk)
            const check = this.bytesFrom(doc.check)
            const sender = typeof doc.$ownerId === 'string' ? doc.$ownerId : null
            if (!epk || !check || !sender) continue
            const createdMs = createdAtToMs(Number(doc.$createdAt) || 0)
            if (createdMs > newest) newest = createdMs
            const matched = mats.find((m) =>
                v5.isInviteForMe(m.priv, { bucket: Number(doc.bucket), epk, check }, bs58.decode(sender)))
            if (!matched) {
                /* §2.2-5: an invite addressed to a key this session does NOT
                 * hold — the honest signal for the UI dialog (a silent drop
                 * would read as 'no messages'). */
                if (!this.diag.unmatchedInvitePeers.includes(sender)) this.diag.unmatchedInvitePeers.push(sender)
            }
            if (matched) {
                /* F68e + §5.2: the invite pins MY side (the key it was
                 * addressed to), ROW-SCOPED — a superseded peer carries ONE
                 * row PER thread: find the row already keyed to this key;
                 * the invite belongs to it. */
                const rows = this.rowsForPeer(sender)
                let rowIdx = -1
                for (let i = 0; i < rows.length; i++) {
                    let pin = this.cache.threadPairs?.[this.pinKeyFor(sender, i)]
                    if (!pin) {
                        /* Attribute this row now — the pin tells us which key
                         * the existing thread rides (fresh device / a row
                         * added by another client). */
                        await this.resolveRowThread(sender, i)
                        pin = this.cache.threadPairs?.[this.pinKeyFor(sender, i)]
                    }
                    if (pin && pin.k === matched.keyId) { rowIdx = i; break }
                }
                /* The sender's pub pinned at DISCOVERY (the mobile's rule:
                 * the invite was written with their CURRENT pub). */
                const senderPubs = await this.peerEncPubs(sender)
                const discoverPub = senderPubs.find((p) => p.active) ?? senderPubs[0]
                const discoverHex = discoverPub ? discoverPub.hex : ''
                if (rowIdx >= 0) {
                    /* recordThreadPair never clobbers a resolved peer side. */
                    this.recordThreadPair(sender, matched.keyId, discoverHex, rowIdx)
                } else if (!v5.isBlockedInState(this.state, bs58.decode(sender))) {
                    /* §5.2: a thread keyed to a key with NO row — the fresh
                     * supersede invite (the mobile's new chat) or a lost
                     * state row: accept + create the row. */
                    this.recordThreadPair(sender, matched.keyId, discoverHex, rows.length)
                    this.state.directs.push({
                        peer: bs58.decode(sender),
                        since: v5.weekOf(createdMs),
                        readAt: 0, hiddenAt: 0,
                    })
                    changed = true
                    // The thread id (gid) resolves from the recorded pair.
                }
            }
        }
        if (newest > since) {
            this.state.inviteScanCursor = newest
            changed = true
        }
        if (changed) await this.persistSelfState()
    }

    /** Group documents apply: keyrings then rosters (owner-side is derive-only). */
    private async pollGroups(): Promise<void> {
        if (!this.ctx || !this.state || !this.me) return

        for (const conv of [...this.state.groups]) {
            const gidB58 = bs58.encode(conv.gid)
            const handles = [v5.rosterHandle(conv.gid)]
            // The next keyring after our anchor base, if any.
            handles.push(v5.keyringHandle(conv.gid, conv.earliestEpoch.b + 1))
            const docs = await this.bridgeQuery(
                'dmGroupDoc',
                [['$ownerId', '==', bs58.encode(conv.owner)], ['handle', 'in', handles.map(bytesToBase64)]],
                [['handle', 'asc']],
                10,
            )
            const rosterDoc = docs.find((d) => bytesEqualField(d.handle, v5.rosterHandle(conv.gid)))
            const keyringDoc = docs.find((d) => bytesEqualField(d.handle, v5.keyringHandle(conv.gid, conv.earliestEpoch.b + 1)))

            // Apply a new keyring first (§5.3): unwrap my slot -> new base key.
            if (keyringDoc) {
                const keyring = this.bytesFrom(keyringDoc.blob)
                if (keyring) {
                    /* F68e: the slot pad is ECDH(my thread key, owner pub) —
                     * try every (held key x owner pub) pair; the one that
                     * opens is the member key this group knows me by (the
                     * owner's pub may itself have rotated since the grant). */
                    const ownerB58 = bs58.encode(conv.owner)
                    const ownerPubs = await this.peerEncPubs(ownerB58)
                    const livePub = await this.peerEncryptionKey(ownerB58)
                    const pubs = ownerPubs.length > 0
                        ? ownerPubs.map((p) => p.pub)
                        : (livePub ? [livePub] : [])
                    let baseKey: Uint8Array | null = null
                    outer:
                    for (const pub of pubs) {
                        for (const m of this.encMats()) {
                            baseKey = v5.openKeyringSlot(keyring, {
                                myPrivateKey: m.priv,
                                otherPublicKey: pub,
                                gid: conv.gid,
                                ownerId: conv.owner,
                                memberId: this.me,
                                b: conv.earliestEpoch.b + 1,
                            })
                            if (baseKey) break outer
                        }
                    }
                    if (baseKey) {
                        conv.earliestEpoch = { b: conv.earliestEpoch.b + 1, r: 0 }
                        conv.earliestKey = baseKey
                        conv.anchorChangedAt = Date.now()
                        this.cache.memberRosters[gidB58] = { ...(this.cache.memberRosters[gidB58] ?? { name: '', members: [], ended: false, docId: '', revision: 0 }), b: conv.earliestEpoch.b, r: 0 }
                    } else {
                        // No slot for me: removed.
                        conv.hiddenAt = Date.now()
                    }
                }
            }

            // Roster: ratchet-open from the anchor (§5.4).
            if (rosterDoc) {
                const blob = this.bytesFrom(rosterDoc.blob)
                const known = this.cache.memberRosters[gidB58]
                if (blob) {
                    const lastSeen = known ? known.revision : 1
                    const maxSteps = Math.max(0, (Number(rosterDoc.$revision) || 1) - lastSeen)
                    const opened = v5.openRoster({ blob, gid: conv.gid, known: { b: conv.earliestEpoch.b, r: conv.earliestEpoch.r, key: conv.earliestKey }, maxSteps })
                    if (opened) {
                        conv.earliestEpoch = { b: opened.content.b, r: opened.content.r }
                        conv.earliestKey = opened.key
                        this.cache.memberRosters[gidB58] = {
                            name: opened.content.name,
                            members: opened.content.members.map((m) => bs58.encode(m)),
                            b: opened.content.b,
                            r: opened.content.r,
                            ended: opened.content.ended,
                            docId: rosterDoc.$id,
                            revision: Number(rosterDoc.$revision) || 1,
                        }
                        if (opened.content.ended) conv.hiddenAt = Date.now()
                    }
                }
            }
        }
    }

    /** Poll every conversation's sender streams for new messages. */
    private async pollStreams(): Promise<void> {
        if (!this.ctx || !this.state || !this.me) return
        const wants: { tag: Uint8Array; pos: v5.StreamPosition; conversationId: string }[] = []

        const wantFor = (
            conversationKey: Uint8Array,
            groupOwner: Uint8Array | null,
            conversationId: string,
            senders: Uint8Array[],
            readAt: number,
        ) => {
            for (const sender of senders) {
                const ownerId = groupOwner ?? v5.directOwnerId()
                const streamKey = v5.deriveStreamKey(conversationKey, ownerId, sender)
                const keyB64 = bytesToBase64(streamKey)
                const cur = this.cache.streamCur[keyB64]
                const week = v5.weekOf(Date.now())
                if (cur && cur.w === week) {
                    wants.push({ tag: v5.messageTag(streamKey, week, cur.j + 1), pos: { streamKey, senderId: sender, w: week, j: cur.j + 1 }, conversationId })
                } else if (cur) {
                    for (let w = cur.w + 1; w <= week; w++) {
                        wants.push({ tag: v5.messageTag(streamKey, w, 0), pos: { streamKey, senderId: sender, w, j: 0 }, conversationId })
                    }
                } else {
                    const startWeek = Math.max(v5.weekOf(readAt), week - 4)
                    for (let w = startWeek; w <= week; w++) {
                        wants.push({ tag: v5.messageTag(streamKey, w, 0), pos: { streamKey, senderId: sender, w, j: 0 }, conversationId })
                    }
                }
            }
        }

        for (const conv of this.state.directs) {
            const peerB58 = bs58.encode(conv.peer)
            /* F68e §5.3: each direct ROW through ITS OWN key — a superseded
             * peer carries ONE row PER thread and BOTH threads poll. */
            const rows = this.rowsForPeer(peerB58)
            const rowIdx = rows.indexOf(conv)
            const resolved = await this.resolveRowThread(peerB58, rowIdx < 0 ? 0 : rowIdx)
            if (!resolved) continue
            wantFor(resolved.keys.key, null, bs58.encode(resolved.keys.gid), [this.me, conv.peer], conv.readAt)
        }
        for (const conv of this.state.groups) {
            const roster = this.cache.memberRosters[bs58.encode(conv.gid)]
            const owned = this.cache.ownedGroups[bs58.encode(conv.gid)]
            const memberIds = roster?.members ?? owned?.members ?? []
            /* The roster's member list INCLUDES the owner — a duplicate
             * sender would put the SAME tag in the `in` page twice and the
             * drive REJECTS the whole query ('there should be no duplicates
             * values for In query', live-proven). Dedupe by base58. */
            const seen = new Set<string>()
            const senderIds = [conv.owner, ...memberIds.map((id) => bs58.decode(id))]
                .filter((id) => {
                    const k = bs58.encode(id)
                    if (seen.has(k)) return false
                    seen.add(k)
                    return true
                })
            wantFor(conv.earliestKey, conv.owner, bs58.encode(conv.gid), senderIds, conv.readAt)
        }

        // Query in pages of 100 tags (§6.3); dedupe the tags (the drive
        // rejects duplicate `in` values).
        const seenTags = new Set<string>()
        const uniqueWants = wants.filter((w) => {
            const k = bytesToBase64(w.tag)
            if (seenTags.has(k)) return false
            seenTags.add(k)
            return true
        })
        for (let i = 0; i < uniqueWants.length; i += QUERY_PAGE) {
            const page = uniqueWants.slice(i, i + QUERY_PAGE)
            const docs = await this.bridgeQuery(
                'dmMessage',
                [['tag', 'in', page.map((want) => bytesToBase64(want.tag))]],
                [['tag', 'asc']],
                QUERY_PAGE,
            )
            for (const doc of docs) {
                const tag = this.bytesFrom(doc.tag)
                if (!tag) continue
                const want = page.find((w) => v5.bytesEqual(w.tag, tag))
                if (!want) continue
                const senderB58 = typeof doc.$ownerId === 'string' ? doc.$ownerId : ''
                if (!senderB58) continue
                if (!v5.bytesEqual(bs58.decode(senderB58), want.pos.senderId)) continue
                const body = this.bytesFrom(doc.body)
                if (!body) continue
                const plain = v5.tryDecryptMessage(want.pos, body)
                if (!plain) continue
                this.receiveMessage(want.conversationId, senderB58, doc, plain)
                // Advance the stream cursor to the slot the hit occupied (§6.3 DRAIN).
                const keyB64 = bytesToBase64(want.pos.streamKey)
                const held = this.cache.streamCur[keyB64]
                if (!held || held.w < want.pos.w || (held.w === want.pos.w && held.j < want.pos.j)) {
                    this.cache.streamCur[keyB64] = { w: want.pos.w, j: want.pos.j }
                }
            }
        }
        this.saveCache()
    }

    /** One decrypted message: render text, process leave/grant. */
    private receiveMessage(conversationId: string, senderB58: string, doc: any, plain: v5.DmPlaintext): void {
        if (!this.ctx || !this.state || !this.me) return
        const createdMs = createdAtToMs(Number(doc.$createdAt) || Date.now())

        if (plain.content.type === 'leave') {
            const roster = this.cache.memberRosters[conversationId]
            if (roster) {
                roster.members = roster.members.filter((m) => m !== senderB58)
            }
            const owned = this.cache.ownedGroups[conversationId]
            if (owned) {
                owned.members = owned.members.filter((m) => m !== senderB58)
            }
            return
        }
        if (plain.content.type === 'grant') {
            void this.applyGrant(senderB58, plain.content.grant)
            return
        }
        if (plain.content.type !== 'text') return

        const thread = this.cache.threads[conversationId] ?? []
        const msg: DmMessage = {
            id: doc.$id,
            senderId: senderB58,
            recipientId: conversationId,
            conversationId,
            content: plain.content.text,
            createdAt: createdMs,
        }
        if (!thread.some((m) => m.id === msg.id)) {
            thread.push(msg)
            if (thread.length > MAX_THREAD) thread.splice(0, thread.length - MAX_THREAD)
            this.cache.threads[conversationId] = thread
        }
    }

    /** A 0x05 grant from the owner on their 1:1 stream: join the group (§6.2). */
    private async applyGrant(senderB58: string, grant: v5.GroupGrant): Promise<void> {
        if (!this.ctx || !this.state || !this.me) return
        const gidB58 = bs58.encode(grant.gid)
        if (this.findGroup(gidB58)) return
        // Accept only if the roster under the owner's id decrypts with the
        // granted key and lists me (§6.2).
        const docs = await this.bridgeQuery(
            'dmGroupDoc',
            [['$ownerId', '==', senderB58], ['handle', 'in', [bytesToBase64(v5.rosterHandle(grant.gid))]]],
            [['handle', 'asc']],
            1,
        )
        if (docs.length === 0) return
        const blob = this.bytesFrom(docs[0].blob)
        if (!blob) return
        const opened = v5.openRoster({ blob, gid: grant.gid, known: { b: grant.b, r: grant.r, key: grant.key }, maxSteps: 0 })
        if (!opened) return
        const meB58 = this.ctx.identityId
        if (!opened.content.members.some((m) => bs58.encode(m) === meB58)) return

        this.state.groups.push({
            gid: grant.gid,
            owner: bs58.decode(senderB58),
            earliestEpoch: { b: opened.content.b, r: opened.content.r },
            earliestKey: opened.key,
            since: v5.weekOf(Date.now()),
            readAt: 0, hiddenAt: 0,
            anchorChangedAt: Date.now(),
        })
        this.cache.memberRosters[gidB58] = {
            name: opened.content.name,
            members: opened.content.members.map((m) => bs58.encode(m)),
            b: opened.content.b,
            r: opened.content.r,
            ended: opened.content.ended,
            docId: docs[0].$id,
            revision: Number(docs[0].$revision) || 1,
        }
        this.cache.threads[gidB58] = []
        await this.persistSelfState()
    }

    /* ---------------- UI API ---------------- */

    /** The inbox: directs + groups from the self-state, with cached last messages. */
    async getConversations(): Promise<DmConversation[]> {
        await this.ensureLoaded()
        if (!this.state) return []
        const out: DmConversation[] = []
        const seenGids = new Set<string>()
        for (const conv of this.state.directs) {
            const peerB58 = bs58.encode(conv.peer)
            /* F68e §5.3: one entry PER ROW — a superseded peer lists BOTH
             * threads (banner-distinguished in the UI). */
            const rows = this.rowsForPeer(peerB58)
            const rowIdx = rows.indexOf(conv)
            const resolved = rowIdx >= 0 ? await this.resolveRowThread(peerB58, rowIdx) : null
            const id = resolved ? bs58.encode(resolved.keys.gid) : null
            if (!id || seenGids.has(id)) continue
            seenGids.add(id)
            const thread = this.cache.threads[id] ?? []
            const last = thread.length > 0 ? thread[thread.length - 1] : null
            out.push({
                id,
                participantId: peerB58,
                lastMessage: last,
                unreadCount: last && last.createdAt > conv.readAt ? 1 : 0,
                updatedAt: last?.createdAt ?? 0,
            })
        }
        for (const conv of this.state.groups) {
            const gidB58 = bs58.encode(conv.gid)
            const roster = this.cache.memberRosters[gidB58]
            const owned = this.cache.ownedGroups[gidB58]
            const thread = this.cache.threads[gidB58] ?? []
            const last = thread.length > 0 ? thread[thread.length - 1] : null
            out.push({
                id: gidB58,
                participantId: bs58.encode(conv.owner),
                lastMessage: last,
                unreadCount: last && last.createdAt > conv.readAt ? 1 : 0,
                updatedAt: last?.createdAt ?? 0,
                isGroup: true,
                groupName: roster?.name ?? owned?.name ?? 'Group',
                groupOwner: bs58.encode(conv.owner),
                memberIds: roster?.members ?? owned?.members ?? [],
                ended: roster?.ended ?? false,
            })
        }
        return out.sort((a, b) => b.updatedAt - a.updatedAt)
    }

    /**
     * Resolve (or start) a direct conversation. §5 (the stale-pair
     * SUPERSEDE, the owner's directive): the LIVE thread = the first row
     * whose pair is NOT stale (the PEER side of the pair not disabled) — a
     * new chat NEVER continues a stale pair (the peer cannot read it; the
     * old thread stays listed, banner-marked, for the side holding the
     * material). A disabled key on MY side does NOT supersede (I still
     * hold its material). When no live pair exists this writes a FRESH
     * dmInvite (§5.1 — addressed to the peer's CURRENT active pub) and
     * adds the new row (idempotent per the fresh pair, §5.4).
     */
    async getOrCreateConversation(participantId: string): Promise<{ conversationId: string; isNew: boolean }> {
        await this.ensureLoaded()
        if (!this.ctx || !this.state || !this.contractId || !this.me) throw new Error('DM context not set')
        const rows = this.rowsForPeer(participantId)
        for (let i = 0; i < rows.length; i++) {
            const r = await this.resolveRowThread(participantId, i)
            if (!r) continue
            if (!(await this.peerPubDisabled(participantId, r.pair.p))) {
                return { conversationId: bs58.encode(r.keys.gid), isNew: false }
            }
        }
        /* No live pair: supersede or brand-new — the FRESH pair = the first
         * ACTIVE held key x the peer's first ACTIVE pub (the new-thread
         * policy, F68c/F68e). */
        const mat = this.activeEncMat()
        if (!mat) throw new Error('No active ENCRYPTION key in this session — reads work, but new chats need the active key (add it under Settings → Keys).')
        const peerPub = await this.peerEncryptionKey(participantId)
        if (!peerPub) throw new Error('That identity has no ACTIVE ENCRYPTION key registered (its key may be disabled — it must register a new one).')
        const peerPubHex = Buffer.from(peerPub).toString('hex')
        /* §5.4 idempotence: a row already carrying the fresh pair (an empty
         * fresh thread from a previous start) is returned as-is — never a
         * third row. */
        for (let i = 0; i < rows.length; i++) {
            const pin = this.cache.threadPairs?.[this.pinKeyFor(participantId, i)]
            if (pin && pin.k === mat.keyId && pin.p === peerPubHex) {
                const keys = v5.deriveDirectKeys(mat.priv, peerPub, this.me, bs58.decode(participantId))
                return { conversationId: bs58.encode(keys.gid), isNew: false }
            }
        }
        const keys = v5.deriveDirectKeys(mat.priv, peerPub, this.me, bs58.decode(participantId))
        const conversationId = bs58.encode(keys.gid)
        this.recordThreadPair(participantId, mat.keyId, peerPubHex, rows.length)
        // First contact: one invite (§5.1), then the conversation entry.
        const invite = v5.createInvite({
            recipientPublicKey: peerPub,
            recipientId: bs58.decode(participantId),
            senderId: this.me,
            bucketLevel: 0,
        })
        const result = await v15CreateDocument(
            this.network, this.contractId, 'dmInvite', this.ctx.identityId,
            { bucket: invite.bucket, epk: invite.epk, check: invite.check })
        if (!result.success) {
            console.warn('[DmV5] invite create failed (may already exist):', result.error)
        }
        this.state.directs.push({
            peer: bs58.decode(participantId),
            since: v5.weekOf(Date.now()),
            readAt: 0, hiddenAt: 0,
        })
        this.cache.threads[conversationId] = []
        await this.persistSelfState()
        return { conversationId, isNew: true }
    }

    /** The decrypted thread of a conversation (caller polls first for fresh data). */
    async getMessages(conversationId: string): Promise<DmMessage[]> {
        await this.ensureLoaded()
        return [...(this.cache.threads[conversationId] ?? [])].sort((a, b) => a.createdAt - b.createdAt)
    }

    /** Mark read: bump readAt in the self-state and save. §5.3: the gid
     * match is ROW-scoped (two threads share one peer post-supersede). */
    async markAsRead(conversationId: string): Promise<void> {
        await this.ensureLoaded()
        if (!this.state) return
        const now = Date.now()
        for (const conv of this.state.directs) {
            const peerB58 = bs58.encode(conv.peer)
            const rows = this.rowsForPeer(peerB58)
            const rowIdx = rows.indexOf(conv)
            const resolved = rowIdx >= 0 ? await this.resolveRowThread(peerB58, rowIdx) : null
            const id = resolved ? bs58.encode(resolved.keys.gid) : null
            if (id === conversationId) {
                conv.readAt = Math.max(conv.readAt, now)
                await this.persistSelfState()
                return
            }
        }
        for (const conv of this.state.groups) {
            if (bs58.encode(conv.gid) === conversationId) {
                conv.readAt = Math.max(conv.readAt, now)
                await this.persistSelfState()
                return
            }
        }
    }

    /** The row + pair a direct conversation id belongs to (§5.3: two
     * threads share one peer post-supersede — the gid disambiguates). */
    private async conversationRow(gidB58: string): Promise<{ peerB58: string; resolved: { mat: EncKeyMat; keys: v5.DirectKeys; pair: { k: number; p: string } } } | null> {
        if (!this.state) return null
        const grouped = new Map<string, v5.DirectConversation[]>()
        for (const conv of this.state.directs) {
            const p = bs58.encode(conv.peer)
            const list = grouped.get(p) ?? []
            list.push(conv)
            grouped.set(p, list)
        }
        for (const [peerB58, rows] of grouped) {
            for (let i = 0; i < rows.length; i++) {
                const resolved = await this.resolveRowThread(peerB58, i)
                if (resolved && bs58.encode(resolved.keys.gid) === gidB58) {
                    return { peerB58, resolved }
                }
            }
        }
        return null
    }

    /**
     * Send a text on a direct conversation (the NEW-CHAT path: resolves or
     * starts the thread, supersede-aware). §5.1: the crypto runs on the
     * pair GET-OR-CREATE returned — resolved BY CONVERSATION ID, never an
     * independent re-resolve (post-supersede that re-picks the stale
     * pair and lands a message the peer cannot read). Long text splits
     * across messages (§5.7).
     */
    async sendMessage(recipientId: string, content: string): Promise<DmMessage | null> {
        await this.ensureLoaded()
        if (!this.ctx || !this.state || !this.contractId || !this.me) throw new Error('DM context not set')
        const { conversationId } = await this.getOrCreateConversation(recipientId)
        const row = await this.conversationRow(conversationId)
        if (!row) throw new Error('Could not resolve this conversation\'s key')
        return this.sendOnStream(row.resolved.keys.key, null, conversationId, content, this.me, recipientId)
    }

    /**
     * Send a text INTO the OPEN thread (the ACTIVE-CONVERSATION path): the
     * message rides the thread's OWN pair — a reply in a superseded
     * (banner-marked) thread stays on the OLD pair so the side still
     * holding that material reads it (the mobile's acceptance item 4).
     */
    async sendMessageInConversation(conversationId: string, content: string): Promise<DmMessage | null> {
        await this.ensureLoaded()
        if (!this.ctx || !this.state || !this.contractId || !this.me) throw new Error('DM context not set')
        if (this.findGroup(conversationId)) return this.sendGroupMessage(conversationId, content)
        const row = await this.conversationRow(conversationId)
        if (!row) throw new Error('Could not resolve this conversation\'s key')
        return this.sendOnStream(row.resolved.keys.key, null, conversationId, content, this.me, row.peerB58)
    }

    /** Send a text on a group conversation (any member). */
    async sendGroupMessage(gidB58: string, content: string): Promise<DmMessage | null> {
        await this.ensureLoaded()
        if (!this.ctx || !this.state || !this.contractId || !this.me) throw new Error('DM context not set')
        const conv = this.findGroup(gidB58)
        if (!conv) throw new Error('Unknown group')
        return this.sendOnStream(conv.earliestKey, conv.owner, gidB58, content, this.me, gidB58)
    }

    /** The first FREE slot of a stream-week at or after `fromJ`: probe
     * forward until a miss. Sends ALWAYS call this before broadcasting —
     * the tag index is UNIQUE and a taken slot is refused; the v15 create
     * can also FAIL CLIENT-SIDE while the doc LANDS (the 'state transition
     * outcome is unconfirmed' class, live-proven 2026-12-15: a silently
     * landed doc poisoned the next run's slots), so every failure ALSO
     * re-probes: when the slot reads TAKEN immediately after our refused
     * attempt, our doc landed — advance and continue. */
    private async firstFreeStreamSlot(streamKey: Uint8Array, w: number, fromJ: number): Promise<number> {
        let j = fromJ
        for (let guard = 0; guard < 100; guard++, j++) {
            const rows = await this.bridgeQuery(
                'dmMessage',
                [['tag', 'in', [bytesToBase64(v5.messageTag(streamKey, w, j))]]],
                [['tag', 'asc']],
                1,
            )
            if (rows.length === 0) return j
        }
        return j
    }

    /** The shared send path: next free (w, j), prev back-link, split text. */
    private async sendOnStream(
        conversationKey: Uint8Array,
        groupOwner: Uint8Array | null,
        conversationId: string,
        content: string,
        senderId: Uint8Array,
        counterpartyB58: string,
    ): Promise<DmMessage | null> {
        if (!this.ctx || !this.me || !this.contractId) throw new Error('DM context not set')
        const ownerId = groupOwner ?? v5.directOwnerId()
        const streamKey = v5.deriveStreamKey(conversationKey, ownerId, senderId)
        const keyB64 = bytesToBase64(streamKey)
        const week = v5.weekOf(Date.now())
        const cur = this.cache.streamCur[keyB64]
        /* ALWAYS probe the frontier before broadcasting (one query in the
         * common case): the cursor may be absent (a fresh session on a
         * stream with history) or PARTIAL (the drain advances one slot per
         * poll), and the tag index is UNIQUE. */
        let j = await this.firstFreeStreamSlot(
            streamKey, week, cur && cur.w === week ? cur.j + 1 : 0)

        const pieces = v5.splitText(content)
        let last: DmMessage | null = null
        // The prev back-link points at the sender's previous message in
        // this conversation, any epoch (§6.1). Group epochs come from the
        // roster/owned bookkeeping at send time; a 1:1 is epoch (0, 0).
        let prev: v5.MessagePointer | null = null
        if (cur) {
            let b = 0
            let r = 0
            if (groupOwner) {
                const roster = this.cache.memberRosters[conversationId]
                const owned = this.cache.ownedGroups[conversationId]
                b = roster?.b ?? owned?.b ?? 0
                r = roster?.r ?? owned?.r ?? 0
            }
            prev = { w: cur.w, b, r, j: cur.j }
        }

        for (const piece of pieces) {
            let sent = false
            for (let attempt = 0; attempt < 3 && !sent; attempt++) {
                const { tag, body } = v5.encryptMessage(
                    { streamKey, senderId, w: week, j },
                    { prev, content: { type: 'text', text: piece } },
                )
                const result = await v15CreateDocument(
                    this.network, this.contractId, 'dmMessage', this.ctx.identityId,
                    { tag, body })
                if (result.success) {
                    const docId = result.document?.$id || `local-${Date.now()}`
                    last = {
                        id: docId,
                        senderId: this.ctx.identityId,
                        recipientId: counterpartyB58,
                        conversationId,
                        content: piece,
                        createdAt: Date.now(),
                    }
                    const thread = this.cache.threads[conversationId] ?? []
                    thread.push(last)
                    if (thread.length > MAX_THREAD) thread.splice(0, thread.length - MAX_THREAD)
                    this.cache.threads[conversationId] = thread
                    prev = { w: week, b: prev?.b ?? 0, r: prev?.r ?? 0, j }
                    sent = true
                } else {
                    const message = String(result.error)
                    if (/40105|already exists|unique|duplicate|unconfirmed/i.test(message)) {
                        /* Slot refused — EITHER genuinely taken (another
                         * device raced us) OR the create failed client-side
                         * AFTER landing (the 'unconfirmed' class). Re-probe:
                         * the first FREE slot from here; if the refused slot
                         * reads TAKEN now, our doc landed — continue from
                         * the next one. */
                        j = await this.firstFreeStreamSlot(streamKey, week, j + 1)
                        continue
                    }
                    throw new Error(message)
                }
            }
            if (!sent) throw new Error('Could not deliver the message (tag collisions)')
            j += 1
        }

        this.cache.streamCur[keyB64] = { w: week, j: j - 1 }
        this.saveCache()
        return last
    }

    /* ---------------- group ownership (§6.4) ---------------- */

    /**
     * Create a group: roster create at (0,0) + one 0x05 grant per member on
     * my 1:1 stream with them (starting the direct when needed).
     */
    async createGroup(name: string, memberIds: string[]): Promise<string> {
        await this.ensureLoaded()
        if (!this.ctx || !this.state || !this.contractId || !this.me) throw new Error('DM context not set')
        if (memberIds.length + 1 > v5.MAX_GROUP_MEMBERS) throw new Error('Too many members')

        /* F68e: a NEW group is created under the first ACTIVE held key (the
         * group gid + secret derive from its self-root/private key). */
        const mat = this.activeEncMat()
        if (!mat) throw new Error('No active ENCRYPTION key in this session — add it under Settings → Keys first.')
        const encPriv = mat.priv
        const selfRoot = v5.deriveSelfRoot(encPriv)

        // n is never reused (§4.4).
        let n = this.state.nextGroupNumber
        for (;;) {
            const gidTry = v5.deriveGroupId(selfRoot, n)
            try {
                const secret = v5.deriveGroupSecret(encPriv, gidTry)
                const key00 = v5.deriveEpochKey(secret, 0, 0)
                const roster: v5.RosterContent = {
                    b: 0, r: 0, name, avatarRef: '',
                    members: [this.me, ...memberIds.map((id) => bs58.decode(id))],
                    ended: false,
                    epochLog: [{ b: 0, r: 0, startWeek: v5.weekOf(Date.now()) }],
                }
                const blob = v5.encryptRoster(key00, gidTry, roster)
                const result = await v15CreateDocument(
                    this.network, this.contractId, 'dmGroupDoc', this.ctx.identityId,
                    { handle: v5.rosterHandle(gidTry), blob })
                if (!result.success) throw new Error(result.error)
                const rosterDocId = result.document?.$id || null
                if (rosterDocId) {
                    this.state.groups.push({
                        gid: gidTry,
                        owner: this.me,
                        earliestEpoch: { b: 0, r: 0 },
                        earliestKey: key00,
                        since: v5.weekOf(Date.now()),
                        readAt: 0, hiddenAt: 0,
                        anchorChangedAt: Date.now(),
                    })
                    const gidB58 = bs58.encode(gidTry)
                    this.cache.ownedGroups[gidB58] = { name, members: [...memberIds], b: 0, r: 0, docId: rosterDocId, revision: 1, keyId: mat.keyId }
                    this.cache.threads[gidB58] = []
                    this.state.nextGroupNumber = n + 1
                    await this.persistSelfState()
                    // Grant each member (roster first, then the key: §6.4).
                    for (const memberId of memberIds) {
                        await this.sendGrant(memberId, gidTry, { gid: gidTry, b: 0, r: 0, key: key00 })
                    }
                    return gidB58
                }
                throw new Error('Create returned no document id')
            } catch (e: any) {
                const message = String(e?.message || e)
                if (/40105|already exists|unique|duplicate/i.test(message)) {
                    n += 1 // this group number is taken (another device): take n+1 (§4.4)
                    continue
                }
                throw e
            }
        }
    }

    /** A 0x05 grant on my 1:1 stream with `memberId` (creates the direct + invite if needed). */
    private async sendGrant(memberId: string, gid: Uint8Array, grant: v5.GroupGrant): Promise<void> {
        if (!this.ctx || !this.state || !this.contractId || !this.me) return
        const memberPub = await this.peerEncryptionKey(memberId)
        if (!memberPub) throw new Error('A member has no ENCRYPTION key registered')
        /* F68e: the member 1:1 through ITS key (a new one through the
         * active mat — resolveDirectThread handles both). */
        const keys = await this.directKeys(memberId)
        const conversationId = bs58.encode(keys.gid)

        if (!this.findDirect(memberId)) {
            try {
                const invite = v5.createInvite({
                    recipientPublicKey: memberPub,
                    recipientId: bs58.decode(memberId),
                    senderId: this.me,
                    bucketLevel: 0,
                })
                const result = await v15CreateDocument(
                    this.network, this.contractId, 'dmInvite', this.ctx.identityId,
                    { bucket: invite.bucket, epk: invite.epk, check: invite.check })
                if (!result.success) console.warn('[DmV5] invite create failed (may already exist):', result.error)
            } catch { /* another device may have written it */ }
            this.state.directs.push({ peer: bs58.decode(memberId), since: v5.weekOf(Date.now()), readAt: 0, hiddenAt: 0 })
            this.cache.threads[conversationId] = []
            await this.persistSelfState()
        }
        // The 0x05 grant rides on this 1:1 stream as its own message (§6.2).
        await this.sendGrantDoc(memberId, gid, grant)
    }

    /** Add a member: roster replace at (b, r+1) THEN their grant (§6.4). */
    async addGroupMember(gidB58: string, memberId: string): Promise<void> {
        await this.ensureLoaded()
        if (!this.ctx || !this.state || !this.contractId || !this.me) throw new Error('DM context not set')
        const owned = this.cache.ownedGroups[gidB58]
        if (!owned) throw new Error('Only the owner can add members')
        if (owned.members.includes(memberId)) return
        /* F68e: an EXISTING owned group keeps ITS creating key (the group
         * secret derives from it); resolve by recorded keyId or trial. */
        const encPriv = await this.resolveOwnedGroupMat(gidB58)
        const gid = bs58.decode(gidB58)
        const secret = v5.deriveGroupSecret(encPriv, gid)
        const { b, r } = owned
        const oldKey = v5.deriveEpochKey(secret, b, r)
        const newKey = v5.ratchetKey(oldKey, b, r + 1) // the (b, r+1) key
        const roster: v5.RosterContent = {
            b, r: r + 1, name: owned.name, avatarRef: '',
            members: [this.me, ...owned.members.map((id) => bs58.decode(id)), bs58.decode(memberId)],
            ended: false,
            epochLog: [{ b, r: r + 1, startWeek: v5.weekOf(Date.now()) }],
        }
        await this.replaceRosterDoc(gidB58, owned, newKey, roster)
        owned.r = r + 1
        owned.members = [...owned.members, memberId]
        const conv = this.findGroup(gidB58)
        if (conv) {
            conv.earliestEpoch = { b, r: r + 1 }
            conv.earliestKey = newKey
        }
        await this.sendGrantDoc(memberId, gid, { gid, b, r: r + 1, key: newKey })
        this.saveCache()
    }

    /** Remove a member: keyring at b+1 THEN roster replace (§6.4). */
    async removeGroupMember(gidB58: string, memberId: string): Promise<void> {
        await this.ensureLoaded()
        if (!this.ctx || !this.state || !this.contractId || !this.me) throw new Error('DM context not set')
        const owned = this.cache.ownedGroups[gidB58]
        if (!owned) throw new Error('Only the owner can remove members')
        const encPriv = await this.resolveOwnedGroupMat(gidB58)
        const gid = bs58.decode(gidB58)
        const secret = v5.deriveGroupSecret(encPriv, gid)
        const newB = owned.b + 1
        const remaining = owned.members.filter((m) => m !== memberId)
        const memberKeys: v5.KeyringMember[] = []
        for (const m of remaining) {
            const pub = await this.peerEncryptionKey(m)
            if (!pub) throw new Error('A remaining member has no ENCRYPTION key')
            memberKeys.push({ id: bs58.decode(m), publicKey: pub })
        }
        const keyring = v5.buildKeyring({
            ownerPrivateKey: encPriv, ownerId: this.me, gid, b: newB, groupSecret: secret, members: memberKeys,
        })
        const keyringResult = await v15CreateDocument(
            this.network, this.contractId, 'dmGroupDoc', this.ctx.identityId,
            { handle: v5.keyringHandle(gid, newB), blob: keyring.blob })
        if (!keyringResult.success) throw new Error(keyringResult.error)
        const roster: v5.RosterContent = {
            b: newB, r: 0, name: owned.name, avatarRef: '',
            members: [this.me, ...remaining.map((id) => bs58.decode(id))],
            ended: false,
            epochLog: [{ b: newB, r: 0, startWeek: v5.weekOf(Date.now()) }],
        }
        await this.replaceRosterDoc(gidB58, owned, keyring.baseKey, roster)
        owned.b = newB
        owned.r = 0
        owned.members = remaining
        const conv = this.findGroup(gidB58)
        if (conv) {
            conv.earliestEpoch = { b: newB, r: 0 }
            conv.earliestKey = keyring.baseKey
        }
        this.saveCache()
    }

    /** The roster doc replace (owner side). updateDocument takes the
     * CURRENT revision and adds 1 internally. */
    private async replaceRosterDoc(gidB58: string, owned: LocalCache['ownedGroups'][string], key: Uint8Array, roster: v5.RosterContent): Promise<void> {
        if (!this.ctx || !this.contractId) return
        const gid = bs58.decode(gidB58)
        const blob = v5.encryptRoster(key, gid, roster)
        const result = await v15ReplaceDocument(
            this.network, this.contractId, 'dmGroupDoc', owned.docId, this.ctx.identityId,
            { handle: v5.rosterHandle(gid), blob },
            owned.revision)
        if (!result.success) throw new Error(result.error)
        owned.revision += 1
    }

    /** A raw 0x05 grant message on the owner's 1:1 stream (no text). */
    private async sendGrantDoc(memberId: string, gid: Uint8Array, grant: v5.GroupGrant): Promise<void> {
        if (!this.ctx || !this.state || !this.contractId || !this.me) return
        const memberPub = await this.peerEncryptionKey(memberId)
        if (!memberPub) throw new Error('That identity has no ENCRYPTION key registered')
        /* F68e: the grant rides the member 1:1's OWN thread key. */
        const keys = await this.directKeys(memberId)
        const streamKey = v5.deriveStreamKey(keys.key, v5.directOwnerId(), this.me)
        const keyB64 = bytesToBase64(streamKey)
        const week = v5.weekOf(Date.now())
        const cur = this.cache.streamCur[keyB64]
        const j = await this.firstFreeStreamSlot(
            streamKey, week, cur && cur.w === week ? cur.j + 1 : 0)
        const { tag, body } = v5.encryptMessage(
            { streamKey, senderId: this.me, w: week, j },
            { prev: null, content: { type: 'grant', grant } },
        )
        const result = await v15CreateDocument(
            this.network, this.contractId, 'dmMessage', this.ctx.identityId,
            { tag, body })
        if (!result.success) throw new Error(result.error)
        this.cache.streamCur[keyB64] = { w: week, j }
    }

    /** My member feeds of groups (for UI). */
    async myGroups(): Promise<DmConversation[]> {
        const all = await this.getConversations()
        return all.filter((c) => c.isGroup)
    }

    /** Read access to the local thread cache for tests + the UI. */
    get localThreads(): Record<string, DmMessage[]> {
        return this.cache.threads
    }

    /** F68e test accessor: the per-thread (keyId, peer pub) records. */
    get threadKeyMap(): Record<string, { k: number; p: string }> {
        return this.cache.threadPairs ?? {}
    }

    /** F68e honest-state diagnostics for the UI dialogs: history sealed
     * under an unheld key (rotation) + invites addressed to an unheld key. */
    get diagnostics(): { lockedStateDocCount: number; unmatchedInvitePeers: string[] } {
        return { lockedStateDocCount: this.diag.lockedStateDocCount, unmatchedInvitePeers: [...this.diag.unmatchedInvitePeers] }
    }

    /**
     * §4 (the owner's directive): a thread's disabled-key status for the
     * PERMANENT banner. Scoped by conversation id when given (§4: two
     * threads share one peer post-supersede); falls back to the ladder.
     * Best-effort — any failure degrades to null (never breaks rendering
     * or sending). The UI builds the owner-approved verbiage:
     *   peer disabled → `@<DisplayName> has a DISABLED Key`
     *   my key disabled → `Disabled key — yours`
     *   both → `Disabled keys — both`
     */
    async threadKeyStatus(peerB58: string, conversationId?: string): Promise<{ myDisabled: boolean; peerDisabled: boolean } | null> {
        try {
            const rows = this.rowsForPeer(peerB58)
            let resolved: { mat: EncKeyMat; keys: v5.DirectKeys; pair: { k: number; p: string } } | null = null
            for (let i = 0; i < rows.length; i++) {
                const r = await this.resolveRowThread(peerB58, i)
                if (!r) continue
                if (!conversationId || bs58.encode(r.keys.gid) === conversationId) { resolved = r; break }
            }
            if (!resolved) resolved = await this.resolveRowThread(peerB58, 0)
            if (!resolved) return null
            const myDisabled = !resolved.mat.active
            const peerDisabled = resolved.pair.p ? await this.peerPubDisabled(peerB58, resolved.pair.p) : false
            return { myDisabled, peerDisabled }
        } catch {
            return null
        }
    }
}

/* ---------------- helpers ---------------- */

function bytesEqualField(value: any, expected: Uint8Array): boolean {
    if (!value) return false
    if (value instanceof Uint8Array) return v5.bytesEqual(value, expected)
    try {
        return v5.bytesEqual(base64ToBytes(String(value)), expected)
    } catch {
        return false
    }
}

/** Merge two self-states (§5.5): union of conversations, newest positions
 * win. §5.3: directs rows are matched PER-PEER BY OCCURRENCE (creation
 * order) — a superseded peer carries TWO rows and both must survive the
 * merge (a peer-scoped key would silently collapse the fresh thread away). */
export function mergeStates(chain: v5.SelfState, local: v5.SelfState | null): v5.SelfState {
    if (!local) return chain
    const merged = { ...chain }
    const localDirects = new Map<string, v5.DirectConversation>()
    const seenLocal = new Map<string, number>()
    for (const c of local.directs) {
        const peer = bs58.encode(c.peer)
        const n = seenLocal.get(peer) ?? 0
        seenLocal.set(peer, n + 1)
        localDirects.set(`${peer}#${n}`, c)
    }
    const seenChain = new Map<string, number>()
    const mergedDirects: v5.DirectConversation[] = []
    for (const c of chain.directs) {
        const peer = bs58.encode(c.peer)
        const n = seenChain.get(peer) ?? 0
        seenChain.set(peer, n + 1)
        const mine = localDirects.get(`${peer}#${n}`)
        if (mine) {
            c.readAt = Math.max(c.readAt, mine.readAt)
            c.hiddenAt = Math.max(c.hiddenAt, mine.hiddenAt)
            localDirects.delete(`${peer}#${n}`)
        }
        mergedDirects.push(c)
    }
    merged.directs = [...mergedDirects, ...localDirects.values()]
    const groupKey = (g: v5.GroupConversation) => `${bs58.encode(g.owner)}:${bs58.encode(g.gid)}`
    const localGroups = new Map(local.groups.map((g) => [groupKey(g), g]))
    for (const g of chain.groups) {
        const mine = localGroups.get(groupKey(g))
        if (mine) {
            g.readAt = Math.max(g.readAt, mine.readAt)
            g.hiddenAt = Math.max(g.hiddenAt, mine.hiddenAt)
            if (mine.anchorChangedAt > g.anchorChangedAt) {
                g.earliestEpoch = mine.earliestEpoch
                g.earliestKey = mine.earliestKey
                g.anchorChangedAt = mine.anchorChangedAt
            }
            localGroups.delete(groupKey(g))
        }
    }
    merged.groups = [...chain.groups, ...localGroups.values()]
    // Blocks: one entry per identity, the newer change wins (§5.5).
    const blockKey = (entry: v5.BlockEntry) => bs58.encode(entry.id)
    const localBlocks = new Map(local.blocks.map((entry) => [blockKey(entry), entry]))
    for (const entry of chain.blocks) {
        const mine = localBlocks.get(blockKey(entry))
        if (mine) {
            if (mine.changedAt > entry.changedAt) {
                entry.blocked = mine.blocked
                entry.changedAt = mine.changedAt
            }
            localBlocks.delete(blockKey(entry))
        }
    }
    merged.blocks = [...chain.blocks, ...localBlocks.values()]
    merged.inviteScanCursor = Math.max(chain.inviteScanCursor, local.inviteScanCursor)
    merged.nextGroupNumber = Math.max(chain.nextGroupNumber, local.nextGroupNumber)
    return merged
}

/* ============================================================
 * The web session → DM context resolution.
 *
 * The ENCRYPTION private key is THE DM key: message crypto + the
 * self-state seal. It must be the key MATERIAL of the identity's FIRST
 * registered ENCRYPTION public key — that is the key peers address
 * (ECDH only matches when your private key corresponds to the public key
 * they used), so a material check is mandatory, not optional.
 *
 * Resolution order:
 *   1. The session keystore (Settings → Keys): an explicitly added
 *      ENCRYPTION WIF (material-verified at add time — re-verified here).
 *   2. The recovery phrase: the standard n=4 slot, then the F64 extended
 *      slots (n=6..20; F64 assigns 5,6,7… for added keys) — the first
 *      whose material matches the FIRST registered ENCRYPTION key.
 *   3. Neither → the honest missing-key reason for the UI's dialog.
 * ============================================================ */

const ENCRYPTION_DERIVATION_SLOTS = [4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]

export async function resolveDmContext(
    network: 'mainnet' | 'testnet',
    identityId: string,
): Promise<DmContextResolution> {
    if (typeof window === 'undefined') return { ok: false, reason: 'no-identity' }

    /* F68e MULTI-KEY: enumerate EVERY registered ENCRYPTION key (active AND
     * disabled — a disabled key still decrypts the threads it created) with
     * its RAW 33-byte hex, then collect the private material the session
     * holds for EACH: the keystore per key, the legacy connect WIF, and the
     * phrase-derived slots. */
    let targets: Array<{ keyId: number; dataHex: string; active: boolean }> = []
    try {
        const registered = await fetchRegisteredKeys(network, identityId)
        const isEnc = (k: any) =>
            (String(k.purpose).toUpperCase() === 'ENCRYPTION' || k.purpose === 1)
            && (String(k.keyType).toUpperCase() === 'ECDSA_SECP256K1' || k.keyType === 0)
        for (const k of registered.filter(isEnc)) {
            /* fetchRegisteredKeys normalizes 66-char raw keys to hash160 for
             * comparability — for the ENCRYPTION key we need the RAW 33-byte
             * compressed key. Re-read it from the identity directly. */
            const dataHex = await rawEncryptionKeyHex(network, identityId, k.keyId)
            if (dataHex) targets.push({ keyId: k.keyId, dataHex: dataHex.toLowerCase(), active: !isDisabled(k) })
        }
    } catch (e: any) {
        return { ok: false, reason: 'no-identity', detail: e?.message || String(e) }
    }
    if (targets.length === 0) {
        return { ok: false, reason: 'no-registered-encryption-key' }
    }

    const targetFor = (wif: string) => {
        try {
            const pubHex = Buffer.from(wifToPublicKey(wif)).toString('hex').toLowerCase()
            return targets.find((t) => t.dataHex === pubHex) ?? null
        } catch {
            return null
        }
    }
    const held: EncKeyMat[] = []
    const heldIds = new Set<number>()
    const addHeld = (wif: string, keyId: number, active: boolean) => {
        if (heldIds.has(keyId)) return
        heldIds.add(keyId)
        held.push({ keyId, wif, priv: wifToPrivateKey(wif), active })
    }
    let sawCandidateWif = false

    /* 1a. The session keystore — EVERY loaded ENCRYPTION key (per keyId). */
    for (const t of targets) {
        try {
            const wif = await getSessionKeyWif(identityId, t.keyId)
            if (wif && targetFor(wif)?.keyId === t.keyId) addHeld(wif, t.keyId, t.active)
            else if (wif) sawCandidateWif = true
        } catch { /* fall through */ }
    }
    /* 1b. The legacy connect WIF (the F55 pk_<identityId> slot). */
    try {
        const keystoreWif = await getSessionWifForPurpose(network, identityId, 'ENCRYPTION', 1)
        if (keystoreWif) {
            sawCandidateWif = true
            const t = targetFor(keystoreWif)
            if (t) addHeld(keystoreWif, t.keyId, t.active)
        }
    } catch { /* fall through */ }

    /* 2. The recovery phrase (standard n=4, then the F64 extended slots) —
     * every slot that material-matches ANY registered enc key is held. */
    const mnemonic = getMnemonic()
    if (mnemonic) {
        sawCandidateWif = true
        const idx = getIdentityIdx()
        const coin = network === 'mainnet' ? 5 : 1
        const { WasmSdk } = await import('../dash-wasm/wasm_sdk')
        for (const slot of ENCRYPTION_DERIVATION_SLOTS) {
            const path = `m/9'/${coin}'/5'/0'/0'/${idx}'/${slot}'`
            try {
                const derived = WasmSdk.deriveKeyFromSeedWithPath({
                    mnemonic, passphrase: undefined, path, network,
                })
                const t = targetFor(derived.privateKeyWif)
                if (t) addHeld(derived.privateKeyWif, t.keyId, t.active)
            } catch { /* try the next slot */ }
        }
    }

    /* 3. Assemble the multi-key context (registered keyId order). */
    if (held.length > 0) {
        held.sort((a, b) => a.keyId - b.keyId)
        const firstActive = held.find((m) => m.active)
        return {
            ok: true,
            context: {
                identityId,
                encWif: firstActive?.wif ?? '',
                encKeys: held,
            },
        }
    }

    /* 4. Honest failures: a WIF/phrase was PRESENT but matched nothing →
     * material-mismatch; nothing at all → the WIF-only session needs the
     * ENCRYPTION WIF loaded. */
    if (sawCandidateWif) {
        return {
            ok: false, reason: 'material-mismatch',
            detail: 'The loaded ENCRYPTION key does not match any ENCRYPTION key registered on this identity.',
        }
    }
    return { ok: false, reason: 'no-session-encryption-key' }
}

function isDisabled(k: any): boolean {
    /* §1 (the mobile's alignment note): the disabledAt shape varies by
     * transport (bridge getters vs raw JSON vs proxy camelCase) —
     * triple-normalize: disabledAt | disabled_at | getDisabledAt(). */
    const raw = k.disabledAt ?? k.disabled_at ?? (typeof k.getDisabledAt === 'function' ? k.getDisabledAt() : undefined)
    if (raw === undefined || raw === null) return false
    if (typeof raw === 'bigint') return raw > 0n
    if (typeof raw === 'number') return raw > 0
    if (typeof raw === 'string') {
        const n = Number(raw)
        return raw !== '' && Number.isFinite(n) ? n > 0 : Boolean(raw)
    }
    return Boolean(raw)
}

/** The RAW 33-byte compressed public key (hex) of the identity's
 * registered ENCRYPTION key by key id (fetchRegisteredKeys normalizes
 * it to hash160 — the raw material is what ECDH needs). */
async function rawEncryptionKeyHex(network: 'mainnet' | 'testnet', identityId: string, keyId: number): Promise<string | null> {
    const { wasmSdkService } = await import('../services/wasm-sdk-service')
    if (!wasmSdkService.isReady() || wasmSdkService.initializedNetwork() !== network) {
        await wasmSdkService.initialize({
            network,
            contractId: network === 'mainnet'
                ? EVONEXT_CONTRACT_ID_MAINNET
                : EVONEXT_CONTRACT_ID_TESTNET,
        })
    }
    const { getWasmSdk: getSdk } = await import('../services/wasm-sdk-service')
    const sdk = await getSdk()
    const identity: any = await sdk.getIdentity(identityId)
    if (!identity) return null
    const rawKeys = (identity as any).publicKeys
    const keys: any[] = Array.isArray(rawKeys) ? rawKeys : Object.values(rawKeys ?? {}).flat()
    const k = keys.find((x: any) => Number(x.id ?? x.keyId) === keyId)
    if (!k?.data) return null
    const dataHex = typeof k.data === 'string' ? k.data : Buffer.from(k.data).toString('hex')
    if (dataHex.length === 66) return dataHex.toLowerCase()
    /* base64 form of the 33 raw bytes decodes to 66 hex chars. */
    try {
        const viaB64 = Buffer.from(String(k.data), 'base64').toString('hex')
        if (viaB64.length === 66) return viaB64.toLowerCase()
    } catch { /* not base64 */ }
    return null
}

export const dmService = new DmService()
