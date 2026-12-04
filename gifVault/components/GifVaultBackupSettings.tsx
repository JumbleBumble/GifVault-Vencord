/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { Paragraph } from "@components/Paragraph";
import { showToast, useEffect, useRef, UserStore, useState, useStateFromStores } from "@webpack/common";

import {
    type FileSystemDirectoryHandleWithPermission,
    type GifFolderDirectory,
    type GifFolderExportProgress,
    type GifFolderRestoreProgress,
    isGifFolderManifest,
    RESTORE_CHANNEL_KEY,
    type WindowWithDirectoryPicker,
} from "../data/types";
import { logger } from "../logger";
import { Native } from "../nativeApi";
import {
    getAccountScopedData,
    setAccountScopedData,
} from "../services/accountStorage";
import {
    exportFavoriteGifsToFolder,
    exportFavoriteGifsToNativeFolder,
    exportGifVaultBackup,
    importGifVaultBackup,
} from "../services/backup";
import {
    cancelGifVaultOperation,
    finishGifVaultOperation,
    getGifVaultOperation,
    type GifVaultOperationState,
    isGifVaultOperationCancelRequested,
    isGifVaultOperationCurrent,
    markGifVaultOperationFinalizing,
    reconcileGifVaultOperationAccount,
    startGifVaultOperation,
    subscribeGifVaultOperation,
    updateGifVaultOperation,
} from "../services/operationManager";
import {
    getGifRestoreDestinationError,
    readGifFolderManifest,
    restoreGifFolder,
} from "../services/restore";
import { createSelectedGifFolderFileDirectory } from "../services/restoreFiles";
import {
    askAboutExpiredGifUploads,
    askAboutIndeterminateGifUpload,
    askAboutUnresolvedGifUpload,
    askForGifRestoreChannel,
    closeGifVaultRestoreDialogs,
} from "./GifRestoreDialogs";

export const GifVaultBackupSettings = ErrorBoundary.wrap(
    () => {
        const inputRef = useRef<HTMLInputElement>(null);
        const restoreInputRef = useRef<HTMLInputElement>(null);
        const restoreInputOperationRef = useRef<GifVaultOperationState | undefined>(undefined);
        const [busy, setBusy] = useState(false);
        const [exportProgress, setExportProgress] = useState<GifFolderExportProgress>();
        const [restoreProgress, setRestoreProgress] = useState<GifFolderRestoreProgress>();
        const accountId = useStateFromStores([UserStore], () =>
            UserStore.getCurrentUser()?.id,
        );

        useEffect(() => {
            if (!reconcileGifVaultOperationAccount()) {
                const pending = restoreInputOperationRef.current;
                const operation = getGifVaultOperation();
                restoreInputOperationRef.current = undefined;
                if (pending) finishGifVaultOperation(pending.id);
                closeGifVaultRestoreDialogs(operation?.accountId ?? pending?.accountId);
            }
        }, [accountId]);

        useEffect(
            () => {
                const unsubscribe = subscribeGifVaultOperation(operation => {
                    if (!operation) {
                        setBusy(false);
                        restoreInputOperationRef.current = undefined;
                        return;
                    }
                    setBusy(true);
                    if (operation.exportProgress) setExportProgress(operation.exportProgress);
                    if (operation.restoreProgress) setRestoreProgress(operation.restoreProgress);
                });
                return () => {
                    unsubscribe();
                };
            },
            [],
        );

        useEffect(() => () => {
            const pending = restoreInputOperationRef.current;
            restoreInputOperationRef.current = undefined;
            if (pending) {
                cancelGifVaultOperation(pending.id);
                finishGifVaultOperation(pending.id);
            }
        }, []);

        async function exportBackup() {
            setExportProgress(undefined);
            const operation = startGifVaultOperation("export");
            if (!operation) {
                showToast({ text: "Another GIF Vault operation is already in progress.", variant: "critical" });
                return;
            }
            try {
                await exportGifVaultBackup(operation.accountId);
                if (!isGifVaultOperationCancelRequested(operation.id))
                    updateGifVaultOperation(operation.id, {
                        exportProgress: { completed: 1, total: 1, phase: "complete" },
                    });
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
                    throw new DOMException("The Discord account or operation changed.", "AbortError");
                let uploadExpired = false;
                let channelId: string | undefined;

                if (isGifFolderManifest(manifest?.manifest)) {
                    uploadExpired = await askAboutExpiredGifUploads(operation.accountId);
                    if (!isGifVaultOperationCurrent(operation.id))
                        throw new DOMException("The Discord account or operation changed.", "AbortError");
                    if (uploadExpired) {
                        const savedChannelId =
                            (await getAccountScopedData<string>(
                                RESTORE_CHANNEL_KEY,
                                RESTORE_CHANNEL_KEY,
                                operation.accountId,
                            )).value ?? "";
                        channelId = await askForGifRestoreChannel(savedChannelId, operation.accountId);
                        if (!isGifVaultOperationCurrent(operation.id))
                            throw new DOMException("The Discord account or operation changed.", "AbortError");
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
                        (await getAccountScopedData<string>(
                            RESTORE_CHANNEL_KEY,
                            RESTORE_CHANNEL_KEY,
                            operation.accountId,
                        )).value ?? "";
                    channelId = await askForGifRestoreChannel(savedChannelId, operation.accountId);
                    if (!isGifVaultOperationCurrent(operation.id))
                        throw new DOMException("The Discord account or operation changed.", "AbortError");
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
                        await setAccountScopedData(RESTORE_CHANNEL_KEY, channelId, operation.accountId);
                    } catch (error) {
                        channelPreferenceSaveFailed = true;
                        logger.error("Restore succeeded but the upload channel preference could not be saved", error);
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
                ].filter(Boolean).join("; ");
                const limitFailureSuffix = limitFailureSummary
                    ? ` Size-related failures: ${limitFailureSummary}.`
                    : "";
                showToast({
                    text: `${result.cancelled
                        ? `Restore cancelled: ${result.uploaded} confirmed upload${result.uploaded === 1 ? "" : "s"} remain checkpointed; ${result.skipped} skipped, ${result.missingMedia} missing, ${result.errors} failed, ${result.unknown} unknown, ${result.unprocessed} unprocessed.`
                        : result.interrupted
                            ? `Restore stopped before the full import completed: ${result.uploaded} confirmed upload${result.uploaded === 1 ? "" : "s"} remain checkpointed; ${result.skipped} skipped, ${result.missingMedia} missing, ${result.errors} failed, ${result.unknown} unknown, ${result.unprocessed} unprocessed. No partial subset was imported automatically. Any favorite updates are optimistic; remote persistence is not confirmed.`
                            : result.checkpointCleanupFailed
                            ? "Restore entries were imported, but the restore checkpoint could not be finalized; retries may reuse confirmed uploads."
                            : channelPreferenceSaveFailed
                                ? "Restore completed, but GIF Vault could not save the selected upload channel."
                                : `GIF Vault restore (${result.originalTotal} entries): ${dispositionSummary}. Sources: ${sourceSummary}.${result.added || result.merged ? " Discord favorite saves are optimistic; remote persistence is not confirmed." : ""}`}${limitFailureSuffix}`,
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
                        text: error instanceof Error
                            ? `Failed to restore GIFs from the folder: ${error.message}`
                            : "Failed to restore GIFs from the folder. Check the Vencord console for details.",
                        variant: "critical",
                    });
                    setRestoreProgress(undefined);
                }
            } finally {
                if (Native && typeof directory === "string")
                    Native.revokeFolder(directory);
                finishGifVaultOperation(operation.id);
            }
        }

        async function restoreGifs() {
            setRestoreProgress(undefined);
            const operation = startGifVaultOperation("restore");
            if (!operation) {
                showToast({ text: "Another GIF Vault operation is already in progress.", variant: "critical" });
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
                if (pending)
                    finishGifVaultOperation(pending.id);
                return;
            }
            const operation =
                restoreInputOperationRef.current;
            restoreInputOperationRef.current = undefined;
            if (!operation) {
                setRestoreProgress(undefined);
                return;
            }
            if (!isGifVaultOperationCurrent(operation.id)) {
                finishGifVaultOperation(operation.id);
                showToast({ text: "The Discord account or operation changed. Try again.", variant: "critical" });
                return;
            }
            try {
                await restoreFromDirectory(createSelectedGifFolderFileDirectory(files), operation);
            } catch (error) {
                logger.error("Failed to prepare selected GIF files", error);
                showToast({
                    text: error instanceof Error ? error.message : "The selected GIF files are invalid.",
                    variant: "critical",
                });
                finishGifVaultOperation(operation.id);
            }
        }

        async function downloadAllGifs() {
            const initialProgress: GifFolderExportProgress = {
                completed: 0,
                total: 0,
                phase: "preparing",
            };
            const operation = startGifVaultOperation("export");
            if (!operation) {
                showToast({ text: "Another GIF Vault operation is already in progress.", variant: "critical" });
                return;
            }
            const { controller } = operation;
            let latestExportProgress = initialProgress;
            updateGifVaultOperation(operation.id, { exportProgress: initialProgress });
            let folderToken: string | undefined;
            try {
                if (Native) {
                    const folderPath = await Native.selectFolder("export");
                    if (!folderPath) return;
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
                    showToast({
                        text: nativeResult.cleanupWarning
                            ? `Favorite GIFs exported, but cleanup failed: ${nativeResult.cleanupWarning}`
                            : nativeResult.failedCount
                                ? `Favorite GIF folder export completed partially: ${nativeResult.failedCount} unavailable GIF${nativeResult.failedCount === 1 ? "" : "s"}.${cancelRequested ? " Cancellation was requested during finalization." : ""}`
                                : cancelRequested
                                    ? "Favorite GIFs were committed; cancellation was requested during finalization."
                                    : "Favorite GIFs exported to the selected folder.",
                        variant: nativeResult.cleanupWarning || nativeResult.failedCount || cancelRequested ? "critical" : "success",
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
                );
                const completeProgress: GifFolderExportProgress = {
                    ...latestExportProgress,
                    phase: "complete",
                    failed: browserResult.failedCount,
                };
                updateGifVaultOperation(operation.id, { exportProgress: completeProgress });
                setExportProgress(completeProgress);
                const cancelRequested = isGifVaultOperationCancelRequested(operation.id);
                showToast({
                    text: browserResult.cleanupWarning
                        ? `Favorite GIFs exported, but cleanup failed: ${browserResult.cleanupWarning}`
                        : browserResult.failedCount
                        ? `Favorite GIF folder export completed partially: ${browserResult.failedCount} unavailable GIF${browserResult.failedCount === 1 ? "" : "s"}.${cancelRequested ? " Cancellation was requested during finalization." : ""}`
                        : cancelRequested
                            ? "Favorite GIFs were committed; cancellation was requested during finalization."
                            : "Favorite GIFs exported to the selected folder.",
                    variant: browserResult.cleanupWarning || browserResult.failedCount || cancelRequested ? "critical" : "success",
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
                        text: latestExportProgress.phase === "manifest" || latestExportProgress.phase === "finalizing"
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
                        text: `Failed to download favorite GIFs: ${message}`,
                        variant: "critical",
                    });
                }
            } finally {
                if (Native && folderToken)
                    Native.revokeFolder(folderToken);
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
                showToast({ text: "Another GIF Vault operation is already in progress.", variant: "critical" });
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

        return (
            <div className="vc-gif-vault-backupSettings">
                <Paragraph>
                    Export a backup of your favorite GIFs and folder organization, or merge one into
                    this Discord account. Download all GIFs saves the media and a reimport-ready
                    organization manifest in a selected folder.
                </Paragraph>
                <div className="vc-gif-vault-backupActions">
                    <Button variant="secondary" onClick={exportBackup} disabled={busy}>
                        Export GIF Vault
                    </Button>
                    <Button variant="secondary" onClick={downloadAllGifs} disabled={busy}>
                        Download all GIFs
                    </Button>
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
                        {(exportProgress.phase === "preparing" ||
                            exportProgress.phase === "downloading") && (
                            <Button
                                variant="secondary"
                                onClick={() => cancelGifVaultOperation()}
                            >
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
                            <Button
                                variant="secondary"
                                onClick={() => cancelGifVaultOperation()}
                            >
                                Cancel
                            </Button>
                        )}
                    </div>
                )}
            </div>
        );
    },
    { noop: true },
);
