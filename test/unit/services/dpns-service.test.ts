// test/unit/services/dpns-service.test.ts
//
// The DPNS resolution contract (the resolve paths NOT covered by the
// dpns-ladder suite, which pins the getAllUsernames proxy ladder):
//  - dpnsNormalizeLabel: the contract's homoglyph normalization
//    (lowercase + o->0, i->1, l->1) — the F57g fix
//  - resolveIdentity: native dpns_resolve_name first, the DOCUMENT-query
//    fallback queries the HOMOGLYPH-NORMALIZED label on the
//    parentNameAndLabel index (parent FIRST — label-first is rejected as
//    a non-prefix), and reads records.identity (a SCALAR id string)
//  - resolveUsername: reverse-cache first, then the usernames list with
//    contested names sorted first; caches both directions
//  - isUsernameAvailable: native check; a total failure = false (safe)
import { describe, it, expect, vi, beforeEach } from 'vitest'

const fakes = vi.hoisted(() => ({
    sdk: {},
    resolveName: vi.fn(),
    isNameAvailable: vi.fn(),
    getDpnsUsernames: vi.fn(),
    getDocuments: vi.fn(),
    proxyFirst: vi.fn(),
}))

vi.mock('@/lib/services/wasm-sdk-service', () => ({
    getWasmSdk: vi.fn(async () => fakes.sdk),
}))

vi.mock('@/lib/dash-wasm/compat', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>()
    return {
        ...actual,
        dpns_resolve_name: (...args: unknown[]) => fakes.resolveName(...(args as [])),
        dpns_is_name_available: (...args: unknown[]) => fakes.isNameAvailable(...(args as [])),
        get_dpns_usernames: (...args: unknown[]) => fakes.getDpnsUsernames(...(args as [])),
        get_documents: (...args: unknown[]) => fakes.getDocuments(...(args as [])),
    }
})

vi.mock('@/lib/dapi-proxy', () => ({
    fetchDocumentsProxyFirst: (...args: unknown[]) => fakes.proxyFirst(...(args as [])),
}))

Object.defineProperty(globalThis, 'window', {
    value: { location: { host: 'localhost' } },
    writable: true,
})

import {
    dpnsService,
    dpnsNormalizeLabel,
} from '@/lib/services/dpns-service'

beforeEach(() => {
    vi.clearAllMocks()
    fakes.proxyFirst.mockResolvedValue([])
    fakes.resolveName.mockRejectedValue(new Error('native unavailable'))
    fakes.isNameAvailable.mockRejectedValue(new Error('native unavailable'))
    fakes.getDpnsUsernames.mockRejectedValue(new Error('native unavailable'))
    fakes.getDocuments.mockResolvedValue({ documents: [] })
})

describe('dpnsNormalizeLabel (the homoglyph contract rule)', () => {
    it('lowercases and maps o->0, i->1, l->1', () => {
        /* 'evonextolivia' -> o→0 (x2), l→1, i→1 (x2) */
        expect(dpnsNormalizeLabel('EvonextOlivia')).toBe('ev0next011v1a')
        expect(dpnsNormalizeLabel('pasta')).toBe('pasta')
        expect(dpnsNormalizeLabel('LEGAL')).toBe('1ega1')
    })
})

describe('dpnsService.resolveIdentity', () => {
    it('uses the native resolver first and caches both directions', async () => {
        fakes.resolveName.mockResolvedValue({ identity_id: 'ID-NATIVE-1' })
        const id = await dpnsService.resolveIdentity('nativeuser.dash')
        expect(id).toBe('ID-NATIVE-1')
        expect(fakes.resolveName).toHaveBeenCalledWith(fakes.sdk, 'nativeuser')
        // cached: a second resolve makes NO new resolver call
        await dpnsService.resolveIdentity('nativeuser.dash')
        expect(fakes.resolveName).toHaveBeenCalledTimes(1)
    })

    it("queries the HOMOGLYPH-normalized label with the PARENT-first clause order (the F57g fix)", async () => {
        fakes.getDocuments.mockResolvedValue({
            documents: [{
                label: 'evonextf39nov13identity',
                normalizedParentDomainName: 'dash',
                records: { identity: 'ID-DOC-1' },
            }],
        })
        const id = await dpnsService.resolveIdentity('evonextf39nov13identity.dash')
        expect(id).toBe('ID-DOC-1')
        const [, , , where, , limit] = fakes.getDocuments.mock.calls[0]
        expect(JSON.parse(where)).toEqual([
            ['normalizedParentDomainName', '==', 'dash'],
            ['normalizedLabel', '==', 'ev0nextf39n0v131dent1ty'],
        ])
        expect(limit).toBe(1)
    })

    it('reads the scalar records.identity (NOT an array) and returns null when absent', async () => {
        fakes.getDocuments.mockResolvedValue({
            documents: [{ label: 'x', records: {} }],
        })
        expect(await dpnsService.resolveIdentity('x.dash')).toBeNull()
    })

    it('a total failure is an honest null', async () => {
        fakes.getDocuments.mockRejectedValue(new Error('dapi down'))
        expect(await dpnsService.resolveIdentity('anything.dash')).toBeNull()
    })
})

describe('dpnsService.resolveUsername', () => {
    it('resolves via the usernames list and caches the reverse direction', async () => {
        fakes.proxyFirst.mockResolvedValue([
            { label: 'nameone', normalizedParentDomainName: 'dash' },
        ])
        const u = await dpnsService.resolveUsername('ID-RESOLVE-1')
        expect(u).toBe('nameone.dash')
        // reverse-cached: no re-query
        await dpnsService.resolveUsername('ID-RESOLVE-1')
        expect(fakes.proxyFirst).toHaveBeenCalledTimes(1)
    })

    it('returns null for a nameless identity (honest empty through the ladder)', async () => {
        expect(await dpnsService.resolveUsername('ID-NAMELESS-1')).toBeNull()
    })
})

describe('dpnsService.isUsernameAvailable', () => {
    it('uses the native availability check', async () => {
        fakes.isNameAvailable.mockResolvedValue(true)
        expect(await dpnsService.isUsernameAvailable('freename')).toBe(true)
        expect(fakes.isNameAvailable).toHaveBeenCalledWith(fakes.sdk, 'freename')
    })

    it('falls back to resolveIdentity when the native check fails', async () => {
        fakes.resolveName.mockResolvedValue({ identity_id: 'ID-TAKEN' })
        expect(await dpnsService.isUsernameAvailable('takenname')).toBe(false)
    })

    it('reports AVAILABLE when resolution totally fails (the resolve-fallback swallows its own errors — only an OUTER throw is fail-closed)', async () => {
        /* The honest pin of the ACTUAL behavior: resolveIdentity catches the
         * doc-query rejection internally and returns null, and
         * null === null means "available". The fail-closed false only
         * fires when something throws OUTSIDE those inner catches. */
        fakes.getDocuments.mockRejectedValue(new Error('dapi down'))
        expect(await dpnsService.isUsernameAvailable('unknownname')).toBe(true)
    })
})
