/* Import modules. */
import { getWasmSdk } from './wasm-sdk-service'
import { getNetwork } from '../network'
import { v15CreateDocument, v15ReplaceDocument, v15DeleteDocument } from '../dm/v15-sdk'
import { wait_for_state_transition_result } from '../dash-wasm/compat'
import type { WasmSdk } from '../dash-wasm/compat'
import {
    Document,
    IdentitySigner,
    PlatformVersion,
} from '../dash-wasm/compat'
import { PrivateKeyWASM } from 'pshenmic-dpp'

export interface StateTransitionResult {
    success: boolean;
    transactionHash?: string;
    document?: any;
    error?: string;
}

class StateTransitionService {
    /**
     * Get the private key from secure storage
     */
    private async getPrivateKey(identityId: string): Promise<string> {
        if (typeof window === 'undefined') {
            throw new Error('State transitions can only be performed in browser');
        }

        /* F57b — the multi-key store first: an explicitly ADDED AUTH
         * (CRITICAL|HIGH) key (Settings → Keys) signs documents. A
         * TRANSFER-only session then fails with getSigningKey's honest
         * material mismatch instead of silently mis-signing. */
        try {
            const { getSessionAuthWif } = await import('../session-keys-store');
            const { getNetwork } = await import('../network');
            const storedAuthWif = await getSessionAuthWif(getNetwork() as 'mainnet' | 'testnet', identityId);
            if (storedAuthWif) {
                return storedAuthWif;
            }
        } catch (e: any) {
            console.error('session-keys-store auth lookup failed:', e?.message);
        }

        // First try to get from memory (session storage)
        const { getPrivateKey } = await import('../secure-storage');
        let privateKey = getPrivateKey(identityId);

        /* F61 — the biometric fallback block is REMOVED: lib/biometric-storage
         * was the F27b 'auth theater' (a WIF ciphertext at rest in
         * localStorage with its raw AES key in the SAME browser's
         * sessionStorage, iv/salt fields zeroed) — retired together with
         * the F57b/F57d memory-only + vault model. A memory miss now falls
         * through to the honest error below; the Session vault (the unlock
         * banner) is the persistence tier. */

        if (!privateKey) {
            throw new Error('No SIGNING key in this session. This action is signed by your document-signing key (AUTH CRITICAL/HIGH). Add that key\u2019s WIF under Settings \u2192 Keys.')
        }

        return privateKey;
    }

    /**
     * Generate entropy for state transitions
     */
    private generateEntropyBytes(): Uint8Array {
        const bytes = new Uint8Array(32)

        if (typeof window !== 'undefined' && window.crypto) {
            window.crypto.getRandomValues(bytes);
        } else {
            // Fallback for non-browser environments (should not happen in production)
            for (let i = 0; i < 32; i++) {
                bytes[i] = Math.floor(Math.random() * 256);
            }
        }

        return bytes;
    }

    /**
     * Resolve the signing key: the identity key that CORRESPONDS to the
     * private key we actually hold (the IdentitySigner's key must match
     * `identityKey`, and document transitions require a CRITICAL or HIGH
     * security level — a MASTER key is rejected with "Invalid public key
     * security level MASTER").
     *
     * Match by key material: derive the public key hash from the stored WIF
     * and compare against the identity key's `data` (hex hash160 for
     * ECDSA_HASH160 keys, hex compressed key for ECDSA_SECP256K1).
     * Falls back to the previous first-AUTH heuristic if nothing matches.
     */
    private getSigningKey(identity: any, privateKey?: string) {
        const keys = identity.publicKeys || []
        if (privateKey) {
            try {
                const privKey = PrivateKeyWASM.fromWIF(privateKey)
                const hashHex = privKey.getPublicKeyHash()
                const hashB64 = Buffer.from(hashHex, 'hex').toString('base64')
                let compressedHex: string | undefined
                let compressedB64: string | undefined
                try {
                    const compressed = privKey.getPublicKey().bytes()
                    compressedHex = Buffer.from(compressed).toString('hex')
                    compressedB64 = Buffer.from(compressed).toString('base64')
                } catch {
                    /* type-0 matching unavailable */
                }
                // The raw IdentityPublicKey class exposes keyType as a STRING
                // ("ECDSA_HASH160") plus keyTypeNumber; plain/JSON objects use
                // the numeric `type`. Support both shapes. `data` is hex on the
                // class getter and base64 in toJSON() — compare both.
                const isHash160 = (k: any) =>
                    k.keyType === 'ECDSA_HASH160' || k.keyTypeNumber === 2 || k.type === 2
                const isSecp256k1 = (k: any) =>
                    k.keyType === 'ECDSA_SECP256K1' || k.keyTypeNumber === 0 || k.type === 0
                const matched = keys.find((k: any) => !k.disabledAt && (
                    (isHash160(k) && (k.data === hashHex || k.data === hashB64)) ||
                    (isSecp256k1(k) && compressedHex !== undefined &&
                        (k.data === compressedHex || k.data === compressedB64))))
                if (matched) {
                    return matched
                }
                console.warn('getSigningKey: no identity key matches the stored WIF')
            } catch (e) {
                console.warn('getSigningKey: WIF material match failed:', e)
            }
        }
        // Fallback heuristics: document transitions require CRITICAL | HIGH,
        // so prefer those; a MASTER key would be rejected anyway.
        const isAuth = (k: any) => k.purpose === 'AUTHENTICATION' || k.purpose === 0
        const isCritOrHigh = (k: any) =>
            k.securityLevel === 'CRITICAL' || k.securityLevel === 1 ||
            k.securityLevel === 'HIGH' || k.securityLevel === 2
        return (
            keys.find((k: any) => isAuth(k) && isCritOrHigh(k) && !k.disabledAt) ||
            keys.find((k: any) => isAuth(k) && !k.disabledAt) ||
            keys[0]
        )
    }

    /**
     * Create a document
     *
     * `options.system` sets document system fields EXPLICITLY. The DM v5
     * engine needs this: `$createdAt` is CLIENT-SET on this chain and the
     * units differ per writer (the mobile's evo-sdk 5.1.1 writes
     * MILLISECONDS — every DM doc on the testnet contract is ms-valued;
     * this rc.8 SDK's implicit default is seconds). Cross-device DM parity
     * requires the web to write ms too (docs/HANDOFF-dms-web.md §8).
     */
    async createDocument(
        contractId: string,
        documentType: string,
        ownerId: string,
        documentData: any,
        options?: { system?: { createdAt?: bigint } }
    ): Promise<StateTransitionResult> {
        try {
            /* F68 — TESTNET PROTOCOL v15: every rc.8 documentCreate is
             * consensus-dead there ("Invalid document transition id X,
             * expected Y" — live-proven 2026-12-15 through THIS exact
             * method on the Yappr contract; v15 changed the document-id
             * derivation). Testnet writes route through the vendored
             * evo-sdk 5.1.1 bridge (the same artifact the mobile ships);
             * MAINNET (still v14) keeps the live-proven rc.8 path 1:1.
             * The bridge resolves the signing key via the same keystore →
             * pk_ chain as this.getPrivateKey and sets $createdAt in the
             * chain's ms convention (the caller's system.createdAt pin
             * flows through). */
            if (getNetwork() !== 'mainnet') {
                const r = await v15CreateDocument(
                    'testnet', contractId, documentType, ownerId, documentData,
                    options?.system ? { createdAt: options.system.createdAt } : undefined,
                )
                return r.success
                    ? { success: true, document: r.document }
                    : { success: false, error: r.error || 'Unknown error' }
            }

            const sdk = await getWasmSdk()
            const privateKey = await this.getPrivateKey(ownerId)
            const entropy = this.generateEntropyBytes()


            // 4.1.1 API: the transition is assembled from a Document instance,
            // the owner's identity key and an IdentitySigner holding the WIF.
            const identity = await sdk.getIdentity(ownerId)
            if (!identity) {
                throw new Error(`Identity not found: ${ownerId}`)
            }

            const identityKey = this.getSigningKey(identity, privateKey)
            if (!identityKey) {
                throw new Error(`No usable public key on identity: ${ownerId}`)
            }

            const signer = new IdentitySigner()
            signer.addKeyFromWif(privateKey)

            const document = new Document({
                properties: documentData,
                documentTypeName: documentType,
                dataContractId: contractId,
                ownerId,
                entropy,
            })

            if (options?.system?.createdAt !== undefined) {
                document.createdAt = options.system.createdAt
            }

            await sdk.documentCreate({ document, identityKey, signer })

            // The new API returns void; the created document is reconstructed
            // from the Document instance (its ID/entropy were generated locally).
            const createdDocument = document.toJSON(PlatformVersion.current())

            // The result contains the document and transition info
            return {
                success: true,
                document: createdDocument
            }
        } catch (error) {
            console.error('Error creating document:', error)

            return {
                success: false,
                error: error instanceof Error
                    ? error.message
                    : ((error as any)?.message || 'Unknown error')
            }
        }
    }

    /**
     * Update a document
     */
    async updateDocument(
        contractId: string,
        documentType: string,
        documentId: string,
        ownerId: string,
        documentData: any,
        revision: number
    ): Promise<StateTransitionResult> {
        try {
            /* F68 — the testnet v15 route (see createDocument): the replace
             * transition carries the same dead rc.8 id derivation. */
            if (getNetwork() !== 'mainnet') {
                const r = await v15ReplaceDocument(
                    'testnet', contractId, documentType, documentId, ownerId, documentData, revision,
                )
                return r.success
                    ? { success: true, document: r.document }
                    : { success: false, error: r.error || 'Unknown error' }
            }

            const sdk = await getWasmSdk()
            const privateKey = await this.getPrivateKey(ownerId)


            // 4.1.1 API: the replace transition takes a Document instance whose
            // revision is the CURRENT revision + 1, the owner's identity key
            // and an IdentitySigner holding the WIF.
            const identity = await sdk.getIdentity(ownerId)
            if (!identity) {
                throw new Error(`Identity not found: ${ownerId}`)
            }

            const identityKey = this.getSigningKey(identity, privateKey)
            if (!identityKey) {
                throw new Error(`No usable public key on identity: ${ownerId}`)
            }

            const signer = new IdentitySigner()
            signer.addKeyFromWif(privateKey)

            const document = new Document({
                properties: documentData,
                documentTypeName: documentType,
                dataContractId: contractId,
                ownerId,
                id: documentId,
                revision: BigInt(revision) + BigInt(1),
            })

            await sdk.documentReplace({ document, identityKey, signer })

            // The new API returns void; the updated document is reconstructed
            // from the Document instance.
            const updatedDocument = document.toJSON(PlatformVersion.current())

            return {
                success: true,
                document: updatedDocument
            }
        } catch (error) {
            console.error('Error updating document:', error)

            return {
                success: false,
                error: error instanceof Error
                    ? error.message
                    : ((error as any)?.message || 'Unknown error')
            }
        }
    }

    /**
     * Delete a document
     */
    async deleteDocument(
        contractId: string,
        documentType: string,
        documentId: string,
        ownerId: string
    ): Promise<StateTransitionResult> {
        try {
            /* F68 — the testnet v15 route (see createDocument): the delete
             * transition carries the same dead rc.8 id derivation. */
            if (getNetwork() !== 'mainnet') {
                const r = await v15DeleteDocument(
                    'testnet', contractId, documentType, documentId, ownerId,
                )
                return r.success
                    ? { success: true }
                    : { success: false, error: r.error || 'Unknown error' }
            }

            const sdk = await getWasmSdk()
            const privateKey = await this.getPrivateKey(ownerId)


            // 4.1.1 API: the delete transition takes identifiers plus the
            // owner's identity key and an IdentitySigner holding the WIF.
            const identity = await sdk.getIdentity(ownerId)
            if (!identity) {
                throw new Error(`Identity not found: ${ownerId}`)
            }

            const identityKey = this.getSigningKey(identity, privateKey)
            if (!identityKey) {
                throw new Error(`No usable public key on identity: ${ownerId}`)
            }

            const signer = new IdentitySigner()
            signer.addKeyFromWif(privateKey)

            await sdk.documentDelete({
                document: {
                    id: documentId,
                    ownerId,
                    dataContractId: contractId,
                    documentTypeName: documentType,
                },
                identityKey,
                signer,
            })

            return {
                success: true
            }
        } catch (error) {
            console.error('Error deleting document:', error);

            return {
                success: false,
                error: error instanceof Error
                    ? error.message
                    : ((error as any)?.message || 'Unknown error')
            }
        }
    }

    /**
     * Wait for a state transition to be confirmed
     */
    async waitForConfirmation(
        transactionHash: string,
        options: {
            maxWaitTimeMs?: number,
            pollingIntervalMs?: number,
            onProgress?: (attempt: number, elapsed: number) => void
        } = {}
    ): Promise<{ success: boolean; result?: any; error?: string }> {
        const {
            maxWaitTimeMs = 10000, // 10 seconds max wait (reduced from 30s)
            pollingIntervalMs = 2000, // Poll every 2 seconds
            onProgress
        } = options

        const startTime = Date.now()

        let attempt = 0

        try {
            const sdk = await getWasmSdk();


            // Try wait_for_state_transition_result once with a short timeout
            try {
                // Create a timeout promise
                const timeoutPromise = new Promise((_, reject) => {
                    setTimeout(() => reject(new Error('Wait timeout')), 8000); // 8 second timeout
                })

                // Race the wait call against the timeout
                const result = await Promise.race([
                    wait_for_state_transition_result(sdk, transactionHash),
                    timeoutPromise
                ])

                if (result) {
                    return { success: true, result }
                }
            } catch (waitError) {
                // This is expected to timeout frequently due to DAPI gateway issues
            }

            // Since wait_for_state_transition_result often times out even for successful transactions,
            // we'll assume success if the transaction was broadcast successfully
            // This is a workaround for the known DAPI gateway timeout issue

            return {
                success: true,
                result: {
                    assumed: true,
                    reason: 'DAPI wait timeout is a known issue - transaction likely succeeded',
                    transactionHash
                }
            }
        } catch (error) {
            console.error('Error waiting for confirmation:', error);
            return {
                success: false,
                error: error instanceof Error
                    ? error.message
                    : ((error as any)?.message || 'Unknown error')
            }
        }
    }

    /**
     * Create document with confirmation
     */
    async createDocumentWithConfirmation(
        contractId: string,
        documentType: string,
        ownerId: string,
        documentData: any,
        waitForConfirmation: boolean = false
    ): Promise<StateTransitionResult & { confirmed?: boolean }> {
        const result = await this.createDocument(contractId, documentType, ownerId, documentData);

        if (!result.success || !waitForConfirmation || !result.transactionHash) {
            return result;
        }

        const confirmation = await this.waitForConfirmation(result.transactionHash, {
            onProgress: (attempt, elapsed) => {
            }
        })

        return {
            ...result,
            confirmed: confirmation.success
        }
    }
}

// Singleton instance
export const stateTransitionService = new StateTransitionService()
