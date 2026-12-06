/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { confirmAction, sendMessage } from "@utils/discord";
import { RenderModalProps } from "@vencord/discord-types";
import {
    FluxDispatcher,
    ListScrollerThin,
    MessageActions,
    Modal,
    openMediaModal,
    PendingReplyStore,
    ScrollerThin,
    SearchableSelect,
    showToast,
    TextInput,
    useEffect,
    useMemo,
    useRef,
    UserSettingsActionCreators,
    UserSettingsProtoStore,
    UserStore,
    useState,
    useStateFromStores,
} from "@webpack/common";
import type { PointerEvent as ReactPointerEvent } from "react";

import {
    cacheGifVaultFolders,
    getFavorites,
    getGifUrl,
    isGifSortOrder,
    isRecord,
    readLibraryData,
} from "../data/gifData";
import {
    ALL,
    DATA_KEY,
    EMPTY_LIBRARY,
    type FavoriteGif,
    type GifLibraryData,
    type GifSortOrder,
    type GifTileSize,
    SORT_KEY,
    TILE_SIZES,
    UNFILED,
} from "../data/types";
import { logger } from "../logger";
import {
    claimLegacyGifVaultData,
    getAccountScopedData,
    getCurrentGifVaultAccountId,
    getLegacyGifVaultMigrationStatus,
    isGifVaultAccountCurrent,
    setAccountScopedData,
    updateAccountScopedData,
} from "../services/accountStorage";
import {
    createLibraryFolder,
    deleteLibraryFolder,
    reconcileLibraryFavoriteMetadata,
    removeLibraryGifMetadata,
    renameLibraryFolder,
    reorderLibraryFolder,
    setLibraryGifFolders,
    setLibraryGifTitle,
    setLibraryLayoutSize,
} from "../services/libraryMutations";
import { clearGifPreviewSessions } from "../services/mediaPreview";
import { GifSelectedPreview, GifVaultCard } from "./GifVaultCard";

function TileSizeIcon({ size }: { size: GifTileSize }) {
    const tileCounts = {
        small: [3, 2],
        medium: [2, 2],
        large: [1, 1],
    } as const;
    const [columns, rows] = tileCounts[size];
    const gap = columns === 3 ? 2 : 3;
    const tileSize = (18 - gap * (columns - 1)) / columns;
    const tileHeight = (18 - gap * (rows - 1)) / rows;

    return (
        <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24">
            {Array.from({ length: columns * rows }, (_, index) => (
                <rect
                    key={index}
                    x={3 + (index % columns) * (tileSize + gap)}
                    y={3 + Math.floor(index / columns) * (tileHeight + gap)}
                    width={tileSize}
                    height={tileHeight}
                    rx="1"
                />
            ))}
        </svg>
    );
}

function GifVaultModal({
    channelId,
    modalProps,
}: {
    channelId: string;
    modalProps: RenderModalProps;
}) {
    const favoriteGifs = useStateFromStores([UserSettingsProtoStore], getFavorites);
    const pendingReply = useStateFromStores([PendingReplyStore], () =>
        PendingReplyStore.getPendingReply(channelId),
    );
    const [library, setLibrary] = useState<GifLibraryData>(EMPTY_LIBRARY);
    const [loaded, setLoaded] = useState(false);
    const [loadError, setLoadError] = useState(false);
    const [search, setSearch] = useState("");
    const [folderFilter, setFolderFilter] = useState("");
    const [selectedFolders, setSelectedFolders] = useState<string[]>([]);
    const [exactFolderMatch, setExactFolderMatch] = useState(false);
    const [sortOrder, setSortOrder] = useState<GifSortOrder>("added-newest");
    const [maximized, setMaximized] = useState(false);
    const [newFolder, setNewFolder] = useState("");
    const [editingFolder, setEditingFolder] = useState<string>();
    const [folderNameDraft, setFolderNameDraft] = useState("");
    const [draggedFolder, setDraggedFolder] = useState<string>();
    const [dragOverFolder, setDragOverFolder] = useState<string>();
    const [editingGifKey, setEditingGifKey] = useState<string>();
    const [gifTitleDraft, setGifTitleDraft] = useState("");
    const [randomGif, setRandomGif] = useState<FavoriteGif>();
    const [sendingGif, setSendingGif] = useState(false);
    const sendingGifRef = useRef(false);
    const [saving, setSaving] = useState(false);
    const [loadAttempt, setLoadAttempt] = useState(0);
    const [legacyMigrationLabels, setLegacyMigrationLabels] = useState<string[]>([]);
    const [claimingLegacyData, setClaimingLegacyData] = useState(false);
    const [columns, setColumns] = useState(5);
    const [gridHeight, setGridHeight] = useState(0);
    const gridRef = useRef<HTMLDivElement>(null);
    const vaultRef = useRef<HTMLDivElement>(null);
    const folderDragCleanupRef = useRef<(() => void) | null>(null);
    const accountIdRef = useRef(getCurrentGifVaultAccountId());
    const libraryRevisionRef = useRef(0);
    const intentionalGifAssignmentChangesRef = useRef(new Set<string>());
    const intentionalGifTitleChangesRef = useRef(new Set<string>());
    const deletedFolderNamesRef = useRef(new Set<string>());
    const renamedFolderNamesRef = useRef(new Map<string, string>());
    const currentAccountId = useStateFromStores([UserStore], () =>
        UserStore.getCurrentUser()?.id,
    );
    const suppressFolderClickRef = useRef(false);

    useEffect(() => {
        return () => folderDragCleanupRef.current?.();
    }, []);

    useEffect(() => {
        return () => clearGifPreviewSessions();
    }, []);

    useEffect(() => {
        if (
            accountIdRef.current &&
            accountIdRef.current !== currentAccountId
        ) {
            clearGifPreviewSessions();
            modalProps.onClose();
        }
    }, [currentAccountId]);

    useEffect(() => {
        if (!maximized) return;

        const modalContent =
            vaultRef.current?.closest<HTMLElement>("[role='dialog']") ??
            vaultRef.current?.parentElement;
        if (!modalContent) return;

        const maxWidth = window.innerWidth * 0.95;
        const maxHeight = window.innerHeight * 0.95;
        const originalStyles = new Map<
            HTMLElement,
            Map<string, { value: string; priority: string }>
        >();
        for (let element: HTMLElement | null = modalContent; element; element = null) {
            const bounds = element.getBoundingClientRect();
            const resizeWidth = bounds.width < maxWidth;
            const resizeHeight = bounds.height < maxHeight;
            if (!resizeWidth && !resizeHeight) continue;

            const properties = [
                ...(resizeWidth ? ["width", "max-width"] : []),
                ...(resizeHeight ? ["height", "max-height"] : []),
            ];
            originalStyles.set(
                element,
                new Map(
                    properties.map(property => [
                        property,
                        {
                            value: element.style.getPropertyValue(property),
                            priority: element.style.getPropertyPriority(property),
                        },
                    ]),
                ),
            );
            if (resizeWidth) {
                element.style.setProperty("width", "95vw", "important");
                element.style.setProperty("max-width", "95vw", "important");
            }
            if (resizeHeight) {
                element.style.setProperty("height", "95vh", "important");
                element.style.setProperty("max-height", "95vh", "important");
            }
        }

        return () => {
            for (const [element, styles] of originalStyles) {
                for (const [property, { value, priority }] of styles) {
                    if (value) element.style.setProperty(property, value, priority);
                    else element.style.removeProperty(property);
                }
            }
        };
    }, [maximized]);

    useEffect(() => {
        let cancelled = false;
        const accountId = accountIdRef.current;
        Promise.all([
            getAccountScopedData<unknown>(DATA_KEY, DATA_KEY, accountId),
            getAccountScopedData<string>(SORT_KEY, SORT_KEY, accountId),
            getLegacyGifVaultMigrationStatus(accountId),
        ])
            .then(([libraryResult, sortResult, migrationStatus]) => {
                if (cancelled) return;
                setLibrary(readLibraryData(libraryResult.value));
                if (
                    typeof sortResult.value === "string" &&
                    isGifSortOrder(sortResult.value)
                )
                    setSortOrder(sortResult.value);
                setLoadError(false);
                setLoaded(true);
                setLegacyMigrationLabels(migrationStatus.labels);
            })
            .catch(error => {
                logger.error("Failed to load GIF folder data", error);
                if (cancelled) return;
                setLoadError(true);
                setLoaded(false);
            });

        return () => {
            cancelled = true;
        };
    }, [loadAttempt]);

    useEffect(() => {
        if (!loaded) return;
        let cancelled = false;
        const accountId = accountIdRef.current;
        if (!accountId || !isGifVaultAccountCurrent(accountId)) return;
        if (legacyMigrationLabels.length) return;
        const revision = libraryRevisionRef.current;

        let reconciledLibrary: GifLibraryData | undefined;
        void (async () => {
            try {
                const existing = await getAccountScopedData<unknown>(DATA_KEY, DATA_KEY, accountId);
                if (existing.value !== undefined) {
                    await updateAccountScopedData<GifLibraryData>(
                        DATA_KEY,
                        oldValue => {
                            if (oldValue === undefined) return EMPTY_LIBRARY;
                            reconciledLibrary = reconcileLibraryFavoriteMetadata(
                                readLibraryData(oldValue),
                                favoriteGifs.map(gif => gif.key),
                            );
                            return reconciledLibrary;
                        },
                        accountId,
                    );
                }
                if (
                    cancelled ||
                    libraryRevisionRef.current !== revision ||
                    !reconciledLibrary ||
                    !isGifVaultAccountCurrent(accountId)
                )
                    return;
                cacheGifVaultFolders(reconciledLibrary.folders, accountId);
                setLibrary(reconciledLibrary);
            } catch (error) {
                if (cancelled) return;
                logger.error("Failed to reconcile GIF Vault metadata", error);
            }
        })();

        return () => {
            cancelled = true;
        };
    }, [favoriteGifs, loaded, legacyMigrationLabels]);

    useEffect(() => {
        if (favoriteGifs.length === 0) {
            setRandomGif(undefined);
        } else if (!randomGif || !favoriteGifs.some(gif => gif.key === randomGif.key)) {
            setRandomGif(favoriteGifs[Math.floor(Math.random() * favoriteGifs.length)]);
        }
    }, [favoriteGifs, randomGif]);

    const titledGifs = useMemo(
        () =>
            favoriteGifs.map(gif => ({
                ...gif,
                title: library.titleOverrides[gif.key] ?? gif.title,
            })),
        [favoriteGifs, library.titleOverrides],
    );
    const filteredGifs = useMemo(() => {
        const query = search.trim().toLocaleLowerCase();
        const filtered = titledGifs.filter(gif => {
            const assignedFolders = library.assignments[gif.key] ?? [];
            const matchesFolder = folderFilter
                ? folderFilter === UNFILED
                    ? assignedFolders.length === 0
                    : assignedFolders.includes(folderFilter)
                : !selectedFolders.length ||
                  (selectedFolders.every(folder => assignedFolders.includes(folder)) &&
                      (!exactFolderMatch || assignedFolders.length === selectedFolders.length));
            const matchesSearch =
                !query || `${gif.title} ${gif.url}`.toLocaleLowerCase().includes(query);
            return matchesFolder && matchesSearch;
        });
        if (sortOrder === "added-newest") return filtered.reverse();
        if (sortOrder === "added-oldest") return filtered;

        return filtered.sort((a, b) =>
            sortOrder === "title-asc"
                ? a.title.localeCompare(b.title, undefined, {
                      numeric: true,
                      sensitivity: "base",
                  })
                : b.title.localeCompare(a.title, undefined, {
                      numeric: true,
                      sensitivity: "base",
                  }),
        );
    }, [
        exactFolderMatch,
        folderFilter,
        library.assignments,
        search,
        selectedFolders,
        sortOrder,
        titledGifs,
    ]);
    const gifRows = useMemo(() => {
        const rows: FavoriteGif[][] = [];
        for (let i = 0; i < filteredGifs.length; i += columns)
            rows.push(filteredGifs.slice(i, i + columns));
        return rows;
    }, [columns, filteredGifs]);
    const folderCounts = useMemo(() => {
        const counts = new Map<string, number>([[UNFILED, 0]]);
        for (const gif of favoriteGifs) {
            const folders = library.assignments[gif.key] ?? [];
            if (!folders.length) counts.set(UNFILED, (counts.get(UNFILED) ?? 0) + 1);
            else {
                for (const folder of folders) counts.set(folder, (counts.get(folder) ?? 0) + 1);
            }
        }
        return counts;
    }, [favoriteGifs, library.assignments]);
    const tileSize = TILE_SIZES[library.layoutSize];

    useEffect(() => {
        const node = gridRef.current;
        if (!node) return;

        const observer = new ResizeObserver(() => {
            const nextHeight = node.clientHeight;
            setGridHeight(current => (current === nextHeight ? current : nextHeight));

            const availableTileWidth = tileSize.minWidth * (maximized ? 1.5 : 1) + 12;
            const calculatedColumns = Math.floor((node.clientWidth + 12) / availableTileWidth);
            const nextColumns =
                library.layoutSize === "large" && !maximized
                    ? Math.max(1, Math.min(2, calculatedColumns))
                    : Math.max(1, Math.min(5, calculatedColumns));
            setColumns(current => (current === nextColumns ? current : nextColumns));
        });
        observer.observe(node);

        return () => observer.disconnect();
    }, [loaded, filteredGifs.length > 0, library.layoutSize, maximized]);
    const rowHeight = maximized
        ? Math.min(tileSize.rowHeight * 1.5, gridHeight || tileSize.rowHeight * 1.5)
        : tileSize.rowHeight;

    async function saveLibrary(mutate: (latest: GifLibraryData) => GifLibraryData) {
        const accountId = accountIdRef.current;
        if (!loaded || loadError) {
            showToast({
                text: "GIF Vault library data is not loaded. Retry before making changes.",
                variant: "critical",
            });
            return false;
        }
        if (!accountId || !isGifVaultAccountCurrent(accountId)) {
            showToast({
                text: "The Discord account changed. Close and reopen GIF Vault.",
                variant: "critical",
            });
            return false;
        }
        const revision = ++libraryRevisionRef.current;
        setSaving(true);
        try {
            let committed: GifLibraryData | undefined;
            let before: GifLibraryData | undefined;
            await updateAccountScopedData<GifLibraryData>(
                DATA_KEY,
                old => {
                    const previous = readLibraryData(old);
                    before = previous;
                    const next = mutate(previous);
                    committed = next;
                    if (next) {
                        for (const key of new Set([
                            ...Object.keys(previous.assignments),
                            ...Object.keys(next.assignments),
                            ...Object.keys(previous.titleOverrides),
                            ...Object.keys(next.titleOverrides),
                        ])) {
                            const beforeFolders = previous.assignments[key] ?? [];
                            const afterFolders = next.assignments[key] ?? [];
                            if (
                                beforeFolders.length !== afterFolders.length ||
                                beforeFolders.some((folder, index) => folder !== afterFolders[index])
                            )
                                intentionalGifAssignmentChangesRef.current.add(key);
                            if (previous.titleOverrides[key] !== next.titleOverrides[key])
                                intentionalGifTitleChangesRef.current.add(key);
                        }
                        for (const name of previous.folders) {
                            if (!next.folders.includes(name))
                                deletedFolderNamesRef.current.add(name);
                            const renamed = next.folders.find(folder =>
                                folder !== name &&
                                next.folderIds?.[folder] &&
                                next.folderIds[folder] === previous.folderIds?.[name]
                            );
                            if (renamed)
                                renamedFolderNamesRef.current.set(name, renamed);
                        }
                    }
                    return committed;
                },
                accountId,
            );
            if (!committed) throw new Error("GIF Vault library mutation did not commit.");
            if (committed === before)
                return false;
            if (
                libraryRevisionRef.current !== revision ||
                !isGifVaultAccountCurrent(accountId)
            )
                return false;
            cacheGifVaultFolders(committed.folders, accountId);
            setLibrary(committed);
            return true;
        } catch (error) {
            logger.error("Failed to save GIF Vault library data", error);
            setLoadError(true);
            return false;
        } finally {
            setSaving(false);
        }
    }

    function confirmClaimLegacyData() {
        const accountId = accountIdRef.current;
        if (!accountId || !isGifVaultAccountCurrent(accountId)) {
            showToast({
                text: "The Discord account changed. Close and reopen GIF Vault.",
                variant: "critical",
            });
            return;
        }
        void confirmAction({
            title: "Use existing legacy GIF Vault data for this account?",
            subtitle: "Only missing account-scoped values will be filled. Existing account data and legacy data will be preserved.",
            confirmText: "Use legacy data",
            onConfirm: async () => {
                setClaimingLegacyData(true);
                try {
                    const result = await claimLegacyGifVaultData(accountId);
                    setLegacyMigrationLabels([]);
                    showToast({
                        text: result.migrated.length
                            ? `Recovered legacy GIF Vault ${result.migrated.join(", ")} for this account.`
                            : "No missing legacy GIF Vault values needed recovery.",
                        variant: "success",
                    });
                    setLoadAttempt(value => value + 1);
                } catch (error) {
                    logger.error("Failed to claim legacy GIF Vault data", error);
                    showToast({
                        text: "Legacy GIF Vault data could not be recovered. Existing data was preserved; retry after the account is stable.",
                        variant: "critical",
                    });
                } finally {
                    setClaimingLegacyData(false);
                }
            },
        }).catch(error => {
            logger.error("Failed to confirm legacy GIF Vault data recovery", error);
        });
    }

    function rollRandom() {
        if (favoriteGifs.length === 0) return;
        const candidates =
            favoriteGifs.length > 1 && randomGif
                ? favoriteGifs.filter(gif => gif.key !== randomGif.key)
                : favoriteGifs;
        setRandomGif(candidates[Math.floor(Math.random() * candidates.length)]);
    }

    async function sendRandomGif() {
        if (!randomGif) return;
        if (sendingGifRef.current) return;
        sendingGifRef.current = true;
        setSendingGif(true);
        try {
            const latestGif = favoriteGifs.find(gif => gif.key === randomGif.key);
            if (!latestGif) {
                setRandomGif(undefined);
                showToast({
                    text: "That GIF is no longer in your favorites.",
                    variant: "critical",
                });
                return;
            }
            const reply = PendingReplyStore.getPendingReply(channelId);
            const accountId = accountIdRef.current;
            if (!accountId || !isGifVaultAccountCurrent(accountId))
                throw new Error("The Discord account changed.");
            const gifUrl = await getGifUrl(latestGif);
            if (!isGifVaultAccountCurrent(accountId))
                throw new Error("The Discord account changed.");
            await sendMessage(
                channelId,
                { content: gifUrl },
                false,
                MessageActions.getSendMessageOptionsForReply(reply),
            );
            if (!isGifVaultAccountCurrent(accountId)) return;
            if (reply && PendingReplyStore.getPendingReply(channelId) === reply)
                FluxDispatcher.dispatch({ type: "DELETE_PENDING_REPLY", channelId });
            modalProps.onClose();
        } catch (error) {
            logger.error("Failed to send a favorite GIF", error);
            showToast({
                text: "Failed to send the GIF. Check the Vencord console for details.",
                variant: "critical",
            });
        } finally {
            sendingGifRef.current = false;
            setSendingGif(false);
        }
    }

    async function openFullscreenPreview(gif: FavoriteGif) {
        try {
            const url = await getGifUrl(gif);
            const video = /\.(?:mp4|webm)(?:$|[?])/i.test(url);
            openMediaModal({
                items: [
                    {
                        type: video ? "VIDEO" : "IMAGE",
                        url,
                        original: url,
                        alt: gif.title,
                        width: gif.width ?? 800,
                        height: gif.height ?? 600,
                        animated: video,
                    },
                ],
            });
        } catch (error) {
            logger.error("Failed to open a favorite GIF preview", error);
            showToast({
                text: "Failed to open the GIF preview. Check the Vencord console for details.",
                variant: "critical",
            });
        }
    }

    function assignFolders(gifKey: string, folder?: string) {
        void saveLibrary(latest => {
            const assigned = latest.assignments[gifKey] ?? [];
            const folders = !folder
                ? []
                : assigned.includes(folder)
                    ? assigned.filter(name => name !== folder)
                    : [...assigned, folder];
            return setLibraryGifFolders(latest, gifKey, folders);
        });
    }

    async function saveGifTitle(gifKey: string) {
        const title = gifTitleDraft.trim();
        if (!title) return;

        const originalTitle = favoriteGifs.find(gif => gif.key === gifKey)?.title;
        if (await saveLibrary(latest =>
            setLibraryGifTitle(latest, gifKey, title, originalTitle ?? "")
        )) {
            setEditingGifKey(undefined);
            setGifTitleDraft("");
        }
    }

    async function removeFavorite(gif: FavoriteGif) {
        setSaving(true);
        const accountId = accountIdRef.current;
        if (!accountId || !isGifVaultAccountCurrent(accountId)) {
            setSaving(false);
            showToast({ text: "The Discord account changed. Try again.", variant: "critical" });
            return;
        }
        let removedLibrary: GifLibraryData;
        try {
            const snapshot = await getAccountScopedData<GifLibraryData>(DATA_KEY, DATA_KEY, accountId);
            removedLibrary = readLibraryData(snapshot.value);
        } catch (error) {
            logger.error("Failed to snapshot GIF Vault metadata before favorite removal", error);
            setSaving(false);
            showToast({ text: "Failed to read GIF Vault metadata. Try again.", variant: "critical" });
            return;
        }
        try {
            await UserSettingsActionCreators.FrecencyUserSettingsActionCreators.updateAsync(
                "favoriteGifs",
                current => {
                    const pinnedAccountId = accountIdRef.current;
                    if (!pinnedAccountId || !isGifVaultAccountCurrent(pinnedAccountId))
                        throw new DOMException("The Discord account changed.", "AbortError");
                    if (!isRecord(current) || !isRecord(current.gifs))
                        throw new Error("Discord's favorite GIF settings are unavailable.");
                    delete current.gifs[gif.key];
                },
                0,
                (error: unknown) => {
                    logger.error("Discord failed to save a GIF Vault favorite removal", error);
                    if (!accountId || !isGifVaultAccountCurrent(accountId))
                        return;
                    void (async () => {
                        await updateAccountScopedData(
                            DATA_KEY,
                            old => {
                                const latest = readLibraryData(old);
                                const assignments = Object.assign(Object.create(null), latest.assignments);
                                const titleOverrides = Object.assign(Object.create(null), latest.titleOverrides);
                                const folderAssignmentsById = Object.assign(
                                    Object.create(null),
                                    latest.folderAssignmentsById,
                                );
                                if (!intentionalGifAssignmentChangesRef.current.has(gif.key)) {
                                    const latestAssignment = latest.assignments[gif.key];
                                    if (!latestAssignment?.length) {
                                        const recoveredFolders = (removedLibrary.assignments[gif.key] ?? [])
                                            .map(folder => renamedFolderNamesRef.current.get(folder) ?? folder)
                                            .filter(folder =>
                                                !deletedFolderNamesRef.current.has(folder) &&
                                                latest.folders.includes(folder),
                                            );
                                        if (recoveredFolders.length) {
                                            assignments[gif.key] = [...new Set(recoveredFolders)];
                                            const stable = latest.folderIds ?? {};
                                            const recoveredIds = recoveredFolders
                                                .map(folder => stable[folder])
                                                .filter((id): id is string => !!id);
                                            if (recoveredIds.length)
                                                folderAssignmentsById[gif.key] = [...new Set(recoveredIds)];
                                        }
                                    }
                                } else if (!latest.assignments[gif.key]?.length) {
                                    delete assignments[gif.key];
                                    delete folderAssignmentsById[gif.key];
                                }
                                const recoveredTitle = removedLibrary.titleOverrides[gif.key];
                                if (!intentionalGifTitleChangesRef.current.has(gif.key) &&
                                    !Object.hasOwn(latest.titleOverrides, gif.key) &&
                                    recoveredTitle)
                                    titleOverrides[gif.key] = recoveredTitle;
                                return {
                                    ...latest,
                                    assignments,
                                    titleOverrides,
                                    folderAssignmentsById,
                                };
                            },
                            accountId,
                        );
                        const recovered = await getAccountScopedData<GifLibraryData>(DATA_KEY, DATA_KEY, accountId);
                        const recoveredLibrary = readLibraryData(recovered.value);
                        if (accountId === accountIdRef.current) {
                            cacheGifVaultFolders(recoveredLibrary.folders, accountId);
                            setLibrary(recoveredLibrary);
                        }
                        showToast({
                            text: "Discord could not save the favorite removal. The GIF may return after reconnecting; GIF Vault recovered the removed item's metadata.",
                            variant: "critical",
                        });
                    })().catch(recoveryError => {
                        logger.error("Failed to recover GIF Vault metadata after favorite removal failure", recoveryError);
                    });
                },
            );
        } catch (error) {
            logger.error("Failed to remove a favorite GIF", error);
            showToast({
                text: "Failed to remove the GIF from favorites. Check the Vencord console for details.",
                variant: "critical",
            });
            setSaving(false);
            return;
        }

        try {
            if (!accountId || !isGifVaultAccountCurrent(accountId))
                throw new Error("The Discord account changed.");
            let nextLibrary: GifLibraryData | undefined;
            await updateAccountScopedData<GifLibraryData>(
                DATA_KEY,
                old => {
                    const latest = readLibraryData(old);
                    nextLibrary = removeLibraryGifMetadata(latest, gif.key);
                    return nextLibrary;
                },
                accountId,
            );
            if (!nextLibrary) throw new Error("GIF Vault metadata mutation did not commit.");
            cacheGifVaultFolders(nextLibrary.folders, accountId);
            setLibrary(nextLibrary);
            showToast({ text: "GIF removed from favorites.", variant: "success" });
        } catch (error) {
            logger.error(
                "Removed a favorite GIF but failed to clear its GIF Vault metadata",
                error,
            );
            setLoadError(true);
            showToast({
                text: "The GIF was removed from favorites, but its GIF Vault data could not be cleared.",
                variant: "critical",
            });
        } finally {
            setSaving(false);
            if (editingGifKey === gif.key) {
                setEditingGifKey(undefined);
                setGifTitleDraft("");
            }
        }
    }

    function confirmRemoveFavorite(gif: FavoriteGif) {
        void confirmAction({
            title: `Remove ${gif.title} from favorites?`,
            subtitle: "This removes the GIF from your Discord favorites and cannot be undone here.",
            confirmText: "Remove favorite",
            onConfirm: () => removeFavorite(gif),
        }).catch(error => {
            logger.error("Failed to confirm favorite GIF removal", error);
            showToast({
                text: "Failed to remove the GIF from favorites. Check the Vencord console for details.",
                variant: "critical",
            });
        });
    }

    function createFolder() {
        const name = newFolder.trim();
        if (
            !name ||
            name.length > 32 ||
            name.toLocaleLowerCase() === UNFILED.toLocaleLowerCase() ||
            name.toLocaleLowerCase() === ALL.toLocaleLowerCase()
        ) return;
        void saveLibrary(latest => createLibraryFolder(latest, name)).then(saved => {
            if (saved) setNewFolder("");
        });
    }

    async function deleteFolder(name: string) {
        const saved = await saveLibrary(latest =>
            deleteLibraryFolder(latest, name)
        );
        if (saved) {
            if (folderFilter === name) setFolderFilter("");
            const remainingFilters = selectedFolders.filter(folder => folder !== name);
            if (remainingFilters.length !== selectedFolders.length) {
                setSelectedFolders(remainingFilters);
                if (!remainingFilters.length) setExactFolderMatch(false);
            }
        }
    }

    function confirmDeleteFolder(name: string) {
        void confirmAction({
            title: `Delete ${name} folder?`,
            subtitle: "This removes the folder and its assignments. GIFs keep any other folder assignments.",
            confirmText: "Delete folder",
            onConfirm: () => deleteFolder(name),
        }).catch(error => {
            logger.error("Failed to confirm GIF Vault folder deletion", error);
            showToast({
                text: "Failed to delete the folder. Check the Vencord console for details.",
                variant: "critical",
            });
        });
    }

    function reorderFolders(source: string, target: string) {
        const sourceIndex = library.folders.indexOf(source);
        const targetIndex = library.folders.indexOf(target);
        if (saving || sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return;

        void saveLibrary(latest =>
            reorderLibraryFolder(latest, source, target)
        );
    }

    function clearFolderDrag() {
        setDraggedFolder(undefined);
        setDragOverFolder(undefined);
    }

    function beginFolderDrag(event: ReactPointerEvent<HTMLDivElement>, folder: string) {
        if (
            !library.folders.includes(folder) ||
            saving ||
            editingFolder === folder ||
            event.button !== 0 ||
            !event.isPrimary
        )
            return;

        folderDragCleanupRef.current?.();
        const { pointerId, clientX: startX, clientY: startY } = event;
        let isDragging = false;
        let pointerX = startX;
        let pointerY = startY;
        let animationFrame: number | undefined;

        function getFolderAtPoint(clientX: number, clientY: number) {
            const element = document.elementFromPoint(clientX, clientY);
            if (!(element instanceof Element)) return;
            const tab = element.closest<HTMLElement>("[data-vc-gif-vault-folder]");
            const name = tab?.dataset.vcGifVaultFolder;
            if (!tab || !name || !library.folders.includes(name)) return;
            return name;
        }

        function cleanup() {
            window.removeEventListener("pointermove", onPointerMove);
            window.removeEventListener("pointerup", onPointerUp);
            window.removeEventListener("pointercancel", onPointerCancel);
            if (animationFrame !== undefined) window.cancelAnimationFrame(animationFrame);
            if (folderDragCleanupRef.current === cleanup) folderDragCleanupRef.current = null;
        }

        function autoScroll() {
            animationFrame = undefined;
            if (!isDragging) return;

            const folderTabs = vaultRef.current?.querySelector<HTMLElement>(
                ".vc-gif-vault-folderTabs",
            );
            if (folderTabs) {
                const bounds = folderTabs.getBoundingClientRect();
                const edgeSize = Math.min(56, bounds.width / 3);
                const maxScroll = folderTabs.scrollWidth - folderTabs.clientWidth;
                let direction = 0;
                let distanceFromEdge = 0;

                if (pointerX >= bounds.left && pointerX <= bounds.right) {
                    if (pointerX < bounds.left + edgeSize && folderTabs.scrollLeft > 0) {
                        direction = -1;
                        distanceFromEdge = pointerX - bounds.left;
                    } else if (
                        pointerX > bounds.right - edgeSize &&
                        folderTabs.scrollLeft < maxScroll
                    ) {
                        direction = 1;
                        distanceFromEdge = bounds.right - pointerX;
                    }
                }

                if (direction) {
                    const speed = Math.ceil((1 - distanceFromEdge / edgeSize) * 18);
                    folderTabs.scrollLeft += direction * speed;
                    setDragOverFolder(getFolderAtPoint(pointerX, pointerY));
                    animationFrame = window.requestAnimationFrame(autoScroll);
                }
            }
        }

        function finish(pointerEvent: PointerEvent, commit: boolean) {
            if (pointerEvent.pointerId !== pointerId) return;
            if (isDragging) {
                if (commit) {
                    const target = getFolderAtPoint(pointerEvent.clientX, pointerEvent.clientY);
                    if (target) reorderFolders(folder, target);
                }
                suppressFolderClickRef.current = true;
                window.setTimeout(() => {
                    suppressFolderClickRef.current = false;
                }, 0);
            }
            clearFolderDrag();
            cleanup();
        }

        function onPointerMove(pointerEvent: PointerEvent) {
            if (pointerEvent.pointerId !== pointerId) return;
            pointerX = pointerEvent.clientX;
            pointerY = pointerEvent.clientY;
            if (!isDragging) {
                if (Math.hypot(pointerEvent.clientX - startX, pointerEvent.clientY - startY) < 6)
                    return;
                isDragging = true;
                setDraggedFolder(folder);
            }
            pointerEvent.preventDefault();
            setDragOverFolder(getFolderAtPoint(pointerEvent.clientX, pointerEvent.clientY));
            if (animationFrame === undefined)
                animationFrame = window.requestAnimationFrame(autoScroll);
        }

        function onPointerUp(pointerEvent: PointerEvent) {
            finish(pointerEvent, true);
        }

        function onPointerCancel(pointerEvent: PointerEvent) {
            finish(pointerEvent, false);
        }

        folderDragCleanupRef.current = cleanup;
        window.addEventListener("pointermove", onPointerMove, { passive: false });
        window.addEventListener("pointerup", onPointerUp);
        window.addEventListener("pointercancel", onPointerCancel);
    }

    function beginRenameFolder(name: string) {
        setEditingFolder(name);
        setFolderNameDraft(name);
    }

    async function renameFolder(oldName: string) {
        const newName = folderNameDraft.trim();
        if (
            !newName ||
            newName.length > 32 ||
            newName.toLocaleLowerCase() === UNFILED.toLocaleLowerCase() ||
            newName.toLocaleLowerCase() === ALL.toLocaleLowerCase() ||
            library.folders.some(
                folder =>
                    folder !== oldName &&
                    folder.toLocaleLowerCase() === newName.toLocaleLowerCase(),
            )
        )
            return;

        const saved = await saveLibrary(latest =>
            renameLibraryFolder(latest, oldName, newName)
        );
        if (saved) {
            if (folderFilter === oldName) setFolderFilter(newName);
            setSelectedFolders(
                selectedFolders.map(folder => (folder === oldName ? newName : folder)),
            );
            setEditingFolder(undefined);
            setFolderNameDraft("");
        }
    }

    function toggleFolderFilter(name: string) {
        const nextFolders = selectedFolders.includes(name)
            ? selectedFolders.filter(folder => folder !== name)
            : [...selectedFolders, name];
        setFolderFilter("");
        setSelectedFolders(nextFolders);
        if (!nextFolders.length) setExactFolderMatch(false);
    }

    const newFolderName = newFolder.trim().toLocaleLowerCase();
    const canCreateFolder =
        newFolderName &&
        newFolder.trim().length <= 32 &&
        newFolderName !== UNFILED.toLocaleLowerCase() &&
        newFolderName !== ALL.toLocaleLowerCase() &&
        !library.folders.some(folder => folder.toLocaleLowerCase() === newFolderName);
    const canRenameFolder =
        folderNameDraft.trim() &&
        folderNameDraft.trim().length <= 32 &&
        folderNameDraft.trim().toLocaleLowerCase() !== UNFILED.toLocaleLowerCase() &&
        folderNameDraft.trim().toLocaleLowerCase() !== ALL.toLocaleLowerCase() &&
        !library.folders.some(
            folder =>
                folder !== editingFolder &&
                folder.toLocaleLowerCase() === folderNameDraft.trim().toLocaleLowerCase(),
        );
    const chunkSize = Math.max(1, Math.ceil(18 / columns));
    const randomDisplayGif = randomGif
        ? (titledGifs.find(gif => gif.key === randomGif.key) ?? randomGif)
        : undefined;
    return (
        <Modal
            {...modalProps}
            title={
                <div className="vc-gif-vault-modalTitle">
                    <span>GIF Vault</span>
                    <button
                        type="button"
                        className="vc-gif-vault-maximizeButton"
                        aria-label={maximized ? "Restore GIF Vault size" : "Maximize GIF Vault"}
                        aria-pressed={maximized}
                        onClick={() => setMaximized(value => !value)}
                    >
                        <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24">
                            {maximized ? (
                                <path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3M3 16h3a2 2 0 0 1 2 2v3m13-5h-3a2 2 0 0 0-2 2v3" />
                            ) : (
                                <path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3m8 0h3a2 2 0 0 0 2-2v-3" />
                            )}
                        </svg>
                        {maximized ? "Restore" : "Maximize"}
                    </button>
                </div>
            }
            size={maximized ? "xxl" : "xl"}
            actions={[{ text: "Done", variant: "secondary", onClick: modalProps.onClose }]}
        >
            <div
                ref={vaultRef}
                className={`vc-gif-vault vc-gif-vault-${library.layoutSize}${maximized ? " vc-gif-vault-maximized" : ""}`}
            >
                {loadError && (
                    <div className="vc-gif-vault-notice" role="alert">
                        Some GIF Vault data could not be loaded or saved. Check the Vencord console
                        for details.
                        <Button
                            variant="secondary"
                            onClick={() => setLoadAttempt(value => value + 1)}
                            disabled={claimingLegacyData}
                        >
                            Retry loading
                        </Button>
                    </div>
                )}
                {legacyMigrationLabels.length > 0 && (
                    <div className="vc-gif-vault-notice" role="status">
                        Legacy GIF Vault {legacyMigrationLabels.join(", ")} data is available, but
                        its account ownership is ambiguous. Existing data is preserved. Confirm
                        which account owns it before recovery.
                        <Button
                            variant="secondary"
                            onClick={confirmClaimLegacyData}
                            disabled={claimingLegacyData}
                        >
                            {claimingLegacyData ? "Recovering..." : "Recover for this account"}
                        </Button>
                    </div>
                )}

                <section className="vc-gif-vault-random">
                    <div className="vc-gif-vault-randomPreview">
                        {randomDisplayGif ? (
                            <button
                                type="button"
                                className="vc-gif-vault-fullscreenPreview"
                                aria-label={`View ${randomDisplayGif.title} fullscreen`}
                                title="View fullscreen"
                                onClick={() => void openFullscreenPreview(randomDisplayGif)}
                            >
                                <GifSelectedPreview
                                    gif={randomDisplayGif}
                                    accountId={accountIdRef.current}
                                />
                            </button>
                        ) : (
                            <div className="vc-gif-vault-previewPlaceholder" aria-hidden="true">
                                GIF
                            </div>
                        )}
                        <div className="vc-gif-vault-randomInfo">
                            <h3>Random GIF</h3>
                            {randomDisplayGif ? (
                                <>
                                    <strong>{randomDisplayGif.title}</strong>
                                    <span className="vc-gif-vault-folderLabel">
                                        {library.assignments[randomDisplayGif.key]?.join(", ") ||
                                            UNFILED}
                                    </span>
                                </>
                            ) : (
                                <span className="vc-gif-vault-empty">
                                    {favoriteGifs.length
                                        ? "Pick a favorite to preview."
                                        : "Favorite some GIFs in Discord to get started."}
                                </span>
                            )}
                            <div className="vc-gif-vault-actions">
                                <Button
                                    variant="secondary"
                                    onClick={rollRandom}
                                    disabled={!favoriteGifs.length}
                                >
                                    {randomDisplayGif ? "Reroll" : "Pick a favorite"}
                                </Button>
                                <Button
                                    variant="primary"
                                    onClick={sendRandomGif}
                                    disabled={!randomGif || sendingGif}
                                >
                                    {sendingGif
                                        ? "Sending..."
                                        : pendingReply
                                          ? "Send as reply"
                                          : "Send to chat"}
                                </Button>
                            </div>
                        </div>
                    </div>
                </section>

                <section className="vc-gif-vault-library">
                    <div className="vc-gif-vault-libraryHeading">
                        <div>
                            <h3>Your favorites</h3>
                            <span>
                                {favoriteGifs.length} GIF{favoriteGifs.length === 1 ? "" : "s"}{" "}
                                saved in Discord
                            </span>
                        </div>
                        <div className="vc-gif-vault-libraryActions">
                            <div
                                className="vc-gif-vault-layoutOptions"
                                role="group"
                                aria-label="GIF tile size"
                            >
                                {(Object.keys(TILE_SIZES) as GifTileSize[]).map(size => (
                                    <button
                                        key={size}
                                        type="button"
                                        className={
                                            library.layoutSize === size
                                                ? "vc-gif-vault-layoutSelected"
                                                : ""
                                        }
                                        aria-pressed={library.layoutSize === size}
                                        title={`${TILE_SIZES[size].label} GIF tiles`}
                                        onClick={() =>
                                            void saveLibrary(latest =>
                                                setLibraryLayoutSize(latest, size)
                                            )
                                        }
                                        disabled={saving}
                                    >
                                        <TileSizeIcon size={size} />
                                        {TILE_SIZES[size].label}
                                    </button>
                                ))}
                            </div>
                            <div className="vc-gif-vault-createFolder">
                                <TextInput
                                    value={newFolder}
                                    onChange={setNewFolder}
                                    placeholder="New folder name"
                                    maxLength={32}
                                />
                                <Button
                                    variant="secondary"
                                    onClick={createFolder}
                                    disabled={!canCreateFolder || saving}
                                >
                                    Add folder
                                </Button>
                            </div>
                        </div>
                    </div>
                    <div className="vc-gif-vault-libraryTools">
                        <TextInput
                            value={search}
                            onChange={setSearch}
                            placeholder="Search by title or source"
                            aria-label="Search favorite GIFs"
                        />
                        <div className="vc-gif-vault-sortWrapper">
                            <SearchableSelect
                                className="vc-gif-vault-sort"
                                value={sortOrder}
                                placeholder="Sort favorites"
                                options={[
                                    { label: "Newest added", value: "added-newest" },
                                    { label: "Oldest added", value: "added-oldest" },
                                    { label: "Title A–Z", value: "title-asc" },
                                    { label: "Title Z–A", value: "title-desc" },
                                ]}
                                onChange={value => {
                                    if (typeof value === "string" && isGifSortOrder(value)) {
                                        setSortOrder(value);
                                        const accountId = accountIdRef.current;
                                        if (accountId && isGifVaultAccountCurrent(accountId)) {
                                            void setAccountScopedData(
                                                SORT_KEY,
                                                value,
                                                accountId,
                                            ).catch(error => {
                                                logger.error(
                                                    "Failed to save GIF Vault sort preference",
                                                    error,
                                                );
                                            });
                                        }
                                    }
                                }}
                                closeOnSelect
                                maxVisibleItems={4}
                            />
                        </div>
                        {library.folders.length > 0 && (
                            <details className="vc-gif-vault-folderFilter">
                                <summary>
                                    <span>Filter folders</span>
                                    <span className="vc-gif-vault-folderFilterCount">
                                        {selectedFolders.length
                                            ? `${selectedFolders.length} selected`
                                            : folderFilter
                                              ? "Tab active"
                                              : "Any"}
                                    </span>
                                </summary>
                                <div className="vc-gif-vault-folderFilterPanel">
                                    <div className="vc-gif-vault-folderFilterHeading">
                                        <strong>Match GIFs in every selected folder</strong>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                setFolderFilter("");
                                                setSelectedFolders([]);
                                                setExactFolderMatch(false);
                                            }}
                                            disabled={!selectedFolders.length && !folderFilter}
                                        >
                                            Clear
                                        </button>
                                    </div>
                                    <div className="vc-gif-vault-folderFilterOptions">
                                        {library.folders.map(folder => (
                                            <button
                                                key={folder}
                                                type="button"
                                                className={`vc-gif-vault-folderFilterOption${selectedFolders.includes(folder) ? " vc-gif-vault-folderFilterOptionSelected" : ""}`}
                                                onClick={() => toggleFolderFilter(folder)}
                                                aria-pressed={selectedFolders.includes(folder)}
                                            >
                                                <span aria-hidden="true">
                                                    {selectedFolders.includes(folder) ? "✓" : ""}
                                                </span>
                                                {folder}
                                            </button>
                                        ))}
                                    </div>
                                    <label className="vc-gif-vault-folderFilterExact">
                                        <input
                                            type="checkbox"
                                            checked={exactFolderMatch}
                                            onChange={event =>
                                                setExactFolderMatch(event.currentTarget.checked)
                                            }
                                            disabled={!selectedFolders.length}
                                        />
                                        <span>Only these folders</span>
                                    </label>
                                    <p>
                                        {selectedFolders.length
                                            ? exactFolderMatch
                                                ? "GIFs in any additional folder are excluded."
                                                : "GIFs may also be in other folders."
                                            : "Choose folders here; tabs are quick filters."}
                                    </p>
                                </div>
                            </details>
                        )}
                        <span className="vc-gif-vault-count">
                            {filteredGifs.length} GIF{filteredGifs.length === 1 ? "" : "s"}
                        </span>
                    </div>
                    <ScrollerThin
                        className="vc-gif-vault-folderTabs"
                        orientation="horizontal"
                        fade={false}
                    >
                        <div
                            className="vc-gif-vault-folderTabList"
                            aria-label="Filter GIFs by folder"
                        >
                            {[
                                { label: "All", value: "", count: favoriteGifs.length },
                                {
                                    label: UNFILED,
                                    value: UNFILED,
                                    count: folderCounts.get(UNFILED) ?? 0,
                                },
                                ...library.folders.map(folder => ({
                                    label: folder,
                                    value: folder,
                                    count: folderCounts.get(folder) ?? 0,
                                })),
                            ].map(folder => (
                                <div
                                    key={folder.value || "all"}
                                    className={`vc-gif-vault-folderTab${library.folders.includes(folder.value) ? " vc-gif-vault-folderTabReorderable" : ""}${folderFilter === folder.value ? " vc-gif-vault-folderTabSelected" : ""}${draggedFolder === folder.value ? " vc-gif-vault-folderTabDragging" : ""}${dragOverFolder === folder.value ? " vc-gif-vault-folderTabDropTarget" : ""}`}
                                    data-vc-gif-vault-folder={
                                        library.folders.includes(folder.value)
                                            ? folder.value
                                            : undefined
                                    }
                                    onPointerDown={event => beginFolderDrag(event, folder.value)}
                                    onClickCapture={event => {
                                        if (!suppressFolderClickRef.current) return;
                                        event.preventDefault();
                                        event.stopPropagation();
                                        suppressFolderClickRef.current = false;
                                    }}
                                >
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setFolderFilter(folder.value);
                                            setSelectedFolders([]);
                                            setExactFolderMatch(false);
                                        }}
                                        aria-pressed={
                                            folderFilter === folder.value &&
                                            selectedFolders.length === 0
                                        }
                                        title={`Show ${folder.label} GIFs`}
                                    >
                                        <span>{folder.label}</span>
                                        <span className="vc-gif-vault-folderCount">
                                            {folder.count}
                                        </span>
                                    </button>
                                    {library.folders.includes(folder.value) &&
                                        (editingFolder === folder.value ? (
                                            <>
                                                <TextInput
                                                    value={folderNameDraft}
                                                    onChange={setFolderNameDraft}
                                                    placeholder="Folder name"
                                                    maxLength={32}
                                                    inputClassName="vc-gif-vault-renameInput"
                                                />
                                                <button
                                                    type="button"
                                                    className="vc-gif-vault-folderAction"
                                                    aria-label={`Save ${folder.label} folder name`}
                                                    onClick={() => renameFolder(folder.value)}
                                                    disabled={!canRenameFolder || saving}
                                                >
                                                    ✓
                                                </button>
                                                <button
                                                    type="button"
                                                    className="vc-gif-vault-folderAction"
                                                    aria-label="Cancel folder rename"
                                                    onClick={() => setEditingFolder(undefined)}
                                                    disabled={saving}
                                                >
                                                    ×
                                                </button>
                                            </>
                                        ) : (
                                            <button
                                                type="button"
                                                className="vc-gif-vault-folderAction"
                                                aria-label={`Rename ${folder.label} folder`}
                                                title={`Rename ${folder.label}`}
                                                onClick={() => beginRenameFolder(folder.value)}
                                                disabled={saving}
                                            >
                                                ✎
                                            </button>
                                        ))}
                                    {library.folders.includes(folder.value) && (
                                        <button
                                            type="button"
                                            className="vc-gif-vault-deleteFolder"
                                            aria-label={`Delete ${folder.label} folder`}
                                            title={`Delete ${folder.label} folder`}
                                            onClick={() => confirmDeleteFolder(folder.value)}
                                            disabled={saving}
                                        >
                                            ×
                                        </button>
                                    )}
                                </div>
                            ))}
                        </div>
                    </ScrollerThin>

                    {!loaded ? (
                        <p className="vc-gif-vault-empty">Loading your GIF folders…</p>
                    ) : filteredGifs.length ? (
                        <div className="vc-gif-vault-gridScroller" ref={gridRef}>
                            <ListScrollerThin
                                key={`${sortOrder}:${columns}:${library.layoutSize}:${search}:${folderFilter}:${selectedFolders.join(",")}:${exactFolderMatch}`}
                                className="vc-gif-vault-gridScrollerInner"
                                innerClassName="vc-gif-vault-gridContent"
                                sections={[gifRows.length]}
                                sectionHeight={0}
                                rowHeight={rowHeight}
                                chunkSize={chunkSize}
                                paddingTop={0}
                                paddingBottom={0}
                                style={{ overflowAnchor: "none" }}
                                getAnchorId={({ section, row }) => `${section}:${row}`}
                                renderSection={() => null}
                                renderRow={({ row }) => (
                                    <div
                                        key={`gif-row-${row}`}
                                        className="vc-gif-vault-gridRow"
                                        style={{
                                            gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
                                            height: maximized ? rowHeight : undefined,
                                        }}
                                    >
                                        {gifRows[row].map(gif => (
                                            <GifVaultCard
                                                key={gif.key}
                                                gif={gif}
                                                accountId={accountIdRef.current}
                                                assignedFolders={library.assignments[gif.key] ?? []}
                                                folders={library.folders}
                                                selected={randomGif?.key === gif.key}
                                                saving={saving}
                                                editing={editingGifKey === gif.key}
                                                titleDraft={gifTitleDraft}
                                                onPreview={() => setRandomGif(gif)}
                                                onToggleFolder={folder => {
                                                    assignFolders(
                                                        gif.key,
                                                        folder === "" ? undefined : folder,
                                                    );
                                                }}
                                                onTitleDraftChange={setGifTitleDraft}
                                                onStartRename={() => {
                                                    setEditingGifKey(gif.key);
                                                    setGifTitleDraft(gif.title);
                                                }}
                                                onSaveRename={() => saveGifTitle(gif.key)}
                                                onCancelRename={() => {
                                                    setEditingGifKey(undefined);
                                                    setGifTitleDraft("");
                                                }}
                                                onDelete={() => confirmRemoveFavorite(gif)}
                                            />
                                        ))}
                                    </div>
                                )}
                            />
                        </div>
                    ) : (
                        <p className="vc-gif-vault-empty">
                            {favoriteGifs.length
                                ? "No favorites match these filters."
                                : "Your Discord GIF favorites will appear here."}
                        </p>
                    )}
                </section>
            </div>
        </Modal>
    );
}

export const SafeGifVaultModal = ErrorBoundary.wrap(
    (props: { channelId: string; modalProps: RenderModalProps }) => <GifVaultModal {...props} />,
    { noop: false },
);
