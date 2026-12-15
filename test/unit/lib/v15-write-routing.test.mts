// test/unit/lib/v15-write-routing.test.mts
//
// F68 — the TESTNET v15 WRITE ROUTING contract:
//  - stateTransitionService.{create,update,delete}Document route EVERY
//    non-mainnet (testnet) write through the vendored 5.1.1 bridge
//    (v15CreateDocument / v15ReplaceDocument / v15DeleteDocument) with
//    the exact argument mapping (incl. the DM's options.system.createdAt
//    pass-through) and map the bridge result to StateTransitionResult;
//  - the MAINNET branch NEVER touches the v15 bridge (mainnet is still
//    protocol v14 and its rc.8 path is live-proven — the F55 identity,
//    the F62 wallet pass);
//  - dpnsService.isUsernameAvailable + registerUsername route through
//    the v15 bridge on testnet (the format-v2 + document-id walls) and
//    stay on the rc.8 compat path on mainnet.
//
// The live matrix behind these pins (2026-12-15, the REAL product paths
// on testnet v15): rc.8 documentCreate = DEAD ("Invalid document
// transition id X, expected Y"); rc.8 dpnsRegisterName = DEAD (twice
// over); the 5.1.1 bridge = LIVE (create + delete proven on the old
// Yappr contract). identityCreate/Update/TopUp, identityCreditTransfer,
// tokenTransfer and identityCreditWithdrawal all still pass on rc.8
// and are deliberately NOT forked.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const fakes = vi.hoisted(() => ({
    getNetwork: vi.fn((): string => 'testnet'),
    v15CreateDocument: vi.fn(async () => ({ success: true, document: { $id: 'V15DOC' } })),
    v15ReplaceDocument: vi.fn(async () => ({ success: true, document: { $id: 'V15DOC' } })),
    v15DeleteDocument: vi.fn(async () => ({ success: true })),
    v15DpnsRegisterName: vi.fn(async () => ({ domainId: 'V15DOMAIN' })),
    v15DpnsIsNameAvailable: vi.fn(async () => true),
    getWasmSdk: vi.fn(async () => ({})),
    dpnsRegisterNameCompat: vi.fn(async () => ({ domainId: 'RC8DOMAIN' })),
    dpnsIsNameAvailableCompat: vi.fn(async () => true),
}))

vi.mock('@/lib/network', () => ({
    getNetwork: (...args: unknown[]) => fakes.getNetwork(...(args as [])),
}))

vi.mock('@/lib/dm/v15-sdk', () => ({
    v15CreateDocument: (...args: unknown[]) => fakes.v15CreateDocument(...(args as [])),
    v15ReplaceDocument: (...args: unknown[]) => fakes.v15ReplaceDocument(...(args as [])),
    v15DeleteDocument: (...args: unknown[]) => fakes.v15DeleteDocument(...(args as [])),
    v15DpnsRegisterName: (...args: unknown[]) => fakes.v15DpnsRegisterName(...(args as [])),
    v15DpnsIsNameAvailable: (...args: unknown[]) => fakes.v15DpnsIsNameAvailable(...(args as [])),
}))

vi.mock('@/lib/services/wasm-sdk-service', () => ({
    getWasmSdk: (...args: unknown[]) => fakes.getWasmSdk(...(args as [])),
}))

/* The mainnet branch resolves the signing key through the keystore +
 * the pk_ slot before it can proceed — both miss here, so the mainnet
 * path terminates in the honest 'no private key' error. The ROUTING
 * assertions only need: getWasmSdk CALLED, the v15 bridge NOT called. */
vi.mock('@/lib/session-keys-store', () => ({
    getSessionAuthWif: vi.fn(async () => null),
}))
vi.mock('@/lib/secure-storage', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>()
    return {
        ...actual,
        getPrivateKey: vi.fn(() => null),
    }
})

vi.mock('@/lib/dash-wasm/compat', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>()
    return {
        ...actual,
        dpns_register_name: (...args: unknown[]) => fakes.dpnsRegisterNameCompat(...(args as [])),
        dpns_is_name_available: (...args: unknown[]) => fakes.dpnsIsNameAvailableCompat(...(args as [])),
        dpns_is_valid_username: vi.fn(() => true),
        dpns_is_contested_username: vi.fn(() => false),
    }
})

import { stateTransitionService } from '@/lib/services/state-transition-service'
import { dpnsService } from '@/lib/services/dpns-service'

beforeEach(() => {
    vi.clearAllMocks()
    fakes.getNetwork.mockReturnValue('testnet')
})

describe('stateTransitionService — the F68 testnet v15 write routing', () => {
    it('routes a testnet createDocument through the 5.1.1 bridge with the exact mapping', async () => {
        const r = await stateTransitionService.createDocument(
            'CONTRACT', 'post', 'OWNER', { content: 'hi', language: 'en', sensitive: false })

        expect(r.success).toBe(true)
        expect((r.document as any).$id).toBe('V15DOC')
        expect(fakes.v15CreateDocument).toHaveBeenCalledTimes(1)
        expect(fakes.v15CreateDocument).toHaveBeenCalledWith(
            'testnet', 'CONTRACT', 'post', 'OWNER',
            { content: 'hi', language: 'en', sensitive: false }, undefined)
        expect(fakes.getWasmSdk).not.toHaveBeenCalled()
    })

    it('passes the DM system.createdAt pin through to the bridge', async () => {
        await stateTransitionService.createDocument(
            'CONTRACT', 'dmSelfState', 'OWNER', { foo: 1 }, { system: { createdAt: 1797309897664n } })

        expect(fakes.v15CreateDocument).toHaveBeenCalledWith(
            'testnet', 'CONTRACT', 'dmSelfState', 'OWNER', { foo: 1 }, { createdAt: 1797309897664n })
    })

    it('maps a bridge failure to the honest StateTransitionResult error', async () => {
        fakes.v15CreateDocument.mockResolvedValueOnce({ success: false, error: 'Invalid document transition id X, expected Y' })

        const r = await stateTransitionService.createDocument('CONTRACT', 'post', 'OWNER', {})

        expect(r.success).toBe(false)
        expect(r.error).toBe('Invalid document transition id X, expected Y')
    })

    it('routes a testnet updateDocument through the bridge (revision passed as-is)', async () => {
        const r = await stateTransitionService.updateDocument(
            'CONTRACT', 'profile', 'DOCID', 'OWNER', { displayName: 'x' }, 2)

        expect(r.success).toBe(true)
        expect(fakes.v15ReplaceDocument).toHaveBeenCalledWith(
            'testnet', 'CONTRACT', 'profile', 'DOCID', 'OWNER', { displayName: 'x' }, 2)
        expect(fakes.getWasmSdk).not.toHaveBeenCalled()
    })

    it('routes a testnet deleteDocument through the bridge', async () => {
        const r = await stateTransitionService.deleteDocument('CONTRACT', 'like', 'DOCID', 'OWNER')

        expect(r.success).toBe(true)
        expect(fakes.v15DeleteDocument).toHaveBeenCalledWith('testnet', 'CONTRACT', 'like', 'DOCID', 'OWNER')
        expect(fakes.getWasmSdk).not.toHaveBeenCalled()
    })

    it('NEVER touches the v15 bridge on mainnet (the rc.8 v14 path is live-proven there)', async () => {
        fakes.getNetwork.mockReturnValue('mainnet')

        await stateTransitionService.createDocument('CONTRACT', 'post', 'OWNER', {})
        expect(fakes.v15CreateDocument).not.toHaveBeenCalled()
        expect(fakes.getWasmSdk).toHaveBeenCalledTimes(1)

        await stateTransitionService.updateDocument('CONTRACT', 'profile', 'DOCID', 'OWNER', {}, 1)
        expect(fakes.v15ReplaceDocument).not.toHaveBeenCalled()
        expect(fakes.getWasmSdk).toHaveBeenCalledTimes(2)

        await stateTransitionService.deleteDocument('CONTRACT', 'like', 'DOCID', 'OWNER')
        expect(fakes.v15DeleteDocument).not.toHaveBeenCalled()
        expect(fakes.getWasmSdk).toHaveBeenCalledTimes(3)
    })
})

describe('dpnsService — the F68 testnet v15 routing', () => {
    it('checks availability through the v15 bridge on testnet', async () => {
        fakes.v15DpnsIsNameAvailable.mockResolvedValueOnce(false)

        const available = await dpnsService.isUsernameAvailable('sometakenname')

        expect(available).toBe(false)
        expect(fakes.v15DpnsIsNameAvailable).toHaveBeenCalledWith('testnet', 'sometakenname')
        expect(fakes.getWasmSdk).not.toHaveBeenCalled()
    })

    it('falls back to the resolve-then-guess only when the v15 check itself fails', async () => {
        fakes.v15DpnsIsNameAvailable.mockRejectedValueOnce(new Error('v15 read failed'))

        const available = await dpnsService.isUsernameAvailable('anyname')

        /* resolveIdentity returns null (its own reads fail under these
         * mocks) => identity === null => available. The CONTRACT: a v15
         * failure does NOT hard-fail the check. */
        expect(available).toBe(true)
    })

    it('registers through the v15 bridge on testnet (availability + the op)', async () => {
        const r = await dpnsService.registerUsername('f68probe', 'OWNER', 1, 'WIF', undefined)

        expect((r as any).domainId).toBe('V15DOMAIN')
        expect(fakes.v15DpnsIsNameAvailable).toHaveBeenCalledWith('testnet', 'f68probe')
        expect(fakes.v15DpnsRegisterName).toHaveBeenCalledWith(
            'testnet', 'f68probe', 'OWNER', 1, 'WIF', null)
        expect(fakes.dpnsRegisterNameCompat).not.toHaveBeenCalled()
    })

    it('refuses a taken name BEFORE the v15 registration op fires', async () => {
        fakes.v15DpnsIsNameAvailable.mockResolvedValueOnce(false)

        await expect(dpnsService.registerUsername('taken', 'OWNER', 1, 'WIF'))
            .rejects.toThrow('already taken')
        expect(fakes.v15DpnsRegisterName).not.toHaveBeenCalled()
    })

    it('stays on the rc.8 compat pair on mainnet', async () => {
        fakes.getNetwork.mockReturnValue('mainnet')

        await dpnsService.isUsernameAvailable('somename')
        expect(fakes.dpnsIsNameAvailableCompat).toHaveBeenCalledTimes(1)
        expect(fakes.v15DpnsIsNameAvailable).not.toHaveBeenCalled()

        await dpnsService.registerUsername('somename', 'OWNER', 1, 'WIF')
        expect(fakes.dpnsRegisterNameCompat).toHaveBeenCalledTimes(1)
        expect(fakes.v15DpnsRegisterName).not.toHaveBeenCalled()
    })
})
