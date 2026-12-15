// test/unit/services/follow-service.test.ts
//
// The Yappr 'follow' document service contract:
//  - followUser: idempotent on an existing follow; creates { followingId }
//    (a base58 identifier STRING) owned by the FOLLOWER
//  - unfollowUser: idempotent; deletes by the found doc's $id
//  - getFollow/isFollowing: the followingId + $ownerId where pair (the
//    followers index shape), limit 1 — routed through BaseDocumentService.query
//  - getFollowers/getFollowing: the single-clause queries with $createdAt desc
//  - countFollowers/countFollowing derive from the list calls
//  - areMutualFollowers: BOTH directions checked concurrently
import { describe, it, expect, vi, beforeEach } from 'vitest'

const fakes = vi.hoisted(() => ({
    sdk: {},
    createDocument: vi.fn(),
    deleteDocument: vi.fn(),
    getDocuments: vi.fn(),
}))

vi.mock('@/lib/services/wasm-sdk-service', () => ({
    getWasmSdk: vi.fn(async () => fakes.sdk),
}))

vi.mock('@/lib/dash-wasm/compat', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>()
    return {
        ...actual,
        get_documents: (...args: unknown[]) => fakes.getDocuments(...(args as [])),
    }
})

vi.mock('@/lib/services/state-transition-service', () => ({
    stateTransitionService: {
        createDocument: (...args: unknown[]) => fakes.createDocument(...(args as [])),
        deleteDocument: (...args: unknown[]) => fakes.deleteDocument(...(args as [])),
    },
}))

Object.defineProperty(globalThis, 'window', {
    value: { location: { host: 'localhost' } },
    writable: true,
})

import { followService } from '@/lib/services/follow-service'

const A = '8Yj6VuAEr5VMRhYeume9fNgCueYNv2oUJmWeBqX5UUXy'
const B = 'ADtgYG2MHikwv4UiZeY8faUsEkH1YDjEnJFhGbuXLfFB'
const CONTRACT = 'EWR695MsqPUuW8EnTbYzD4KybNQD5n7CUDWydJYNg63F'

const followDoc = (over: Record<string, unknown> = {}) => ({
    $id: 'follow-doc-1', $ownerId: A, $createdAt: 1730000000000,
    followingId: B, ...over,
})

beforeEach(() => {
    vi.clearAllMocks()
    fakes.getDocuments.mockResolvedValue([])
    fakes.createDocument.mockResolvedValue({ success: true })
    fakes.deleteDocument.mockResolvedValue({ success: true })
})

describe('followService.followUser / unfollowUser', () => {
    it('is idempotent on an existing follow (NO create)', async () => {
        fakes.getDocuments.mockResolvedValue([followDoc()])
        const r = await followService.followUser(A, B)
        expect(r).toEqual({ success: true })
        expect(fakes.createDocument).not.toHaveBeenCalled()
    })

    it('creates { followingId } owned by the follower', async () => {
        const r = await followService.followUser(A, B)
        expect(r).toEqual({ success: true })
        expect(fakes.createDocument).toHaveBeenCalledWith(
            CONTRACT, 'follow', A, { followingId: B },
        )
    })

    it('propagates a failed create honestly', async () => {
        fakes.createDocument.mockResolvedValue({ success: false, error: 'insufficient balance' })
        const r = await followService.followUser(A, B)
        expect(r).toEqual({ success: false, error: 'insufficient balance' })
    })

    it('unfollow deletes the found doc by $id and is idempotent when absent', async () => {
        fakes.getDocuments.mockResolvedValue([followDoc({ $id: 'follow-xyz' })])
        expect(await followService.unfollowUser(A, B)).toEqual({ success: true })
        expect(fakes.deleteDocument).toHaveBeenCalledWith(CONTRACT, 'follow', 'follow-xyz', A)

        fakes.getDocuments.mockResolvedValue([])
        fakes.deleteDocument.mockClear()
        expect(await followService.unfollowUser(A, B)).toEqual({ success: true })
        expect(fakes.deleteDocument).not.toHaveBeenCalled()
    })

    it('a thrown error becomes { success:false, error } — never a rejection', async () => {
        fakes.createDocument.mockRejectedValue(new Error('network gone'))
        const r = await followService.followUser(A, B)
        expect(r.success).toBe(false)
        expect(r.error).toBe('network gone')
    })
})

describe('followService.getFollow / isFollowing', () => {
    it('queries the followingId + $ownerId pair with limit 1', async () => {
        fakes.getDocuments.mockResolvedValue([followDoc()])
        const f = await followService.getFollow(B, A)
        expect(f).toMatchObject({ $id: 'follow-doc-1', followingId: B })
        const [, contract, type, where, , limit] = fakes.getDocuments.mock.calls[0]
        expect(contract).toBe(CONTRACT)
        expect(type).toBe('follow')
        expect(JSON.parse(where)).toEqual([['followingId', '==', B], ['$ownerId', '==', A]])
        expect(limit).toBe(1)
    })

    it('isFollowing derives from getFollow; an error is an honest false', async () => {
        fakes.getDocuments.mockResolvedValue([followDoc()])
        expect(await followService.isFollowing(B, A)).toBe(true)
        fakes.getDocuments.mockRejectedValue(new Error('dapi down'))
        expect(await followService.getFollow(B, A)).toBeNull()
        expect(await followService.isFollowing(B, A)).toBe(false)
    })
})

describe('followService.getFollowers / getFollowing / counts', () => {
    it('getFollowers queries by followingId, newest first', async () => {
        fakes.getDocuments.mockResolvedValue([followDoc()])
        const rows = await followService.getFollowers(B)
        expect(rows).toHaveLength(1)
        const [, , , where, orderBy, limit] = fakes.getDocuments.mock.calls[0]
        expect(JSON.parse(where)).toEqual([['followingId', '==', B]])
        expect(JSON.parse(orderBy)).toEqual([['$createdAt', 'desc']])
        expect(limit).toBe(50)
    })

    it('getFollowing queries by $ownerId, newest first', async () => {
        fakes.getDocuments.mockResolvedValue([followDoc()])
        await followService.getFollowing(A)
        const [, , , where] = fakes.getDocuments.mock.calls[0]
        expect(JSON.parse(where)).toEqual([['$ownerId', '==', A]])
    })

    it('counts derive from the list calls; failures are honest 0s', async () => {
        fakes.getDocuments.mockResolvedValue([followDoc(), followDoc()])
        expect(await followService.countFollowers(B)).toBe(2)
        expect(await followService.countFollowing(A)).toBe(2)
        fakes.getDocuments.mockRejectedValue(new Error('x'))
        expect(await followService.countFollowers(B)).toBe(0)
    })

    it('areMutualFollowers requires BOTH directions', async () => {
        fakes.getDocuments.mockResolvedValue([followDoc()])
        expect(await followService.areMutualFollowers(A, B)).toBe(true)
        fakes.getDocuments.mockResolvedValueOnce([followDoc()]).mockResolvedValueOnce([])
        expect(await followService.areMutualFollowers(A, B)).toBe(false)
    })
})
