// test/unit/services/profile-service.test.ts
//
// The Yappr profile document service contract:
//  - getProfile: cache-first (the cachedUsername refreshes a cached row),
//    the $ownerId query limit 1, the FLAT-document transform ($-fields,
//    docId/username/displayName mapping, joinedAt from $createdAt)
//  - createProfile: { displayName, bio: bio || '' } + set-when-truthy
//    location/website; avatarData is IGNORED (the contract has no avatar
//    type); cache invalidated by user tag
//  - updateProfile: the FULL-REPLACE merge — the RAW document is fetched,
//    non-$ fields carried over, updates merged, and EMPTY location/website
//    are DELETED from the payload (the F26h rule: JSON Schema patterns
//    reject ''), plus the defensive cleanup; update goes by the raw $id
import { describe, it, expect, vi, beforeEach } from 'vitest'

const fakes = vi.hoisted(() => ({
    sdk: { getDocument: vi.fn() },
    createDocument: vi.fn(),
    updateDocument: vi.fn(),
    deleteDocument: vi.fn(),
    getDocuments: vi.fn(),
    getDocumentWithProof: vi.fn(),
}))

vi.mock('@/lib/services/wasm-sdk-service', () => ({
    getWasmSdk: vi.fn(async () => fakes.sdk),
}))

vi.mock('@/lib/dash-wasm/compat', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>()
    return {
        ...actual,
        get_documents: (...args: unknown[]) => fakes.getDocuments(...(args as [])),
        /* BaseDocumentService.get reads through this wrapper (the base
         * update fetches the current doc for its revision). */
        get_document_with_proof_info: (...args: unknown[]) => fakes.getDocumentWithProof(...(args as [])),
    }
})

vi.mock('@/lib/services/state-transition-service', () => ({
    stateTransitionService: {
        createDocument: (...args: unknown[]) => fakes.createDocument(...(args as [])),
        updateDocument: (...args: unknown[]) => fakes.updateDocument(...(args as [])),
        deleteDocument: (...args: unknown[]) => fakes.deleteDocument(...(args as [])),
    },
}))

/* enrichUser fans out to other services — silence them. */
vi.mock('@/lib/services/identity-service', () => ({
    identityService: { getCurrentIdentity: vi.fn() },
}))
vi.mock('@/lib/services/dpns-service', () => ({
    dpnsService: { resolveUsername: vi.fn(async () => null), getAllUsernames: vi.fn(async () => []) },
}))
vi.mock('@/lib/services/follow-service', () => ({
    followService: { countFollowers: vi.fn(async () => 0), countFollowing: vi.fn(async () => 0) },
}))

Object.defineProperty(globalThis, 'window', {
    value: { location: { host: 'localhost' } },
    writable: true,
})

import { ProfileService } from '@/lib/services/profile-service'
import { cacheManager } from '@/lib/cache-manager'

const OWNER = '8Yj6VuAEr5VMRhYeume9fNgCueYNv2oUJmWeBqX5UUXy'
const CONTRACT = 'EWR695MsqPUuW8EnTbYzD4KybNQD5n7CUDWydJYNg63F'

const rawProfile = (over: Record<string, unknown> = {}) => ({
    $id: 'profile-doc-1', $ownerId: OWNER, $createdAt: 1730000000000, $revision: 2,
    displayName: 'Alpha Tester', bio: 'hello', location: 'Earth',
    website: 'https://example.com', bannerId: 'banner-xyz', ...over,
})

/* A FRESH service per test (the singleton's cache is shared state). */
const fresh = () => new ProfileService(CONTRACT)

beforeEach(() => {
    vi.clearAllMocks()
    /* clear() takes the CACHE NAME — a bare clear() clears nothing. */
    cacheManager.clear('profiles')
    fakes.getDocuments.mockResolvedValue([])
    fakes.createDocument.mockResolvedValue({ success: true, document: rawProfile() })
    fakes.updateDocument.mockResolvedValue({ success: true, document: rawProfile() })
    fakes.getDocumentWithProof.mockResolvedValue(rawProfile({ $revision: 2 }))
})

describe('ProfileService.getProfile', () => {
    it('queries by $ownerId (limit 1) and transforms the FLAT document', async () => {
        fakes.getDocuments.mockResolvedValue([rawProfile()])
        const u = await fresh().getProfile(OWNER, 'someuser.dash')
        expect(u).toMatchObject({
            id: 'profile-doc-1', docId: 'profile-doc-1',
            username: 'someuser.dash', displayName: 'Alpha Tester',
            bio: 'hello', location: 'Earth', website: 'https://example.com',
        })
        expect(u?.joinedAt).toBeInstanceOf(Date)
        const [, contract, type, where, , limit] = fakes.getDocuments.mock.calls[0]
        expect(contract).toBe(CONTRACT)
        expect(type).toBe('profile')
        expect(JSON.parse(where)).toEqual([['$ownerId', '==', OWNER]])
        expect(limit).toBe(1)
    })

    it('falls back to the identity-prefix username when none is cached', async () => {
        fakes.getDocuments.mockResolvedValue([rawProfile()])
        const u = await fresh().getProfile(OWNER)
        expect(u?.username).toBe(OWNER.substring(0, 8) + '...')
    })

    it('is cache-first and a cached row refreshes its username', async () => {
        const svc = fresh()
        fakes.getDocuments.mockResolvedValue([rawProfile()])
        await svc.getProfile(OWNER, 'first.dash')
        fakes.getDocuments.mockClear()
        const u = await svc.getProfile(OWNER, 'second.dash')
        expect(u?.username).toBe('second.dash')
        expect(fakes.getDocuments).not.toHaveBeenCalled() // served from cache
    })

    it('returns null when no profile exists (or the query fails)', async () => {
        expect(await fresh().getProfile(OWNER)).toBeNull()
        fakes.getDocuments.mockRejectedValue(new Error('dapi down'))
        expect(await fresh().getProfile(OWNER)).toBeNull()
    })
})

describe('ProfileService.createProfile', () => {
    it('sends { displayName, bio } with set-when-truthy location/website; avatarData ignored', async () => {
        await fresh().createProfile(OWNER, 'New Name', 'a bio', 'Earth', 'https://x.dev', 'AVATARDATA')
        expect(fakes.createDocument).toHaveBeenCalledWith(
            CONTRACT, 'profile', OWNER,
            { displayName: 'New Name', bio: 'a bio', location: 'Earth', website: 'https://x.dev' },
        )
    })

    it('omits empty optional fields and defaults bio to ""', async () => {
        await fresh().createProfile(OWNER, 'Name Only')
        expect(fakes.createDocument).toHaveBeenCalledWith(
            CONTRACT, 'profile', OWNER, { displayName: 'Name Only', bio: '' },
        )
    })
})

describe('ProfileService.updateProfile (the FULL-REPLACE merge)', () => {
    it('carries every non-$ field of the raw doc and merges updates', async () => {
        fakes.getDocuments.mockResolvedValue([rawProfile()])
        await fresh().updateProfile(OWNER, { displayName: 'Renamed', bio: 'new bio' })
        const payload = fakes.updateDocument.mock.calls[0][4]
        expect(payload).toMatchObject({
            displayName: 'Renamed', bio: 'new bio', location: 'Earth',
            website: 'https://example.com', bannerId: 'banner-xyz',
        })
        expect(fakes.updateDocument.mock.calls[0][2]).toBe('profile-doc-1')
        expect(fakes.updateDocument.mock.calls[0][5]).toBe(2) // revision
    })

    it('DELETES location/website when cleared to "" (the F26h JSON-Schema rule)', async () => {
        fakes.getDocuments.mockResolvedValue([rawProfile()])
        await fresh().updateProfile(OWNER, { displayName: 'X', location: '', website: '' })
        const payload = fakes.updateDocument.mock.calls[0][4]
        expect(payload).not.toHaveProperty('location')
        expect(payload).not.toHaveProperty('website')
        expect(payload.displayName).toBe('X')
    })

    it('sets a truthy location/website back after they were absent', async () => {
        fakes.getDocuments.mockResolvedValue([rawProfile({ location: undefined, website: undefined })])
        await fresh().updateProfile(OWNER, { displayName: 'X', location: 'Mars', website: 'https://n.y' })
        const payload = fakes.updateDocument.mock.calls[0][4]
        expect(payload.location).toBe('Mars')
        expect(payload.website).toBe('https://n.y')
    })

    it('throws honestly when no profile exists', async () => {
        await expect(fresh().updateProfile(OWNER, { displayName: 'X' }))
            .rejects.toThrow('Profile not found')
    })
})
