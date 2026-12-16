// app/identity/page.tsx
//
// The IDENTITY & KEYS manager — the owner's directive (2026-11-19):
// "we need a way to manage Identities … ADD more ACTIVE keys, e.g.
// TRANSFER and ENCRYPTION … besides REGISTERING, we also have to manage
// ACTIVE vs NOT-ACTIVE in the browser".
//
// THREE concepts, one table:
//   - REGISTERED  — the key exists on-chain on the identity (Platform).
//   - ACTIVE      — THIS BROWSER holds the key's private key (WIF) in
//                   the session keystore, so it can sign here. The keystore
//                   lives in tab memory + the encrypted vault only — never
//                   plaintext localStorage (the F57b/e security model).
//   - DISABLED    — disabled on-chain (disabledAt set); it can never sign
//                   again anywhere.
//
// On-chain operations (lib/identity-keys.ts): ADD keys (derived from the
// recovery phrase at fresh indices — the phrase is their backup) and
// DISABLE added keys — both signed by the MASTER key. The protocol forbids
// disabling the master, critical-auth and transfer keys (pre-refused).
//
// Linked from /profile Quick Actions and Settings → Keys.

'use client'

import { useState, useEffect, useCallback } from 'react'
import {
    KeyIcon,
    PlusIcon,
    ArrowPathIcon,
    ShieldCheckIcon,
    ShieldExclamationIcon,
    DocumentDuplicateIcon,
    TrashIcon,
    LockClosedIcon,
} from '@heroicons/react/24/outline'
import { Sidebar } from '@/components/layout/sidebar'
import { RightSidebar } from '@/components/layout/right-sidebar'
import { SessionLockBanner } from '@/components/wallet/session-lock-banner'
import { Button } from '@/components/ui/button'
import { withAuth, useAuth } from '@/contexts/auth-context'
import { useNetwork } from '@/contexts/network-context'
import { showErrorToast } from '@/lib/toast-error'
import toast from 'react-hot-toast'
import { getSessionLockInfo, upgradeSessionWithMnemonic } from '@/lib/session-unlock'
import Link from 'next/link'
import {
    fetchIdentityKeyDetails,
    addIdentityKeys,
    disableIdentityKeys,
    canDisableKey,
    LEGAL_SECURITY,
    IdentityKeyDetails,
    NewKeyPurpose,
    NewKeySecurity,
    AddedKey,
} from '@/lib/identity-keys'
import {
    listSessionKeys,
    addSessionKey,
    removeSessionKey,
    SessionKeyEntry,
} from '@/lib/session-keys-store'
import { getMnemonic } from '@/lib/secure-storage'

/* Badge palettes per purpose (the settings-page conventions, extended). */
const PURPOSE_STYLE: Record<string, string> = {
    AUTHENTICATION: 'bg-sky-100 dark:bg-sky-950 text-sky-700 dark:text-sky-300',
    TRANSFER: 'bg-violet-100 dark:bg-violet-950 text-violet-700 dark:text-violet-300',
    ENCRYPTION: 'bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300',
    DECRYPTION: 'bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300',
}
const SECURITY_STYLE: Record<string, string> = {
    MASTER: 'bg-gray-800 dark:bg-gray-200 text-white dark:text-gray-900',
    CRITICAL: 'bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300',
    HIGH: 'bg-orange-100 dark:bg-orange-950 text-orange-700 dark:text-orange-300',
    MEDIUM: 'bg-gray-100 dark:bg-gray-900 text-gray-600 dark:text-gray-400',
}

const fmtDate = (ms: bigint | undefined): string => {
    if (ms === undefined) return ''
    try {
        return new Date(Number(ms)).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
    } catch {
        return ''
    }
}

function IdentityKeysPage() {
    const { user } = useAuth()
    const { network } = useNetwork()
    /* The F26j gotcha: useNetwork can carry the raw host string. */
    const sdkNetwork = (network === 'mainnet' ? 'mainnet' : 'testnet') as 'mainnet' | 'testnet'

    const [details, setDetails] = useState<IdentityKeyDetails[] | null>(null)
    const [loaded, setLoaded] = useState<Map<number, SessionKeyEntry>>(new Map())
    /* The master key's id — the WIF-only add path signs with it when the
     * session holds it (the keystore/legacy slot), even without a phrase. */
    const masterKeyId = (details ?? []).find((k) => k.isMaster)?.keyId
    const [loadError, setLoadError] = useState<string | null>(null)
    const [isLoading, setIsLoading] = useState(true)
    const [busyMessage, setBusyMessage] = useState<string | null>(null)
    const [unlockedTick, setUnlockedTick] = useState(0)

    /* The add-key form. The security options are CONSTRAINED to the
     * protocol's legal pairs for the chosen purpose (the chain REFUSES
     * illegal pairings — 'purpose ENCRYPTION allows only for [MEDIUM]' —
     * live-proven); switching purpose auto-adjusts an illegal security. */
    const [addPurpose, setAddPurpose] = useState<NewKeyPurpose>('TRANSFER')
    const [addSecurity, setAddSecurity] = useState<NewKeySecurity>('CRITICAL')
    const [justAdded, setJustAdded] = useState<AddedKey[] | null>(null)

    const legalSecurities = LEGAL_SECURITY[addPurpose]
    const effectiveSecurity = legalSecurities.includes(addSecurity) ? addSecurity : legalSecurities[0]

    const handlePurposeChange = (purpose: NewKeyPurpose) => {
        setAddPurpose(purpose)
        if (!LEGAL_SECURITY[purpose].includes(addSecurity)) {
            setAddSecurity(LEGAL_SECURITY[purpose][0])
        }
    }

    /* The per-row WIF import (ACTIVATE). */
    const [activateKey, setActivateKey] = useState<number | null>(null)
    const [activateWif, setActivateWif] = useState('')

    const hasMnemonic = () => Boolean(getMnemonic())

    const refresh = useCallback(async () => {
        if (!user?.identityId) return
        setIsLoading(true)
        setLoadError(null)
        /* Both sources fail INDEPENDENTLY (the honest per-source pattern). */
        let d: IdentityKeyDetails[] | null = null
        try {
            d = await fetchIdentityKeyDetails(sdkNetwork, user.identityId)
            setDetails(d)
        } catch (e: any) {
            setLoadError(e?.message || String(e))
        }
        try {
            const { registered, loaded: l } = await listSessionKeys(sdkNetwork, user.identityId)
            setLoaded(l)
            /* An identity read failure still renders the ACTIVE column. */
            if (!d && registered.length > 0) setDetails(null)
        } catch (e: any) {
            console.error('identity: session keystore read failed', e)
        }
        setIsLoading(false)
    }, [sdkNetwork, user?.identityId])

    useEffect(() => {
        void refresh()
    }, [refresh, unlockedTick])

    /* The F57k/F61 pattern: re-derive when the session material changes
     * (unlock restores the keystore; lock wipes it). */
    useEffect(() => {
        const bump = () => setUnlockedTick((t) => t + 1)
        window.addEventListener('evonext:session-unlocked', bump)
        window.addEventListener('evonext:session-locked', bump)
        return () => {
            window.removeEventListener('evonext:session-unlocked', bump)
            window.removeEventListener('evonext:session-locked', bump)
        }
    }, [])

    /* F68g: the compact recovery-phrase upgrade lives HERE (the banner's
     * slim line links to this page) — a WIF-only session holds no
     * mnemonic, so the seed-derived features are off until the phrase is
     * added. Rendered ONLY in that state; never a wall of text. */
    const [phraseInput, setPhraseInput] = useState('')
    const [phraseBusy, setPhraseBusy] = useState(false)
    const [needsSeed, setNeedsSeed] = useState(false)
    useEffect(() => {
        let cancelled = false
        void (async () => {
            try {
                const info = await getSessionLockInfo(user?.identityId)
                if (!cancelled) setNeedsSeed(Boolean(info.material) && !info.hasMnemonic)
            } catch { /* locked out of the info — no section */ }
        })()
        return () => { cancelled = true }
    }, [unlockedTick, user?.identityId])

    const handleAddPhrase = async () => {
        if (!user?.identityId || phraseBusy || !phraseInput.trim()) return
        setPhraseBusy(true)
        try {
            await upgradeSessionWithMnemonic(phraseInput, sdkNetwork, user.identityId)
            toast.success('Recovery phrase added — the seed features are back.')
            setPhraseInput('')
        } catch (e: any) {
            showErrorToast(e?.message || 'Could not verify that phrase.')
        } finally {
            setPhraseBusy(false)
        }
    }

    /* ---------------- The on-chain ADD ---------------- */
    const handleAddKey = async () => {
        if (!user?.identityId) return
        /* NO phrase gate here: a WIF-only MASTER session adds keys too
         * (the lib resolves the master from the phrase / keystore / the
         * legacy connect slot, or throws its honest actionable error). */
        setBusyMessage('Adding your new key…')
        try {
            const added = await addIdentityKeys({
                network: sdkNetwork,
                identityId: user.identityId,
                newKeys: [{ purpose: addPurpose, securityLevel: effectiveSecurity }],
                onProgress: (m) => setBusyMessage(m),
            })
            setJustAdded(added)
            toast.success(`Key #${added[0].keyId} registered on-chain (${added[0].purpose})`)
            await refresh()
        } catch (e: any) {
            showErrorToast(e?.message || String(e))
        } finally {
            setBusyMessage(null)
        }
    }

    /* ---------------- The on-chain DISABLE ---------------- */
    const handleDisableKey = async (keyId: number) => {
        if (!user?.identityId) return
        const ok = window.confirm(
            `Disable key #${keyId} on-chain?\n\n` +
            'A disabled key can NEVER sign again (anywhere). Your identity pays the update fee. ' +
            'The key stays registered and visible, marked disabled.'
        )
        if (!ok) return
        setBusyMessage(`Disabling key #${keyId}…`)
        try {
            const after = await disableIdentityKeys({
                network: sdkNetwork,
                identityId: user.identityId,
                keyIds: [keyId],
                onProgress: (m) => setBusyMessage(m),
            })
            setDetails(after)
            toast.success(`Key #${keyId} disabled on-chain`)
            /* The keystore may have dropped it — refresh the ACTIVE column. */
            try {
                const { loaded: l } = await listSessionKeys(sdkNetwork, user.identityId)
                setLoaded(l)
            } catch { /* non-fatal */ }
        } catch (e: any) {
            showErrorToast(e?.message || String(e))
        } finally {
            setBusyMessage(null)
        }
    }

    /* ---------------- The session ACTIVATE / DEACTIVATE ---------------- */
    const handleActivate = async (keyId: number) => {
        if (!user?.identityId || !activateWif.trim()) return
        try {
            await addSessionKey(sdkNetwork, user.identityId, activateWif.trim())
            toast.success(`Key #${keyId} is now ACTIVE in this browser`)
            setActivateKey(null)
            setActivateWif('')
            await refresh()
        } catch (e: any) {
            showErrorToast(e?.message || String(e))
        }
    }

    const handleDeactivate = async (keyId: number) => {
        if (!user?.identityId) return
        try {
            await removeSessionKey(sdkNetwork, user.identityId, keyId)
            toast.success(`Key #${keyId} removed from this browser (still registered on-chain)`)
            await refresh()
        } catch (e: any) {
            showErrorToast(e?.message || String(e))
        }
    }

    const copyText = async (text: string, label: string) => {
        try {
            await navigator.clipboard.writeText(text)
            toast.success(`${label} copied`)
        } catch {
            showErrorToast('Could not copy — select the text manually.')
        }
    }

    return (
        <div className="min-h-screen flex bg-gray-50 dark:bg-gray-950">
            <Sidebar />
            {/* h-screen overflow-y-scroll is REQUIRED here: the root layout's
             * <body> is h-screen overflow-y-hidden (each page supplies its own
             * scroll container — the profile/notifications/explore pattern). */}
            <div className="flex-1 min-w-0 py-20 px-4 md:px-8 h-screen overflow-y-scroll">
                <main className="max-w-[600px] mx-auto space-y-6">
                    {/* Header */}
                    <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                            <h1 className="text-xl font-bold flex items-center gap-2">
                                <KeyIcon className="h-6 w-6 text-sky-500" />
                                Identity &amp; Keys
                            </h1>
                            {user?.dpnsUsername && (
                                <p className="text-sm text-gray-500 mt-0.5">@{user.dpnsUsername.replace(/\.dash$/, '')}</p>
                            )}
                            <p className="text-xs text-gray-400 mt-1 font-mono break-all">{user?.identityId}</p>
                        </div>
                        <Button variant="ghost" size="sm" onClick={() => void refresh()} disabled={isLoading}>
                            <ArrowPathIcon className={`h-4 w-4 ${isLoading ? 'animate-spin' : ''}`} />
                        </Button>
                    </div>

                    {/* The F57b unlock/reconnect banner (the /wallet pattern) —
                     * explains WHY keys are NOT-ACTIVE after a reload. */}
                    <SessionLockBanner />

                    {/* F68g: the compact phrase-restore section (the banner's
                     * slim line lands here). A session that already has the
                     * phrase never sees it. */}
                    {needsSeed && (
                        <div className="rounded-2xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 p-4">
                            <p className="text-sm font-medium text-amber-900 dark:text-amber-200">
                                Add your recovery phrase
                            </p>
                            <p className="text-xs text-amber-800 dark:text-amber-300 mt-0.5">
                                The Transparent/Shielded addresses and the shielded balance derive from the phrase —
                                a private-key session cannot compute them. Validated against this identity; never
                                leaves this device.
                            </p>
                            <div className="mt-3 space-y-2">
                                <textarea
                                    value={phraseInput}
                                    onChange={(e) => setPhraseInput(e.target.value)}
                                    rows={2}
                                    placeholder="your 12 or 24 recovery words"
                                    autoComplete="off"
                                    spellCheck={false}
                                    className="w-full px-3 py-2 bg-white dark:bg-gray-950 border border-amber-300 dark:border-amber-800 rounded-lg text-sm"
                                />
                                <button
                                    onClick={handleAddPhrase}
                                    disabled={phraseBusy || !phraseInput.trim()}
                                    className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 disabled:opacity-60 text-white text-sm font-semibold shadow-sm"
                                >
                                    {phraseBusy ? 'Verifying…' : 'Add recovery phrase'}
                                </button>
                            </div>
                        </div>
                    )}

                    {loaded.size === 0 && (
                        <p className="text-xs text-gray-500">
                            No keys are ACTIVE in this browser yet. Key material lives in this tab&apos;s memory only and is
                            wiped on every reload (by design) — unlock above, reconnect, or use Activate… on a key to load
                            its private key (WIF) here.
                        </p>
                    )}

                    {/* The key table */}
                    <div className="rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-5">
                        <div className="flex items-center justify-between mb-4">
                            <h2 className="font-semibold">Registered keys</h2>
                            <span className="text-xs text-gray-400">
                                {details ? `${details.length} on-chain` : '…'}
                            </span>
                        </div>

                        {isLoading && !details && <p className="text-sm text-gray-500">Reading your identity from the chain…</p>}
                        {loadError && (
                            <p className="text-sm text-red-600 dark:text-red-400">
                                Could not read your keys: {loadError}
                            </p>
                        )}

                        <div className="space-y-3">
                            {(details ?? []).map((k) => {
                                const entry = loaded.get(k.keyId)
                                const isActive = Boolean(entry)
                                const isDisabled = k.disabledAt !== undefined
                                const disableVerdict = canDisableKey(k)
                                return (
                                    <div
                                        key={k.keyId}
                                        className={`rounded-xl p-4 border ${
                                            isDisabled
                                                ? 'bg-gray-50 dark:bg-gray-950 border-gray-200 dark:border-gray-800 opacity-75'
                                                : isActive
                                                    ? 'bg-green-50 dark:bg-green-950/30 border-green-200 dark:border-green-900'
                                                    : 'bg-gray-50 dark:bg-gray-950 border-gray-200 dark:border-gray-800'
                                        }`}
                                    >
                                        <div className="flex items-start justify-between gap-3">
                                            <div className="min-w-0">
                                                <div className="flex items-center gap-2 flex-wrap">
                                                    <span className="font-medium text-sm">Key #{k.keyId}</span>
                                                    <span className={`text-xs px-2 py-0.5 rounded-full ${PURPOSE_STYLE[k.purposeName] ?? 'bg-gray-100 text-gray-600'}`}>
                                                        {k.purposeName}
                                                    </span>
                                                    <span className={`text-xs px-2 py-0.5 rounded-full ${SECURITY_STYLE[k.securityName] ?? 'bg-gray-100 text-gray-600'}`}>
                                                        {k.securityName}
                                                    </span>
                                                    <span className="text-xs px-2 py-0.5 rounded-full bg-gray-100 dark:bg-gray-900 text-gray-500">
                                                        {k.keyTypeName}
                                                    </span>
                                                    {isDisabled ? (
                                                        <span className="text-xs px-2 py-0.5 rounded-full bg-red-100 dark:bg-red-950 text-red-700 dark:text-red-300 font-medium flex items-center gap-1">
                                                            <LockClosedIcon className="h-3 w-3" />
                                                            DISABLED
                                                        </span>
                                                    ) : isActive ? (
                                                        <span className="text-xs px-2 py-0.5 rounded-full bg-green-100 dark:bg-green-950 text-green-700 dark:text-green-300 font-medium flex items-center gap-1">
                                                            <ShieldCheckIcon className="h-3 w-3" />
                                                            ACTIVE
                                                        </span>
                                                    ) : (
                                                        <span className="text-xs px-2 py-0.5 rounded-full bg-gray-200 dark:bg-gray-800 text-gray-600 dark:text-gray-400 font-medium flex items-center gap-1">
                                                            <ShieldExclamationIcon className="h-3 w-3" />
                                                            NOT-ACTIVE
                                                        </span>
                                                    )}
                                                    {k.isMaster && (
                                                        <span className="text-xs px-2 py-0.5 rounded-full bg-gray-800 dark:bg-gray-200 text-white dark:text-gray-900 font-medium">
                                                            SIGN-IN
                                                        </span>
                                                    )}
                                                </div>
                                                <p className="text-xs text-gray-400 mt-1.5 font-mono break-all">
                                                    {k.dataHex ? `${k.dataHex.slice(0, 8)}…${k.dataHex.slice(-6)}` : '—'}
                                                </p>
                                                {(k.totalBudget !== undefined || k.expiresAt !== undefined) && (
                                                    <p className="text-xs text-gray-500 mt-1">
                                                        {k.totalBudget !== undefined && <>budget: {k.totalBudget.toLocaleString()} credits</>}
                                                        {k.totalBudget !== undefined && k.expiresAt !== undefined && <> · </>}
                                                        {k.expiresAt !== undefined && <>expires: {fmtDate(k.expiresAt)}</>}
                                                    </p>
                                                )}
                                            </div>

                                            <div className="flex flex-col gap-2 shrink-0">
                                                {!isDisabled && isActive && (
                                                    <Button variant="outline" size="sm" onClick={() => void handleDeactivate(k.keyId)}>
                                                        Deactivate
                                                    </Button>
                                                )}
                                                {!isDisabled && !isActive && activateKey !== k.keyId && (
                                                    <Button variant="outline" size="sm" onClick={() => setActivateKey(k.keyId)}>
                                                        Activate…
                                                    </Button>
                                                )}
                                                {/* F68d FIX: the condition was INVERTED — the button rendered
                                                    only for keys that CAN'T be disabled (canDisableKey ok:false)
                                                    and never for disableable ones (the owner's lost ENCRYPTION
                                                    key row showed no button at all). */}
                                                {!isDisabled && disableVerdict.ok && (
                                                    <Button
                                                        variant="outline"
                                                        size="sm"
                                                        className="text-red-600 dark:text-red-400 border-red-200 dark:border-red-900 hover:bg-red-50 dark:hover:bg-red-950"
                                                        onClick={() => void handleDisableKey(k.keyId)}
                                                        disabled={busyMessage !== null}
                                                    >
                                                        <TrashIcon className="h-4 w-4" />
                                                        Disable
                                                    </Button>
                                                )}
                                                {!isDisabled && !disableVerdict.ok && (
                                                    <span className="text-[10px] leading-tight text-gray-400 max-w-[110px] text-right" title={disableVerdict.reason}>
                                                        {disableVerdict.reason}
                                                    </span>
                                                )}
                                            </div>
                                        </div>

                                        {/* The inline WIF import for ACTIVATE */}
                                        {activateKey === k.keyId && (
                                            <div className="mt-3 flex gap-2">
                                                <input
                                                    type="password"
                                                    value={activateWif}
                                                    onChange={(e) => setActivateWif(e.target.value)}
                                                    placeholder={`Paste key #${k.keyId}'s private key (WIF)`}
                                                    autoComplete="off"
                                                    className="flex-1 px-3 py-2 bg-white dark:bg-gray-950 border border-gray-200 dark:border-gray-800 rounded-lg text-sm font-mono"
                                                />
                                                <Button size="sm" onClick={() => void handleActivate(k.keyId)} disabled={!activateWif.trim()}>
                                                    Activate
                                                </Button>
                                                <Button variant="ghost" size="sm" onClick={() => { setActivateKey(null); setActivateWif('') }}>
                                                    Cancel
                                                </Button>
                                            </div>
                                        )}
                                    </div>
                                )
                            })}
                        </div>
                    </div>

                    {/* The three-concepts explainer */}
                    <div className="rounded-2xl bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-900 p-4 text-xs text-sky-900 dark:text-sky-200 space-y-1">
                        <p><strong>REGISTERED</strong> — the key exists on-chain on your identity (Platform).</p>
                        <p><strong>ACTIVE</strong> — <em>this browser</em> holds the key&apos;s private key, so it can sign here. Key material lives in this tab&apos;s memory + your encrypted vault only — never plaintext storage.</p>
                        <p><strong>DISABLED</strong> — disabled on-chain; it can never sign again anywhere.</p>
                        <p className="pt-1 text-sky-700 dark:text-sky-300">
                            On-chain changes (add / disable) are signed by your <strong>MASTER</strong> key — the recovery-phrase session carries it.
                        </p>
                    </div>

                    {/* The add-key card */}
                    <div className="rounded-2xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-5">
                        <h2 className="font-semibold flex items-center gap-2">
                            <PlusIcon className="h-5 w-5 text-sky-500" />
                            Register a new key on-chain
                        </h2>
                        <p className="text-xs text-gray-500 mt-1">
                            The new key is derived from your recovery phrase at a fresh index — the phrase is its backup.
                            Your identity&apos;s balance pays the update fee.
                        </p>
                        <div className="mt-4 flex flex-wrap items-end gap-3">
                            <label className="flex flex-col gap-1">
                                <span className="text-xs font-medium text-gray-600 dark:text-gray-400">Purpose</span>
                                <select
                                    value={addPurpose}
                                    onChange={(e) => handlePurposeChange(e.target.value as NewKeyPurpose)}
                                    className="px-3 py-2 bg-gray-50 dark:bg-gray-950 border border-gray-200 dark:border-gray-800 rounded-lg text-sm"
                                >
                                    <option value="TRANSFER">TRANSFER — signs credit/token sends &amp; withdrawals</option>
                                    <option value="AUTHENTICATION">AUTHENTICATION — signs documents (profile, posts, usernames)</option>
                                    <option value="ENCRYPTION">ENCRYPTION</option>
                                </select>
                            </label>
                            <label className="flex flex-col gap-1">
                                <span className="text-xs font-medium text-gray-600 dark:text-gray-400">Security</span>
                                <select
                                    value={effectiveSecurity}
                                    onChange={(e) => setAddSecurity(e.target.value as NewKeySecurity)}
                                    className="px-3 py-2 bg-gray-50 dark:bg-gray-950 border border-gray-200 dark:border-gray-800 rounded-lg text-sm"
                                >
                                    {legalSecurities.map((s) => (
                                        <option key={s} value={s}>{s}</option>
                                    ))}
                                </select>
                            </label>
                            <Button onClick={() => void handleAddKey()} disabled={busyMessage !== null || isLoading}>
                                Add key
                            </Button>
                        </div>
                        {!hasMnemonic() && (masterKeyId !== undefined && loaded.has(masterKeyId) ? (
                            <p className="mt-3 text-xs text-amber-600 dark:text-amber-400">
                                No recovery phrase in this session — the new key will be generated fresh and shown ONCE.
                                Your phrase does NOT back it up: copy the WIF and store it safely.
                            </p>
                        ) : (
                            <p className="mt-3 text-xs text-amber-600 dark:text-amber-400">
                                On-chain key changes are signed by your MASTER key. <Link href="/connect" className="underline">Reconnect</Link> with
                                the recovery phrase (or load the MASTER key&apos;s WIF under Settings → Keys) to add keys.
                            </p>
                        ))}
                        {busyMessage && (
                            <p className="mt-3 text-sm text-sky-600 dark:text-sky-400 flex items-center gap-2">
                                <ArrowPathIcon className="h-4 w-4 animate-spin" />
                                {busyMessage}
                            </p>
                        )}
                    </div>

                    {/* The just-added WIFs (shown once; the phrase is the backup) */}
                    {justAdded && justAdded.length > 0 && (
                        <div className="rounded-2xl bg-green-50 dark:bg-green-950/40 border border-green-200 dark:border-green-900 p-5 space-y-3">
                            <h3 className="font-semibold text-green-900 dark:text-green-200">
                                New key{justAdded.length > 1 ? 's' : ''} registered on-chain
                            </h3>
                            {justAdded.some((a) => !a.fromSeed) ? (
                                <p className="text-xs font-medium text-red-700 dark:text-red-300">
                                    ⚠ These keys were generated FRESH in this browser — your recovery phrase does NOT back them up.
                                    Copy each WIF below and store it safely NOW. If you lose a WIF, that key is unusable forever
                                    (it stays on-chain but can never sign again). It is also saved in this browser&apos;s key vault.
                                </p>
                            ) : (
                                <p className="text-xs text-green-800 dark:text-green-300">
                                    Your recovery phrase already backs these keys (they were derived from it). The WIF below lets you
                                    activate the key in another browser without the phrase.
                                </p>
                            )}
                            {justAdded.map((a) => (
                                <div key={a.keyId} className="rounded-lg bg-white dark:bg-gray-900 border border-green-200 dark:border-green-900 p-3">
                                    <div className="flex items-center justify-between gap-2">
                                        <p className="text-sm font-medium">
                                            Key #{a.keyId} · {a.purpose}/{a.securityLevel}
                                            {a.activated && <span className="ml-2 text-xs text-green-600 dark:text-green-400">(ACTIVE in this browser)</span>}
                                        </p>
                                        <Button variant="ghost" size="sm" onClick={() => void copyText(a.wif, 'WIF')}>
                                            <DocumentDuplicateIcon className="h-4 w-4" />
                                        </Button>
                                    </div>
                                    <p className="mt-1 font-mono text-xs break-all text-gray-600 dark:text-gray-400">{a.wif}</p>
                                </div>
                            ))}
                        </div>
                    )}

                    <p className="text-xs text-gray-400">
                        Session keys are managed per browser (Settings → Keys). On-chain changes are protocol-level and permanent —
                        they are visible on <a
                            className="underline"
                            href={`https://${sdkNetwork === 'mainnet' ? 'www' : 'testnet'}.platform-explorer.com/identity/${user?.identityId ?? ''}`}
                            target="_blank"
                            rel="noopener noreferrer"
                        >the explorer</a>.
                    </p>
                </main>
            </div>
            <RightSidebar />
        </div>
    )
}

export default withAuth(IdentityKeysPage)
