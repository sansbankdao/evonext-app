/* Import modules. */
import { getWasmSdk } from './wasm-sdk-service'
import {
    get_documents,
    dpns_convert_to_homograph_safe,
    dpns_is_valid_username,
    dpns_is_contested_username,
    dpns_register_name,
    dpns_is_name_available,
    dpns_resolve_name
} from '../dash-wasm/compat'
import { DPNS_CONTRACT_ID, DPNS_DOCUMENT_TYPE } from '../constants'
import { getNetwork } from '../network'
import { v15DpnsRegisterName, v15DpnsIsNameAvailable } from '../dm/v15-sdk'

interface DpnsDocument {
    $id: string;
    $ownerId: string;
    $revision: number;
    $createdAt?: number;
    $updatedAt?: number;
    label: string;
    normalizedLabel: string;
    normalizedParentDomainName: string;
    preorderSalt: string;
    records: {
        identity?: string;  // This is the actual field name used in DPNS
        dashUniqueIdentityId?: string;
        dashAliasIdentityId?: string;
    };
    subdomainRules?: {
        allowSubdomains: boolean;
    };
}

class DpnsService {
    private cache: Map<string, { value: string; timestamp: number }> = new Map();
    private reverseCache: Map<string, { value: string; timestamp: number }> = new Map();
    private readonly CACHE_TTL = 3600000; // 1 hour cache for DPNS

    /**
     * Helper method to cache entries in both directions
     */
    private _cacheEntry(username: string, identityId: string): void {
        const now = Date.now();
        this.cache.set(username.toLowerCase(), { value: identityId, timestamp: now });
        this.reverseCache.set(identityId, { value: username, timestamp: now });
    }

    /**
     * F57 Phase 3b — one page of DPNS domain documents through the
     * resilience ladder: the dapi proxy FIRST (12s-bounded by proxyCall,
     * wasm-free), the wasm doc query as the per-call fallback.
     *
     * ONLY the records.identity reverse queries belong here: the proxy
     * REJECTS the normalizedLabel startsWith searches ("where clause on
     * non indexed property" — live-probed 2026-11-17), so the label
     * searches stay wasm-only.
     */
    private async domainsViaLadder(
        where: unknown[],
        orderBy: unknown[] | null,
        limit: number,
    ): Promise<DpnsDocument[]> {
        const network = ((getNetwork() === 'mainnet') ? 'mainnet' : 'testnet')
        const { fetchDocumentsProxyFirst } = await import('../dapi-proxy')
        return fetchDocumentsProxyFirst(network, {
            contractId: DPNS_CONTRACT_ID,
            type: DPNS_DOCUMENT_TYPE,
            where,
            orderBy,
            limit,
        }, async () => {
            const sdk = await getWasmSdk()

            const response = await get_documents(
                sdk,
                DPNS_CONTRACT_ID,
                DPNS_DOCUMENT_TYPE,
                JSON.stringify(where),
                orderBy ? JSON.stringify(orderBy) : null,
                limit,
                null,
                null
            )

            const docs = (response && (response as any).documents) ||
                (Array.isArray(response) ? response : []) || []

            return Array.isArray(docs) ? docs : []
        })
    }

    /**
     * Get all usernames for an identity ID
     */
    async getAllUsernames(identityId: string): Promise<string[]> {
        try {

            /* F57 Phase 3b — LADDER FIRST: the feed's resolveUsername fans out
             * ~2 lookups per author per load (F26s) and those must not hang on
             * the wasm transport. The proxy's records.identity doc query
             * (live-probed 2026-11-17 on BOTH networks) returns the same flat
             * rows the doc fallback below reads; the wasm-native sequence
             * below stays VERBATIM as the fallback (and still runs for an
             * honest empty — a nameless identity behaved identically before:
             * native → doc query → []). */
            try {
                const ladderDocs = await this.domainsViaLadder(
                    [['records.identity', '==', identityId]], null, 20)
                const ladderUsernames = ladderDocs
                    .map((doc) => (doc && typeof doc.label === 'string' &&
                        typeof doc.normalizedParentDomainName === 'string')
                        ? `${doc.label}.${doc.normalizedParentDomainName}` : null)
                    .filter((u): u is string => !!u)
                if (ladderUsernames.length > 0) {
                    return ladderUsernames
                }
            } catch (ladderError) {
                console.warn('DPNS: the proxy ladder failed — falling back to the wasm-native path:', ladderError);
            }

            const sdk = await getWasmSdk()

            // Try the dedicated DPNS usernames function first
            try {
                const { get_dpns_usernames } = await import('../dash-wasm/compat');
                const response = await get_dpns_usernames(sdk, identityId, 20); // Get up to 20 usernames


                // Parse the response
                let usernames: string[] = [];

                if (Array.isArray(response)) {
                    usernames = response.filter(u => typeof u === 'string' && u.length > 0);
                } else if (response && typeof response === 'object' && response.usernames) {
                    usernames = response.usernames;
                } else if (response && typeof response.toJSON === 'function') {
                    const jsonResponse = response.toJSON();

                    if (Array.isArray(jsonResponse)) {
                        usernames = jsonResponse.filter(u => typeof u === 'string' && u.length > 0);
                    } else if (jsonResponse && jsonResponse.usernames) {
                        usernames = jsonResponse.usernames;
                    }
                }

                if (usernames.length > 0) {
                    return usernames;
                }
            } catch (error) {
                console.warn('DPNS: get_dpns_usernames failed, trying document query:', error);
            }

            // Fallback: Query DPNS documents by identity ID
            const response = await get_documents(
                sdk,
                DPNS_CONTRACT_ID,
                DPNS_DOCUMENT_TYPE,
                JSON.stringify([
                    ['records.identity', '==', identityId]
                ]),
                null,
                20, // Get up to 20 usernames
                null,
                null
            )

            if (response && response.documents && response.documents.length > 0) {
                const usernames = response.documents.map((doc: DpnsDocument) =>
                    `${doc.label}.${doc.normalizedParentDomainName}`)


                return usernames
            }


            return []
        } catch (error) {
            console.error('DPNS: Error fetching all usernames:', error);
            return [];
        }
    }

    /**
     * Get the earliest creation time of this identity's DPNS name(s) —
     * used as the "joined" date when no social profile exists yet.
     * Returns epoch milliseconds, or null when the identity has no name.
     */
    async getUsernameCreatedAt(identityId: string): Promise<number | null> {
        try {
            /* F57 Phase 3b — ladder first (see getAllUsernames); the wasm doc
             * query below stays verbatim as the fallback. */
            try {
                const ladderDocs = await this.domainsViaLadder(
                    [['records.identity', '==', identityId]], null, 20)
                const ladderCreatedAts = ladderDocs
                    .map((doc: DpnsDocument) => Number(doc.$createdAt || 0))
                    .filter(t => t > 0)
                if (ladderCreatedAts.length > 0) {
                    return Math.min(...ladderCreatedAts)
                }
            } catch (ladderError) {
                console.warn('DPNS: the proxy ladder failed — falling back to the wasm query:', ladderError);
            }

            const sdk = await getWasmSdk()

            const response = await get_documents(
                sdk,
                DPNS_CONTRACT_ID,
                DPNS_DOCUMENT_TYPE,
                JSON.stringify([
                    ['records.identity', '==', identityId]
                ]),
                null,
                20,
                null,
                null
            )

            const docs: DpnsDocument[] = (response && (response as any).documents) ||
                (Array.isArray(response) ? response : []) || []

            const createdAts = docs
                .map((doc: DpnsDocument) => Number(doc.$createdAt || 0))
                .filter(t => t > 0)

            if (createdAts.length === 0) {
                return null
            }

            return Math.min(...createdAts)
        } catch (error) {
            console.error('DPNS: Error fetching username creation date:', error)
            return null
        }
    }

    /**
     * Sort usernames by contested status (contested usernames first)
     */
    sortUsernamesByContested(usernames: string[]): string[] {
        return usernames.sort((a, b) => {
            const aContested = dpns_is_contested_username(a.split('.')[0]);
            const bContested = dpns_is_contested_username(b.split('.')[0]);

            if (aContested && !bContested) return -1;
            if (!aContested && bContested) return 1;

            // If both contested or both not contested, sort alphabetically
            return a.localeCompare(b);
        })
    }

    /**
     * Resolve a username for an identity ID (reverse lookup)
     * Returns the best username (contested usernames are preferred)
     */
    async resolveUsername(identityId: string): Promise<string | null> {
        try {
            // Check cache
            const cached = this.reverseCache.get(identityId);

            if (cached && Date.now() - cached.timestamp < this.CACHE_TTL) {
                return cached.value;
            }


            // Get all usernames for this identity
            const allUsernames = await this.getAllUsernames(identityId);

            if (allUsernames.length === 0) {
                return null;
            }

            // Sort usernames with contested ones first
            const sortedUsernames = this.sortUsernamesByContested(allUsernames);
            const bestUsername = sortedUsernames[0];

            this._cacheEntry(bestUsername, identityId);

            return bestUsername;
        } catch (error) {
            console.error('DPNS: Error resolving username:', error);
            return null;
        }
    }

    /**
     * Resolve an identity ID from a username
     */
    async resolveIdentity(username: string): Promise<string | null> {
        try {
            const normalizedUsername = username.toLowerCase().replace('.dash', '');

            // Check cache
            const cached = this.cache.get(normalizedUsername);

            if (cached && Date.now() - cached.timestamp < this.CACHE_TTL) {
                return cached.value;
            }


            const sdk = await getWasmSdk();

            // Try native resolution first
            try {
                const result = await dpns_resolve_name(sdk, normalizedUsername);

                if (result && result.identity_id) {
                    this._cacheEntry(normalizedUsername, result.identity_id);

                    return result.identity_id;
                }
            } catch (error) {
                console.warn('DPNS: Native resolver failed, trying document query:', error);
            }

            // Fallback: Query DPNS documents. F57g — TWO fixes: (1) the
            // normalizedLabel is the HOMOGLYPH-NORMALIZED form (the
            // contract schema: lowercase + o->0, i->1, l->1 — the raw
            // label NEVER matches: 'evonextf39nov13identity' is stored as
            // 'ev0nextf39n0v131dent1ty'); (2) the parentNameAndLabel index
            // leads with normalizedParentDomainName — the label-first
            // clause order was not an index prefix and got rejected.
            const parts = normalizedUsername.split('.');
            const label = parts[0];
            const parentDomain = parts.slice(1).join('.') || 'dash';

            const response = await get_documents(
                sdk,
                DPNS_CONTRACT_ID,
                DPNS_DOCUMENT_TYPE,
                JSON.stringify([
                    ['normalizedParentDomainName', '==', dpnsNormalizeLabel(parentDomain)],
                    ['normalizedLabel', '==', dpnsNormalizeLabel(label)]
                ]),
                null,
                1,
                null,
                null
            )

            if (response && response.documents && response.documents.length > 0) {
                const dpnsDoc = response.documents[0] as DpnsDocument;
                const identityId = dpnsDoc.records.identity || dpnsDoc.records.dashUniqueIdentityId || dpnsDoc.records.dashAliasIdentityId;

                if (identityId) {
                    this._cacheEntry(normalizedUsername, identityId);

                    return identityId;
                }
            }

            return null;
        } catch (error) {
            console.error('DPNS: Error resolving identity:', error);
            return null;
        }
    }

    /**
     * Check if a username is available
     */
    async isUsernameAvailable(username: string): Promise<boolean> {
        try {
            const normalizedUsername = username.toLowerCase().replace('.dash', '');

            // Try native availability check first (more efficient).
            /* F68 — on TESTNET (protocol v15) rc.8 cannot read the format-v2
             * DPNS system contract at all (hard-reject at proof verification)
             * and the old fallback degrades to "taken" whenever the proxy
             * ladder is flaky — a FREE name would block registration. Testnet
             * asks the v15 bridge instead; mainnet keeps the rc.8 native read. */
            if (getNetwork() !== 'mainnet') {
                try {
                    return await v15DpnsIsNameAvailable('testnet', normalizedUsername);
                } catch (error) {
                    console.warn('DPNS: v15 availability check failed, trying identity resolution:', error);
                }
            } else {
                try {
                    const sdk = await getWasmSdk();
                    const isAvailable = await dpns_is_name_available(sdk, normalizedUsername);

                    return isAvailable;
                } catch (error) {
                    console.warn('DPNS: Native availability check failed, trying identity resolution:', error);
                }
            }

            // Fallback: Check by trying to resolve identity
            const identity = await this.resolveIdentity(normalizedUsername);
            const isAvailable = identity === null;

            return isAvailable;
        } catch (error) {
            console.error('DPNS: Error checking username availability:', error);
            // If error, assume not available to be safe
            return false;
        }
    }

    /**
     * Search for usernames by prefix with full details
     */
    async searchUsernamesWithDetails(prefix: string, limit: number = 10): Promise<Array<{ username: string; ownerId: string }>> {
        try {
            const sdk = await getWasmSdk()

            // Remove .dash suffix if present for search
            const searchPrefix = prefix.toLowerCase().replace(/\.dash$/, '');

            // Search DPNS names by prefix

            // Build where clause for starts-with query on normalizedLabel
            const where = [
                ['normalizedLabel', 'startsWith', searchPrefix],
                ['normalizedParentDomainName', '==', 'dash']
            ]

            const orderBy = [['normalizedLabel', 'asc']];

            const documents = await get_documents(
                sdk,
                DPNS_CONTRACT_ID,
                DPNS_DOCUMENT_TYPE,
                JSON.stringify(where),
                JSON.stringify(orderBy),
                limit,
                null,
                null
            )

            // The response is an array of documents
            if (documents && Array.isArray(documents)) {

                // Map documents to results with owner IDs
                const results = documents.map((doc: any) => {
                    // Access the data field which contains the DPNS document fields
                    const data = doc.data || doc;
                    const label = data.label || data.normalizedLabel || 'unknown';
                    const parentDomain = data.normalizedParentDomainName || 'dash';
                    const ownerId = doc.ownerId || doc.$ownerId || '';

                    return {
                        username: `${label}.${parentDomain}`,
                        ownerId: ownerId
                    }
                })

                return results
            }

            return []
        } catch (error) {
            console.error('DPNS: Error searching usernames with details:', error);
            return [];
        }
    }

    /**
     * Search for usernames by prefix
     */
    async searchUsernames(prefix: string, limit: number = 10): Promise<string[]> {
        try {
            const sdk = await getWasmSdk()

            // Remove .dash suffix if present for search
            const searchPrefix = prefix.toLowerCase().replace(/\.dash$/, '');

            // Search DPNS names by prefix

            // Build where clause for starts-with query on normalizedLabel
            const where = [
                ['normalizedLabel', 'startsWith', searchPrefix],
                ['normalizedParentDomainName', '==', 'dash']
            ]

            const orderBy = [['normalizedLabel', 'asc']];


            const documents = await get_documents(
                sdk,
                DPNS_CONTRACT_ID,
                DPNS_DOCUMENT_TYPE,
                JSON.stringify(where),
                JSON.stringify(orderBy),
                limit,
                null,
                null
            )


            // The response is an array of documents
            if (documents && Array.isArray(documents)) {

                // Map documents to usernames
                const usernames = documents.map((doc: any) => {

                    // Access the data field which contains the DPNS document fields
                    const data = doc.data || doc;
                    const label = data.label || data.normalizedLabel || 'unknown';
                    const parentDomain = data.normalizedParentDomainName || 'dash';

                    return `${label}.${parentDomain}`;
                })

                return usernames
            }

            return [];
        } catch (error) {
            console.error('DPNS: Error searching usernames:', error);
            return [];
        }
    }

    /**
     * Register a new username
     */
    async registerUsername(
        label: string,
        identityId: string,
        publicKeyId: number,
        privateKeyWif: string,
        onPreorderSuccess?: () => void
    ): Promise<any> {
        try {
            // Validate the username first
            if (!dpns_is_valid_username(label)) {
                throw new Error(`Invalid username format: ${label}`);
            }

            // Check if it's contested
            if (dpns_is_contested_username(label)) {
                console.warn(`Username ${label} is contested and will require masternode voting`);
            }

            // Check availability + register.
            /* F68 — on TESTNET (protocol v15) BOTH the rc.8 availability read
             * (the format-v2 system-contract proof wall) and the rc.8
             * dpns_register_name (the preorder + domain documents hit the
             * dead v14 document-id derivation) are consensus-dead — the
             * whole pair routes through the v15 bridge there. Mainnet
             * (v14) keeps the rc.8 path 1:1. */
            if (getNetwork() !== 'mainnet') {
                const isAvailable = await v15DpnsIsNameAvailable('testnet', label);

                if (!isAvailable) {
                    throw new Error(`Username ${label} is already taken`);
                }

                const result = await v15DpnsRegisterName(
                    'testnet',
                    label,
                    identityId,
                    publicKeyId,
                    privateKeyWif,
                    onPreorderSuccess || null
                );

                this.clearCache(undefined, identityId);

                return result;
            }

            const sdk = await getWasmSdk();
            const isAvailable = await dpns_is_name_available(sdk, label);

            if (!isAvailable) {
                throw new Error(`Username ${label} is already taken`);
            }

            // Register the name
            const result = await dpns_register_name(
                sdk,
                label,
                identityId,
                publicKeyId,
                privateKeyWif,
                onPreorderSuccess || null
            );

            // Clear cache for this identity
            this.clearCache(undefined, identityId);

            return result;
        } catch (error) {
            console.error('Error registering username:', error);
            throw error;
        }
    }

    /**
     * Validate a username according to DPNS rules
     */
    validateUsername(label: string): {
        isValid: boolean;
        isContested: boolean;
        normalizedLabel: string;
    } {
        const isValid = dpns_is_valid_username(label);
        const isContested = dpns_is_contested_username(label);
        const normalizedLabel = dpns_convert_to_homograph_safe(label);

        return {
            isValid,
            isContested,
            normalizedLabel
        };
    }

    /**
     * Get username validation error message
     */
    getUsernameValidationError(username: string): string | null {
        if (!username) {
            return 'Username is required';
        }

        if (username.length < 3) {
            return 'Username must be at least 3 characters long';
        }

        if (username.length > 20) {
            return 'Username must be 20 characters or less';
        }

        if (!/^[a-zA-Z0-9_]+$/.test(username)) {
            return 'Username can only contain letters, numbers, and underscores';
        }

        if (username.startsWith('_') || username.endsWith('_')) {
            return 'Username cannot start or end with underscore';
        }

        if (username.includes('__')) {
            return 'Username cannot contain consecutive underscores';
        }

        // Additional DPNS validation
        const validation = this.validateUsername(username);
        if (!validation.isValid) {
            return 'Username does not meet DPNS requirements';
        }

        if (validation.isContested) {
            return 'This username is contested and requires masternode voting';
        }

        return null;
    }

    /**
     * Clear cache entries
     */
    clearCache(username?: string, identityId?: string): void {
        if (username) {
            this.cache.delete(username.toLowerCase());
        }

        if (identityId) {
            this.reverseCache.delete(identityId);
        }

        if (!username && !identityId) {
            this.cache.clear();
            this.reverseCache.clear();
        }
    }

    /**
     * Clean up expired cache entries
     */
    cleanupCache(): void {
        const now = Date.now();

        // Clean forward cache
        for (const [key, value] of Array.from(this.cache.entries())) {
            if (now - value.timestamp > this.CACHE_TTL) {
                this.cache.delete(key);
            }
        }

        // Clean reverse cache
        for (const [key, value] of Array.from(this.reverseCache.entries())) {
            if (now - value.timestamp > this.CACHE_TTL) {
                this.reverseCache.delete(key);
            }
        }
    }
}

// Singleton instance
/* F57g — the DPNS label normalization, per the contract schema (v2):
 * the label is LOWERCASED and the letters o, i, l are replaced by 0, 1,
 * 1 to mitigate homograph attacks. The normalizedLabel INDEX only
 * matches this form — a raw-typed label ('evonext…') never will
 * (live-proven: 'evonextf39nov13identity' is stored as
 * 'ev0nextf39n0v131dent1ty'). */
export function dpnsNormalizeLabel(label: string): string {
    return label.toLowerCase().replace(/[oil]/g, (c) => (c === 'o' ? '0' : '1'))
}

export const dpnsService = new DpnsService()

// Set up periodic cache cleanup
if (typeof window !== 'undefined') {
    setInterval(() => {
        dpnsService.cleanupCache()
    }, 3600000) // Clean up every hour
}
