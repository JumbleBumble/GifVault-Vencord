/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { Paragraph } from "@components/Paragraph";
import { showToast, useEffect, useRef, useState } from "@webpack/common";

import { positiveDimensionOr32 } from "../data/gifData";
import {
    BACKUP_VERSION,
    EMPTY_LIBRARY,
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
    exportFavoriteGifsToFolder,
    exportFavoriteGifsToNativeFolder,
    exportGifVaultBackup,
    getGifExportProgress,
    importGifVaultBackup,
    importGifVaultBackupData,
    subscribeGifExportStatus,
    updateGifExportStatus,
} from "../services/backup";
import { readGifFolderManifest, restoreGifFolder, uploadGifFilesToChannel } from "../services/restore";
import {
    getAccountScopedData,
    setAccountScopedData,
} from "../services/accountStorage";
import {
    askAboutExpiredGifUploads,
    askAboutIndeterminateGifUpload,
    askForGifRestoreChannel,
} from "./GifRestoreDialogs";
import {
    cancelGifVaultOperation,
    finishGifVaultOperation,
    startGifVaultOperation,
    subscribeGifVaultOperation,
    updateGifVaultOperation,
} from "../services/operationManager";

let gifExportAbortController: AbortController | null = null;

export const GifVaultBackupSettings = ErrorBoundary.wrap(
    () => {
        const inputRef = useRef<HTMLInputElement>(null);
        const restoreInputRef = useRef<HTMLInputElement>(null);
        const exportAbortRef = useRef<AbortController | null>(null);
        const [busy, setBusy] = useState(false);
        const [exportProgress, setExportProgress] = useState<GifFolderExportProgress>();
        const [restoreProgress, setRestoreProgress] = useState<GifFolderRestoreProgress>();

        useEffect(
            () =>
                subscribeGifExportStatus((progress, active) => {
                    setExportProgress(progress);
                    setBusy(active);
                }),
            [],
        );

        useEffect(
            () => {
                const unsubscribe = subscribeGifVaultOperation(operation => {
                    if (!operation) {
                        setBusy(false);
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

        async function exportBackup() {
            setExportProgress(undefined);
            setBusy(true);
            const operation = startGifVaultOperation("export");
            if (!operation) {
                setBusy(false);
                showToast({ text: "Another GIF Vault operation is already in progress.", variant: "critical" });
                return;
            }
            try {
                await exportGifVaultBackup();
                showToast({ text: "GIF Vault backup exported.", variant: "success" });
            } catch (error) {
                logger.error("Failed to export GIF Vault backup", error);
                showToast({ text: "Failed to export the GIF Vault backup.", variant: "critical" });
            } finally {
                finishGifVaultOperation(operation.id);
                setBusy(false);
            }
        }

        async function restoreFromDirectory(directory: GifFolderDirectory) {
            const initialProgress: GifFolderRestoreProgress = {
                completed: 0,
                total: 0,
                phase: "preparing",
            };
            setRestoreProgress(initialProgress);
            setBusy(true);
            const operation = startGifVaultOperation("restore");
            if (!operation) {
                setBusy(false);
                showToast({ text: "Another GIF Vault operation is already in progress.", variant: "critical" });
                setRestoreProgress(undefined);
                return;
            }
            const controller = operation.controller;
            exportAbortRef.current = controller;
            updateGifVaultOperation(operation.id, { restoreProgress: initialProgress });

            try {
                const manifest = await readGifFolderManifest(directory);
                let uploadExpired = false;
                let channelId: string | undefined;

                if (isGifFolderManifest(manifest?.manifest)) {
                    uploadExpired = await askAboutExpiredGifUploads();
                    if (uploadExpired) {
                        const savedChannelId =
                            (await getAccountScopedData<string>(
                                RESTORE_CHANNEL_KEY,
                                RESTORE_CHANNEL_KEY,
                            )).value ?? "";
                        channelId = await askForGifRestoreChannel(savedChannelId);
                        if (!channelId) {
                            showToast({
                                text: "A Discord upload channel is required. Use /uploadgifshere in a channel or enter a valid channel ID.",
                                variant: "critical",
                            });
                            setRestoreProgress(undefined);
                            return;
                        }
                        await setAccountScopedData(RESTORE_CHANNEL_KEY, channelId);
                    }
                } else {
                    const savedChannelId =
                        (await getAccountScopedData<string>(
                            RESTORE_CHANNEL_KEY,
                            RESTORE_CHANNEL_KEY,
                        )).value ?? "";
                    channelId = await askForGifRestoreChannel(savedChannelId);
                    if (!channelId) {
                        showToast({
                            text: "A Discord upload channel is required. Use /uploadgifshere in a channel or enter a valid channel ID.",
                            variant: "critical",
                        });
                        setRestoreProgress(undefined);
                        return;
                    }
                    uploadExpired = true;
                    await setAccountScopedData(RESTORE_CHANNEL_KEY, channelId);
                }

                const result = await restoreGifFolder(
                    directory,
                    uploadExpired,
                    channelId,
                    controller.signal,
                    progress => {
                        setRestoreProgress(progress);
                        updateGifVaultOperation(operation.id, { restoreProgress: progress });
                    },
                    manifest,
                    askAboutIndeterminateGifUpload,
                );
                showToast({
                    text: result.completedWithErrors
                        ? `GIF Vault restore completed with errors: ${result.originalTotal} total, ${result.reusedLinks} reused, ${result.recoveredUploads} recovered, ${result.existing} existing, ${result.merged} repaired, ${result.missingMedia} missing, ${result.errors} failed, ${result.skipped} skipped.`
                        : `GIF Vault folder restored: ${result.originalTotal} total, ${result.added} added, ${result.reusedLinks} reused, ${result.recoveredUploads} recovered, ${result.existing} existing, ${result.merged} repaired.`,
                    variant: result.completedWithErrors ? "critical" : "success",
                });
            } catch (error) {
                if (error instanceof DOMException && error.name === "AbortError") {
                    setRestoreProgress(progress =>
                        progress ? { ...progress, phase: "cancelled" } : progress,
                    );
                } else {
                    logger.error("Failed to restore GIFs from folder", error);
                    showToast({
                        text: "Failed to restore GIFs from the folder. Check the Vencord console for details.",
                        variant: "critical",
                    });
                    setRestoreProgress(undefined);
                }
            } finally {
                if (Native && typeof directory === "string")
                    Native.revokeFolder(directory);
                gifExportAbortController = null;
                exportAbortRef.current = null;
                finishGifVaultOperation(operation.id);
                setBusy(false);
            }
        }

        async function restoreGifs() {
            setRestoreProgress(undefined);
            setBusy(true);
            try {
                if (Native) {
                    const folderPath = await Native.selectFolder("restore");
                    if (folderPath) await restoreFromDirectory(folderPath);
                    return;
                }

                const picker = (window as WindowWithDirectoryPicker).showDirectoryPicker;
                if (!picker) {
                    restoreInputRef.current?.click();
                    return;
                }
                const directory = await picker.call(window, { mode: "read" });
                await restoreFromDirectory(directory);
            } catch (error) {
                if (!(error instanceof DOMException && error.name === "AbortError")) {
                    logger.error("Failed to select GIF restore folder", error);
                    showToast({
                        text: "Failed to select the GIF restore folder.",
                        variant: "critical",
                    });
                }
            } finally {
                setBusy(false);
            }
        }

        async function restoreFromSelectedFiles(input: HTMLInputElement) {
            const files = Array.from(input.files ?? []);
            input.value = "";
            if (!files.length) return;
            const oversized = files.find(file => file.size > 25 * 1024 * 1024);
            if (oversized) {
                showToast({
                    text: `"${oversized.name}" is over the 25 MB restore upload limit.`,
                    variant: "critical",
                });
                return;
            }

            const manifestFile = files.find(file => file.name === "gif-vault-export.json");
            if (manifestFile) {
                try {
                    if (manifestFile.size > 5 * 1024 * 1024)
                        throw new Error("The selected GIF Vault manifest is too large.");
                    const manifest = JSON.parse(await manifestFile.text()) as unknown;
                    if (!isGifFolderManifest(manifest))
                        throw new Error("This is not a supported GIF Vault folder manifest.");
                    const filesByName: Record<string, File> = {};
                    for (const file of files) {
                        if (Object.prototype.hasOwnProperty.call(filesByName, file.name))
                            throw new Error(`Multiple selected files use the filename "${file.name}".`);
                        filesByName[file.name] = file;
                    }
                    if (!filesByName["gif-vault-export.json"])
                        throw new Error("The selected folder files do not include the GIF Vault manifest.");
                    await restoreFromDirectory({
                        kind: "files",
                        files: filesByName,
                    });
                } catch (error) {
                    logger.error("Failed to read selected GIF manifest", error);
                    showToast({
                        text: "The selected manifest could not be read.",
                        variant: "critical",
                    });
                }
                return;
            }

            const operation = startGifVaultOperation("restore");
            if (!operation) {
                setBusy(false);
                setRestoreProgress(undefined);
                showToast({ text: "Another GIF Vault operation is already in progress.", variant: "critical" });
                return;
            }
            const controller = operation.controller;
            exportAbortRef.current = controller;
            setBusy(true);
            const initialProgress: GifFolderRestoreProgress = {
                completed: 0,
                total: files.length,
                phase: "preparing",
            };
            setRestoreProgress(initialProgress);
            updateGifVaultOperation(operation.id, { restoreProgress: initialProgress });
            try {
                const savedChannelId =
                    (await getAccountScopedData<string>(
                        RESTORE_CHANNEL_KEY,
                        RESTORE_CHANNEL_KEY,
                    )).value ?? "";
                const channelId = await askForGifRestoreChannel(savedChannelId);
                if (!channelId) {
                    setRestoreProgress(undefined);
                    showToast({
                        text: "A Discord upload channel is required. Use /uploadgifshere or enter a valid channel ID.",
                        variant: "critical",
                    });
                    return;
                }
                await setAccountScopedData(RESTORE_CHANNEL_KEY, channelId);

                const uploaded = await uploadGifFilesToChannel(
                    channelId,
                    files.map(file => ({
                        file,
                        name: file.name.replace(/\.[^.]+$/, ""),
                    })),
                    controller.signal,
                    completed => {
                        const progress = {
                            completed,
                            total: files.length,
                            phase: "uploading",
                        } as GifFolderRestoreProgress;
                        setRestoreProgress(progress);
                        updateGifVaultOperation(operation.id, { restoreProgress: progress });
                    },
                );
                const favoriteGifs: Record<string, Record<string, unknown>> = {};
                for (const upload of uploaded) {
                    favoriteGifs[upload.url] = {
                        key: upload.url,
                        keyIsUrl: true,
                        url: upload.url,
                        src: upload.proxyUrl,
                        title: upload.name,
                        format: /\.(mp4|webm)$/i.test(upload.file.name) ? 2 : 1,
                        width: positiveDimensionOr32(upload.width),
                        height: positiveDimensionOr32(upload.height),
                    };
                }
                const importResult = await importGifVaultBackupData({
                    version: BACKUP_VERSION,
                    favoriteGifs,
                    library: EMPTY_LIBRARY,
                });
                setRestoreProgress({
                    completed: files.length,
                    total: files.length,
                    phase: "complete",
                });
                showToast({
                    text: `GIFs restored. Added ${importResult.added}, repaired ${importResult.merged}, found ${importResult.existing} existing.`,
                    variant: "success",
                });
            } catch (error) {
                logger.error("Failed to restore selected GIF files", error);
                showToast({
                    text: "Failed to restore the selected GIF files.",
                    variant: "critical",
                });
                setRestoreProgress(undefined);
            } finally {
                exportAbortRef.current = null;
                if (gifExportAbortController === controller) gifExportAbortController = null;
                finishGifVaultOperation(operation.id);
                setBusy(false);
            }
        }

        async function downloadAllGifs() {
            const initialProgress: GifFolderExportProgress = {
                completed: 0,
                total: 0,
                phase: "preparing",
            };
            updateGifExportStatus(initialProgress, true);
            const operation = startGifVaultOperation("export");
            if (!operation) {
                updateGifExportStatus(undefined, false);
                showToast({ text: "Another GIF Vault operation is already in progress.", variant: "critical" });
                return;
            }
            const controller = operation.controller;
            gifExportAbortController = controller;
            exportAbortRef.current = gifExportAbortController;
            updateGifVaultOperation(operation.id, { exportProgress: initialProgress });
            let folderToken: string | undefined;
            try {
                if (Native) {
                    const folderPath = await Native.selectFolder("export");
                    if (!folderPath) {
                        updateGifExportStatus(undefined, false);
                        return;
                    }
                    folderToken = folderPath;
                    const failedCount = await exportFavoriteGifsToNativeFolder(
                        folderToken,
                        controller.signal,
                        progress => {
                            updateGifExportStatus(progress, true);
                            updateGifVaultOperation(operation.id, { exportProgress: progress });
                        },
                    );
                    updateGifExportStatus(
                        {
                            ...(getGifExportProgress() ?? {
                                completed: 0,
                                total: 0,
                                phase: "complete",
                            }),
                            phase: "complete",
                            failed: failedCount,
                        },
                        false,
                    );
                    showToast({
                        text: "Favorite GIFs exported to the selected folder.",
                        variant: "success",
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
                const failedCount = await exportFavoriteGifsToFolder(
                    directory,
                    controller.signal,
                    progress => {
                        updateGifExportStatus(progress, true);
                        updateGifVaultOperation(operation.id, { exportProgress: progress });
                    },
                );
                updateGifExportStatus(
                    {
                        ...(getGifExportProgress() ?? {
                            completed: 0,
                            total: 0,
                            phase: "complete",
                        }),
                        phase: "complete",
                        failed: failedCount,
                    },
                    false,
                );
                showToast({
                    text: failedCount
                        ? `Favorite GIF folder export completed with ${failedCount} unavailable GIF${failedCount === 1 ? "" : "s"}.`
                        : "Favorite GIFs exported to the selected folder.",
                    variant: "success",
                });
            } catch (error) {
                if (error instanceof DOMException && error.name === "AbortError") {
                    if (controller.signal.aborted) {
                        const progress = getGifExportProgress();
                        updateGifExportStatus(
                            progress ? { ...progress, phase: "cancelled" } : undefined,
                            false,
                        );
                    } else {
                        updateGifExportStatus(undefined, false);
                    }
                } else {
                    logger.error("Failed to download favorite GIFs", error);
                    const message =
                        error instanceof Error ? error.message : "Unknown folder export error";
                    updateGifExportStatus(
                        {
                            completed: 0,
                            total: 0,
                            phase: "error",
                        },
                        false,
                    );
                    showToast({
                        text: `Failed to download favorite GIFs: ${message}`,
                        variant: "critical",
                    });
                }
            } finally {
                if (Native && folderToken)
                    Native.revokeFolder(folderToken);
                exportAbortRef.current = null;
                finishGifVaultOperation(operation.id);
                setBusy(false);
            }
        }

        async function importBackup(input: HTMLInputElement) {
            const file = input.files?.[0];
            input.value = "";
            if (!file) return;

            setExportProgress(undefined);
            setBusy(true);
            const operation = startGifVaultOperation("import");
            if (!operation) {
                setBusy(false);
                showToast({ text: "Another GIF Vault operation is already in progress.", variant: "critical" });
                return;
            }
            try {
                const result = await importGifVaultBackup(file);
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
                setBusy(false);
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
                                  : exportProgress.phase === "complete"
                                    ? exportProgress.failed
                                        ? `Downloaded ${exportProgress.completed - exportProgress.failed} GIF${exportProgress.completed - exportProgress.failed === 1 ? "" : "s"}; ${exportProgress.failed} unavailable.`
                                        : `Downloaded ${exportProgress.total} GIF${exportProgress.total === 1 ? "" : "s"}.`
                                    : exportProgress.phase === "cancelled"
                                      ? `Cancelled after ${exportProgress.completed} of ${exportProgress.total} GIFs.`
                                      : exportProgress.phase === "error"
                                        ? "Folder export failed."
                                        : `Downloading ${exportProgress.completed} of ${exportProgress.total} GIFs…`}
                        </span>
                        {(exportProgress.phase === "preparing" ||
                            exportProgress.phase === "downloading" ||
                            exportProgress.phase === "manifest") && (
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
                                      : restoreProgress.phase === "cancelled"
                                        ? "Restore cancelled."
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
