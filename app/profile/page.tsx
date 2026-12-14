'use client'

import { useState, useEffect } from 'react'
import { motion } from 'framer-motion'
import {
    CameraIcon,
    PencilIcon,
    LinkIcon,
    MapPinIcon,
    CalendarIcon,
    Cog6ToothIcon,
    CheckIcon,
    XMarkIcon,
    ArrowLeftIcon,
    KeyIcon,
} from '@heroicons/react/24/outline'
import { Sidebar } from '@/components/layout/sidebar'
import { RightSidebar } from '@/components/layout/right-sidebar'
import { Button } from '@/components/ui/button'
import { useAppStore } from '@/lib/store'
import { useRouter } from 'next/navigation'
import { formatNumber, cn } from '@/lib/utils'
import * as Dialog from '@radix-ui/react-dialog'
import {
    AvatarConfig,
    DICEBEAR_STYLES,
    DICEBEAR_STYLE_LABELS,
    DEFAULT_AVATAR_STYLE,
    generateAvatarDataUri,
    generateRandomSeed,
    encodeAvatarData,
    parseAvatarConfig
} from '@/lib/avatar-dicebear'
import { AvatarCanvas } from '@/components/ui/avatar-canvas'
import toast from 'react-hot-toast'
import { showErrorToast } from '@/lib/toast-error'
import { withAuth, useAuth } from '@/contexts/auth-context'
import { useNetwork } from '@/contexts/network-context'
import {
    EVONEXT_CONTRACT_ID_MAINNET,
    EVONEXT_CONTRACT_ID_TESTNET,
} from '@/lib/constants'

const getContractId = (_network: string) => {
    /* Initialize locals. */
    let contractId

    /* Handle network. */
    if (_network === 'mainnet') {
        contractId = EVONEXT_CONTRACT_ID_MAINNET
    } else {
        contractId = EVONEXT_CONTRACT_ID_TESTNET
    }

    return contractId
}

function ProfilePage() {
    const { user } = useAuth()
    const { network } = useNetwork()
    const [isEditingProfile, setIsEditingProfile] = useState(false)
    const [isEditingAvatar, setIsEditingAvatar] = useState(false)
    const [userPosts, setUserPosts] = useState<any[]>([])
    const [isLoadingPosts, setIsLoadingPosts] = useState(true)
    const router = useRouter()

    // Profile edit states
    const [displayName, setDisplayName] = useState('')
    const [bio, setBio] = useState('')
    const [location, setLocation] = useState('')
    const [website, setWebsite] = useState('')
    const [isSavingProfile, setIsSavingProfile] = useState(false)
    const [profileJoinedAt, setProfileJoinedAt] = useState<Date | null>(null)

    // Avatar customization states (DiceBear style + seed, Yappr encoding)
    const [avatarConfig, setAvatarConfig] = useState<AvatarConfig>(
        { style: DEFAULT_AVATAR_STYLE, seed: user?.identityId || 'default' }
    )

    // Joined date: the on-chain profile's creation time (IUser.joinedAt is
    // set from the profile document's $createdAt). When no profile exists
    // yet, the DPNS name registration date is used instead (set in the
    // loadProfile effect). The "Joined" line is hidden until a real date
    // is known — no fake "today" fallback.
    const joinDate = profileJoinedAt

    // Restore a locally saved avatar customization, if any
    useEffect(() => {
        if (!user || typeof window === 'undefined') return

        const saved = localStorage.getItem(`evonext_avatar_${user.identityId}`)
        if (saved) {
            const config = parseAvatarConfig(saved)
            if (config) {
                setAvatarConfig(config)
            } else {
                console.error('Failed to restore saved avatar: unrecognized encoding')
            }
        }
    }, [user])

    // Load the user's on-chain profile
    useEffect(() => {
        if (!user || !network) return

        const loadProfile = async () => {
            try {
                const { ProfileService } = await import('@/lib/services/profile-service')

                const ps = new ProfileService(getContractId(network))

                const profile = await ps.getProfile(user.identityId, user.dpnsUsername)

                setDisplayName(profile?.displayName || '')
                setBio(profile?.bio || '')
                setLocation(profile?.location || '')
                setWebsite(profile?.website || '')
                if (profile?.joinedAt) {
                    setProfileJoinedAt(new Date(profile.joinedAt))
                } else {
                    // No social profile on the contract yet — fall back to
                    // the DPNS name registration date.
                    const { dpnsService } = await import('@/lib/services/dpns-service')
                    const createdAt = await dpnsService.getUsernameCreatedAt(user.identityId)

                    if (createdAt) {
                        setProfileJoinedAt(new Date(createdAt))
                    }
                }
            } catch (error) {
                console.error('Failed to load profile:', error)
            }
        }

        loadProfile()
    }, [user, network])

    // Load user posts
    useEffect(() => {
        if (!user) return

        const loadUserPosts = async () => {
            try {
                setIsLoadingPosts(true)

                const { getDashPlatformClient } = await import('@/lib/dash-platform-client')

                const dashClient = getDashPlatformClient(getContractId(network!))

                // Query posts by author
                const posts = await dashClient.queryPosts({
                    authorId: user.identityId,
                    limit: 50
                })

                // Transform posts to match our UI format
                const transformedPosts = posts.map((post: any) => ({
                    id: post.$id,
                    content: post.content,
                    author: {
                        id: post.authorId,
                        username: user.identityId.slice(0, 8) + '...',
                        handle: user.identityId.slice(0, 8).toLowerCase()
                    },
                    timestamp: new Date(post.$createdAt).toISOString(),
                    likes: 0,
                    replies: 0,
                    remixes: 0,
                    views: 0
                }))

                setUserPosts(transformedPosts)
            } catch (error) {
                console.error('Failed to load user posts:', error)
            } finally {
                setIsLoadingPosts(false)
            }
        }

        loadUserPosts()
    }, [user, network])

    const handleSaveProfile = async () => {
        if (!user || !network) return

        if (!displayName.trim()) {
            showErrorToast('Display name is required')
            return
        }

        if (website && !/^https?:\/\/.+$/.test(website)) {
            showErrorToast('Website must start with http:// or https://')
            return
        }

        setIsSavingProfile(true)

        try {
            const { ProfileService } = await import('@/lib/services/profile-service')

            const ps = new ProfileService(getContractId(network))

            await ps.updateProfile(user.identityId, {
                displayName: displayName.trim(),
                bio,
                location,
                website,
            })

            toast.success('Profile updated successfully')
            setIsEditingProfile(false)

            // Refresh the loaded values (updateProfile invalidates the cache)
            const profile = await ps.getProfile(user.identityId, user.dpnsUsername)

            setDisplayName(profile?.displayName || '')
            setBio(profile?.bio || '')
            setLocation(profile?.location || '')
            setWebsite(profile?.website || '')
        } catch (error) {
            console.error('Failed to update profile:', error)

            showErrorToast(error instanceof Error
                ? error.message
                : ((error as any)?.message || 'Failed to update profile'))
        } finally {
            setIsSavingProfile(false)
        }
    }

    const handleSaveAvatar = () => {
        // Persist locally: the active contract has no avatar document type,
        // so on-chain avatar storage is not possible yet (the customization
        // still applies across reloads via localStorage).
        if (typeof window !== 'undefined' && user) {
            const encodedAvatar = encodeAvatarData(avatarConfig.seed, avatarConfig.style)
            localStorage.setItem(`evonext_avatar_${user.identityId}`, encodedAvatar)
        }

        toast.success('Avatar updated successfully')
        setIsEditingAvatar(false)
    }

    // Share Profile: copy the profile link to the clipboard
    const handleShareProfile = async () => {
        const profileUrl = `${window.location.origin}/profile`

        try {
            await navigator.clipboard.writeText(profileUrl)
            toast.success('Profile link copied to clipboard')
        } catch (error) {
            console.error('Failed to copy profile link:', error)
            showErrorToast('Failed to copy profile link')
        }
    }

    // Account Settings: open the settings page
    const handleAccountSettings = () => {
        router.push('/settings')
    }

    /* The Identity & Keys manager (the on-chain key registry). */
    const handleIdentityKeys = () => {
        router.push('/identity')
    }

    const handleRandomizeAvatar = () => {
        setAvatarConfig(prev => ({ ...prev, seed: generateRandomSeed() }))
    }

    const handleResetAvatar = () => {
        setAvatarConfig({ style: DEFAULT_AVATAR_STYLE, seed: user?.identityId || 'default' })
        if (typeof window !== 'undefined' && user) {
            localStorage.removeItem(`evonext_avatar_${user.identityId}`)
        }
        toast.success('Avatar reset to default')
    }

    return (
        <div className="min-h-screen flex">
            <Sidebar />

            {/* pb clears the fixed mobile footer (h-[45px], hidden on lg+) */}
            <main className="flex-1 border-x border-gray-200 dark:border-gray-800 h-screen overflow-y-scroll pb-16 md:pb-0">
                {/* Header */}
                <header className="sticky top-0 z-30 bg-white/80 dark:bg-black/80 backdrop-blur-xl">
                    <div className="flex items-center gap-4 px-4 py-3">
                        <button className="p-2 -ml-2 rounded-full hover:bg-gray-100 dark:hover:bg-gray-900">
                            <ArrowLeftIcon className="h-5 w-5" />
                        </button>

                        <div className="flex-1">
                            <h1 className="text-xl font-bold">{displayName || 'Profile'}</h1>

                            <p className="text-sm text-gray-500">{userPosts.length} posts</p>
                        </div>
                    </div>
                </header>

                {/* Banner */}
                <div className="relative h-48 bg-gradient-evonext">
                    <button className="absolute bottom-4 right-4 p-2 bg-black/50 rounded-full hover:bg-black/70 transition-colors">
                        <CameraIcon className="h-5 w-5 text-white" />
                    </button>
                </div>

                {/* Profile Info */}
                <div className="px-4 pb-4">
                    <div className="relative flex justify-between items-start -mt-16 mb-4">
                        <div className="relative">
                            <div className="h-32 w-32 rounded-full bg-white dark:bg-black p-1">
                                <div className="h-full w-full rounded-full overflow-hidden bg-gray-100 relative group">
                                    <AvatarCanvas seed={avatarConfig.seed} style={avatarConfig.style} size={128} />

                                    <button
                                        onClick={() => setIsEditingAvatar(true)}
                                        className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center"
                                    >
                                        <div className="text-center">
                                            <CameraIcon className="h-8 w-8 text-white mx-auto mb-1" />
                                            <span className="text-xs text-white font-medium">Edit Avatar</span>
                                        </div>
                                    </button>
                                </div>
                            </div>
                        </div>

                        <div className="mt-20">
                            {isEditingProfile ? (
                                <div className="flex gap-2">
                                    <Button size="sm" variant="ghost" onClick={() => setIsEditingProfile(false)}>
                                        Cancel
                                    </Button>

                                    <Button size="sm" onClick={handleSaveProfile} disabled={isSavingProfile}>
                                        {isSavingProfile ? 'Saving...' : 'Save'}
                                    </Button>
                                </div>
                            ) : (
                                <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => setIsEditingProfile(true)}
                                >
                                    Edit profile
                                </Button>
                            )}
                        </div>
                    </div>

                    {isEditingProfile ? (
                        <div className="space-y-4">
                            <div>
                                <label className="text-sm font-medium text-gray-700 dark:text-gray-300">
                                    Name
                                </label>

                                <input
                                    type="text"
                                    value={displayName}
                                    onChange={(e) => setDisplayName(e.target.value)}
                                    className="mt-1 w-full px-3 py-2 border border-gray-300 dark:border-gray-700 rounded-lg bg-transparent focus:outline-none focus:ring-2 focus:ring-evonext-500"
                                    maxLength={50}
                                />
                            </div>

                            <div>
                                <label className="text-sm font-medium text-gray-700 dark:text-gray-300">
                                    Bio
                                </label>

                                <textarea
                                    value={bio}
                                    onChange={(e) => setBio(e.target.value)}
                                    className="mt-1 w-full px-3 py-2 border border-gray-300 dark:border-gray-700 rounded-lg bg-transparent focus:outline-none focus:ring-2 focus:ring-evonext-500 resize-none"
                                    rows={3}
                                    maxLength={160}
                                />

                                <p className="text-xs text-gray-500 mt-1">
                                    {bio.length}/160
                                </p>
                            </div>

                            <div>
                                <label className="text-sm font-medium text-gray-700 dark:text-gray-300">
                                    Location
                                </label>

                                <input
                                    type="text"
                                    value={location}
                                    onChange={(e) => setLocation(e.target.value)}
                                    className="mt-1 w-full px-3 py-2 border border-gray-300 dark:border-gray-700 rounded-lg bg-transparent focus:outline-none focus:ring-2 focus:ring-evonext-500"
                                    maxLength={50}
                                />
                            </div>

                            <div>
                                <label className="text-sm font-medium text-gray-700 dark:text-gray-300">
                                    Website
                                </label>

                                <input
                                    type="text"
                                    value={website}
                                    onChange={(e) => setWebsite(e.target.value)}
                                    placeholder="https://example.com"
                                    className="mt-1 w-full px-3 py-2 border border-gray-300 dark:border-gray-700 rounded-lg bg-transparent focus:outline-none focus:ring-2 focus:ring-evonext-500"
                                    maxLength={100}
                                />
                            </div>
                        </div>
                    ) : (
                        <>
                            <div className="mb-3">
                                {displayName && (
                                    <h2 className="text-xl font-bold">
                                        {displayName}
                                    </h2>
                                )}

                                <p className="text-gray-500">
                                    @{user?.dpnsUsername
                                        ? user.dpnsUsername.replace(/\.dash$/i, '')
                                        : user?.identityId.slice(0, 8).toLowerCase() || 'loading...'}
                                </p>
                            </div>

                            {bio && <p className="mb-3">{bio}</p>}

                            <div className="flex flex-wrap gap-3 text-sm text-gray-500 mb-3">
                                {location && (
                                    <span className="flex items-center gap-1">
                                        <MapPinIcon className="h-4 w-4" />
                                        {location}
                                    </span>
                                )}

                                {website && (
                                    <a href={website} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1 text-evonext-500 hover:underline">
                                        <LinkIcon className="h-4 w-4" />
                                        {website.replace(/^https?:\/\//, '')}
                                    </a>
                                )}

                                {joinDate && (
                                    <span className="flex items-center gap-1">
                                        <CalendarIcon className="h-4 w-4" />
                                        Joined {joinDate.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}
                                    </span>
                                )}
                            </div>

                            <div className="flex gap-4 text-sm">
                                <button className="hover:underline">
                                    <span className="font-bold">{formatNumber(0)}</span>
                                    <span className="text-gray-500"> Following</span>
                                </button>

                                <button className="hover:underline">
                                    <span className="font-bold">{formatNumber(0)}</span>
                                    <span className="text-gray-500"> Followers</span>
                                </button>
                            </div>
                        </>
                    )}
                </div>

                {/* Additional Profile Actions */}
                <div className="border-t border-gray-200 dark:border-gray-800 p-6">
                    <div className="grid grid-cols-2 gap-4 mb-6">
                        <div className="text-center p-4 rounded-lg bg-gray-50 dark:bg-gray-950">
                            <h3 className="font-semibold text-lg mb-1">{formatNumber(userPosts.length)}</h3>

                            <p className="text-sm text-gray-500">Posts</p>
                        </div>

                        <div className="text-center p-4 rounded-lg bg-gray-50 dark:bg-gray-950">
                            <h3 className="font-semibold text-lg mb-1">{formatNumber(0)}</h3>
                            <p className="text-sm text-gray-500">Followers</p>
                        </div>
                    </div>

                    <div className="space-y-4">
                        <h3 className="font-semibold text-lg">Quick Actions</h3>

                        <button
                            onClick={() => setIsEditingAvatar(true)}
                            className="w-full p-4 rounded-lg border border-gray-200 dark:border-gray-800 hover:bg-gray-50 dark:hover:bg-gray-950 transition-colors flex items-center gap-3"
                        >
                            <div className="h-10 w-10 rounded-full overflow-hidden bg-gray-100">
                                <AvatarCanvas seed={avatarConfig.seed} style={avatarConfig.style} size={40} />
                            </div>

                            <div className="flex-1 text-left">
                                <p className="font-medium">Customize Avatar</p>
                                <p className="text-sm text-gray-500">Personalize your profile picture</p>
                            </div>

                            <PencilIcon className="h-5 w-5 text-gray-400" />
                        </button>

                        <button
                            onClick={handleShareProfile}
                            className="w-full p-4 rounded-lg border border-gray-200 dark:border-gray-800 hover:bg-gray-50 dark:hover:bg-gray-950 transition-colors flex items-center gap-3"
                        >
                            <div className="h-10 w-10 rounded-lg bg-evonext-100 dark:bg-evonext-950 flex items-center justify-center">
                                <LinkIcon className="h-5 w-5 text-evonext-500" />
                            </div>

                            <div className="flex-1 text-left">
                                <p className="font-medium">Share Profile</p>
                                <p className="text-sm text-gray-500">Get your profile link</p>
                            </div>
                        </button>

                        <button
                            onClick={handleAccountSettings}
                            className="w-full p-4 rounded-lg border border-gray-200 dark:border-gray-800 hover:bg-gray-50 dark:hover:bg-gray-950 transition-colors flex items-center gap-3"
                        >
                            <div className="h-10 w-10 rounded-lg bg-gray-100 dark:bg-gray-900 flex items-center justify-center">
                                <Cog6ToothIcon className="h-5 w-5 text-gray-600" />
                            </div>

                            <div className="flex-1 text-left">
                                <p className="font-medium">Account Settings</p>
                                <p className="text-sm text-gray-500">Manage your account</p>
                            </div>
                        </button>

                        <button
                            onClick={handleIdentityKeys}
                            className="w-full p-4 rounded-lg border border-gray-200 dark:border-gray-800 hover:bg-gray-50 dark:hover:bg-gray-950 transition-colors flex items-center gap-3"
                        >
                            <div className="h-10 w-10 rounded-lg bg-sky-100 dark:bg-sky-950 flex items-center justify-center">
                                <KeyIcon className="h-5 w-5 text-sky-500" />
                            </div>

                            <div className="flex-1 text-left">
                                <p className="font-medium">Identity &amp; Keys</p>
                                <p className="text-sm text-gray-500">Manage your registered keys on-chain</p>
                            </div>
                        </button>
                    </div>
                </div>
            </main>

            <RightSidebar />

            {/* Avatar Customization Modal */}
            <Dialog.Root open={isEditingAvatar} onOpenChange={setIsEditingAvatar}>
                <Dialog.Portal>
                    <Dialog.Overlay className="fixed inset-0 bg-black/50 z-40" />

                    <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-full max-w-5xl h-[90vh] bg-white dark:bg-black rounded-2xl shadow-xl z-40 overflow-hidden flex flex-col">
                        <div className="flex flex-1 min-h-0">
                        {/* Fixed Preview Side */}
                            <div className="w-1/3 bg-gray-50 dark:bg-gray-950 p-8 flex flex-col items-center justify-center sticky top-0">
                                <h3 className="text-lg font-semibold mb-6">Live Preview</h3>

                                <div className="w-56 h-56 rounded-full overflow-hidden bg-white shadow-lg mb-6">
                                    <AvatarCanvas seed={avatarConfig.seed} style={avatarConfig.style} size={224} />
                                </div>

                                <p className="text-sm text-gray-500 mb-4">Your avatar updates in real-time</p>

                                <div className="space-y-2 w-full">
                                    <Button onClick={handleRandomizeAvatar} variant="outline" size="sm" className="w-full">
                                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4 mr-2">
                                            <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182m0-4.991v4.99" />
                                        </svg>
                                        Randomize
                                    </Button>

                                    <Button onClick={handleResetAvatar} variant="ghost" size="sm" className="w-full">
                                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4 mr-2">
                                            <path strokeLinecap="round" strokeLinejoin="round" d="M9 15 3 9m0 0 6-6M3 9h12a6 6 0 0 1 0 12h-3" />
                                        </svg>
                                        Reset to Default
                                    </Button>
                                </div>
                            </div>

                            {/* Controls Side */}
                            <div className="flex-1 p-6 overflow-y-auto">
                                <div className="flex items-center justify-between mb-6">
                                    <h2 className="text-2xl font-bold">Customize Your Avatar</h2>

                                    <button
                                        onClick={() => setIsEditingAvatar(false)}
                                        className="p-2 hover:bg-gray-100 dark:hover:bg-gray-900 rounded-full"
                                    >
                                        <XMarkIcon className="h-5 w-5" />
                                    </button>
                                </div>

                                <div className="space-y-8">
                                    {/* Style Selection (same approach as the Yappr repo) */}
                                    <div>
                                        <label className="text-sm font-medium mb-3 block">Style</label>

                                        <div className="grid grid-cols-4 sm:grid-cols-5 gap-2">
                                            {DICEBEAR_STYLES.map((s) => {
                                                const isSelected = avatarConfig.style === s
                                                const stylePreview = generateAvatarDataUri(s, avatarConfig.seed || 'preview')

                                                return (
                                                    <button
                                                        key={s}
                                                        onClick={() => setAvatarConfig(prev => ({ ...prev, style: s }))}
                                                        className={`relative p-2 rounded-lg border-2 transition-all ${
                                                            isSelected
                                                                ? 'border-evonext-500 bg-evonext-50 dark:bg-evonext-950/20'
                                                                : 'border-gray-200 dark:border-gray-700 hover:border-gray-300 dark:hover:border-gray-600'
                                                        }`}
                                                        title={DICEBEAR_STYLE_LABELS[s]}
                                                    >
                                                        {/* eslint-disable-next-line @next/next/no-img-element -- local data URI */}
                                                        <img
                                                            src={stylePreview}
                                                            alt={DICEBEAR_STYLE_LABELS[s]}
                                                            width={48}
                                                            height={48}
                                                            className="w-full aspect-square rounded"
                                                        />

                                                        <p className="text-2xs text-center mt-1 truncate">{DICEBEAR_STYLE_LABELS[s]}</p>
                                                    </button>
                                                )
                                            })}
                                        </div>
                                    </div>

                                    {/* Seed Input */}
                                    <div>
                                        <label className="text-sm font-medium mb-2 block">Custom Seed</label>

                                        <div className="flex gap-2">
                                            <input
                                                type="text"
                                                value={avatarConfig.seed}
                                                onChange={(e) => setAvatarConfig(prev => ({ ...prev, seed: e.target.value }))}
                                                placeholder="Enter custom seed..."
                                                className="flex-1 px-3 py-2 border border-gray-300 dark:border-gray-700 rounded-lg bg-transparent focus:outline-none focus:ring-2 focus:ring-evonext-500"
                                                maxLength={100}
                                            />

                                            <Button
                                                variant="outline"
                                                size="sm"
                                                onClick={handleRandomizeAvatar}
                                                className="px-3"
                                                title="Generate random seed"
                                            >
                                                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                                                    <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182m0-4.991v4.99" />
                                                </svg>
                                            </Button>
                                        </div>

                                        <p className="text-xs text-gray-500 mt-1">
                                            Change the seed to generate a unique avatar
                                        </p>
                                    </div>
                                </div>

                                <div className="flex gap-3 mt-8 pt-6 border-t border-gray-200 dark:border-gray-800">
                                    <Button variant="outline" onClick={() => setIsEditingAvatar(false)} className="flex-1">
                                        Cancel
                                    </Button>

                                    <Button onClick={handleSaveAvatar} className="flex-1">
                                        Save Avatar
                                    </Button>
                                </div>
                            </div>
                        </div>
                    </Dialog.Content>
                </Dialog.Portal>
            </Dialog.Root>
        </div>
    )
}

export default withAuth(ProfilePage)
