// test/unit/services/notification-service.test.ts
//
// The notifications contract (lib/services/notification-service.ts):
//  - fetchUserInteractions: the viewer's recent posts feed the interaction
//    batch; followers are queried DIRECTLY on 'follow' (followingId ==
//    viewer, limit 100); mentions come from the recent global feed
//  - self-interactions (likes/replies/follows/mentions by the viewer) are
//    EXCLUDED; posts already covered as the viewer's own are excluded as
//    mention sources
//  - the @mention match is case-insensitive over the DPNS label (with or
//    without .dash)
//  - the read cursor: interactions older than the stored cursor are read
//  - actor names come from resolveItemAuthors with the user_<tail6>
//    fallback; the result is sorted NEWEST FIRST
//  - markNotificationsRead / the cursor persist in localStorage
import { describe, it, expect, vi, beforeEach } from 'vitest'

const fakes = vi.hoisted(() => ({
    sdk: {},
    getDocuments: vi.fn(),
    queryPosts: vi.fn(),
    getInteractionsForPosts: vi.fn(),
    resolveItemAuthors: vi.fn(),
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

vi.mock('@/lib/dash-platform-client', () => ({
    getDashPlatformClient: () => ({
        activeContractId: 'EWR695MsqPUuW8EnTbYzD4KybNQD5n7CUDWydJYNg63F',
        ensureInitialized: vi.fn(async () => { }),
        queryPosts: (...args: unknown[]) => fakes.queryPosts(...(args as [])),
        getInteractionsForPosts: (...args: unknown[]) => fakes.getInteractionsForPosts(...(args as [])),
    }),
}))

vi.mock('@/lib/post-helpers', () => ({
    resolveItemAuthors: (...args: unknown[]) => fakes.resolveItemAuthors(...(args as [])),
}))

Object.defineProperty(globalThis, 'window', {
    value: { location: { host: 'localhost' } },
    writable: true,
})

import {
    fetchUserInteractions,
    markNotificationsRead,
} from '@/lib/services/notification-service'

const ME = '8Yj6VuAEr5VMRhYeume9fNgCueYNv2oUJmWeBqX5UUXy'
const OTHER = 'ADtgYG2MHikwv4UiZeY8faUsEkH1YDjEnJFhGbuXLfFB'

const post = (id: string, content: string, ownerId = ME) => ({
    $id: id, $ownerId: ownerId, content, $createdAt: 1730000000000,
})

beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    fakes.getDocuments.mockResolvedValue([])
    fakes.queryPosts.mockResolvedValue([])
    fakes.getInteractionsForPosts.mockResolvedValue([])
    /* resolveItemAuthors is identity-ish by default (the real helper
     * enriches; the service falls back when fields are missing). */
    fakes.resolveItemAuthors.mockImplementation(async (items: unknown[]) => items)
})

describe('fetchUserInteractions', () => {
    it('feeds MY post ids into the interaction batch and maps likes honestly', async () => {
        fakes.queryPosts.mockResolvedValue([post('p1', 'my post'), post('p2', 'second')])
        fakes.getInteractionsForPosts.mockResolvedValue([{
            kind: 'like', id: 'like-1', ownerId: OTHER,
            postId: 'p1', createdAtMs: 1730000100000,
        }])
        const rows = await fetchUserInteractions(ME, 'myname', 'testnet')
        expect(fakes.getInteractionsForPosts).toHaveBeenCalledWith(['p1', 'p2'])
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({
            id: 'like_like-1', type: 'like', postId: 'p1',
            postContent: 'my post', read: false,
        })
        expect(rows[0].actor.id).toBe(OTHER)
    })

    it('EXCLUDES the viewer’s own interactions and follows', async () => {
        fakes.queryPosts.mockResolvedValue([post('p1', 'x')])
        fakes.getInteractionsForPosts.mockResolvedValue([{
            kind: 'like', id: 'like-self', ownerId: ME,
            postId: 'p1', createdAtMs: 1730000100000,
        }])
        fakes.getDocuments.mockResolvedValue([{ $id: 'f1', $ownerId: ME, $createdAt: 1730000200000 }])
        const rows = await fetchUserInteractions(ME, undefined, 'testnet')
        expect(rows).toHaveLength(0)
    })

    it('maps followers from the direct follow query (followingId == viewer, limit 100)', async () => {
        fakes.queryPosts.mockResolvedValue([post('p1', 'x')])
        fakes.getDocuments.mockResolvedValue([{ $id: 'f9', $ownerId: OTHER, $createdAt: 1730000050000 }])
        const rows = await fetchUserInteractions(ME, undefined, 'testnet')
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ id: 'follow_f9', type: 'follow' })
        const [, contract, type, where, , limit] = fakes.getDocuments.mock.calls[0]
        expect(contract).toBe('EWR695MsqPUuW8EnTbYzD4KybNQD5n7CUDWydJYNg63F')
        expect(type).toBe('follow')
        expect(JSON.parse(where)).toEqual([['followingId', '==', ME]])
        expect(limit).toBe(100)
    })

    it('detects case-insensitive @mentions (with or without .dash) and skips own posts', async () => {
        fakes.queryPosts
            .mockResolvedValueOnce([post('p1', 'hello')])       // my posts
            .mockResolvedValueOnce([                            // the recent feed
                post('m1', 'Pinging @MyName here!', OTHER),
                post('m2', 'no mention at all', OTHER),
                post('p1', 'my own @myname post', ME),
            ])
        const rows = await fetchUserInteractions(ME, 'myname.dash', 'testnet')
        const mentions = rows.filter((r) => r.type === 'mention')
        expect(mentions).toHaveLength(1)
        expect(mentions[0]).toMatchObject({ id: 'mention_m1', postId: 'm1' })
    })

    it('marks interactions at/below the read cursor as read', async () => {
        markNotificationsRead(ME, 1730000090000)
        fakes.queryPosts.mockResolvedValue([post('p1', 'x')])
        fakes.getInteractionsForPosts.mockResolvedValue([
            { kind: 'reply', id: 'r-old', ownerId: OTHER, postId: 'p1', createdAtMs: 1730000080000 },
            { kind: 'reply', id: 'r-new', ownerId: OTHER, postId: 'p1', createdAtMs: 1730000100000 },
        ])
        const rows = await fetchUserInteractions(ME, undefined, 'testnet')
        const byId = new Map(rows.map((r) => [r.id, r]))
        expect(byId.get('reply_r-old')?.read).toBe(true)
        expect(byId.get('reply_r-new')?.read).toBe(false)
    })

    it('falls back to user_<tail> actor names when resolution is empty', async () => {
        fakes.queryPosts.mockResolvedValue([post('p1', 'x')])
        fakes.getDocuments.mockResolvedValue([{ $id: 'f1', $ownerId: OTHER, $createdAt: 1730000050000 }])
        fakes.resolveItemAuthors.mockResolvedValue([{ author: {} }])
        const rows = await fetchUserInteractions(ME, undefined, 'testnet')
        expect(rows[0].actor.username).toBe(`user_${OTHER.slice(-6)}`)
        expect(rows[0].actor.displayName).toBe(`User ${OTHER.slice(-6)}`)
    })

    it('sorts NEWEST FIRST; a MY-POSTS query failure PROPAGATES (documented behavior)', async () => {
        fakes.queryPosts.mockResolvedValue([post('p1', 'x')])
        fakes.getDocuments.mockResolvedValue([
            { $id: 'f-old', $ownerId: OTHER, $createdAt: 1730000010000 },
            { $id: 'f-new', $ownerId: OTHER, $createdAt: 1730000090000 },
        ])
        const rows = await fetchUserInteractions(ME, undefined, 'testnet')
        expect(rows.map((r) => r.id)).toEqual(['follow_f-new', 'follow_f-old'])

        /* The viewer-posts query is NOT .catch-wrapped (the mention
         * candidates query IS) — a total failure surfaces, it does not
         * silently render an empty notification list. */
        fakes.queryPosts.mockRejectedValue(new Error('dapi down'))
        fakes.getDocuments.mockRejectedValue(new Error('dapi down'))
        await expect(fetchUserInteractions(ME, undefined, 'testnet')).rejects.toThrow('dapi down')
    })
})

describe('markNotificationsRead (the local-only cursor)', () => {
    it('persists the cursor in localStorage under the identity key', () => {
        markNotificationsRead(ME, 123456)
        expect(localStorage.getItem(`evonext_notifications_read_${ME}`)).toBe('123456')
    })
})
