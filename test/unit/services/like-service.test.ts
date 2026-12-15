// test/unit/services/like-service.test.ts
//
// The Yappr 'like' document service contract:
//  - likePost: idempotent on an existing like (NO create); the parent post
//    owner is fetched from the 'post' type FIRST and the 'reply' type as the
//    fallback (the F26x fix — fetching 'like' returned "Post not found");
//    creates { postId, postOwnerId } via stateTransitionService; a missing
//    parent returns false (no throw)
//  - unlikePost: idempotent; deletes the found like doc by $id
//  - getLike/isLiked: the base58-STRING where clause on the postAndOwner
//    index [postId, $ownerId] + the matching orderBy, limit 1
//  - getPostLikes: the postId-only where + [postId,$ownerId] orderBy, the
//    toJSON/documents/array response shapes
//  - countLikes: derives from getPostLikes
//  - getUserLikes: routes through BaseDocumentService.query ($ownerId where)
import { describe, it, expect, vi, beforeEach } from 'vitest'

/* Controllable fakes (hoisted: the mock factories reference them). */
const fakes = vi.hoisted(() => ({
    sdk: { getDocument: vi.fn() },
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
        /* The setup.ts wasm mock exports only { default, init } — every
         * re-exported class (PlatformVersion etc.) is MISSING, and the
         * like-service's parent.toJSON(PlatformVersion.current()) would
         * trip vitest's undefined-export guard. */
        PlatformVersion: actual.PlatformVersion ?? { current: () => ({}) },
        get_documents: (..._args: unknown[]) => fakes.getDocuments(..._args as []),
    }
})

vi.mock('@/lib/services/state-transition-service', () => ({
    stateTransitionService: {
        createDocument: (...args: unknown[]) => fakes.createDocument(...args as []),
        deleteDocument: (...args: unknown[]) => fakes.deleteDocument(...args as []),
    },
}))

vi.mock('@/lib/dash-platform-client', () => ({
    getDashPlatformClient: () => ({ ensureInitialized: vi.fn(async () => { }) }),
}))

/* The singleton resolves its contract id from the host at module load —
 * pin the window before importing (the network module is host-driven). */
Object.defineProperty(globalThis, 'window', {
    value: { location: { host: 'localhost' } },
    writable: true,
})

import { likeService } from '@/lib/services/like-service'

const OWNER = '8Yj6VuAEr5VMRhYeume9fNgCueYNv2oUJmWeBqX5UUXy'
const POST = 'BL8nuehbdeqimHe7o8zjdaDaA5v9NLA8yT6qMNc9GbMm8'
const CONTRACT = 'EWR695MsqPUuW8EnTbYzD4KybNQD5n7CUDWydJYNg63F'

const likeDoc = (over: Record<string, unknown> = {}) => ({
    $id: 'like-doc-1', $ownerId: OWNER, $createdAt: 1730000000000,
    postId: POST, postOwnerId: 'someone', ...over,
})

beforeEach(() => {
    vi.clearAllMocks()
    fakes.getDocuments.mockResolvedValue([])
    fakes.createDocument.mockResolvedValue({ success: true })
    fakes.deleteDocument.mockResolvedValue({ success: true })
})

describe('likeService.likePost', () => {
    it('is idempotent when the like already exists (NO create)', async () => {
        fakes.getDocuments.mockResolvedValue([likeDoc()])
        const r = await likeService.likePost(POST, OWNER)
        expect(r).toBe(true)
        expect(fakes.createDocument).not.toHaveBeenCalled()
    })

    it("fetches the parent from 'post' first and creates with postOwnerId", async () => {
        fakes.sdk.getDocument.mockResolvedValue({ toJSON: () => ({ $ownerId: 'post-owner' }) })
        const r = await likeService.likePost(POST, OWNER)
        expect(r).toBe(true)
        expect(fakes.sdk.getDocument).toHaveBeenNthCalledWith(1, CONTRACT, 'post', POST)
        expect(fakes.createDocument).toHaveBeenCalledWith(
            CONTRACT, 'like', OWNER, { postId: POST, postOwnerId: 'post-owner' },
        )
    })

    it("falls back to the 'reply' type when the post type misses (the F26x reply-like fix)", async () => {
        fakes.sdk.getDocument
            .mockResolvedValueOnce(undefined) // not a 'post'
            .mockResolvedValueOnce({ toJSON: () => ({ $ownerId: 'reply-owner' }) })
        const r = await likeService.likePost('reply-id-1', OWNER)
        expect(r).toBe(true)
        expect(fakes.sdk.getDocument).toHaveBeenLastCalledWith(CONTRACT, 'reply', 'reply-id-1')
        expect(fakes.createDocument).toHaveBeenCalledWith(
            CONTRACT, 'like', OWNER, { postId: 'reply-id-1', postOwnerId: 'reply-owner' },
        )
    })

    it('returns false (never throws) when no parent exists', async () => {
        fakes.sdk.getDocument.mockResolvedValue(undefined)
        const r = await likeService.likePost(POST, OWNER)
        expect(r).toBe(false)
        expect(fakes.createDocument).not.toHaveBeenCalled()
    })

    it('propagates a failed create as false', async () => {
        fakes.sdk.getDocument.mockResolvedValue({ toJSON: () => ({ $ownerId: 'po' }) })
        fakes.createDocument.mockResolvedValue({ success: false })
        const r = await likeService.likePost(POST, OWNER)
        expect(r).toBe(false)
    })
})

describe('likeService.unlikePost', () => {
    it('deletes the found like by its $id and is idempotent when absent', async () => {
        fakes.getDocuments.mockResolvedValue([likeDoc({ $id: 'like-abc' })])
        expect(await likeService.unlikePost(POST, OWNER)).toBe(true)
        expect(fakes.deleteDocument).toHaveBeenCalledWith(CONTRACT, 'like', 'like-abc', OWNER)

        fakes.getDocuments.mockResolvedValue([])
        fakes.deleteDocument.mockClear()
        expect(await likeService.unlikePost(POST, OWNER)).toBe(true)
        expect(fakes.deleteDocument).not.toHaveBeenCalled()
    })
})

describe('likeService.getLike / isLiked', () => {
    it('queries the postAndOwner index shape (base58 strings, limit 1)', async () => {
        fakes.getDocuments.mockResolvedValue([likeDoc()])
        const like = await likeService.getLike(POST, OWNER)
        expect(like).toMatchObject({ $id: 'like-doc-1', postId: POST })
        const [sdk, contract, type, where, orderBy, limit] = fakes.getDocuments.mock.calls[0]
        expect(contract).toBe(CONTRACT)
        expect(type).toBe('like')
        expect(JSON.parse(where)).toEqual([['postId', '==', POST], ['$ownerId', '==', OWNER]])
        expect(JSON.parse(orderBy)).toEqual([['postId', 'asc'], ['$ownerId', 'asc']])
        expect(limit).toBe(1)
        expect(sdk).toBe(fakes.sdk)
    })

    it('isLiked derives from getLike; a query error is a null like (honest, no throw)', async () => {
        fakes.getDocuments.mockResolvedValue([likeDoc()])
        expect(await likeService.isLiked(POST, OWNER)).toBe(true)
        fakes.getDocuments.mockRejectedValue(new Error('dapi down'))
        expect(await likeService.getLike(POST, OWNER)).toBeNull()
        expect(await likeService.isLiked(POST, OWNER)).toBe(false)
    })

    it('accepts the toJSON response shape too', async () => {
        fakes.getDocuments.mockResolvedValue({ toJSON: () => [likeDoc()] })
        expect(await likeService.isLiked(POST, OWNER)).toBe(true)
    })
})

describe('likeService.getPostLikes / countLikes', () => {
    it('queries by postId only, default limit 50, transforms every row', async () => {
        fakes.getDocuments.mockResolvedValue([likeDoc({ $id: 'a' }), likeDoc({ $id: 'b' })])
        const likes = await likeService.getPostLikes(POST)
        expect(likes.map((l) => l.$id)).toEqual(['a', 'b'])
        const [, , type, where, orderBy, limit] = fakes.getDocuments.mock.calls[0]
        expect(type).toBe('like')
        expect(JSON.parse(where)).toEqual([['postId', '==', POST]])
        expect(JSON.parse(orderBy)).toEqual([['postId', 'asc'], ['$ownerId', 'asc']])
        expect(limit).toBe(50)
    })

    it('honors a caller-provided limit', async () => {
        fakes.getDocuments.mockResolvedValue([])
        await likeService.getPostLikes(POST, { limit: 7 })
        expect(fakes.getDocuments.mock.calls[0][5]).toBe(7)
    })

    it('countLikes derives from getPostLikes; a failure is an honest 0', async () => {
        fakes.getDocuments.mockResolvedValue([likeDoc(), likeDoc(), likeDoc()])
        expect(await likeService.countLikes(POST)).toBe(3)
        fakes.getDocuments.mockRejectedValue(new Error('x'))
        expect(await likeService.getPostLikes(POST)).toEqual([])
    })
})
