// lib/dm/v5.ts
/*
 * DM v5 crypto, protocol-faithful port of yapr's lib/dm/ modules
 * (master 8ab44f7, 2026-12-13): kdf, keys, padding, seal, stream, invite,
 * group and self-state encodings. See docs/DM_V5.md in the yapr repo for
 * the design; every wire format here is byte-identical to the desktop AND
 * the mobile engines so all three clients interoperate on the same
 * contract (testnet `B99itHbjKjqms59TDU7AV5wJ7vBqLL3vup4n5XyrajEd`).
 *
 * Ported NEAR-VERBATIM from evonext-mobile src/lib/dm/v5.ts (873 lines,
 * the byte-faithful port of yapr's engine — THE SPEC, per
 * docs/HANDOFF-dms-web.md §1). The ONLY deltas from the mobile file:
 *   - noble import paths: this repo ships @noble/{ciphers,curves,hashes}
 *     2.4.0 (the .js-suffixed subpaths; sha256 lives in sha2.js in 2.x).
 *     The primitive APIs are identical — gcm(key, iv, aad) positional,
 *     hkdf(sha256, ikm, salt, info, len), secp256k1.getSharedSecret
 *     returning the compressed shared point — verified against 2.4.0
 *     before this port landed.
 *   - No async: the noble primitives are synchronous (same as mobile).
 */

import { gcm } from '@noble/ciphers/aes.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { randomBytes } from '@noble/hashes/utils.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'

/* ============================================================
 * kdf (yappr/dm/v5)
 * ============================================================ */

const SALT = new TextEncoder().encode('yappr/dm/v5')
const WEEK_MS = 604_800_000
export const KEY_LENGTH = 32
export const IDENTITY_ID_LENGTH = 32

export type IdentityId = Uint8Array

export function assertLength(bytes: Uint8Array, length: number, name: string): void {
    if (bytes.length !== length) throw new Error(`${name} must be ${length} bytes`)
}

export function assertIdentityId(id: Uint8Array, name = 'identity id'): void {
    assertLength(id, IDENTITY_ID_LENGTH, name)
}

export function concat(...parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
    let offset = 0
    for (const part of parts) {
        out.set(part, offset)
        offset += part.length
    }
    return out
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
    return true
}

/** `label || NUL || fields`: the info input of every DM v5 derivation. */
export function kdfInfo(label: string, ...fields: Uint8Array[]): Uint8Array {
    return concat(new TextEncoder().encode(label), new Uint8Array([0]), ...fields)
}

/** `HKDF(ikm, label\0 || fields)`, 32 bytes, salt "yappr/dm/v5". */
export function dmHkdf(ikm: Uint8Array, label: string, ...fields: Uint8Array[]): Uint8Array {
    return hkdf(sha256, ikm, SALT, kdfInfo(label, ...fields), KEY_LENGTH)
}

export function s16(value: number): Uint8Array {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) throw new Error(`u16 out of range: ${value}`)
    return new Uint8Array([value >>> 8, value & 0xff])
}

export function u32(value: number): Uint8Array {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new Error(`u32 out of range: ${value}`)
    const out = new Uint8Array(4)
    new DataView(out.buffer).setUint32(0, value)
    return out
}

export function u64(value: number): Uint8Array {
    if (!Number.isInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) throw new Error(`u64 out of range: ${value}`)
    const out = new Uint8Array(8)
    new DataView(out.buffer).setBigUint64(0, BigInt(value))
    return out
}

/** `floor(time_ms / 604,800,000)`. Prefer a Platform block time; the device clock only costs latency. */
export function weekOf(timeMs: number): number {
    return Math.floor(timeMs / WEEK_MS)
}

/** A bounds-checked big-endian reader; every read throws on a short buffer. */
export class ByteReader {
    private offset = 0
    private view: DataView
    constructor(private bytes: Uint8Array) {
        this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    }
    get remaining(): number { return this.bytes.length - this.offset }
    private take(n: number): number {
        if (n > this.remaining) throw new Error('Unexpected end of data')
        const at = this.offset
        this.offset += n
        return at
    }
    bytesOf(n: number): Uint8Array { const at = this.take(n); return this.bytes.slice(at, at + n) }
    u8(): number { return this.view.getUint8(this.take(1)) }
    u16(): number { return this.view.getUint16(this.take(2)) }
    u32(): number { return this.view.getUint32(this.take(4)) }
    u64(): number {
        const value = this.view.getBigUint64(this.take(8))
        if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('u64 exceeds safe integer range')
        return Number(value)
    }
    rest(): Uint8Array { return this.bytesOf(this.remaining) }
    end(): void { if (this.remaining !== 0) throw new Error('Trailing data') }
}

/* ============================================================
 * keys (§4.2-4.4)
 * ============================================================ */

export const GID_LENGTH = 10
export const KEY_CHECK_LENGTH = 8
export const BASE_NONCE_LENGTH = 16

export interface Epoch { b: number; r: number }
export interface MessagePointer extends Epoch { w: number; j: number }

export function epochBefore(a: Epoch, b: Epoch): boolean {
    return a.b !== b.b ? a.b < b.b : a.r < b.r
}

export function compareIds(a: IdentityId, b: IdentityId): number {
    const n = Math.min(a.length, b.length)
    for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i]
    return a.length - b.length
}

/** The x-coordinate of the secp256k1 ECDH shared point. */
export function ecdhSharedX(privateKey: Uint8Array, publicKey: Uint8Array): Uint8Array {
    return secp256k1.getSharedSecret(privateKey, publicKey, true).slice(1, 33)
}

export function deriveSelfRoot(encPriv: Uint8Array): Uint8Array {
    return dmHkdf(encPriv, 'self')
}

export function deriveStateKey(selfRoot: Uint8Array): Uint8Array {
    return dmHkdf(selfRoot, 'state-key')
}

export interface DirectKeys { gid: Uint8Array; key: Uint8Array }

/**
 * The 1:1 keys (§4.3): `Z = ECDH_x(myPriv, peerPub)`,
 * `gid = HKDF(Z, "direct-id\0" || id_lo || id_hi)[0:10]`,
 * `K = HKDF(Z, "direct-key\0" || gid)`. Ids sorted by byte order.
 */
export function deriveDirectKeys(myPriv: Uint8Array, peerPub: Uint8Array, myId: IdentityId, peerId: IdentityId): DirectKeys {
    assertIdentityId(myId); assertIdentityId(peerId)
    if (bytesEqual(myId, peerId)) throw new Error('A 1:1 conversation needs two different identities')
    const z = ecdhSharedX(myPriv, peerPub)
    const [lo, hi] = compareIds(myId, peerId) < 0 ? [myId, peerId] : [peerId, myId]
    const gid = dmHkdf(z, 'direct-id', lo, hi).slice(0, GID_LENGTH)
    return { gid, key: dmHkdf(z, 'direct-key', gid) }
}

/** `gid_n = HKDF(selfRoot_owner, "group\0" || U32(n))[0:10]`: the owner's n-th group. */
export function deriveGroupId(selfRoot: Uint8Array, n: number): Uint8Array {
    return dmHkdf(selfRoot, 'group', u32(n)).slice(0, GID_LENGTH)
}

/** `S = HKDF(encPriv_owner, "group-secret\0" || gid)`. Never leaves the owner. */
export function deriveGroupSecret(ownerEncPriv: Uint8Array, gid: Uint8Array): Uint8Array {
    return dmHkdf(ownerEncPriv, 'group-secret', gid)
}

/** `K[0,0] = HKDF(S, "base\0" || S16(0))`; `K[b,0] = HKDF(S, "base\0" || S16(b) || nonce_b)` for b >= 1. */
export function deriveBaseKey(groupSecret: Uint8Array, b: number, nonce?: Uint8Array): Uint8Array {
    if (b === 0) {
        if (nonce) throw new Error('Base 0 takes no nonce')
        return dmHkdf(groupSecret, 'base', s16(0))
    }
    if (!nonce) throw new Error(`Base ${b} needs its keyring nonce`)
    assertLength(nonce, BASE_NONCE_LENGTH, 'Base nonce')
    return dmHkdf(groupSecret, 'base', s16(b), nonce)
}

/** One ratchet step: `K[b,r] = HKDF(K[b,r-1], "ratchet\0" || S16(b) || S16(r))`. */
export function ratchetKey(previous: Uint8Array, b: number, r: number): Uint8Array {
    if (r < 1) throw new Error('Ratchet step must be at least 1')
    return dmHkdf(previous, 'ratchet', s16(b), s16(r))
}

export function ratchetTo(key: Uint8Array, b: number, from: number, to: number): Uint8Array {
    if (to < from) throw new Error('Cannot ratchet backwards')
    let current = key
    for (let r = from + 1; r <= to; r++) current = ratchetKey(current, b, r)
    return current
}

export function deriveEpochKey(groupSecret: Uint8Array, b: number, r: number, nonce?: Uint8Array): Uint8Array {
    return ratchetTo(deriveBaseKey(groupSecret, b, nonce), b, 0, r)
}

/** `kc(K) = HKDF(K, "kc\0")[0:8]`. */
export function keyCheck(key: Uint8Array): Uint8Array {
    return dmHkdf(key, 'kc').slice(0, KEY_CHECK_LENGTH)
}

/* ============================================================
 * padding + seal (§5.7)
 * ============================================================ */

export const AES_GCM_IV_LENGTH = 12
export const FIELD_MAX = 5120
export const MESSAGE_CLASSES: readonly number[] = [128, 256, 512, 1024, 2048, 4096]
export const SELF_STATE_MAX_CLASS = 3 * FIELD_MAX - AES_GCM_IV_LENGTH - 16
export const SELF_STATE_CLASSES: readonly number[] = [128, 256, 512, 1024, 2048, 4096, 8192, SELF_STATE_MAX_CLASS]
const LENGTH_PREFIX = 2

export function sizeClassFor(length: number, classes: readonly number[]): number | null {
    return classes.find((size) => size >= length + LENGTH_PREFIX) ?? null
}

/** `u16 length | plaintext | zeros`, padded to the smallest class that fits. */
export function pad(plaintext: Uint8Array, classes: readonly number[]): Uint8Array {
    const size = sizeClassFor(plaintext.length, classes)
    if (size === null) throw new Error(`Plaintext too long: ${plaintext.length} bytes`)
    const out = new Uint8Array(size)
    out[0] = plaintext.length >>> 8
    out[1] = plaintext.length & 0xff
    out.set(plaintext, LENGTH_PREFIX)
    return out
}

export function unpad(padded: Uint8Array): Uint8Array {
    if (padded.length < LENGTH_PREFIX) throw new Error('Padded data too short')
    const length = (padded[0] << 8) | padded[1]
    const end = LENGTH_PREFIX + length
    if (end > padded.length) throw new Error('Padded length exceeds data')
    for (let i = end; i < padded.length; i++) {
        if (padded[i] !== 0) throw new Error('Non-zero padding')
    }
    return padded.slice(LENGTH_PREFIX, end)
}

/** Split a sealed blob across up to `maxFields` document fields of at most FIELD_MAX bytes. */
export function splitFields(blob: Uint8Array, maxFields = 3): Uint8Array[] {
    if (blob.length === 0) throw new Error('Nothing to split')
    if (blob.length > maxFields * FIELD_MAX) throw new Error(`Blob too long for ${maxFields} fields`)
    const fields: Uint8Array[] = []
    for (let offset = 0; offset < blob.length; offset += FIELD_MAX) {
        fields.push(blob.slice(offset, offset + FIELD_MAX))
    }
    return fields
}

export function joinFields(fields: Uint8Array[]): Uint8Array {
    if (fields.length === 0) throw new Error('No fields')
    return concat(...fields)
}

/** `iv | AES-256-GCM(key, pad(plaintext, classes), aad)`. */
export function sealPadded(key: Uint8Array, plaintext: Uint8Array, classes: readonly number[], aad?: Uint8Array): Uint8Array {
    const iv = randomBytes(AES_GCM_IV_LENGTH)
    return concat(iv, gcm(key, iv, aad).encrypt(pad(plaintext, classes)))
}

/** Open a blob written by `sealPadded`; throws on any failure. */
export function openPadded(key: Uint8Array, blob: Uint8Array, aad?: Uint8Array): Uint8Array {
    if (blob.length <= AES_GCM_IV_LENGTH) throw new Error('Sealed blob too short')
    return unpad(gcm(key, blob.slice(0, AES_GCM_IV_LENGTH), aad).decrypt(blob.slice(AES_GCM_IV_LENGTH)))
}

export function tryOpenPadded(key: Uint8Array, blob: Uint8Array, aad?: Uint8Array): Uint8Array | null {
    try {
        return openPadded(key, blob, aad)
    } catch {
        return null
    }
}

/* ============================================================
 * invite (§5.1)
 * ============================================================ */

export const EPK_LENGTH = 33
export const CHECK_LENGTH = 16
export const MAX_BUCKET_LEVEL = 2

export interface DmInvite { bucket: number; epk: Uint8Array; check: Uint8Array }

/** `bucket(R, k) = (1 << k) | (HKDF(R, "bucket\0")[0:2] >> (16 - k))`. */
export function bucketFor(recipientId: IdentityId, k: number): number {
    if (!Number.isInteger(k) || k < 0 || k > MAX_BUCKET_LEVEL) throw new Error(`Bucket level out of range: ${k}`)
    assertIdentityId(recipientId)
    const prefix = dmHkdf(recipientId, 'bucket')
    const top16 = (prefix[0] << 8) | prefix[1]
    return (1 << k) | (top16 >>> (16 - k))
}

/** The buckets a recipient scans: `[1, 2|p1, 4|p2]`. */
export function bucketLevels(recipientId: IdentityId): number[] {
    return Array.from({ length: MAX_BUCKET_LEVEL + 1 }, (_, k) => bucketFor(recipientId, k))
}

function inviteCheck(sharedX: Uint8Array, senderId: IdentityId, epk: Uint8Array): Uint8Array {
    assertIdentityId(senderId, 'sender id')
    return dmHkdf(sharedX, 'invite', senderId, epk).slice(0, CHECK_LENGTH)
}

export interface CreateInviteParams {
    recipientPublicKey: Uint8Array
    recipientId: IdentityId
    senderId: IdentityId
    bucketLevel: number
    ephemeralPrivateKey?: Uint8Array
}

/** Build the fields of a `dmInvite` from sender to recipient. */
export function createInvite(params: CreateInviteParams): DmInvite {
    const e = params.ephemeralPrivateKey ?? randomBytes(KEY_LENGTH)
    const epk = secp256k1.getPublicKey(e, true)
    return {
        bucket: bucketFor(params.recipientId, params.bucketLevel),
        epk,
        check: inviteCheck(ecdhSharedX(e, params.recipientPublicKey), params.senderId, epk),
    }
}

/** True when the invite is addressed to the holder of `recipientPrivateKey`, written by `senderId`. */
export function isInviteForMe(recipientPrivateKey: Uint8Array, invite: DmInvite, senderId: IdentityId): boolean {
    if (invite.epk.length !== EPK_LENGTH || invite.check.length !== CHECK_LENGTH) return false
    let sharedX: Uint8Array
    try {
        sharedX = ecdhSharedX(recipientPrivateKey, invite.epk)
    } catch {
        return false
    }
    return bytesEqual(inviteCheck(sharedX, senderId, invite.epk), invite.check)
}

/* ============================================================
 * stream: messages (§6.1, §6.2)
 * ============================================================ */

export const TAG_LENGTH = 16
export const PREV_LENGTH = 12

export const MessageType = { TEXT: 0x01, LEAVE: 0x02, GRANT: 0x05 } as const

const MESSAGE_AAD_PREFIX = new TextEncoder().encode('yappr/dm/msg/v5')
const GRANT_LENGTH = GID_LENGTH + 2 + 2 + KEY_LENGTH

/** The `ownerId` of a 1:1 stream: 32 zero bytes. */
export function directOwnerId(): IdentityId {
    return new Uint8Array(32)
}

export interface GroupGrant extends Epoch { gid: Uint8Array; key: Uint8Array }

export type DmContent =
    | { type: 'text'; text: string }
    | { type: 'leave' }
    | { type: 'grant'; grant: GroupGrant }
    | { type: 'unknown'; code: number; payload: Uint8Array }

export interface DmPlaintext { prev: MessagePointer | null; content: DmContent }

/** `SK = HKDF(K, "stream\0" || ownerId || senderId)`. */
export function deriveStreamKey(conversationKey: Uint8Array, ownerId: IdentityId, senderId: IdentityId): Uint8Array {
    assertIdentityId(ownerId, 'owner id'); assertIdentityId(senderId, 'sender id')
    return dmHkdf(conversationKey, 'stream', ownerId, senderId)
}

/** `tag[w,j] = HKDF(SK, "tag\0" || U32(w) || U32(j))[0:16]`. */
export function messageTag(streamKey: Uint8Array, w: number, j: number): Uint8Array {
    return dmHkdf(streamKey, 'tag', u32(w), u32(j)).slice(0, TAG_LENGTH)
}

/** `mk[w,j] = HKDF(SK, "msg\0" || U32(w) || U32(j))`. */
export function messageKey(streamKey: Uint8Array, w: number, j: number): Uint8Array {
    return dmHkdf(streamKey, 'msg', u32(w), u32(j))
}

/** `"yappr/dm/msg/v5" || tag || senderId`. */
export function messageAad(tag: Uint8Array, senderId: IdentityId): Uint8Array {
    assertIdentityId(senderId, 'sender id')
    return concat(MESSAGE_AAD_PREFIX, tag, senderId)
}

/** `U32(w) | S16(b) | S16(r) | U32(j)`; all zeros for "no previous message". */
export function encodePrev(prev: MessagePointer | null): Uint8Array {
    if (!prev) return new Uint8Array(PREV_LENGTH)
    return concat(u32(prev.w), s16(prev.b), s16(prev.r), u32(prev.j))
}

export function decodePrev(bytes: Uint8Array): MessagePointer | null {
    assertLength(bytes, PREV_LENGTH, 'prev')
    if (bytes.every((byte) => byte === 0)) return null
    const reader = new ByteReader(bytes)
    const w = reader.u32()
    const b = reader.u16()
    const r = reader.u16()
    const j = reader.u32()
    return { w, b, r, j }
}

/** True when `prev` points strictly before `current` in the sender's stream. */
export function isStrictlyBefore(prev: MessagePointer, current: MessagePointer): boolean {
    if (prev.b !== current.b || prev.r !== current.r) return epochBefore(prev, current)
    return prev.w !== current.w ? prev.w < current.w : prev.j < current.j
}

export function encodeGrant(grant: GroupGrant): Uint8Array {
    assertLength(grant.gid, GID_LENGTH, 'gid')
    assertLength(grant.key, KEY_LENGTH, 'Group key')
    return concat(grant.gid, s16(grant.b), s16(grant.r), grant.key)
}

export function decodeGrant(bytes: Uint8Array): GroupGrant {
    assertLength(bytes, GRANT_LENGTH, 'Grant')
    const reader = new ByteReader(bytes)
    const gid = reader.bytesOf(GID_LENGTH)
    const b = reader.u16()
    const r = reader.u16()
    return { gid, b, r, key: reader.bytesOf(KEY_LENGTH) }
}

/** `type | payload`. */
export function encodeContent(content: DmContent): Uint8Array {
    switch (content.type) {
        case 'text':
            return concat(new Uint8Array([MessageType.TEXT]), new TextEncoder().encode(content.text))
        case 'leave':
            return new Uint8Array([MessageType.LEAVE])
        case 'grant':
            return concat(new Uint8Array([MessageType.GRANT]), encodeGrant(content.grant))
        case 'unknown':
            return concat(new Uint8Array([content.code]), content.payload)
    }
}

export function decodeContent(bytes: Uint8Array): DmContent {
    const reader = new ByteReader(bytes)
    const code = reader.u8()
    const payload = reader.rest()
    switch (code) {
        case MessageType.TEXT:
            return { type: 'text', text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(payload) }
        case MessageType.LEAVE:
            if (payload.length !== 0) throw new Error('Leave carries no payload')
            return { type: 'leave' }
        case MessageType.GRANT:
            return { type: 'grant', grant: decodeGrant(payload) }
        default:
            return { type: 'unknown', code, payload }
    }
}

/** `prev | type | payload`. */
export function encodePlaintext(message: DmPlaintext): Uint8Array {
    return concat(encodePrev(message.prev), encodeContent(message.content))
}

export function decodePlaintext(bytes: Uint8Array): DmPlaintext {
    if (bytes.length < PREV_LENGTH + 1) throw new Error('Message too short')
    return {
        prev: decodePrev(bytes.slice(0, PREV_LENGTH)),
        content: decodeContent(bytes.slice(PREV_LENGTH)),
    }
}

export interface StreamPosition { streamKey: Uint8Array; senderId: IdentityId; w: number; j: number }
export interface EncryptedMessage { tag: Uint8Array; body: Uint8Array }

/** The `dmMessage` fields for message `(w, j)` of a stream. */
export function encryptMessage(position: StreamPosition, message: DmPlaintext): EncryptedMessage {
    const tag = messageTag(position.streamKey, position.w, position.j)
    const body = sealPadded(
        messageKey(position.streamKey, position.w, position.j),
        encodePlaintext(message),
        MESSAGE_CLASSES,
        messageAad(tag, position.senderId),
    )
    return { tag, body }
}

/** Decrypt message `(w, j)` of a stream; throws on any failure. */
export function decryptMessage(position: StreamPosition, body: Uint8Array): DmPlaintext {
    const tag = messageTag(position.streamKey, position.w, position.j)
    const plaintext = openPadded(messageKey(position.streamKey, position.w, position.j), body, messageAad(tag, position.senderId))
    return decodePlaintext(plaintext)
}

export function tryDecryptMessage(position: StreamPosition, body: Uint8Array): DmPlaintext | null {
    try {
        return decryptMessage(position, body)
    } catch {
        return null
    }
}

/** Most UTF-8 bytes of text one message carries (largest class minus prefix, prev and type). */
export const MAX_TEXT_BYTES = MESSAGE_CLASSES[MESSAGE_CLASSES.length - 1] - LENGTH_PREFIX - PREV_LENGTH - 1

/** Split text into pieces of at most `maxBytes` UTF-8 bytes, between characters. */
export function splitText(text: string, maxBytes = MAX_TEXT_BYTES): string[] {
    const encoder = new TextEncoder()
    const pieces: string[] = []
    let current = ''
    let size = 0
    const add = (unit: string, length: number) => {
        if (size + length > maxBytes && current) {
            pieces.push(current)
            current = ''
            size = 0
        }
        current += unit
        size += length
    }
    for (const char of text) {
        const length = encoder.encode(char).length
        add(char, length)
    }
    if (current) pieces.push(current)
    return pieces
}

/* ============================================================
 * group: handles, keyrings, rosters (§4.5, §5.2-5.4)
 * ============================================================ */

export const HANDLE_LENGTH = 10
export const SLOT_LENGTH = 32
export const MIN_KEYRING_SLOTS = 8
export const MAX_KEYRING_SLOTS = 128
export const MAX_GROUP_MEMBERS = 100
export const MAX_EPOCH_LOG = 16
const MAX_RATCHET_STEP = 0xffff
const KEYRING_HEADER_LENGTH = BASE_NONCE_LENGTH + KEY_CHECK_LENGTH

export interface KeyringMember { id: IdentityId; publicKey: Uint8Array }
export interface EpochStart extends Epoch { startWeek: number }
export interface RosterContent extends Epoch {
    name: string
    avatarRef: string
    members: IdentityId[]
    ended: boolean
    epochLog: EpochStart[]
}
export interface OpenedRoster { content: RosterContent; key: Uint8Array }

/** `roster(g) = HKDF(gid, "roster\0")[0:10]`. */
export function rosterHandle(gid: Uint8Array): Uint8Array {
    return dmHkdf(gid, 'roster').slice(0, HANDLE_LENGTH)
}

/** `keyring(g, b) = HKDF(gid, "keyring\0" || S16(b))[0:10]`. */
export function keyringHandle(gid: Uint8Array, b: number): Uint8Array {
    return dmHkdf(gid, 'keyring', s16(b)).slice(0, HANDLE_LENGTH)
}

export interface SlotContext {
    myPrivateKey: Uint8Array
    otherPublicKey: Uint8Array
    gid: Uint8Array
    ownerId: IdentityId
    memberId: IdentityId
    b: number
}

/** `pad = HKDF(ECDH_x(owner, member), "slot\0" || gid || ownerId || memberId || S16(b) || nonce_b)`. */
export function slotPad(ctx: SlotContext, nonce: Uint8Array): Uint8Array {
    assertIdentityId(ctx.ownerId, 'owner id')
    assertIdentityId(ctx.memberId, 'member id')
    assertLength(nonce, BASE_NONCE_LENGTH, 'Base nonce')
    const sharedX = ecdhSharedX(ctx.myPrivateKey, ctx.otherPublicKey)
    return dmHkdf(sharedX, 'slot', ctx.gid, ctx.ownerId, ctx.memberId, s16(ctx.b), nonce)
}

function xor(a: Uint8Array, b: Uint8Array): Uint8Array {
    return a.map((byte, i) => byte ^ b[i])
}

/** The slot count for `members` real slots: the next power of two in 8..128. */
export function keyringSlotCount(members: number): number {
    if (members > MAX_KEYRING_SLOTS) throw new Error(`Too many keyring members: ${members}`)
    let slots = MIN_KEYRING_SLOTS
    while (slots < members) slots *= 2
    return slots
}

function shuffled<T>(items: T[]): T[] {
    const out = [...items]
    for (let i = out.length - 1; i > 0; i--) {
        const j = randomBytes(4)[0] % (i + 1)
        ;[out[i], out[j]] = [out[j], out[i]]
    }
    return out
}

export interface BuildKeyringParams {
    ownerPrivateKey: Uint8Array
    ownerId: IdentityId
    gid: Uint8Array
    b: number
    groupSecret: Uint8Array
    members: KeyringMember[]
    nonce?: Uint8Array
}

export interface BuiltKeyring { blob: Uint8Array; nonce: Uint8Array; baseKey: Uint8Array }

/** Start base `b`: `nonce_b | kc(K[b,0]) | slot | slot | …`, padded with random slots and shuffled. */
export function buildKeyring(params: BuildKeyringParams): BuiltKeyring {
    if (params.b < 1) throw new Error('Keyrings start at base 1')
    if (params.members.length > MAX_GROUP_MEMBERS - 1) throw new Error(`Too many keyring members: ${params.members.length}`)
    const nonce = params.nonce ?? randomBytes(BASE_NONCE_LENGTH)
    const baseKey = deriveBaseKey(params.groupSecret, params.b, nonce)
    const real = params.members.map((member) =>
        xor(baseKey, slotPad({
            myPrivateKey: params.ownerPrivateKey,
            otherPublicKey: member.publicKey,
            gid: params.gid,
            ownerId: params.ownerId,
            memberId: member.id,
            b: params.b,
        }, nonce)),
    )
    const filler = Array.from({ length: keyringSlotCount(real.length) - real.length }, () => randomBytes(SLOT_LENGTH))
    return { blob: concat(nonce, keyCheck(baseKey), ...shuffled([...real, ...filler])), nonce, baseKey }
}

function isWellFormedKeyring(keyring: Uint8Array): boolean {
    const body = keyring.length - KEYRING_HEADER_LENGTH
    return body > 0 && body % SLOT_LENGTH === 0
}

function keyringCheck(keyring: Uint8Array): Uint8Array {
    return keyring.slice(BASE_NONCE_LENGTH, KEYRING_HEADER_LENGTH)
}

export function keyringNonce(keyring: Uint8Array): Uint8Array | null {
    return isWellFormedKeyring(keyring) ? keyring.slice(0, BASE_NONCE_LENGTH) : null
}

/** The owner's view of its own keyring: re-derive K[b,0] from S and the nonce. */
export function ownerKeyringBaseKey(groupSecret: Uint8Array, b: number, keyring: Uint8Array): Uint8Array | null {
    const nonce = keyringNonce(keyring)
    if (!nonce || !Number.isInteger(b) || b < 1 || b > 0xffff) return null
    const baseKey = deriveBaseKey(groupSecret, b, nonce)
    return bytesEqual(keyCheck(baseKey), keyringCheck(keyring)) ? baseKey : null
}

/** Find the slot `ctx` unwraps to a key matching the keyring's kc; null when the member was removed. */
export function openKeyringSlot(keyring: Uint8Array, ctx: SlotContext): Uint8Array | null {
    const nonce = keyringNonce(keyring)
    if (!nonce) return null
    const expected = keyringCheck(keyring)
    const padBytes = slotPad(ctx, nonce)
    for (let offset = KEYRING_HEADER_LENGTH; offset < keyring.length; offset += SLOT_LENGTH) {
        const candidate = xor(keyring.slice(offset, offset + SLOT_LENGTH), padBytes)
        if (bytesEqual(keyCheck(candidate), expected)) return candidate
    }
    return null
}

/* roster: `S16 b | S16 r | u8 ended | u16 len | name | u16 len | avatarRef
 *          | u8 count | 32-byte ids | u8 count | (S16 b | S16 r | U32 startWeek)…`. */
export function encodeRoster(roster: RosterContent): Uint8Array {
    if (roster.members.length > MAX_GROUP_MEMBERS) throw new Error(`Too many members: ${roster.members.length}`)
    if (roster.epochLog.length > MAX_EPOCH_LOG) throw new Error(`Epoch log too long: ${roster.epochLog.length}`)
    roster.members.forEach((id) => assertIdentityId(id, 'member id'))
    const name = new TextEncoder().encode(roster.name)
    const avatarRef = new TextEncoder().encode(roster.avatarRef)
    return concat(
        s16(roster.b), s16(roster.r), new Uint8Array([roster.ended ? 1 : 0]),
        s16(name.length), name, s16(avatarRef.length), avatarRef,
        new Uint8Array([roster.members.length]), ...roster.members,
        new Uint8Array([roster.epochLog.length]),
        ...roster.epochLog.map((e) => concat(s16(e.b), s16(e.r), u32(e.startWeek))),
    )
}

export function decodeRoster(bytes: Uint8Array): RosterContent {
    const reader = new ByteReader(bytes)
    const b = reader.u16()
    const r = reader.u16()
    const endedByte = reader.u8()
    if (endedByte > 1) throw new Error('Invalid ended flag')
    const name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(reader.bytesOf(reader.u16()))
    const avatarRef = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(reader.bytesOf(reader.u16()))
    const count = reader.u8()
    if (count > MAX_GROUP_MEMBERS) throw new Error('Too many members')
    const members = Array.from({ length: count }, () => reader.bytesOf(IDENTITY_ID_LENGTH))
    const logCount = reader.u8()
    if (logCount > MAX_EPOCH_LOG) throw new Error('Epoch log too long')
    const epochLog = Array.from({ length: logCount }, (): EpochStart => ({ b: reader.u16(), r: reader.u16(), startWeek: reader.u32() }))
    reader.end()
    return { b, r, name, avatarRef, members, ended: endedByte === 1, epochLog }
}

function decodeRosterOrNull(bytes: Uint8Array): RosterContent | null {
    try {
        return decodeRoster(bytes)
    } catch {
        return null
    }
}

/** The log after moving to `epoch` in `week`: append unless it already ends there. */
export function logEpoch(log: readonly EpochStart[], epoch: Epoch, week: number): EpochStart[] {
    const last = log[log.length - 1]
    if (last && last.b === epoch.b && last.r === epoch.r) return [...log]
    return [...log, { b: epoch.b, r: epoch.r, startWeek: week }].slice(-MAX_EPOCH_LOG)
}

/** `HKDF(K[b,r], "roster\0")`. */
export function rosterKey(epochKey: Uint8Array): Uint8Array {
    return dmHkdf(epochKey, 'roster')
}

/** `iv | AES-256-GCM(rosterKey, pad(roster), aad = handle)`. */
export function encryptRoster(epochKey: Uint8Array, gid: Uint8Array, roster: RosterContent): Uint8Array {
    assertLength(gid, GID_LENGTH, 'gid')
    return sealPadded(rosterKey(epochKey), encodeRoster(roster), MESSAGE_CLASSES, rosterHandle(gid))
}

export interface OpenRosterParams {
    blob: Uint8Array
    gid: Uint8Array
    known: Epoch & { key: Uint8Array }
    maxSteps: number
}

/** Decrypt a roster by ratcheting forward from `known`, up to `maxSteps` steps. */
export function openRoster(params: OpenRosterParams): OpenedRoster | null {
    const { b } = params.known
    const aad = rosterHandle(params.gid)
    const lastR = Math.min(params.known.r + params.maxSteps, MAX_RATCHET_STEP)
    let key = params.known.key
    for (let r = params.known.r; r <= lastR; r++) {
        if (r > params.known.r) key = ratchetKey(key, b, r)
        const plaintext = tryOpenPadded(rosterKey(key), params.blob, aad)
        if (plaintext) {
            const content = decodeRosterOrNull(plaintext)
            return content && content.b === b && content.r === r ? { content, key } : null
        }
    }
    return null
}

/* ============================================================
 * self-state (§5.5)
 * ============================================================ */

export interface DirectConversation { peer: IdentityId; since: number; readAt: number; hiddenAt: number }
export interface GroupConversation {
    gid: Uint8Array
    owner: IdentityId
    earliestEpoch: Epoch
    earliestKey: Uint8Array
    since: number
    readAt: number
    hiddenAt: number
    anchorChangedAt: number
}
export interface BlockEntry { id: IdentityId; blocked: boolean; changedAt: number }
export type RetentionSetting = '30d' | '90d' | '1y' | 'never'
export interface DmSettings { retention: RetentionSetting; updatedAt: number }
export interface SelfState {
    directs: DirectConversation[]
    groups: GroupConversation[]
    blocks: BlockEntry[]
    settings: DmSettings
    inviteScanCursor: number
    nextGroupNumber: number
    pastKeys: Uint8Array[]
}

const SELF_STATE_VERSION = 2
const RETENTIONS: readonly RetentionSetting[] = ['30d', '90d', '1y', 'never']

export function emptySelfState(): SelfState {
    return {
        directs: [], groups: [], blocks: [],
        settings: { retention: '30d', updatedAt: 0 },
        inviteScanCursor: 0, nextGroupNumber: 0, pastKeys: [],
    }
}

function assertUniqueBlocks(blocks: BlockEntry[]): void {
    blocks.forEach((entry, i) => {
        if (blocks.findIndex((other) => bytesEqual(other.id, entry.id)) !== i) throw new Error('Duplicate block entry')
    })
}

export function encodeSelfState(state: SelfState): Uint8Array {
    const retention = RETENTIONS.indexOf(state.settings.retention)
    if (retention < 0) throw new Error(`Unknown retention: ${state.settings.retention}`)
    const directs = state.directs.map((c) => concat(c.peer, u32(c.since), u64(c.readAt), u64(c.hiddenAt)))
    const groups = state.groups.map((g) => concat(
        g.gid, g.owner, s16(g.earliestEpoch.b), s16(g.earliestEpoch.r), g.earliestKey,
        u32(g.since), u64(g.readAt), u64(g.hiddenAt), u64(g.anchorChangedAt),
    ))
    assertUniqueBlocks(state.blocks)
    const blocks = state.blocks.map((entry) => concat(entry.id, new Uint8Array([entry.blocked ? 1 : 0]), u64(entry.changedAt)))
    return concat(
        new Uint8Array([SELF_STATE_VERSION]),
        s16(directs.length), ...directs,
        s16(groups.length), ...groups,
        s16(blocks.length), ...blocks,
        new Uint8Array([retention]),
        u64(state.settings.updatedAt),
        u64(state.inviteScanCursor),
        u32(state.nextGroupNumber),
        new Uint8Array([state.pastKeys.length]),
        ...state.pastKeys,
    )
}

export function decodeSelfState(bytes: Uint8Array): SelfState {
    const reader = new ByteReader(bytes)
    const version = reader.u8()
    if (version < SELF_STATE_VERSION) throw new Error(`Obsolete self-state version: ${version}`)
    if (version > SELF_STATE_VERSION) throw new Error(`Unsupported self-state version: ${version}`)
    const directs = Array.from({ length: reader.u16() }, (): DirectConversation => ({
        peer: reader.bytesOf(IDENTITY_ID_LENGTH),
        since: reader.u32(),
        readAt: reader.u64(),
        hiddenAt: reader.u64(),
    }))
    const groups = Array.from({ length: reader.u16() }, (): GroupConversation => {
        const gid = reader.bytesOf(GID_LENGTH)
        const owner = reader.bytesOf(IDENTITY_ID_LENGTH)
        const earliestEpoch = { b: reader.u16(), r: reader.u16() }
        const earliestKey = reader.bytesOf(KEY_LENGTH)
        return { gid, owner, earliestEpoch, earliestKey, since: reader.u32(), readAt: reader.u64(), hiddenAt: reader.u64(), anchorChangedAt: reader.u64() }
    })
    const blocks = Array.from({ length: reader.u16() }, (): BlockEntry => {
        const id = reader.bytesOf(IDENTITY_ID_LENGTH)
        const flag = reader.u8()
        if (flag > 1) throw new Error('Invalid blocked flag')
        return { id, blocked: flag === 1, changedAt: reader.u64() }
    })
    assertUniqueBlocks(blocks)
    const retention = RETENTIONS[reader.u8()]
    if (!retention) throw new Error('Unknown retention code')
    const settings = { retention, updatedAt: reader.u64() }
    const inviteScanCursor = reader.u64()
    const nextGroupNumber = reader.u32()
    const pastKeys = Array.from({ length: reader.u8() }, () => reader.bytesOf(KEY_LENGTH))
    reader.end()
    return { directs, groups, blocks, settings, inviteScanCursor, nextGroupNumber, pastKeys }
}

/** `stateKey = HKDF(selfRoot, "state-key\0")`; the blob splits over blob/blob2/blob3. */
export function sealSelfState(selfRoot: Uint8Array, state: SelfState): Uint8Array[] {
    const stateKey = deriveStateKey(selfRoot)
    return splitFields(sealPadded(stateKey, encodeSelfState(state), SELF_STATE_CLASSES))
}

export function openSelfState(selfRoot: Uint8Array, fields: Uint8Array[]): SelfState {
    const stateKey = deriveStateKey(selfRoot)
    return decodeSelfState(openPadded(stateKey, joinFields(fields)))
}

/** True when `id` is currently blocked. */
export function isBlockedInState(state: SelfState, id: IdentityId): boolean {
    return state.blocks.some((entry) => entry.blocked && bytesEqual(entry.id, id))
}
