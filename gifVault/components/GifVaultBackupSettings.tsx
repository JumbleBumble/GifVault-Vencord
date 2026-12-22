/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { Paragraph } from "@components/Paragraph";
import { confirmAction } from "@utils/discord";
import {
    showToast,
    useEffect,
    useRef,
    UserStore,
    useState,
    useStateFromStores,
} from "@webpack/common";

import {
    type FileSystemDirectoryHandleWithPermission,
    type GifFavoriteCompressionProgress,
    type GifFavoritePreviewMigrationProgress,
    type GifFolderDirectory,
    type GifFolderExportProgress,
    type GifFolderRestoreProgress,
    type GifVaultFfmpegSetupProgress,
    type GifVaultFfmpegStatus,
    isGifFolderManifest,
    PREVIEW_MIGRATION_KEY,
    RESTORE_CHANNEL_KEY,
    type WindowWithDirectoryPicker,
} from "../data/types";
import { logger } from "../logger";
import { Native } from "../nativeApi";
import { getAccountScopedData, setAccountScopedData } from "../services/accountStorage";
import {
    exportFavoriteGifsToFolder,
    exportFavoriteGifsToNativeFolder,
    exportGifVaultBackup,
    importGifVaultBackup,
    removeUnavailableFavorite,
} from "../services/backup";
import {
    cancelGifVaultOperation,
    finishGifVaultOperation,
    getGifVaultOperation,
    getGifVaultOperationProgressSnapshot,
    type GifVaultOperationKind,
    type GifVaultOperationState,
    isGifVaultOperationCancelRequested,
    isGifVaultOperationCurrent,
    markGifVaultOperationFinalizing,
    reconcileGifVaultOperationAccount,
    resumeGifVaultOperationCancellation,
    startGifVaultOperation,
    subscribeGifVaultOperation,
    updateGifVaultOperation,
} from "../services/operationManager";
import {
    compressGifFavorites,
    getGifFavoritesWithoutDiscordPreview,
    getGifRestoreDestinationError,
    migrateGifFavoritePreviews,
    preflightGifFavoriteCompression,
    readGifFolderManifest,
    restoreGifFolder,
} from "../services/restore";
import { createSelectedGifFolderFileDirectory } from "../services/restoreFiles";
import {
    askAboutExpiredGifUploads,
    askAboutIndeterminateGifUpload,
    askAboutUnresolvedGifUpload,
    askForGifDownloadConfiguration,
    askForGifFavoritePreviewMigration,
    askForGifFavoriteCompression,
    askForGifRestoreChannel,
    closeGifVaultRestoreDialogs,
    type GifDownloadConfiguration,
} from "./GifRestoreDialogs";

function formatBytes(bytes: number) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function getPreviewMigrationProgressText(progress: GifFavoritePreviewMigrationProgress) {
    const currentItem = `${progress.completed + 1} of ${progress.total}`;
    const title = progress.currentTitle ? `: ${progress.currentTitle}` : "";
    switch (progress.phase) {
        case "configuring":
            return `Preparing to migrate ${progress.total} favorites…`;
        case "preparing":
            return `Preparing favorite ${currentItem}${title}…`;
        case "downloading":
            return `Downloading ${currentItem}${title}…`;
        case "uploading":
            return `Uploading favorite ${currentItem} to Discord…`;
        case "replacing":
            return `Replacing favorite ${currentItem}; cancellation takes effect after this update.`;
        case "complete":
            return `Finished: ${progress.migrated} migrated, ${progress.failed} failed.`;
        case "cancelled":
            return `Cancelled: ${progress.migrated} migrated, ${progress.failed} failed.`;
        case "error":
            return `Migration incomplete: ${progress.migrated} migrated, ${progress.failed} failed.`;
    }
}

export const GifVaultBackupSettings = ErrorBoundary.wrap(
    () => {
        const inputRef = useRef<HTMLInputElement>(null);
        const restoreInputRef = useRef<HTMLInputElement>(null);
        const restoreInputOperationRef = useRef<GifVaultOperationState | undefined>(undefined);
        const [busy, setBusy] = useState(false);
        const [operationKind, setOperationKind] = useState<GifVaultOperationKind>();
        const [compressDownloadedMedia, setCompressDownloadedMedia] = useState(false);
        const [compressExistingBackups, setCompressExistingBackups] = useState(false);
        const [removeUnavailableFavorites, setRemoveUnavailableFavorites] = useState(false);
        const [downloadTargetMb, setDownloadTargetMb] = useState(5);
        const [allowDownloadFpsReduction, setAllowDownloadFpsReduction] = useState(false);
        const [exportProgress, setExportProgress] = useState<GifFolderExportProgress>();
        const [restoreProgress, setRestoreProgress] = useState<GifFolderRestoreProgress>();
        const [compressionProgress, setCompressionProgress] =
            useState<GifFavoriteCompressionProgress>();
        const [previewMigrationProgress, setPreviewMigrationProgress] =
            useState<GifFavoritePreviewMigrationProgress>();
        const [previewMigrationComplete, setPreviewMigrationComplete] = useState<boolean>();
        const [ffmpegStatus, setFfmpegStatus] = useState<GifVaultFfmpegStatus>();
        const [ffmpegSetupProgress, setFfmpegSetupProgress] =
            useState<GifVaultFfmpegSetupProgress>();
        const accountId = useStateFromStores([UserStore], () => UserStore.getCurrentUser()?.id);

        useEffect(() => {
            let active = true;
            setPreviewMigrationComplete(undefined);
            if (!accountId) return;
            void getAccountScopedData<boolean>(
                PREVIEW_MIGRATION_KEY,
                PREVIEW_MIGRATION_KEY,
                accountId,
            )
                .then(({ value }) => {
                    if (active) setPreviewMigrationComplete(value === true);
                })
                .catch(error => {
                    logger.error("Failed to check GIF Vault preview migration status", error);
                    if (active)
                        showToast({
                            text: "Could not check GIF Vault preview migration status.",
                            variant: "critical",
                        });
                });
            return () => {
                active = false;
            };
        }, [accountId]);

        useEffect(() => {
            if (!Native) return;
            let active = true;
            void Native.getFfmpegStatus()
                .then(status => {
                    if (active) setFfmpegStatus(status);
                })
                .catch(error =>
                    logger.error("Failed to check the GIF Vault FFmpeg installation", error),
                );
            return () => {
                active = false;
            };
        }, []);

        useEffect(() => {
            if (!reconcileGifVaultOperationAccount()) {
                const pending = restoreInputOperationRef.current;
                const operation = getGifVaultOperation();
                restoreInputOperationRef.current = undefined;
                if (pending) finishGifVaultOperation(pending.id);
                closeGifVaultRestoreDialogs(operation?.accountId ?? pending?.accountId);
            }
        }, [accountId]);

        useEffect(() => {
            const unsubscribe = subscribeGifVaultOperation(operation => {
                if (!operation) {
                    setBusy(false);
                    setOperationKind(undefined);
                    restoreInputOperationRef.current = undefined;
                    const snapshot = getGifVaultOperationProgressSnapshot();
                    setExportProgress(snapshot?.exportProgress);
                    setRestoreProgress(snapshot?.restoreProgress);
                    setCompressionProgress(snapshot?.compressionProgress);
                    setPreviewMigrationProgress(snapshot?.previewMigrationProgress);
                    setFfmpegSetupProgress(snapshot?.ffmpegSetupProgress);
                    return;
                }
                setBusy(true);
                setOperationKind(operation.kind);
                setExportProgress(operation.exportProgress);
                setRestoreProgress(operation.restoreProgress);
                setCompressionProgress(operation.compressionProgress);
                setPreviewMigrationProgress(operation.previewMigrationProgress);
                setFfmpegSetupProgress(operation.ffmpegSetupProgress);
            });
            return () => {
                unsubscribe();
            };
        }, []);

        useEffect(
            () => () => {
                const pending = restoreInputOperationRef.current;
                restoreInputOperationRef.current = undefined;
                if (pending) {
                    cancelGifVaultOperation(pending.id);
                    finishGifVaultOperation(pending.id);
                }
            },
            [],
        );

        async function exportBackup() {
            setExportProgress(undefined);
            const operation = startGifVaultOperation("export");
            if (!operation) {
                showToast({
                    text: "Another GIF Vault operation is already in progress.",
                    variant: "critical",
                });
                return;
            }
            try {
                await exportGifVaultBackup(operation.accountId);
                showToast({ text: "GIF Vault backup exported.", variant: "success" });
            } catch (error) {
                logger.error("Failed to export GIF Vault backup", error);
                showToast({ text: "Failed to export the GIF Vault backup.", variant: "critical" });
            } finally {
                finishGifVaultOperation(operation.id);
            }
        }

        async function restoreFromDirectory(
            directory: GifFolderDirectory,
            operation: GifVaultOperationState,
        ) {
            if (!isGifVaultOperationCurrent(operation.id)) {
                throw new DOMException("The Discord account or operation changed.", "AbortError");
            }
            const initialProgress: GifFolderRestoreProgress = {
                completed: 0,
                total: 0,
                phase: "preparing",
            };
            setRestoreProgress(initialProgress);
            const { controller } = operation;
            updateGifVaultOperation(operation.id, { restoreProgress: initialProgress });

            try {
                const manifest = await readGifFolderManifest(directory);
                if (!isGifVaultOperationCurrent(operation.id))
                    throw new DOMException(
                        "The Discord account or operation changed.",
                        "AbortError",
                    );
                let uploadExpired = false;
                let channelId: string | undefined;

                if (isGifFolderManifest(manifest?.manifest)) {
                    uploadExpired = await askAboutExpiredGifUploads(operation.accountId);
                    if (!isGifVaultOperationCurrent(operation.id))
                        throw new DOMException(
                            "The Discord account or operation changed.",
                            "AbortError",
                        );
                    if (uploadExpired) {
                        const savedChannelId =
                            (
                                await getAccountScopedData<string>(
                                    RESTORE_CHANNEL_KEY,
                                    RESTORE_CHANNEL_KEY,
                                    operation.accountId,
                                )
                            ).value ?? "";
                        channelId = await askForGifRestoreChannel(
                            savedChannelId,
                            operation.accountId,
                        );
                        if (!isGifVaultOperationCurrent(operation.id))
                            throw new DOMException(
                                "The Discord account or operation changed.",
                                "AbortError",
                            );
                        if (!channelId) {
                            showToast({
                                text: "A Discord upload channel is required. Use /uploadgifshere in a channel or enter a valid channel ID.",
                                variant: "critical",
                            });
                            setRestoreProgress(undefined);
                            return;
                        }
                        const destinationError = getGifRestoreDestinationError(channelId);
                        if (destinationError) throw new Error(destinationError);
                    }
                } else {
                    const savedChannelId =
                        (
                            await getAccountScopedData<string>(
                                RESTORE_CHANNEL_KEY,
                                RESTORE_CHANNEL_KEY,
                                operation.accountId,
                            )
                        ).value ?? "";
                    channelId = await askForGifRestoreChannel(savedChannelId, operation.accountId);
                    if (!isGifVaultOperationCurrent(operation.id))
                        throw new DOMException(
                            "The Discord account or operation changed.",
                            "AbortError",
                        );
                    if (!channelId) {
                        showToast({
                            text: "A Discord upload channel is required. Use /uploadgifshere in a channel or enter a valid channel ID.",
                            variant: "critical",
                        });
                        setRestoreProgress(undefined);
                        return;
                    }
                    const destinationError = getGifRestoreDestinationError(channelId);
                    if (destinationError) throw new Error(destinationError);
                    uploadExpired = true;
                }

                const result = await restoreGifFolder(
                    directory,
                    uploadExpired,
                    channelId,
                    controller.signal,
                    progress => {
                        setRestoreProgress(progress);
                        if (progress.phase === "finalizing")
                            markGifVaultOperationFinalizing(operation.id);
                        updateGifVaultOperation(operation.id, { restoreProgress: progress });
                    },
                    manifest,
                    filename => askAboutIndeterminateGifUpload(filename, operation.accountId),
                    filename => askAboutUnresolvedGifUpload(filename, operation.accountId),
                    operation.accountId,
                );
                let channelPreferenceSaveFailed = false;
                if (!result.interrupted && channelId && result.uploaded > 0) {
                    try {
                        await setAccountScopedData(
                            RESTORE_CHANNEL_KEY,
                            channelId,
                            operation.accountId,
                        );
                    } catch (error) {
                        channelPreferenceSaveFailed = true;
                        logger.error(
                            "Restore succeeded but the upload channel preference could not be saved",
                            error,
                        );
                    }
                }
                const dispositionSummary =
                    `${result.added} added, ${result.existing} existing, ${result.merged} repaired, ` +
                    `${result.skipped} skipped, ${result.missingMedia} missing, ${result.errors} failed, ` +
                    `${result.unknown} unknown, ${result.unprocessed} unprocessed`;
                const sourceSummary =
                    `${result.sourceCounts.link} links, ${result.sourceCounts.checkpoint} checkpoints, ` +
                    `${result.sourceCounts.upload} local-file entries (${result.uploaded} uploads confirmed), ` +
                    `${result.sourceCounts.unclassified} unclassified`;
                const limitFailureSummary = [
                    result.limitFailureCounts.localResourceLimit > 0
                        ? `${result.limitFailureCounts.localResourceLimit} rejected by GIF Vault's local resource limit`
                        : undefined,
                    result.limitFailureCounts.verifiedDiscordLimit > 0
                        ? `${result.limitFailureCounts.verifiedDiscordLimit} rejected by Discord's verified upload limit`
                        : undefined,
                    result.limitFailureCounts.serverFileSize > 0
                        ? `${result.limitFailureCounts.serverFileSize} rejected by Discord for file size`
                        : undefined,
                ]
                    .filter(Boolean)
                    .join("; ");
                const limitFailureSuffix = limitFailureSummary
                    ? ` Size-related failures: ${limitFailureSummary}.`
                    : "";
                showToast({
                    text: `${
                        result.cancelled
                            ? `Restore cancelled: ${result.uploaded} confirmed upload${result.uploaded === 1 ? "" : "s"} remain checkpointed; ${result.skipped} skipped, ${result.missingMedia} missing, ${result.errors} failed, ${result.unknown} unknown, ${result.unprocessed} unprocessed.`
                            : result.interrupted
                              ? `Restore stopped before the full import completed: ${result.uploaded} confirmed upload${result.uploaded === 1 ? "" : "s"} remain checkpointed; ${result.skipped} skipped, ${result.missingMedia} missing, ${result.errors} failed, ${result.unknown} unknown, ${result.unprocessed} unprocessed. No partial subset was imported automatically. Any favorite updates are optimistic; remote persistence is not confirmed.`
                              : result.checkpointCleanupFailed
                                ? "Restore entries were imported, but the restore checkpoint could not be finalized; retries may reuse confirmed uploads."
                                : channelPreferenceSaveFailed
                                  ? "Restore completed, but GIF Vault could not save the selected upload channel."
                                  : `GIF Vault restore (${result.originalTotal} entries): ${dispositionSummary}. Sources: ${sourceSummary}.${result.added || result.merged ? " Discord favorite saves are optimistic; remote persistence is not confirmed." : ""}`
                    }${limitFailureSuffix}`,
                    variant:
                        result.completedWithErrors ||
                        result.interrupted ||
                        result.checkpointCleanupFailed ||
                        channelPreferenceSaveFailed
                            ? "critical"
                            : "success",
                });
            } catch (error) {
                if (error instanceof DOMException && error.name === "AbortError") {
                    setRestoreProgress(progress =>
                        progress ? { ...progress, phase: "cancelled" } : progress,
                    );
                    updateGifVaultOperation(operation.id, {
                        restoreProgress: {
                            completed: 0,
                            total: 0,
                            phase: "cancelled",
                        },
                    });
                } else {
                    logger.error("Failed to restore GIFs from folder", error);
                    showToast({
                        text:
                            error instanceof Error
                                ? `Failed to restore GIFs from the folder: ${error.message}`
                                : "Failed to restore GIFs from the folder. Check the Vencord console for details.",
                        variant: "critical",
                    });
                    setRestoreProgress(undefined);
                }
            } finally {
                if (Native && typeof directory === "string") Native.revokeFolder(directory);
                finishGifVaultOperation(operation.id);
            }
        }

        async function restoreGifs() {
            setRestoreProgress(undefined);
            const operation = startGifVaultOperation("restore");
            if (!operation) {
                showToast({
                    text: "Another GIF Vault operation is already in progress.",
                    variant: "critical",
                });
                return;
            }
            try {
                if (Native) {
                    const folderPath = await Native.selectFolder("restore");
                    if (folderPath) await restoreFromDirectory(folderPath, operation);
                    else finishGifVaultOperation(operation.id);
                    return;
                }

                const picker = (window as WindowWithDirectoryPicker).showDirectoryPicker;
                if (!picker) {
                    restoreInputOperationRef.current = operation;
                    restoreInputRef.current?.click();
                    return;
                }
                const directory = await picker.call(window, { mode: "read" });
                await restoreFromDirectory(directory, operation);
            } catch (error) {
                if (!(error instanceof DOMException && error.name === "AbortError")) {
                    logger.error("Failed to select GIF restore folder", error);
                    showToast({
                        text: "Failed to select the GIF restore folder.",
                        variant: "critical",
                    });
                }
            } finally {
                if (restoreInputOperationRef.current?.id !== operation.id)
                    finishGifVaultOperation(operation.id);
            }
        }

        async function restoreFromSelectedFiles(input: HTMLInputElement) {
            const files = Array.from(input.files ?? []);
            input.value = "";
            if (!files.length) {
                const pending = restoreInputOperationRef.current;
                restoreInputOperationRef.current = undefined;
                if (pending) finishGifVaultOperation(pending.id);
                return;
            }
            const operation = restoreInputOperationRef.current;
            restoreInputOperationRef.current = undefined;
            if (!operation) {
                setRestoreProgress(undefined);
                return;
            }
            if (!isGifVaultOperationCurrent(operation.id)) {
                finishGifVaultOperation(operation.id);
                showToast({
                    text: "The Discord account or operation changed. Try again.",
                    variant: "critical",
                });
                return;
            }
            try {
                await restoreFromDirectory(createSelectedGifFolderFileDirectory(files), operation);
            } catch (error) {
                logger.error("Failed to prepare selected GIF files", error);
                showToast({
                    text:
                        error instanceof Error
                            ? error.message
                            : "The selected GIF files are invalid.",
                    variant: "critical",
                });
                finishGifVaultOperation(operation.id);
            }
        }

        async function confirmUnavailableFavoriteRemoval(
            deadLinks: Array<{ key: string; title: string; source: string }>,
            accountId: string,
        ) {
            for (const deadLink of deadLinks) {
                const displayName = deadLink.title?.trim() &&
                    deadLink.title !== deadLink.source
                    ? deadLink.title
                    : deadLink.source;
                try {
                    await confirmAction({
                        title: `Remove unavailable favorite: ${displayName}?`,
                        subtitle: `GIF Vault could not download this favorite.\nSource: ${deadLink.source}`,
                        confirmText: "Remove from Discord and GIF Vault",
                        cancelText: "Keep favorite",
                        onConfirm: async () => {
                            await removeUnavailableFavorite(deadLink.key, accountId);
                        },
                    });
                } catch (error) {
                    logger.error("Failed to remove an unavailable GIF favorite", error);
                    showToast({
                        text: `Could not remove ${displayName}.`,
                        variant: "critical",
                    });
                }
            }
        }

        async function downloadAllGifs() {
            const configuration = await askForGifDownloadConfiguration(
                {
                    compressDownloadedMedia,
                    targetMb: downloadTargetMb,
                    allowFpsReduction: allowDownloadFpsReduction,
                    recompressExistingBackups: compressExistingBackups,
                    removeUnavailableFavorites,
                },
                accountId,
            );
            if (!configuration) return;

            setCompressDownloadedMedia(configuration.compressDownloadedMedia);
            setDownloadTargetMb(configuration.targetMb);
            setAllowDownloadFpsReduction(configuration.allowFpsReduction);
            setCompressExistingBackups(configuration.recompressExistingBackups);
            setRemoveUnavailableFavorites(configuration.removeUnavailableFavorites);
            await runDownloadAllGifs(configuration);
        }

        async function runDownloadAllGifs(configuration: GifDownloadConfiguration) {
            const initialProgress: GifFolderExportProgress = {
                completed: 0,
                total: 0,
                phase: "preparing",
            };
            const operation = startGifVaultOperation("export");
            if (!operation) {
                showToast({
                    text: "Another GIF Vault operation is already in progress.",
                    variant: "critical",
                });
                return;
            }

            const { controller } = operation;
            let latestExportProgress = initialProgress;
            updateGifVaultOperation(operation.id, { exportProgress: initialProgress });
            let folderToken: string | undefined;
            try {
                if (Native) {
                    const folderPath = await Native.selectFolder("export");
                    if (!folderPath) {
                        updateGifVaultOperation(operation.id, {
                            exportProgress: { ...initialProgress, phase: "cancelled" },
                        });
                        return;
                    }
                    folderToken = folderPath;
                    const nativeResult = await exportFavoriteGifsToNativeFolder(
                        folderToken,
                        controller.signal,
                        progress => {
                            latestExportProgress = progress;
                            if (progress.phase === "manifest")
                                markGifVaultOperationFinalizing(operation.id);
                            updateGifVaultOperation(operation.id, { exportProgress: progress });
                        },
                        operation.accountId,
                        configuration.compressDownloadedMedia
                            ? {
                                  compressionTargetBytes: configuration.targetMb * 1024 * 1024,
                                  allowFpsReduction: configuration.allowFpsReduction,
                                  recompressExistingBackups:
                                      configuration.recompressExistingBackups,
                              }
                            : {},
                    );
                    const completeProgress: GifFolderExportProgress = {
                        ...latestExportProgress,
                        phase: "complete",
                        failed: nativeResult.failedCount,
                        completed: latestExportProgress.total,
                        total: latestExportProgress.total,
                    };
                    updateGifVaultOperation(operation.id, { exportProgress: completeProgress });
                    setExportProgress(completeProgress);
                    const cancelRequested = isGifVaultOperationCancelRequested(operation.id);
                    if (configuration.removeUnavailableFavorites &&
                        !cancelRequested &&
                        nativeResult.deadLinks?.length)
                        await confirmUnavailableFavoriteRemoval(
                            nativeResult.deadLinks,
                            operation.accountId,
                        );
                    showToast({
                        text: nativeResult.cleanupWarning
                            ? `Favorite GIFs exported, but cleanup failed: ${nativeResult.cleanupWarning}`
                            : nativeResult.failedCount
                              ? `Favorite GIF folder export completed partially: ${nativeResult.failedCount} unavailable GIF${nativeResult.failedCount === 1 ? "" : "s"}.${cancelRequested ? " Cancellation was requested during finalization." : ""}`
                              : cancelRequested
                                ? "Favorite GIFs were committed; cancellation was requested during finalization."
                                : "Favorite GIFs exported to the selected folder.",
                        variant:
                            nativeResult.cleanupWarning ||
                            nativeResult.failedCount ||
                            cancelRequested
                                ? "critical"
                                : "success",
                    });
                    return;
                }

                const picker = (window as WindowWithDirectoryPicker).showDirectoryPicker;
                if (!picker)
                    throw new Error("Folder export requires a browser with folder access support.");

                const directory = await picker.call(window, { mode: "readwrite" });
                const permissionHandle = directory as FileSystemDirectoryHandleWithPermission;
                if (typeof permissionHandle.requestPermission === "function") {
                    const permission = await permissionHandle.requestPermission({
                        mode: "readwrite",
                    });
                    if (permission !== "granted")
                        throw new DOMException(
                            "Folder write permission was not granted.",
                            "NotAllowedError",
                        );
                }
                const browserResult = await exportFavoriteGifsToFolder(
                    directory,
                    controller.signal,
                    progress => {
                        latestExportProgress = progress;
                        if (progress.phase === "manifest")
                            markGifVaultOperationFinalizing(operation.id);
                        updateGifVaultOperation(operation.id, { exportProgress: progress });
                    },
                    operation.accountId,
                    configuration.compressDownloadedMedia
                        ? {
                              compressionTargetBytes: configuration.targetMb * 1024 * 1024,
                              allowFpsReduction: configuration.allowFpsReduction,
                              recompressExistingBackups:
                                  configuration.recompressExistingBackups,
                          }
                        : {},
                );
                const completeProgress: GifFolderExportProgress = {
                    ...latestExportProgress,
                    phase: "complete",
                    failed: browserResult.failedCount,
                };
                updateGifVaultOperation(operation.id, { exportProgress: completeProgress });
                setExportProgress(completeProgress);
                const cancelRequested = isGifVaultOperationCancelRequested(operation.id);
                if (configuration.removeUnavailableFavorites &&
                    !cancelRequested &&
                    browserResult.deadLinks?.length)
                    await confirmUnavailableFavoriteRemoval(
                        browserResult.deadLinks,
                        operation.accountId,
                    );
                showToast({
                    text: browserResult.cleanupWarning
                        ? `Favorite GIFs exported, but cleanup failed: ${browserResult.cleanupWarning}`
                        : browserResult.failedCount
                          ? `Favorite GIF folder export completed partially: ${browserResult.failedCount} unavailable GIF${browserResult.failedCount === 1 ? "" : "s"}.${cancelRequested ? " Cancellation was requested during finalization." : ""}`
                          : cancelRequested
                            ? "Favorite GIFs were committed; cancellation was requested during finalization."
                            : "Favorite GIFs exported to the selected folder.",
                    variant:
                        browserResult.cleanupWarning || browserResult.failedCount || cancelRequested
                            ? "critical"
                            : "success",
                });
            } catch (error) {
                if (error instanceof DOMException && error.name === "AbortError") {
                    const cancelledProgress: GifFolderExportProgress = {
                        ...latestExportProgress,
                        phase: "cancelled",
                    };
                    updateGifVaultOperation(operation.id, { exportProgress: cancelledProgress });
                    setExportProgress(cancelledProgress);
                    showToast({
                        text:
                            latestExportProgress.phase === "manifest" ||
                            latestExportProgress.phase === "finalizing"
                                ? "Folder export cancelled during finalization; committed files or manifest state may be present."
                                : "Folder export cancelled.",
                        variant: "critical",
                    });
                } else {
                    logger.error("Failed to download favorite GIFs", error);
                    const message =
                        error instanceof Error ? error.message : "Unknown folder export error";
                    const errorProgress: GifFolderExportProgress = {
                        completed: 0,
                        total: 0,
                        phase: "error",
                    };
                    updateGifVaultOperation(operation.id, { exportProgress: errorProgress });
                    setExportProgress(errorProgress);
                    showToast({
                        text: `Failed to download or publish favorite GIFs: ${message}`,
                        variant: "critical",
                    });
                }
            } finally {
                if (Native && folderToken) Native.revokeFolder(folderToken);
                finishGifVaultOperation(operation.id);
            }
        }

        async function compressFavorites() {
            setCompressionProgress(undefined);
            const operation = startGifVaultOperation("compress");
            if (!operation) {
                showToast({
                    text: "Another GIF Vault operation is already in progress.",
                    variant: "critical",
                });
                return;
            }

            const { controller } = operation;
            try {
                const preflight = await preflightGifFavoriteCompression(
                    controller.signal,
                    progress => {
                        setCompressionProgress(progress);
                        updateGifVaultOperation(operation.id, { compressionProgress: progress });
                    },
                    operation.accountId,
                );
                if (!isGifVaultOperationCurrent(operation.id))
                    throw new DOMException(
                        "The Discord account or operation changed.",
                        "AbortError",
                    );
                if (!preflight.candidates.length) {
                    setCompressionProgress(undefined);
                    showToast({
                        text: `No potentially compressible favorites were found. ${preflight.unsupportedCount} unsupported or ambiguous favorites remain unchanged.`,
                        variant: "success",
                    });
                    return;
                }

                const configuringProgress: GifFavoriteCompressionProgress = {
                    completed: preflight.candidates.length,
                    total: preflight.candidates.length,
                    phase: "configuring",
                    candidateCount: preflight.candidates.length,
                    estimatedOriginalBytes: preflight.estimatedOriginalBytes,
                    unknownOriginalSizes: preflight.unknownOriginalSizes,
                };
                setCompressionProgress(configuringProgress);
                updateGifVaultOperation(operation.id, {
                    compressionProgress: configuringProgress,
                });
                const savedChannelId =
                    (
                        await getAccountScopedData<string>(
                            RESTORE_CHANNEL_KEY,
                            RESTORE_CHANNEL_KEY,
                            operation.accountId,
                        )
                    ).value ?? "";
                const configuration = await askForGifFavoriteCompression(
                    preflight,
                    5,
                    savedChannelId,
                    operation.accountId,
                );
                if (!configuration) {
                    const cancelledProgress: GifFavoriteCompressionProgress = {
                        ...configuringProgress,
                        phase: "cancelled",
                    };
                    setCompressionProgress(cancelledProgress);
                    updateGifVaultOperation(operation.id, {
                        compressionProgress: cancelledProgress,
                    });
                    return;
                }
                if (!isGifVaultOperationCurrent(operation.id))
                    throw new DOMException(
                        "The Discord account or operation changed.",
                        "AbortError",
                    );
                const destinationError = getGifRestoreDestinationError(configuration.channelId);
                if (destinationError) throw new Error(destinationError);

                const preflightSkippedCount =
                    preflight.unsupportedCount + configuration.skippedByEstimateCount;
                const result = await compressGifFavorites(
                    configuration.candidates,
                    configuration.targetBytes,
                    configuration.channelId,
                    controller.signal,
                    progress => {
                        if (progress.phase === "replacing")
                            markGifVaultOperationFinalizing(operation.id);
                        else if (operation.finalizing)
                            resumeGifVaultOperationCancellation(operation.id);
                        const displayProgress = {
                            ...progress,
                            skipped: (progress.skipped ?? 0) + preflightSkippedCount,
                        };
                        setCompressionProgress(displayProgress);
                        updateGifVaultOperation(operation.id, {
                            compressionProgress: displayProgress,
                        });
                    },
                    operation.accountId,
                    configuration.allowFpsReduction,
                );
                let channelPreferenceSaveFailed = false;
                if (result.compressed > 0) {
                    try {
                        await setAccountScopedData(
                            RESTORE_CHANNEL_KEY,
                            configuration.channelId,
                            operation.accountId,
                        );
                    } catch (error) {
                        channelPreferenceSaveFailed = true;
                        logger.error(
                            "Favorite compression succeeded but the upload channel preference could not be saved",
                            error,
                        );
                    }
                }
                const skipped = result.skipped + preflightSkippedCount;
                showToast({
                    text:
                        `${result.cancelled ? "Compression cancelled" : "Favorite compression complete"}: ` +
                        `${result.compressed} compressed, ${result.unchanged} unchanged, ${skipped} skipped, ` +
                        `${result.failed} failed; ${formatBytes(result.bytesSaved)} saved.` +
                        `${channelPreferenceSaveFailed ? " The upload channel preference could not be saved." : ""}`,
                    variant:
                        result.cancelled || result.failed > 0 || channelPreferenceSaveFailed
                            ? "critical"
                            : "success",
                });
            } catch (error) {
                if (error instanceof DOMException && error.name === "AbortError") {
                    setCompressionProgress(progress =>
                        progress ? { ...progress, phase: "cancelled" } : progress,
                    );
                } else {
                    logger.error("Failed to compress GIF Vault favorites", error);
                    showToast({
                        text:
                            error instanceof Error
                                ? `Failed to compress favorites: ${error.message}`
                                : "Failed to compress favorites. Check the Vencord console for details.",
                        variant: "critical",
                    });
                    setCompressionProgress(progress =>
                        progress ? { ...progress, phase: "error" } : progress,
                    );
                }
            } finally {
                finishGifVaultOperation(operation.id);
            }
        }

        async function migrateFavoritePreviews() {
            if (!accountId || previewMigrationComplete) return;
            const candidates = getGifFavoritesWithoutDiscordPreview();
            const initialProgress: GifFavoritePreviewMigrationProgress = {
                completed: 0,
                total: candidates.length,
                phase: "configuring",
                migrated: 0,
                failed: 0,
                skipped: 0,
            };
            const operation = startGifVaultOperation("previewMigration");
            if (!operation) {
                showToast({
                    text: "Another GIF Vault operation is already in progress.",
                    variant: "critical",
                });
                return;
            }

            const publishProgress = (progress: GifFavoritePreviewMigrationProgress) => {
                setPreviewMigrationProgress(progress);
                updateGifVaultOperation(operation.id, { previewMigrationProgress: progress });
            };
            publishProgress(initialProgress);
            try {
                if (!candidates.length) {
                    await setAccountScopedData(PREVIEW_MIGRATION_KEY, true, operation.accountId);
                    setPreviewMigrationComplete(true);
                    publishProgress({ ...initialProgress, phase: "complete" });
                    showToast({
                        text: "No external GIF Vault previews need migration.",
                        variant: "success",
                    });
                    return;
                }

                const savedChannelId =
                    (
                        await getAccountScopedData<string>(
                            RESTORE_CHANNEL_KEY,
                            RESTORE_CHANNEL_KEY,
                            operation.accountId,
                        )
                    ).value ?? "";
                const channelId = await askForGifFavoritePreviewMigration(
                    savedChannelId,
                    candidates.length,
                    operation.accountId,
                );
                if (!channelId) {
                    publishProgress({ ...initialProgress, phase: "cancelled" });
                    return;
                }
                if (!isGifVaultOperationCurrent(operation.id))
                    throw new DOMException(
                        "The Discord account or operation changed.",
                        "AbortError",
                    );

                await setAccountScopedData(RESTORE_CHANNEL_KEY, channelId, operation.accountId);
                const result = await migrateGifFavoritePreviews(
                    channelId,
                    operation.controller.signal,
                    progress => {
                        if (progress.phase === "replacing")
                            markGifVaultOperationFinalizing(operation.id);
                        else if (operation.finalizing)
                            resumeGifVaultOperationCancellation(operation.id);
                        publishProgress(progress);
                    },
                    filename => askAboutUnresolvedGifUpload(filename, operation.accountId),
                    operation.accountId,
                );
                if (result.complete) {
                    await setAccountScopedData(PREVIEW_MIGRATION_KEY, true, operation.accountId);
                    setPreviewMigrationComplete(true);
                }
                showToast({
                    text: result.complete
                        ? `Preview migration complete: ${result.migrated} favorites updated.`
                        : `${result.cancelled ? "Preview migration cancelled" : "Preview migration incomplete"}: ${result.migrated} favorites updated, ${result.failed} failed, ${result.skipped} skipped. Retry after resolving the remaining items.`,
                    variant: result.complete ? "success" : "critical",
                });
            } catch (error) {
                if (error instanceof DOMException && error.name === "AbortError") {
                    publishProgress({ ...initialProgress, phase: "cancelled" });
                } else {
                    logger.error("Failed to migrate GIF Vault favorite previews", error);
                    publishProgress({ ...initialProgress, phase: "error" });
                    showToast({
                        text:
                            error instanceof Error
                                ? `Failed to migrate GIF Vault previews: ${error.message}`
                                : "Failed to migrate GIF Vault previews. Check the Vencord console for details.",
                        variant: "critical",
                    });
                }
            } finally {
                finishGifVaultOperation(operation.id);
            }
        }

        async function importBackup(input: HTMLInputElement) {
            const file = input.files?.[0];
            input.value = "";
            if (!file) return;

            setExportProgress(undefined);
            const operation = startGifVaultOperation("import");
            if (!operation) {
                showToast({
                    text: "Another GIF Vault operation is already in progress.",
                    variant: "critical",
                });
                return;
            }
            try {
                markGifVaultOperationFinalizing(operation.id);
                const result = await importGifVaultBackup(
                    file,
                    operation.accountId,
                    operation.controller.signal,
                );
                if (isGifVaultOperationCancelRequested(operation.id))
                    showToast({
                        text: "GIF Vault import finished after cancellation was requested.",
                        variant: "critical",
                    });
                else
                    showToast({
                        text: `GIF Vault backup imported. Added ${result.added}, repaired ${result.merged}, found ${result.existing} existing.`,
                        variant: "success",
                    });
            } catch (error) {
                logger.error("Failed to import GIF Vault backup", error);
                showToast({
                    text: "Failed to import the GIF Vault backup. Check the Vencord console for details.",
                    variant: "critical",
                });
            } finally {
                finishGifVaultOperation(operation.id);
            }
        }

        async function refreshFfmpegStatus() {
            if (!Native) return;
            try {
                setFfmpegStatus(await Native.getFfmpegStatus());
            } catch (error) {
                logger.error("Failed to check the GIF Vault FFmpeg installation", error);
                showToast({
                    text: "Could not check the GIF Vault FFmpeg installation.",
                    variant: "critical",
                });
            }
        }

        async function setupFfmpeg() {
            const native = Native;
            if (!native) return;
            const operation = startGifVaultOperation("ffmpegSetup");
            if (!operation) {
                showToast({
                    text: "Another GIF Vault operation is already in progress.",
                    variant: "critical",
                });
                return;
            }
            const initialProgress: GifVaultFfmpegSetupProgress = {
                phase: "confirming",
                totalBytes: 0,
            };
            let latestProgress = initialProgress;
            updateGifVaultOperation(operation.id, { ffmpegSetupProgress: initialProgress });
            const cancelSetup = () => {
                void native.cancelFfmpegSetup().catch(error =>
                    logger.error("Failed to cancel GIF Vault FFmpeg setup", error),
                );
            };
            let polling = false;
            const pollId = window.setInterval(() => {
                if (polling) return;
                polling = true;
                void native.getFfmpegSetupProgress()
                    .then(progress => {
                        if (
                            progress &&
                            isGifVaultOperationCurrent(operation.id) &&
                            !isGifVaultOperationCancelRequested(operation.id)
                        ) {
                            latestProgress = progress;
                            if (progress.phase === "installing")
                                markGifVaultOperationFinalizing(operation.id);
                            updateGifVaultOperation(operation.id, {
                                ffmpegSetupProgress: progress,
                            });
                        }
                    })
                    .catch(error => {
                        logger.error("Failed to read GIF Vault FFmpeg setup progress", error);
                    })
                    .finally(() => {
                        polling = false;
                    });
            }, 500);
            operation.controller.signal.addEventListener("abort", cancelSetup, { once: true });
            try {
                const result = await native.installFfmpeg();
                const completed: GifVaultFfmpegSetupProgress = {
                    phase: result.cancelled ? "cancelled" : "complete",
                    totalBytes: latestProgress.totalBytes,
                };
                updateGifVaultOperation(operation.id, { ffmpegSetupProgress: completed });
                await refreshFfmpegStatus();
                showToast({
                    text: result.cancelled
                        ? "GIF Vault FFmpeg setup was cancelled."
                        : result.cleanupWarning
                          ? result.cleanupWarning
                          : "GIF Vault FFmpeg was installed and verified.",
                    variant: result.cancelled || result.cleanupWarning ? "critical" : "success",
                });
            } catch (error) {
                const failed: GifVaultFfmpegSetupProgress = {
                    phase: operation.controller.signal.aborted ? "cancelled" : "error",
                    totalBytes: latestProgress.totalBytes,
                    message: error instanceof Error ? error.message : "FFmpeg setup failed.",
                };
                updateGifVaultOperation(operation.id, { ffmpegSetupProgress: failed });
                if (!operation.controller.signal.aborted) {
                    logger.error("Failed to install GIF Vault FFmpeg", error);
                    showToast({
                        text: `Failed to install GIF Vault FFmpeg: ${failed.message}`,
                        variant: "critical",
                    });
                }
            } finally {
                window.clearInterval(pollId);
                operation.controller.signal.removeEventListener("abort", cancelSetup);
                finishGifVaultOperation(operation.id);
            }
        }

        async function removeFfmpeg() {
            const native = Native;
            if (!native) return;
            const operation = startGifVaultOperation("ffmpegSetup");
            if (!operation) {
                showToast({
                    text: "Another GIF Vault operation is already in progress.",
                    variant: "critical",
                });
                return;
            }
            const progress: GifVaultFfmpegSetupProgress = {
                phase: "removing",
                totalBytes: 0,
            };
            updateGifVaultOperation(operation.id, { ffmpegSetupProgress: progress });
            try {
                await native.removeFfmpeg();
                setFfmpegSetupProgress({ phase: "complete", totalBytes: 0 });
                await refreshFfmpegStatus();
                showToast({ text: "GIF Vault FFmpeg was removed.", variant: "success" });
            } catch (error) {
                logger.error("Failed to remove GIF Vault FFmpeg", error);
                showToast({
                    text:
                        error instanceof Error
                            ? `Failed to remove GIF Vault FFmpeg: ${error.message}`
                            : "Failed to remove GIF Vault FFmpeg.",
                    variant: "critical",
                });
            } finally {
                finishGifVaultOperation(operation.id);
            }
        }

        return (
            <div className="vc-gif-vault-backupSettings">
                <Paragraph>
                    Export a backup of your favorite GIFs and folder organization, or merge one into
                    this Discord account. Download all GIFs saves the media and a reimport-ready
                    organization manifest in a selected folder.
                </Paragraph>
                {Native && (
                    <div className="vc-gif-vault-compressionSettings">
                        <Paragraph>
                            Optional native GIF compression uses a pinned BtbN FFmpeg 8.1.4 LGPL
                            build on Windows x64. Setup requires confirmation, verifies the
                            downloaded archive before extraction, and stores the tools under
                            Vencord's data directory. FFmpeg processes local media only.
                        </Paragraph>
                        <p>
                            FFmpeg status:{" "}
                            {!ffmpegStatus
                                ? "Checking…"
                                : ffmpegStatus.state === "installed"
                                  ? `Installed (${ffmpegStatus.version})`
                                  : ffmpegStatus.state === "unsupported"
                                    ? "Unsupported on this platform"
                                    : ffmpegStatus.state === "invalid"
                                      ? "Installation failed integrity checks"
                                      : "Not installed"}
                        </p>
                        {ffmpegStatus?.message && <p>{ffmpegStatus.message}</p>}
                        {ffmpegStatus?.state === "installed" ? (
                            <Button variant="secondary" onClick={removeFfmpeg} disabled={busy}>
                                Remove FFmpeg backend
                            </Button>
                        ) : (
                            <Button
                                variant="secondary"
                                onClick={setupFfmpeg}
                                disabled={busy || ffmpegStatus?.state === "unsupported"}
                            >
                                {ffmpegStatus?.state === "invalid"
                                    ? "Repair FFmpeg installation"
                                    : "Set up FFmpeg"}
                            </Button>
                        )}
                        {ffmpegSetupProgress && (
                            <div className="vc-gif-vault-exportProgress">
                                <progress
                                    max={ffmpegSetupProgress.totalBytes || 1}
                                    value={
                                        ffmpegSetupProgress.receivedBytes === undefined
                                            ? undefined
                                            : ffmpegSetupProgress.receivedBytes
                                    }
                                    aria-label="FFmpeg installation progress"
                                />
                                <span>
                                    {ffmpegSetupProgress.phase === "confirming"
                                        ? "Waiting for setup confirmation…"
                                        : ffmpegSetupProgress.phase === "downloading"
                                          ? `Downloading FFmpeg: ${formatBytes(ffmpegSetupProgress.receivedBytes ?? 0)} of ${formatBytes(ffmpegSetupProgress.totalBytes)}…`
                                          : ffmpegSetupProgress.phase === "verifying"
                                            ? "Verifying the pinned FFmpeg archive…"
                                            : ffmpegSetupProgress.phase === "extracting"
                                              ? "Safely extracting required FFmpeg files…"
                                              : ffmpegSetupProgress.phase === "checking"
                                                ? "Checking FFmpeg version and GIF capabilities…"
                                                : ffmpegSetupProgress.phase === "installing"
                                                  ? "Installing verified FFmpeg files…"
                                                  : ffmpegSetupProgress.phase === "removing"
                                                    ? "Removing the FFmpeg backend…"
                                                    : ffmpegSetupProgress.phase === "complete"
                                                      ? "FFmpeg setup complete."
                                                      : ffmpegSetupProgress.phase === "cancelled"
                                                        ? "FFmpeg setup cancelled."
                                                        : ffmpegSetupProgress.message ??
                                                          "FFmpeg setup failed."}
                                </span>
                                {ffmpegSetupProgress.phase !== "complete" &&
                                    ffmpegSetupProgress.phase !== "cancelled" &&
                                    ffmpegSetupProgress.phase !== "error" &&
                                    ffmpegSetupProgress.phase !== "removing" &&
                                    ffmpegSetupProgress.phase !== "installing" &&
                                    ffmpegSetupProgress.phase !== "confirming" && (
                                        <Button
                                            variant="secondary"
                                            aria-label="Cancel FFmpeg setup"
                                            onClick={() => cancelGifVaultOperation()}
                                        >
                                            Cancel setup
                                        </Button>
                                    )}
                            </div>
                        )}
                    </div>
                )}
                <div className="vc-gif-vault-backupActions">
                    <Button variant="secondary" onClick={exportBackup} disabled={busy}>
                        Export GIF Vault
                    </Button>
                    <Button variant="secondary" onClick={downloadAllGifs} disabled={busy}>
                        Download all GIFs
                    </Button>
                    <Button variant="secondary" onClick={compressFavorites} disabled={busy}>
                        Compress Favorites
                    </Button>
                    {previewMigrationComplete === false && (
                        <Button
                            variant="secondary"
                            onClick={migrateFavoritePreviews}
                            disabled={busy || !accountId}
                        >
                            Migrate external previews
                        </Button>
                    )}
                    <Button variant="secondary" onClick={restoreGifs} disabled={busy}>
                        Restore GIFs from Folder
                    </Button>
                    <Button
                        variant="secondary"
                        onClick={() => inputRef.current?.click()}
                        disabled={busy}
                    >
                        Import GIF Vault
                    </Button>
                    <input
                        ref={inputRef}
                        type="file"
                        accept="application/json,.json"
                        hidden
                        onChange={event => void importBackup(event.currentTarget)}
                    />
                    <input
                        ref={restoreInputRef}
                        type="file"
                        accept=".json,.gif,.avif,.webp,.jpg,.jpeg,.png,.mp4,.webm"
                        multiple
                        hidden
                        onChange={event => void restoreFromSelectedFiles(event.currentTarget)}
                    />
                </div>
                {busy &&
                    !exportProgress &&
                    !restoreProgress &&
                    !compressionProgress &&
                    !previewMigrationProgress &&
                    !ffmpegSetupProgress &&
                    operationKind && (
                        <div className="vc-gif-vault-exportProgress">
                            <progress aria-label="GIF Vault operation progress" />
                            <span>
                                {operationKind === "export"
                                    ? "Exporting GIF Vault backup…"
                                    : operationKind === "import"
                                      ? "Importing GIF Vault backup…"
                                      : operationKind === "restore"
                                        ? "Preparing GIF Vault restore…"
                                        : operationKind === "compress"
                                          ? "Preparing favorite compression…"
                                          : operationKind === "previewMigration"
                                            ? "Preparing preview migration…"
                                            : "Preparing the FFmpeg backend…"}
                            </span>
                        </div>
                    )}
                {previewMigrationProgress && (
                    <div className="vc-gif-vault-exportProgress">
                        <progress
                            max={previewMigrationProgress.total || 1}
                            value={previewMigrationProgress.completed}
                            aria-label="Favorite preview migration progress"
                        />
                        <span>{getPreviewMigrationProgressText(previewMigrationProgress)}</span>
                        {operationKind === "previewMigration" &&
                            previewMigrationProgress.phase !== "complete" &&
                            previewMigrationProgress.phase !== "cancelled" &&
                            previewMigrationProgress.phase !== "error" && (
                                <Button
                                    variant="secondary"
                                    onClick={() => {
                                        cancelGifVaultOperation();
                                        closeGifVaultRestoreDialogs();
                                    }}
                                >
                                    {previewMigrationProgress.phase === "replacing"
                                        ? "Cancel after update"
                                        : "Cancel migration"}
                                </Button>
                            )}
                    </div>
                )}
                {exportProgress && (
                    <div className="vc-gif-vault-exportProgress">
                        <progress
                            max={exportProgress.total || 1}
                            value={exportProgress.completed}
                            aria-label="GIF download progress"
                        />
                        <span>
                            {exportProgress.phase === "preparing"
                                ? "Preparing folder export…"
                                : exportProgress.phase === "manifest"
                                  ? "Writing organization data…"
                                  : exportProgress.phase === "finalizing"
                                    ? "Finalizing export; cancellation is no longer guaranteed."
                                    : exportProgress.phase === "complete"
                                      ? exportProgress.failed
                                          ? `Processed ${exportProgress.completed} of ${exportProgress.total} GIFs; ${exportProgress.failed} unavailable.`
                                          : `Processed ${exportProgress.total} GIF${exportProgress.total === 1 ? "" : "s"} for export.`
                                      : exportProgress.phase === "cancelled"
                                        ? `Cancelled after ${exportProgress.completed} of ${exportProgress.total} GIFs.`
                                        : exportProgress.phase === "error"
                                          ? "Folder export failed."
                                          : `Downloading ${exportProgress.completed} of ${exportProgress.total} GIFs…`}
                        </span>
                        {exportProgress.bytesSaved !== undefined && (
                            <span>
                                Compression: {exportProgress.compressed ?? 0} compressed,{" "}
                                {exportProgress.unchanged ?? 0} unchanged,{" "}
                                {formatBytes(exportProgress.bytesSaved)} saved.
                            </span>
                        )}
                        {(exportProgress.phase === "preparing" ||
                            exportProgress.phase === "downloading") && (
                            <Button variant="secondary" onClick={() => cancelGifVaultOperation()}>
                                Cancel
                            </Button>
                        )}
                    </div>
                )}
                {restoreProgress && (
                    <div className="vc-gif-vault-exportProgress">
                        <progress
                            max={restoreProgress.total || 1}
                            value={restoreProgress.completed}
                            aria-label="GIF restore progress"
                        />
                        <span>
                            {restoreProgress.phase === "preparing"
                                ? "Preparing folder restore…"
                                : restoreProgress.phase === "checking"
                                  ? `Checking links ${restoreProgress.completed} of ${restoreProgress.total}…`
                                  : restoreProgress.phase === "uploading"
                                    ? `Uploading ${restoreProgress.completed} of ${restoreProgress.total} GIFs…`
                                    : restoreProgress.phase === "importing"
                                      ? "Saving favorites and folders…"
                                      : restoreProgress.phase === "finalizing"
                                        ? "Finalizing restore; cancellation is no longer guaranteed."
                                        : restoreProgress.phase === "cancelled"
                                          ? "Restore cancelled."
                                          : restoreProgress.phase === "error"
                                            ? "Restore stopped before completion."
                                            : `Restored ${restoreProgress.completed} of ${restoreProgress.total} GIFs.`}
                        </span>
                        {(restoreProgress.phase === "preparing" ||
                            restoreProgress.phase === "checking" ||
                            restoreProgress.phase === "uploading" ||
                            restoreProgress.phase === "importing") && (
                            <Button variant="secondary" onClick={() => cancelGifVaultOperation()}>
                                Cancel
                            </Button>
                        )}
                    </div>
                )}
                {compressionProgress && (
                    <div className="vc-gif-vault-exportProgress">
                        <progress
                            max={compressionProgress.total || 1}
                            value={compressionProgress.completed}
                            aria-label="Favorite compression progress"
                        />
                        <span>
                            {compressionProgress.phase === "preflight"
                                ? compressionProgress.preflightStage === "checking"
                                    ? `Checking media size estimates ${compressionProgress.completed} of ${compressionProgress.total}…`
                                    : `Scanning favorite metadata ${compressionProgress.completed} of ${compressionProgress.total}…`
                                : compressionProgress.phase === "configuring"
                                  ? `Preflight found ${compressionProgress.candidateCount ?? 0} possible candidates.`
                                  : compressionProgress.phase === "preparing"
                                    ? `Preparing favorite ${compressionProgress.completed + 1} of ${compressionProgress.total}${compressionProgress.currentTitle ? `: ${compressionProgress.currentTitle}` : ""}…`
                                    : compressionProgress.phase === "downloading"
                                      ? `Downloading favorite ${compressionProgress.completed + 1} of ${compressionProgress.total}${compressionProgress.currentTitle ? `: ${compressionProgress.currentTitle}` : ""}…`
                                      : compressionProgress.phase === "compressing"
                                        ? `Compressing favorite ${compressionProgress.completed + 1} of ${compressionProgress.total}${compressionProgress.currentTitle ? `: ${compressionProgress.currentTitle}` : ""}…`
                                        : compressionProgress.phase === "uploading"
                                          ? `Uploading compressed favorite ${compressionProgress.completed + 1} of ${compressionProgress.total}…`
                                          : compressionProgress.phase === "replacing"
                                            ? `Replacing verified favorite ${compressionProgress.completed + 1} of ${compressionProgress.total}${compressionProgress.currentTitle ? `: ${compressionProgress.currentTitle}` : ""}; cancellation will take effect after this update.`
                                            : compressionProgress.phase === "complete"
                                              ? `Finished: ${compressionProgress.compressed ?? 0} compressed, ${compressionProgress.unchanged ?? 0} unchanged, ${compressionProgress.skipped ?? 0} skipped, ${compressionProgress.failed ?? 0} failed.`
                                              : compressionProgress.phase === "cancelled"
                                                ? "Favorite compression cancelled. Completed replacements remain."
                                                : "Favorite compression stopped with an error."}
                        </span>
                        {compressionProgress.bytesSaved !== undefined && (
                            <span>
                                {compressionProgress.compressed ?? 0} compressed,{" "}
                                {compressionProgress.unchanged ?? 0} unchanged,{" "}
                                {compressionProgress.skipped ?? 0} skipped,{" "}
                                {compressionProgress.failed ?? 0} failed;{" "}
                                {formatBytes(compressionProgress.bytesSaved)} saved.
                            </span>
                        )}
                        {compressionProgress.phase !== "complete" &&
                            compressionProgress.phase !== "cancelled" &&
                            compressionProgress.phase !== "error" && (
                                <Button
                                    variant="secondary"
                                    aria-label="Cancel favorite compression"
                                    onClick={() => {
                                        cancelGifVaultOperation();
                                        closeGifVaultRestoreDialogs();
                                    }}
                                >
                                    {compressionProgress.phase === "replacing"
                                        ? "Cancel after update"
                                        : "Cancel"}
                                </Button>
                            )}
                    </div>
                )}
            </div>
        );
    },
    { noop: true },
);
