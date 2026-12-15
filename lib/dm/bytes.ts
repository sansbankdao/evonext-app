// lib/dm/bytes.ts
/* Shared byte helpers for the DM v5 crypto stack — ported verbatim from
 * evonext-mobile src/lib/dm/bytes.ts (+ wifToPrivateKey from its
 * messageCrypto.ts, which the DmV5Service consumes). Kept
 * dependency-free (no noble imports) so the service and its tests share
 * one implementation. The base64 pair is the exact device-proven pattern
 * the mobile bridge uses for EVERY binary DM field (tag/body/epk/check/
 * blob/handle) — the on-chain wire encoding is base64, matching the
 * mobile's writes byte-for-byte (interop requirement). */

import bs58 from 'bs58'
import { secp256k1 } from '@noble/curves/secp256k1.js'

/** Concatenate byte arrays into one. */
export function concatBytes(...chunks: Uint8Array[]): Uint8Array {
    const length = chunks.reduce((n, c) => n + c.length, 0)
    const out = new Uint8Array(length)
    let offset = 0
    for (const chunk of chunks) {
        out.set(chunk, offset)
        offset += chunk.length
    }
    return out
}

/** UTF-8 encode. */
export function utf8(text: string): Uint8Array {
    return new TextEncoder().encode(text)
}

/** UTF-8 decode. */
export function fromUtf8(bytes: Uint8Array): string {
    return new TextDecoder().decode(bytes)
}

/** Bytes → base64 (the btoa loop works in every runtime — browser, Node, workers). */
export function bytesToBase64(bytes: Uint8Array): string {
    let binary = ''
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
    return btoa(binary)
}

/** base64 → bytes (the atob mirror). */
export function base64ToBytes(value: string): Uint8Array {
    const binary = atob(value)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return bytes
}

/** WIF (Wallet Import Format) → the raw 32-byte private key.
 * WIF layout: version(1) + key(32) + [compress flag(1)] + checksum(4). */
export function wifToPrivateKey(wif: string): Uint8Array {
    const decoded = bs58.decode(wif)
    return decoded.slice(1, 33)
}

/** The compressed 33-byte public key of a WIF (the ENCRYPTION key form). */
export function wifToPublicKey(wif: string): Uint8Array {
    return secp256k1.getPublicKey(wifToPrivateKey(wif), true)
}
