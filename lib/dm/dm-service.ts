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
import { getSessionWifForPurpose, fetchRegisteredKeys } from '../session-keys-store'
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
    /** The derived/held ENCRYPTION WIF (message crypto + self-state). */
    encWif: string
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
    ownedGroups: Record<string, { name: string; members: string[]; b: number; r: number; docId: string; revision: number }>
    /** gid base58 -> member-side roster snapshot. */
    memberRosters: Record<string, { name: string; members: string[]; b: number; r: number; ended: boolean; docId: string; revision: number }>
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
    private encryptionKeyCache = new Map<string, Uint8Array>()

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

    /** Load the local cache then merge the on-chain self-state (cross-device). */
    private async loadSelfStateFromChain(): Promise<void> {
        if (!this.contractId || !this.ctx || !this.me) return
        try {
            const docs = await this.bridgeQuery('dmSelfState', [['$ownerId', '==', this.ctx.identityId]], null, 1)
            if (docs.length === 0) {
                // No chain state yet: adopt the local one, or start empty.
                this.state = this.cache.state ? v5.decodeSelfState(base64ToBytes(this.cache.state)) : v5.emptySelfState()
                if (!this.cache.state) await this.persistSelfState(false)
                return
            }
            const doc = docs[0]
            this.cache.selfDocId = doc.$id
            this.cache.selfRevision = Number(doc.$revision) || 1
            const fields = [
                this.bytesFrom(doc.blob),
                doc.blob2 ? this.bytesFrom(doc.blob2) : null,
                doc.blob3 ? this.bytesFrom(doc.blob3) : null,
            ].filter((f): f is Uint8Array => f !== null)
            const encPriv = wifToPrivateKey(this.ctx.encWif)
            const selfRoot = v5.deriveSelfRoot(encPriv)
            const chainState = v5.openSelfState(selfRoot, fields)
            const localState = this.cache.state ? v5.decodeSelfState(base64ToBytes(this.cache.state)) : null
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
        const encPriv = wifToPrivateKey(this.ctx.encWif)
        const selfRoot = v5.deriveSelfRoot(encPriv)
        const fields = v5.sealSelfState(selfRoot, this.state)
        const properties: Record<string, unknown> = {
            blob: fields[0],
            ...(fields[1] ? { blob2: fields[1] } : {}),
            ...(fields[2] ? { blob3: fields[2] } : {}),
        }
        if (!this.cache.selfDocId) {
            const result = await v15CreateDocument(
                this.network, this.contractId, 'dmSelfState', this.ctx.identityId, properties)
            if (result.success) {
                /* Record the doc id NOW (a mobile-port fix): without it every
                 * later persist in the same session tries another CREATE and
                 * dies on the owner-UNIQUE index — the state would only ever
                 * reach the chain once per session. */
                this.cache.selfDocId = result.document?.$id ?? null
                this.cache.selfRevision = 1
            } else {
                // Two devices racing the first create: adopt theirs on the next load.
                console.warn('[DmV5] self-state create rejected (another device?):', result.error)
            }
        } else {
            // v15ReplaceDocument takes the CURRENT revision and adds 1 internally.
            const result = await v15ReplaceDocument(
                this.network, this.contractId, 'dmSelfState', this.cache.selfDocId, this.ctx.identityId, properties, this.cache.selfRevision)
            if (!result.success) {
                console.warn('[DmV5] self-state replace rejected (stale revision?):', result.error)
            }
            this.cache.selfRevision += 1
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

    /** The conversation key of a 1:1 (both sides derive the same). */
    private directKeys(peerB58: string): v5.DirectKeys {
        if (!this.ctx) throw new Error('DM context not set')
        const encPriv = wifToPrivateKey(this.ctx.encWif)
        const peerPub = this.encryptionKeyCache.get(peerB58)
        if (!peerPub) throw new Error('Peer has no ENCRYPTION key')
        return v5.deriveDirectKeys(encPriv, peerPub, bs58.decode(this.ctx.identityId), bs58.decode(peerB58))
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
                disabledAt: p.disabledAt ?? p.getDisabledAt?.(),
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
        const encPriv = wifToPrivateKey(this.ctx.encWif)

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
            if (v5.isInviteForMe(encPriv, { bucket: Number(doc.bucket), epk, check }, bs58.decode(sender))) {
                if (!v5.isBlockedInState(this.state, bs58.decode(sender)) && !this.findDirect(sender)) {
                    this.state.directs.push({
                        peer: bs58.decode(sender),
                        since: v5.weekOf(createdMs),
                        readAt: 0, hiddenAt: 0,
                    })
                    changed = true
                    // The thread id (gid) resolves lazily from the sender's
                    // ENCRYPTION key in getConversations/pollStreams.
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
        const encPriv = wifToPrivateKey(this.ctx.encWif)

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
                const ownerPub = await this.peerEncryptionKey(bs58.encode(conv.owner))
                if (keyring && ownerPub) {
                    const baseKey = v5.openKeyringSlot(keyring, {
                        myPrivateKey: encPriv,
                        otherPublicKey: ownerPub,
                        gid: conv.gid,
                        ownerId: conv.owner,
                        memberId: this.me,
                        b: conv.earliestEpoch.b + 1,
                    })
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

        const encPriv = wifToPrivateKey(this.ctx.encWif)
        for (const conv of this.state.directs) {
            const peerB58 = bs58.encode(conv.peer)
            const peerPub = await this.peerEncryptionKey(peerB58)
            if (!peerPub) continue
            const keys = v5.deriveDirectKeys(encPriv, peerPub, this.me, conv.peer)
            wantFor(keys.key, null, bs58.encode(keys.gid), [this.me, conv.peer], conv.readAt)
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
        for (const conv of this.state.directs) {
            const peerB58 = bs58.encode(conv.peer)
            const id = await this.directConvId(peerB58)
            if (!id) continue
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

    /** A direct conversation id (the gid). */
    private async directConvId(peerB58: string): Promise<string | null> {
        try {
            const peerPub = await this.peerEncryptionKey(peerB58)
            if (!peerPub || !this.ctx || !this.me) return null
            const keys = v5.deriveDirectKeys(wifToPrivateKey(this.ctx.encWif), peerPub, this.me, bs58.decode(peerB58))
            return bs58.encode(keys.gid)
        } catch {
            return null
        }
    }

    /**
     * Resolve (or start) a direct conversation. When it does not exist yet
     * this writes the one dmInvite (§5.1) and adds it to the self-state.
     */
    async getOrCreateConversation(participantId: string): Promise<{ conversationId: string; isNew: boolean }> {
        await this.ensureLoaded()
        if (!this.ctx || !this.state || !this.contractId || !this.me) throw new Error('DM context not set')
        const peerPub = await this.peerEncryptionKey(participantId)
        if (!peerPub) throw new Error('That identity has no ENCRYPTION key registered')
        const encPriv = wifToPrivateKey(this.ctx.encWif)
        const keys = v5.deriveDirectKeys(encPriv, peerPub, this.me, bs58.decode(participantId))
        const conversationId = bs58.encode(keys.gid)

        const existing = this.findDirect(participantId)
        if (!existing) {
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
        return { conversationId, isNew: false }
    }

    /** The decrypted thread of a conversation (caller polls first for fresh data). */
    async getMessages(conversationId: string): Promise<DmMessage[]> {
        await this.ensureLoaded()
        return [...(this.cache.threads[conversationId] ?? [])].sort((a, b) => a.createdAt - b.createdAt)
    }

    /** Mark read: bump readAt in the self-state and save. */
    async markAsRead(conversationId: string): Promise<void> {
        await this.ensureLoaded()
        if (!this.state) return
        const now = Date.now()
        for (const conv of this.state.directs) {
            const peerB58 = bs58.encode(conv.peer)
            const id = await this.directConvId(peerB58)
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

    /**
     * Send a text on a direct conversation. Writes an invite first when the
     * conversation is brand new. Long text splits across messages (§5.7).
     */
    async sendMessage(recipientId: string, content: string): Promise<DmMessage | null> {
        await this.ensureLoaded()
        if (!this.ctx || !this.state || !this.contractId || !this.me) throw new Error('DM context not set')
        const { conversationId } = await this.getOrCreateConversation(recipientId)
        const peerPub = await this.peerEncryptionKey(recipientId)
        if (!peerPub) throw new Error('That identity has no ENCRYPTION key registered')
        const encPriv = wifToPrivateKey(this.ctx.encWif)
        const keys = v5.deriveDirectKeys(encPriv, peerPub, this.me, bs58.decode(recipientId))
        return this.sendOnStream(keys.key, null, conversationId, content, this.me, recipientId)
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

        const encPriv = wifToPrivateKey(this.ctx.encWif)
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
                    this.cache.ownedGroups[gidB58] = { name, members: [...memberIds], b: 0, r: 0, docId: rosterDocId, revision: 1 }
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
        const encPriv = wifToPrivateKey(this.ctx.encWif)
        const keys = v5.deriveDirectKeys(encPriv, memberPub, this.me, bs58.decode(memberId))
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
        const encPriv = wifToPrivateKey(this.ctx.encWif)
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
        const encPriv = wifToPrivateKey(this.ctx.encWif)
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
        const encPriv = wifToPrivateKey(this.ctx.encWif)
        const keys = v5.deriveDirectKeys(encPriv, memberPub, this.me, bs58.decode(memberId))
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

/** Merge two self-states (§5.5): union of conversations, newest positions win. */
function mergeStates(chain: v5.SelfState, local: v5.SelfState | null): v5.SelfState {
    if (!local) return chain
    const merged = { ...chain }
    const directKey = (c: v5.DirectConversation) => bs58.encode(c.peer)
    const byKey = new Map(local.directs.map((c) => [directKey(c), c]))
    for (const c of chain.directs) {
        const mine = byKey.get(directKey(c))
        if (mine) {
            c.readAt = Math.max(c.readAt, mine.readAt)
            c.hiddenAt = Math.max(c.hiddenAt, mine.hiddenAt)
            byKey.delete(directKey(c))
        }
    }
    merged.directs = [...chain.directs, ...byKey.values()]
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

    /* The identity's FIRST registered ENCRYPTION key — what peers address. */
    let firstEnc: { keyId: number; dataHex: string | null } | null = null
    try {
        const registered = await fetchRegisteredKeys(network, identityId)
        const isEnc = (k: any) =>
            (String(k.purpose).toUpperCase() === 'ENCRYPTION' || k.purpose === 1)
            && (String(k.keyType).toUpperCase() === 'ECDSA_SECP256K1' || k.keyType === 0)
        const encKeys = registered.filter((k) => isEnc(k) && !isDisabled(k))
        const first = encKeys[0]
        if (first) {
            /* fetchRegisteredKeys normalizes 66-char raw keys to hash160 for
             * comparability — for the ENCRYPTION key we need the RAW 33-byte
             * compressed key. Re-read it from the identity directly. */
            firstEnc = { keyId: first.keyId, dataHex: await rawEncryptionKeyHex(network, identityId, first.keyId) }
        }
    } catch (e: any) {
        return { ok: false, reason: 'no-identity', detail: e?.message || String(e) }
    }
    if (!firstEnc?.dataHex) {
        return { ok: false, reason: 'no-registered-encryption-key' }
    }
    const expectedHex = firstEnc.dataHex.toLowerCase()

    const materialMatches = (wif: string): boolean => {
        try {
            return Buffer.from(wifToPublicKey(wif)).toString('hex').toLowerCase() === expectedHex
        } catch {
            return false
        }
    }

    /* 1. The session keystore. */
    try {
        const keystoreWif = await getSessionWifForPurpose(network, identityId, 'ENCRYPTION', 1)
        if (keystoreWif) {
            if (materialMatches(keystoreWif)) return { ok: true, context: { identityId, encWif: keystoreWif } }
            return { ok: false, reason: 'material-mismatch', detail: 'The loaded ENCRYPTION key does not match the identity\'s first registered ENCRYPTION key.' }
        }
    } catch { /* fall through */ }

    /* 2. The recovery phrase (standard n=4, then the F64 extended slots). */
    const mnemonic = getMnemonic()
    if (mnemonic) {
        const idx = getIdentityIdx()
        const coin = network === 'mainnet' ? 5 : 1
        const { WasmSdk } = await import('../dash-wasm/wasm_sdk')
        for (const slot of ENCRYPTION_DERIVATION_SLOTS) {
            const path = `m/9'/${coin}'/5'/0'/0'/${idx}'/${slot}'`
            try {
                const derived = WasmSdk.deriveKeyFromSeedWithPath({
                    mnemonic, passphrase: undefined, path, network,
                })
                if (materialMatches(derived.privateKeyWif)) {
                    return { ok: true, context: { identityId, encWif: derived.privateKeyWif } }
                }
            } catch { /* try the next slot */ }
        }
        return {
            ok: false, reason: 'material-mismatch',
            detail: 'This recovery phrase does not control the ENCRYPTION key registered on this identity.',
        }
    }

    /* 3. Neither — the WIF-only session needs the ENCRYPTION WIF loaded. */
    return { ok: false, reason: 'no-session-encryption-key' }
}

function isDisabled(k: any): boolean {
    return Boolean(k.disabledAt) || (typeof k.disabledAt === 'number' && k.disabledAt > 0)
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
