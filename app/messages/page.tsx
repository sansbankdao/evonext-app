// app/messages/page.tsx
//
// THE DM v5 HOME — 1:1 + group direct messages on the Yappr DM contract
// (testnet B99itHbjKjqms59TDU7AV5wJ7vBqLL3vup4n5XyrajEd), the same
// on-chain engine the MOBILE app ships (docs/HANDOFF-dms-web.md).
//
// The stack: lib/dm/v5.ts (the byte-faithful crypto port) + lib/dm/
// dm-service.ts (the engine service: self-state, invite scan, stream
// poll, groups) + lib/dm/v15-sdk.ts (the 5.1.1 WRITE path — the testnet
// drive moved to protocol v15 and rc.8-era document writes are refused).
//
// UX directives (the mobile handoff §2, owner-approved):
//   - A missing ENCRYPTION key on a DM action = a DIALOG, never a toast,
//     EXPLICIT about whose key is missing:
//       OURS   → "Your identity needs an encryption key" + Add Encryption
//                Key → /identity (the F64 manager, live-proven).
//       THEIRS → "You CANNOT communicate with this identity until an
//                ENCRYPTION key is added to it — only that identity's
//                owner can." + View Identity (read-only) + Close.
//   - The session requirements are surfaced in the empty state: a
//     recovery-phrase session derives BOTH keys automatically; a WIF-only
//     session needs the ENCRYPTION + AUTH WIFs loaded (Settings → Keys /
//     the unlock banner).
//   - The message history cache is PLAINTEXT in this browser (the
//     mobile's deliberate v1 parity) — surfaced honestly in the UI.

'use client'

import { useState, useEffect, useCallback } from 'react'
import { useRouter } from 'next/navigation'
import {
    ChatBubbleLeftRightIcon,
    PlusIcon,
    PaperAirplaneIcon,
    ArrowPathIcon,
    UserGroupIcon,
    ShieldExclamationIcon,
    XMarkIcon,
    ArrowLeftIcon,
    KeyIcon,
} from '@heroicons/react/24/outline'
import { Sidebar } from '@/components/layout/sidebar'
import { RightSidebar } from '@/components/layout/right-sidebar'
import { SessionLockBanner } from '@/components/wallet/session-lock-banner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { withAuth, useAuth } from '@/contexts/auth-context'
import { useNetwork } from '@/contexts/network-context'
import { showErrorToast } from '@/lib/toast-error'
import toast from 'react-hot-toast'
import { formatDistanceToNow } from 'date-fns'
import bs58 from 'bs58'
import {
    dmService,
    resolveDmContext,
    DmConversation,
    DmMessage,
} from '@/lib/dm/dm-service'
import { DM_CONTRACT_ID_TESTNET } from '@/lib/constants'

/* The peer-username cache (page-lifetime; DPNS reverse lookups). */
const usernameCache = new Map<string, string | null>()

async function resolvePeerUsername(identityId: string): Promise<string | null> {
    if (usernameCache.has(identityId)) return usernameCache.get(identityId) ?? null
    try {
        const { dpnsService } = await import('@/lib/services/dpns-service')
        const name = await dpnsService.resolveUsername(identityId).catch(() => null)
        usernameCache.set(identityId, name)
        return name
    } catch {
        usernameCache.set(identityId, null)
        return null
    }
}

const isBase58IdentityId = (value: string): boolean => {
    try {
        return bs58.decode(value.trim()).length === 32
    } catch {
        return false
    }
}

/* Resolve a New-Chat input (identity id or DPNS username) to an identity
 * id — the F57g ladder: dpnsService.resolveIdentity first, then the
 * wasm-independent DPNS domain-document query through the dapi proxy
 * (the homoglyph-normalized label + parent-first clause order). */
async function resolveRecipientInput(raw: string): Promise<string | null> {
    const input = raw.trim()
    if (!input) return null
    if (isBase58IdentityId(input)) return input
    const { dpnsService } = await import('@/lib/services/dpns-service')
    const direct = await dpnsService.resolveIdentity(input).catch(() => null)
    if (direct) return direct
    try {
        const label = input.toLowerCase().replace(/\.dash$/, '')
        const { fetchDocumentsProxyFirst } = await import('@/lib/dapi-proxy')
        const { DPNS_CONTRACT_ID, DPNS_DOCUMENT_TYPE } = await import('@/lib/constants')
        const { dpnsNormalizeLabel } = await import('@/lib/services/dpns-service')
        const docs = await fetchDocumentsProxyFirst('testnet', {
            contractId: DPNS_CONTRACT_ID,
            type: DPNS_DOCUMENT_TYPE,
            where: [
                ['normalizedParentDomainName', '==', 'dash'],
                ['normalizedLabel', '==', dpnsNormalizeLabel(label)],
            ],
            limit: 1,
        }, async () => [])
        const doc: any = Array.isArray(docs) ? docs[0] : null
        const fromRecords = doc?.records?.identity ?? doc?.data?.records?.identity
        if (typeof fromRecords === 'string' && fromRecords.length > 0) return fromRecords
        if (Array.isArray(fromRecords) && typeof fromRecords[0] === 'string') return fromRecords[0]
    } catch { /* fall through */ }
    return null
}

function MessagesPage() {
    const { user } = useAuth()
    const router = useRouter()
    const { network: rawNetwork } = useNetwork()
    const network = rawNetwork === 'mainnet' ? 'mainnet' : 'testnet' as const

    /* ---------------- the DM context state machine ---------------- */
    const [dmStatus, setDmStatus] = useState<'resolving' | 'ready' | 'no-identity' | 'no-registered-encryption-key' | 'no-session-encryption-key' | 'material-mismatch' | 'network-blocked'>('resolving')
    /* F68e §2.2-5: the honest missing-key signals — history sealed under an
     * unheld key / invites addressed to an unheld key (the rotation cases). */
    const [diag, setDiag] = useState<{ lockedStateDocCount: number; unmatchedInvitePeers: string[] }>({ lockedStateDocCount: 0, unmatchedInvitePeers: [] })
    const [conversations, setConversations] = useState<DmConversation[]>([])
    const [activeId, setActiveId] = useState<string | null>(null)
    const [thread, setThread] = useState<DmMessage[]>([])
    const [polling, setPolling] = useState(false)
    const [sending, setSending] = useState(false)
    const [draft, setDraft] = useState('')
    /* The THEIRS dialog: the peer identity that cannot receive DMs. */
    const [peerWithoutKey, setPeerWithoutKey] = useState<string | null>(null)
    /* The send hit a session with no document-signing key (WIF-only
     * sessions that hold the ENCRYPTION but not the AUTH key). */
    const [missingSigningKey, setMissingSigningKey] = useState(false)
    /* The New Chat / New Group dialogs. */
    const [newChatOpen, setNewChatOpen] = useState(false)
    const [newGroupOpen, setNewGroupOpen] = useState(false)
    const [newChatInput, setNewChatInput] = useState('')
    const [resolvingRecipient, setResolvingRecipient] = useState(false)
    const [groupName, setGroupName] = useState('')
    const [groupMembers, setGroupMembers] = useState('')
    /* F57k — re-derive when the session material returns. */
    const [unlockedTick, setUnlockedTick] = useState(0)
    /* Peer display names: DPNS username when known, else the id prefix. */
    const [peerNames, setPeerNames] = useState<Record<string, string>>({})

    const activeConversation = conversations.find((c) => c.id === activeId) ?? null

    /* §4 (the owner's directive): the PERMANENT disabled-key banner — a
     * slim amber strip on conversations where EITHER party's key is
     * disabled, always rendered, never dismissible, never blocks. */
    const [keyBanner, setKeyBanner] = useState<string | null>(null)

    /* ---------------- the engine setup + poll ---------------- */
    useEffect(() => {
        if (!user?.identityId) return
        let cancelled = false
        setDmStatus('resolving')
        setConversations([])
        setActiveId(null)
        void (async () => {
            if (network === 'mainnet' || !DM_CONTRACT_ID_TESTNET) {
                if (!cancelled) setDmStatus('network-blocked')
                return
            }
            try {
                const resolution = await resolveDmContext(network, user.identityId)
                if (cancelled) return
                if (!resolution.ok) {
                    setDmStatus(resolution.reason)
                    return
                }
                dmService.setNetwork(network)
                dmService.setMyContext(resolution.context)
                setDmStatus('ready')
                await dmService.poll()
                if (cancelled) return
                const convs = await dmService.getConversations()
                if (!cancelled) setConversations(convs)
            } catch (e: any) {
                if (!cancelled) showErrorToast(`Messages engine failed: ${e?.message || e}`)
            }
        })()
        return () => { cancelled = true }
    }, [user?.identityId, network, unlockedTick])

    /* The poll interval — the inbox mount + every 15s + after sends. */
    const runPoll = useCallback(async () => {
        if (dmStatus !== 'ready') return
        setPolling(true)
        try {
            await dmService.poll()
            const d = dmService.diagnostics
            setDiag((prev) => (prev.lockedStateDocCount === d.lockedStateDocCount && prev.unmatchedInvitePeers.length === d.unmatchedInvitePeers.length ? prev : d))
            const convs = await dmService.getConversations()
            setConversations(convs)
            if (activeId) {
                const t = await dmService.getMessages(activeId)
                setThread(t)
            }
        } catch { /* the poll logs internally */ } finally {
            setPolling(false)
        }
    }, [dmStatus, activeId])

    useEffect(() => {
        if (dmStatus !== 'ready') return
        const timer = setInterval(() => { void runPoll() }, 15_000)
        return () => clearInterval(timer)
    }, [dmStatus, runPoll])

    /* The banner text follows the active thread (its pair may differ from
     * the peer's other thread post-supersede). */
    useEffect(() => {
        if (!activeConversation || activeConversation.isGroup || dmStatus !== 'ready') {
            setKeyBanner(null)
            return
        }
        let cancelled = false
        void (async () => {
            const st = await dmService.threadKeyStatus(activeConversation.participantId, activeConversation.id)
            if (cancelled) return
            if (!st || (!st.myDisabled && !st.peerDisabled)) {
                setKeyBanner(null)
                return
            }
            const name = peerNames[activeConversation.participantId]
            const label = name ? `@${name}` : `Identity ${activeConversation.participantId.slice(0, 14)}…`
            setKeyBanner(
                st.myDisabled && st.peerDisabled ? 'Disabled keys — both'
                    : st.peerDisabled ? `${label} has a DISABLED Key`
                        : 'Disabled key — yours')
        })()
        return () => { cancelled = true }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeId, dmStatus, conversations, peerNames])

    /* Mark read when a conversation is open. */
    useEffect(() => {
        if (!activeId || dmStatus !== 'ready') return
        void dmService.markAsRead(activeId).then(() => { void runPoll() })
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeId, dmStatus])

    /* Resolve display names for the conversation list (best-effort). */
    useEffect(() => {
        let cancelled = false
        void (async () => {
            for (const c of conversations) {
                const peer = c.isGroup ? c.groupOwner ?? '' : c.participantId
                if (!peer || usernameCache.has(peer)) continue
                await resolvePeerUsername(peer)
            }
            if (cancelled) return
            const names: Record<string, string> = {}
            for (const c of conversations) {
                const peer = c.isGroup ? c.groupOwner ?? '' : c.participantId
                const name = usernameCache.get(peer)
                if (name) names[peer] = name.replace(/\.dash$/, '')
            }
            setPeerNames(names)
        })()
        return () => { cancelled = true }
    }, [conversations])

    /* F57k/F61 — the session events re-derive the balances/keys. */
    useEffect(() => {
        const bump = () => setUnlockedTick((t) => t + 1)
        window.addEventListener('evonext:session-unlocked', bump)
        window.addEventListener('evonext:session-locked', bump)
        return () => {
            window.removeEventListener('evonext:session-unlocked', bump)
            window.removeEventListener('evonext:session-locked', bump)
        }
    }, [])

    /* ---------------- actions ---------------- */
    const openConversation = (id: string) => {
        setActiveId(id)
        void (async () => {
            const t = await dmService.getMessages(id)
            setThread(t)
        })()
    }

    const handleSend = async () => {
        if (!activeConversation || !draft.trim() || !user?.identityId) return
        const content = draft.trim()
        setDraft('')
        setSending(true)
        try {
            if (activeConversation.isGroup) {
                await dmService.sendGroupMessage(activeConversation.id, content)
            } else {
                /* §5.3: the ACTIVE-THREAD send rides the thread's OWN pair —
                 * a reply in a superseded (banner-marked) thread stays on the
                 * old pair; the new-chat path (handleStartChat → sendMessage)
                 * is the supersede-aware one. */
                await dmService.sendMessageInConversation(activeConversation.id, content)
            }
            await runPoll()
        } catch (e: any) {
            const message = e?.message || String(e)
            /* The peer's key went missing (disabled/re-registered mid-flight). */
            if (/no ENCRYPTION key/i.test(message)) {
                setPeerWithoutKey(activeConversation.participantId)
            } else if (/No SIGNING key/i.test(message)) {
                /* This session holds the ENCRYPTION key (the thread reads) but
                 * not the AUTH CRITICAL/HIGH signing key — the reply write
                 * can never succeed until that WIF is added. A persistent
                 * dialog with the exact recovery (never a bare toast). */
                setMissingSigningKey(true)
            } else {
                showErrorToast(message)
            }
        } finally {
            setSending(false)
        }
    }

    const handleStartChat = async () => {
        if (!newChatInput.trim() || !user?.identityId) return
        setResolvingRecipient(true)
        try {
            const identityId = await resolveRecipientInput(newChatInput)
            if (!identityId) {
                showErrorToast('No identity found for this username or ID')
                return
            }
            if (identityId === user.identityId) {
                showErrorToast('You cannot message yourself — pick another identity')
                return
            }
            const peerKey = await dmService.peerEncryptionKey(identityId)
            if (!peerKey) {
                setNewChatOpen(false)
                setPeerWithoutKey(identityId)
                return
            }
            const { conversationId } = await dmService.getOrCreateConversation(identityId)
            setNewChatOpen(false)
            setNewChatInput('')
            await runPoll()
            openConversation(conversationId)
        } catch (e: any) {
            const message = e?.message || String(e)
            if (/no ENCRYPTION key/i.test(message)) {
                setNewChatOpen(false)
                setPeerWithoutKey(newChatInput.trim())
            } else if (/No SIGNING key/i.test(message)) {
                setNewChatOpen(false)
                setMissingSigningKey(true)
            } else {
                showErrorToast(message)
            }
        } finally {
            setResolvingRecipient(false)
        }
    }

    const handleCreateGroup = async () => {
        if (!groupName.trim() || !user?.identityId) return
        const memberInputs = groupMembers.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)
        if (memberInputs.length === 0) {
            showErrorToast('Add at least one member (identity ID or username)')
            return
        }
        setResolvingRecipient(true)
        try {
            const memberIds: string[] = []
            for (const input of memberInputs) {
                const id = await resolveRecipientInput(input)
                if (!id) throw new Error(`No identity found for "${input}"`)
                if (id === user.identityId) continue // the owner is a member by construction
                if (!memberIds.includes(id)) memberIds.push(id)
            }
            if (memberIds.length === 0) throw new Error('Add at least one OTHER member')
            for (const id of memberIds) {
                if (!(await dmService.peerEncryptionKey(id))) {
                    setNewGroupOpen(false)
                    setPeerWithoutKey(id)
                    return
                }
            }
            const gid = await dmService.createGroup(groupName.trim(), memberIds)
            setNewGroupOpen(false)
            setGroupName('')
            setGroupMembers('')
            toast.success('Group created — grants are on their way to the members')
            await runPoll()
            openConversation(gid)
        } catch (e: any) {
            const message = e?.message || String(e)
            if (/no ENCRYPTION key/i.test(message)) {
                setNewGroupOpen(false)
                setPeerWithoutKey(groupMembers.trim())
            } else {
                showErrorToast(message)
            }
        } finally {
            setResolvingRecipient(false)
        }
    }

    /* ---------------- the render ---------------- */
    const explorerBase = network === 'mainnet'
        ? 'https://www.platform-explorer.com'
        : 'https://testnet.platform-explorer.com'

    return (
        <div className="min-h-screen flex bg-gray-50 dark:bg-gray-950">
            <Sidebar />
            {/* h-screen overflow-y-scroll is REQUIRED: the root layout's
             * <body> is h-screen overflow-y-hidden (the F64 scroll rule). */}
            <div className="flex-1 min-w-0 py-20 px-4 md:px-8 h-screen overflow-y-scroll">
                <main className="max-w-5xl mx-auto space-y-4">
                    {/* Header */}
                    <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                            <h1 className="text-xl font-bold flex items-center gap-2">
                                <ChatBubbleLeftRightIcon className="h-6 w-6 text-sky-500" />
                                Messages
                            </h1>
                            <p className="text-xs text-gray-400 mt-1">
                                End-to-end encrypted · on-chain · history is stored in this browser
                            </p>
                        </div>
                        <div className="flex gap-2">
                            <Button variant="ghost" size="sm" onClick={() => void runPoll()} disabled={polling || dmStatus !== 'ready'}>
                                <ArrowPathIcon className={`h-4 w-4 ${polling ? 'animate-spin' : ''}`} />
                            </Button>
                            <Button size="sm" onClick={() => setNewChatOpen(true)} disabled={dmStatus !== 'ready'}>
                                <PlusIcon className="h-4 w-4 mr-1" /> Chat
                            </Button>
                            <Button size="sm" variant="outline" onClick={() => setNewGroupOpen(true)} disabled={dmStatus !== 'ready'}>
                                <UserGroupIcon className="h-4 w-4 mr-1" /> Group
                            </Button>
                        </div>
                    </div>

                    <SessionLockBanner />

                    {/* The status states */}
                    {dmStatus === 'resolving' && (
                        <div className="rounded-2xl border bg-white dark:bg-gray-900 p-6 text-center text-sm text-gray-500">
                            Loading the DM engine…
                        </div>
                    )}

                    {dmStatus === 'network-blocked' && (
                        <div className="rounded-2xl border bg-white dark:bg-gray-900 p-6 text-center text-sm text-gray-500">
                            Direct messages are not deployed on mainnet yet — switch to testnet.
                        </div>
                    )}

                    {dmStatus !== 'resolving' && dmStatus !== 'ready' && dmStatus !== 'network-blocked' && (
                        /* OURS — the identity lacks a usable ENCRYPTION key in THIS session.
                         * A DIALOG, never a toast (the owner directive). */
                        <div className="rounded-2xl border border-amber-200 bg-amber-50 dark:bg-amber-950/40 p-6 space-y-3">
                            <div className="flex items-center gap-2 text-amber-700 dark:text-amber-300 font-semibold">
                                <ShieldExclamationIcon className="h-5 w-5" />
                                Your identity needs an encryption key
                            </div>
                            <p className="text-sm text-amber-800/80 dark:text-amber-200/80">
                                {dmStatus === 'no-registered-encryption-key' && (
                                    <>This identity has no ENCRYPTION key registered on-chain. Direct messages are encrypted end-to-end with it — only you can add it. A private-key session can generate a fresh one (its WIF is shown once for backup); a recovery-phrase session derives it automatically.</>
                                )}
                                {dmStatus === 'no-session-encryption-key' && (
                                    <>Your identity HAS an ENCRYPTION key registered — this session just doesn&rsquo;t hold its private key yet. Activate it: copy the ENCRYPTION key&rsquo;s WIF and add it under Settings → Keys. (A recovery-phrase session derives it automatically; a private-key session activates each key individually.)</>
                                )}
                                {dmStatus === 'material-mismatch' && (
                                    <>The ENCRYPTION key loaded in this session does not match the one registered on this identity. Load the correct WIF under Settings → Keys — or reconnect with the key that created this identity.</>
                                )}
                                {dmStatus === 'no-identity' && (
                                    <>Your identity could not be read from the network right now — try again in a moment.</>
                                )}
                            </p>
                            <Button size="sm" onClick={() => router.push(dmStatus === 'no-registered-encryption-key' ? '/identity' : '/settings?section=keys')}>
                                {dmStatus === 'no-registered-encryption-key' ? 'Add Encryption Key' : 'Activate Encryption Key'}
                            </Button>
                        </div>
                    )}

                    {dmStatus === 'ready' && diag.lockedStateDocCount > 0 && (
                        <div className="rounded-2xl border border-amber-300 bg-amber-50 dark:bg-amber-950/40 p-4 mb-4 flex flex-col gap-3">
                            <div className="flex items-center gap-2 font-semibold text-amber-900 dark:text-amber-100">
                                <KeyIcon className="w-4 h-4" /> Some of your message history is sealed under an ENCRYPTION key this session doesn&rsquo;t hold
                            </div>
                            <p className="text-sm text-amber-800/80 dark:text-amber-200/80">
                                {diag.lockedStateDocCount === 1 ? 'A conversation registry on-chain' : `${diag.lockedStateDocCount} conversation registries on-chain`} {' '}
                                {diag.lockedStateDocCount === 1 ? 'is' : 'are'} encrypted to an ENCRYPTION key you haven&rsquo;t activated here — typically the key you disabled after a rotation. Adding its WIF restores the full history (a disabled key still decrypts what it created).
                            </p>
                            <Button size="sm" variant="outline" onClick={() => router.push('/identity')}>
                                Manage keys
                            </Button>
                        </div>
                    )}
                    {dmStatus === 'ready' && diag.unmatchedInvitePeers.length > 0 && (
                        <div className="rounded-2xl border border-amber-300 bg-amber-50 dark:bg-amber-950/40 p-4 mb-4 flex flex-col gap-3">
                            <div className="flex items-center gap-2 font-semibold text-amber-900 dark:text-amber-100">
                                <ChatBubbleLeftRightIcon className="w-4 h-4" /> {diag.unmatchedInvitePeers.length === 1 ? 'A message is waiting' : `${diag.unmatchedInvitePeers.length} messages are waiting`} on a key this session doesn&rsquo;t hold
                            </div>
                            <p className="text-sm text-amber-800/80 dark:text-amber-200/80">
                                Someone started an encrypted chat addressed to your ENCRYPTION key that isn&rsquo;t activated in this session. Add that key&rsquo;s WIF under Settings → Keys to read it — every conversation stays keyed to the key that created it.
                            </p>
                            <Button size="sm" variant="outline" onClick={() => router.push('/settings?section=keys')}>
                                Add a key
                            </Button>
                        </div>
                    )}
                    {dmStatus === 'ready' && (
                        <div className="grid md:grid-cols-[minmax(280px,1fr)_2fr] gap-4">
                            {/* The conversation list */}
                            <div className={`rounded-2xl border bg-white dark:bg-gray-900 overflow-hidden ${activeId ? 'hidden md:block' : ''}`}>
                                <div className="divide-y divide-gray-100 dark:divide-gray-800 max-h-[calc(100vh-220px)] overflow-y-auto">
                                    {conversations.length === 0 && (
                                        <div className="p-6 text-center text-sm text-gray-500 space-y-2">
                                            <p>No conversations yet.</p>
                                            <p className="text-xs text-gray-400">
                                                Start one with <strong>Chat</strong> (a username or identity ID) —
                                                or create a <strong>Group</strong>. A recovery-phrase session has
                                                everything DMs need; a private-key session needs the ENCRYPTION
                                                and AUTH keys loaded (Settings → Keys).
                                            </p>
                                        </div>
                                    )}
                                    {conversations.map((c) => (
                                        <button
                                            key={c.id}
                                            onClick={() => openConversation(c.id)}
                                            className={`w-full text-left p-4 hover:bg-gray-50 dark:hover:bg-gray-800/60 transition-colors ${c.id === activeId ? 'bg-sky-50 dark:bg-sky-950/40' : ''}`}
                                        >
                                            <div className="flex items-center justify-between gap-2">
                                                <span className="font-semibold text-sm truncate">
                                                    {c.isGroup
                                                        ? `👥 ${c.groupName || 'Group'}`
                                                        : peerNames[c.participantId]
                                                            ? `@${peerNames[c.participantId]}`
                                                            : `${c.participantId.slice(0, 10)}…`}
                                                </span>
                                                {c.unreadCount > 0 && (
                                                    <span className="rounded-full bg-sky-500 text-white text-[10px] px-1.5 py-0.5 font-bold">
                                                        {c.unreadCount}
                                                    </span>
                                                )}
                                            </div>
                                            <p className="text-xs text-gray-500 truncate mt-1">
                                                {c.lastMessage ? c.lastMessage.content : 'No messages yet'}
                                            </p>
                                            {c.lastMessage && (
                                                <p className="text-[11px] text-gray-400 mt-0.5">
                                                    {formatDistanceToNow(new Date(c.lastMessage.createdAt), { addSuffix: true })}
                                                </p>
                                            )}
                                        </button>
                                    ))}
                                </div>
                            </div>

                            {/* The thread pane */}
                            <div className={`rounded-2xl border bg-white dark:bg-gray-900 flex flex-col ${activeId ? '' : 'hidden md:flex'}`} style={{ minHeight: '60vh' }}>
                                {activeConversation ? (
                                    <>
                                        <div className="p-4 border-b border-gray-100 dark:border-gray-800 flex items-center gap-3">
                                            <button className="md:hidden" onClick={() => setActiveId(null)} aria-label="Back">
                                                <ArrowLeftIcon className="h-5 w-5 text-gray-500" />
                                            </button>
                                            <div className="min-w-0">
                                                <div className="font-semibold text-sm truncate">
                                                    {activeConversation.isGroup
                                                        ? `👥 ${activeConversation.groupName || 'Group'} (${activeConversation.memberIds?.length ?? 0} members)`
                                                        : peerNames[activeConversation.participantId]
                                                            ? `@${peerNames[activeConversation.participantId]}`
                                                            : `Identity ${activeConversation.participantId.slice(0, 14)}…`}
                                                </div>
                                                {!activeConversation.isGroup && (
                                                    <div className="text-[11px] font-mono text-gray-400 break-all">
                                                        {activeConversation.participantId}
                                                    </div>
                                                )}
                                            </div>
                                        </div>
                                        {!activeConversation.isGroup && keyBanner && (
                                            <div className="flex items-center gap-2 px-4 py-1.5 bg-amber-50 dark:bg-amber-900/30 border-b border-amber-200 dark:border-amber-800 text-amber-700 dark:text-amber-300 text-xs">
                                                <KeyIcon className="h-3.5 w-3.5 shrink-0" />
                                                <span>{keyBanner}</span>
                                            </div>
                                        )}
                                        <div className="flex-1 overflow-y-auto p-4 space-y-3 max-h-[calc(100vh-360px)]">
                                            {thread.length === 0 && (
                                                <p className="text-center text-sm text-gray-400 py-8">
                                                    No messages yet — say hello. New messages arrive on-chain
                                                    within a block or two.
                                                </p>
                                            )}
                                            {thread.map((m) => {
                                                const mine = m.senderId === user?.identityId
                                                return (
                                                    <div key={m.id} className={`flex ${mine ? 'justify-end' : 'justify-start'}`}>
                                                        <div className={`max-w-[75%] rounded-2xl px-4 py-2 text-sm ${mine ? 'bg-sky-500 text-white' : 'bg-gray-100 dark:bg-gray-800'}`}>
                                                            <p className="break-words whitespace-pre-wrap">{m.content}</p>
                                                            <p className={`text-[10px] mt-1 ${mine ? 'text-sky-100' : 'text-gray-400'}`}>
                                                                {formatDistanceToNow(new Date(m.createdAt), { addSuffix: true })}
                                                            </p>
                                                        </div>
                                                    </div>
                                                )
                                            })}
                                        </div>
                                        <div className="p-3 border-t border-gray-100 dark:border-gray-800 flex gap-2">
                                            <Input
                                                value={draft}
                                                onChange={(e: any) => setDraft(e.target.value)}
                                                onKeyDown={(e: any) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void handleSend() } }}
                                                placeholder="Write a message…"
                                                disabled={sending}
                                            />
                                            <Button size="sm" onClick={() => void handleSend()} disabled={!draft.trim() || sending}>
                                                <PaperAirplaneIcon className="h-4 w-4" />
                                            </Button>
                                        </div>
                                    </>
                                ) : (
                                    <div className="flex-1 flex items-center justify-center text-sm text-gray-400 p-8 text-center">
                                        Pick a conversation — or start a new one with <strong>&nbsp;Chat&nbsp;</strong>.
                                    </div>
                                )}
                            </div>
                        </div>
                    )}

                    {/* THEIRS — the peer cannot receive DMs (no ENCRYPTION key
                     * registered). We can NEVER add a key to a foreign
                     * identity; View Identity is read-only. */}
                    {missingSigningKey && (
                        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true">
                            <div className="bg-white dark:bg-gray-900 rounded-2xl max-w-md w-full p-6 space-y-4">
                                <div className="flex items-start justify-between">
                                    <div className="flex items-center gap-2 text-amber-600 dark:text-amber-400 font-semibold">
                                        <ShieldExclamationIcon className="h-5 w-5" />
                                        This session can read but not send
                                    </div>
                                    <button onClick={() => setMissingSigningKey(false)} aria-label="Close"><XMarkIcon className="h-5 w-5 text-gray-400" /></button>
                                </div>
                                <p className="text-sm text-gray-600 dark:text-gray-300">
                                    Your message did NOT send. Replies are written on-chain and signed by your
                                    document-signing key (AUTH CRITICAL/HIGH) — this session holds your
                                    ENCRYPTION key (the thread reads fine) but not that one.
                                </p>
                                <p className="text-xs text-gray-500 dark:text-gray-400">
                                    Add the signing key’s WIF under Settings → Keys (or paste it under
                                    Identity &amp; Keys → Activate) — no reconnect needed.
                                </p>
                                <div className="flex gap-2 justify-end">
                                    <button
                                        onClick={() => { setMissingSigningKey(false); router.push('/settings#keys') }}
                                        className="text-sm text-sky-600 dark:text-sky-400 hover:underline"
                                    >
                                        Settings → Keys
                                    </button>
                                    <Button size="sm" variant="outline" onClick={() => setMissingSigningKey(false)}>Close</Button>
                                </div>
                            </div>
                        </div>
                    )}

                    {peerWithoutKey && (
                        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true">
                            <div className="bg-white dark:bg-gray-900 rounded-2xl max-w-md w-full p-6 space-y-4">
                                <div className="flex items-start justify-between">
                                    <div className="flex items-center gap-2 text-amber-600 dark:text-amber-400 font-semibold">
                                        <ShieldExclamationIcon className="h-5 w-5" />
                                        This identity cannot receive messages
                                    </div>
                                    <button onClick={() => setPeerWithoutKey(null)} aria-label="Close"><XMarkIcon className="h-5 w-5 text-gray-400" /></button>
                                </div>
                                <p className="text-sm text-gray-600 dark:text-gray-300">
                                    You CANNOT communicate with this identity until an ENCRYPTION key is
                                    added to it — only the owner of that identity can add the key.
                                </p>
                                <p className="text-xs font-mono text-gray-400 break-all">{peerWithoutKey}</p>
                                <div className="flex gap-2 justify-end">
                                    <a
                                        href={`${explorerBase}/identity/${encodeURIComponent(peerWithoutKey)}`}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="text-sm text-sky-600 dark:text-sky-400 hover:underline"
                                    >
                                        View Identity
                                    </a>
                                    <Button size="sm" variant="outline" onClick={() => setPeerWithoutKey(null)}>Close</Button>
                                </div>
                            </div>
                        </div>
                    )}

                    {/* New Chat dialog */}
                    {newChatOpen && (
                        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true">
                            <div className="bg-white dark:bg-gray-900 rounded-2xl max-w-md w-full p-6 space-y-4">
                                <div className="flex items-center justify-between">
                                    <h2 className="font-semibold">New chat</h2>
                                    <button onClick={() => setNewChatOpen(false)} aria-label="Close"><XMarkIcon className="h-5 w-5 text-gray-400" /></button>
                                </div>
                                <p className="text-xs text-gray-500">
                                    A DPNS username (with or without .dash) or a raw identity ID. The
                                    recipient needs an ENCRYPTION key registered on their identity.
                                </p>
                                <Input
                                    value={newChatInput}
                                    onChange={(e: any) => setNewChatInput(e.target.value)}
                                    onKeyDown={(e: any) => { if (e.key === 'Enter') void handleStartChat() }}
                                    placeholder="e.g. evonextf39nov13identity or an identity ID"
                                    disabled={resolvingRecipient}
                                />
                                <div className="flex justify-end gap-2">
                                    <Button size="sm" variant="outline" onClick={() => setNewChatOpen(false)}>Cancel</Button>
                                    <Button size="sm" onClick={() => void handleStartChat()} disabled={!newChatInput.trim() || resolvingRecipient}>
                                        {resolvingRecipient ? 'Resolving…' : 'Start chat'}
                                    </Button>
                                </div>
                            </div>
                        </div>
                    )}

                    {/* New Group dialog */}
                    {newGroupOpen && (
                        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true">
                            <div className="bg-white dark:bg-gray-900 rounded-2xl max-w-md w-full p-6 space-y-4">
                                <div className="flex items-center justify-between">
                                    <h2 className="font-semibold">New group</h2>
                                    <button onClick={() => setNewGroupOpen(false)} aria-label="Close"><XMarkIcon className="h-5 w-5 text-gray-400" /></button>
                                </div>
                                <Input
                                    value={groupName}
                                    onChange={(e: any) => setGroupName(e.target.value)}
                                    placeholder="Group name"
                                />
                                <Input
                                    value={groupMembers}
                                    onChange={(e: any) => setGroupMembers(e.target.value)}
                                    placeholder="Members — usernames or identity IDs, comma or space separated"
                                />
                                <p className="text-xs text-gray-500">
                                    You are the group owner: you can add and remove members later. Every
                                    member identity needs an ENCRYPTION key registered.
                                </p>
                                <div className="flex justify-end gap-2">
                                    <Button size="sm" variant="outline" onClick={() => setNewGroupOpen(false)}>Cancel</Button>
                                    <Button size="sm" onClick={() => void handleCreateGroup()} disabled={!groupName.trim() || !groupMembers.trim() || resolvingRecipient}>
                                        {resolvingRecipient ? 'Resolving…' : 'Create group'}
                                    </Button>
                                </div>
                            </div>
                        </div>
                    )}
                </main>
            </div>
            <RightSidebar />
        </div>
    )
}

export default withAuth(MessagesPage)
