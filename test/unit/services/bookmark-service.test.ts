// test/unit/services/bookmark-service.test.ts
//
// The Yappr 'bookmark' document service contract:
//  - bookmarkPost: idempotent; creates { postId } (base58 identifier STRING)
//  - removeBookmark: idempotent; deletes the found doc by $id
//  - getBookmark/isBookmarked: the postId + $ownerId where pair, limit 1
//  - getUserBookmarks: the $ownerId query, newest first
//  - countUserBookmarks derives from the list call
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

import { bookmarkService } from '@/lib/services/bookmark-service'

const OWNER = '8Yj6VuAEr5VMRhYeume9fNgCueYNv2oUJmWeBqX5UUXy'
const POST = 'BL8nuehbdeqimHe7o8zjdaDaA5v9NLA8yT6qMNc9GbMm8'
const CONTRACT = 'EWR695MsqPUuW8EnTbYzD4KybNQD5n7CUDWydJYNg63F'

const markDoc = (over: Record<string, unknown> = {}) => ({
    $id: 'bookmark-1', $ownerId: OWNER, $createdAt: 1730000000000,
    postId: POST, ...over,
})

beforeEach(() => {
    vi.clearAllMocks()
    fakes.getDocuments.mockResolvedValue([])
    fakes.createDocument.mockResolvedValue({ success: true })
    fakes.deleteDocument.mockResolvedValue({ success: true })
})

describe('bookmarkService.bookmarkPost / removeBookmark', () => {
    it('is idempotent on an existing bookmark (NO create)', async () => {
        fakes.getDocuments.mockResolvedValue([markDoc()])
        expect(await bookmarkService.bookmarkPost(POST, OWNER)).toBe(true)
        expect(fakes.createDocument).not.toHaveBeenCalled()
    })

    it('creates { postId } owned by the bookmarker', async () => {
        expect(await bookmarkService.bookmarkPost(POST, OWNER)).toBe(true)
        expect(fakes.createDocument).toHaveBeenCalledWith(
            CONTRACT, 'bookmark', OWNER, { postId: POST },
        )
    })

    it('a failed create is an honest false (never a throw)', async () => {
        fakes.createDocument.mockResolvedValue({ success: false })
        expect(await bookmarkService.bookmarkPost(POST, OWNER)).toBe(false)
        fakes.createDocument.mockRejectedValue(new Error('boom'))
        expect(await bookmarkService.bookmarkPost(POST, OWNER)).toBe(false)
    })

    it('remove deletes the found doc by $id and is idempotent when absent', async () => {
        fakes.getDocuments.mockResolvedValue([markDoc({ $id: 'bm-9' })])
        expect(await bookmarkService.removeBookmark(POST, OWNER)).toBe(true)
        expect(fakes.deleteDocument).toHaveBeenCalledWith(CONTRACT, 'bookmark', 'bm-9', OWNER)

        fakes.getDocuments.mockResolvedValue([])
        fakes.deleteDocument.mockClear()
        expect(await bookmarkService.removeBookmark(POST, OWNER)).toBe(true)
        expect(fakes.deleteDocument).not.toHaveBeenCalled()
    })
})

describe('bookmarkService.getBookmark / isBookmarked', () => {
    it('queries the postId + $ownerId pair with limit 1', async () => {
        fakes.getDocuments.mockResolvedValue([markDoc()])
        const b = await bookmarkService.getBookmark(POST, OWNER)
        expect(b).toMatchObject({ $id: 'bookmark-1', postId: POST })
        const [, contract, type, where, , limit] = fakes.getDocuments.mock.calls[0]
        expect(contract).toBe(CONTRACT)
        expect(type).toBe('bookmark')
        expect(JSON.parse(where)).toEqual([['postId', '==', POST], ['$ownerId', '==', OWNER]])
        expect(limit).toBe(1)
    })

    it('isBookmarked derives from getBookmark; errors are honest null/false', async () => {
        fakes.getDocuments.mockResolvedValue([markDoc()])
        expect(await bookmarkService.isBookmarked(POST, OWNER)).toBe(true)
        fakes.getDocuments.mockRejectedValue(new Error('dapi down'))
        expect(await bookmarkService.getBookmark(POST, OWNER)).toBeNull()
        expect(await bookmarkService.isBookmarked(POST, OWNER)).toBe(false)
    })
})

describe('bookmarkService.getUserBookmarks / countUserBookmarks', () => {
    it('lists by $ownerId newest-first and counts derive', async () => {
        fakes.getDocuments.mockResolvedValue([markDoc(), markDoc({ $id: 'b2' })])
        const rows = await bookmarkService.getUserBookmarks(OWNER)
        expect(rows).toHaveLength(2)
        const [, , , where, orderBy, limit] = fakes.getDocuments.mock.calls[0]
        expect(JSON.parse(where)).toEqual([['$ownerId', '==', OWNER]])
        expect(JSON.parse(orderBy)).toEqual([['$createdAt', 'desc']])
        expect(limit).toBe(50)
        expect(await bookmarkService.countUserBookmarks(OWNER)).toBe(2)
    })

    it('a list failure is an honest 0', async () => {
        fakes.getDocuments.mockRejectedValue(new Error('x'))
        expect(await bookmarkService.getUserBookmarks(OWNER)).toEqual([])
        expect(await bookmarkService.countUserBookmarks(OWNER)).toBe(0)
    })
})
