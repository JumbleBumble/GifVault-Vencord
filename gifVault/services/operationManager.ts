/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {
    GifFavoriteCompressionProgress,
    GifFavoritePreviewMigrationProgress,
    GifFolderExportProgress,
    GifFolderRestoreProgress,
    GifVaultFfmpegSetupProgress,
} from "../data/types";
import { getCurrentGifVaultAccountId, isGifVaultAccountCurrent } from "./accountStorage";

export type GifVaultOperationKind =
    | "export"
    | "import"
    | "restore"
    | "compress"
    | "previewMigration"
    | "ffmpegSetup";

export interface GifVaultOperationState {
    id: number;
    kind: GifVaultOperationKind;
    accountId: string;
    controller: AbortController;
    cancelRequested: boolean;
    finalizing: boolean;
    exportProgress?: GifFolderExportProgress;
    restoreProgress?: GifFolderRestoreProgress;
    compressionProgress?: GifFavoriteCompressionProgress;
    previewMigrationProgress?: GifFavoritePreviewMigrationProgress;
    ffmpegSetupProgress?: GifVaultFfmpegSetupProgress;
}

export type GifVaultOperationProgressSnapshot = Pick<
    GifVaultOperationState,
    | "kind"
    | "accountId"
    | "exportProgress"
    | "restoreProgress"
    | "compressionProgress"
    | "previewMigrationProgress"
    | "ffmpegSetupProgress"
>;

type OperationListener = (operation: GifVaultOperationState | undefined) => void;

let nextOperationId = 1;
let activeOperation: GifVaultOperationState | undefined;
let latestProgressSnapshot: GifVaultOperationProgressSnapshot | undefined;
const listeners = new Set<OperationListener>();

function getProgressSnapshot(
    operation: GifVaultOperationState,
): GifVaultOperationProgressSnapshot {
    return {
        kind: operation.kind,
        accountId: operation.accountId,
        exportProgress: operation.exportProgress,
        restoreProgress: operation.restoreProgress,
        compressionProgress: operation.compressionProgress,
        previewMigrationProgress: operation.previewMigrationProgress,
        ffmpegSetupProgress: operation.ffmpegSetupProgress,
    };
}

export function subscribeGifVaultOperation(listener: OperationListener) {
    listeners.add(listener);
    listener(activeOperation);
    return () => listeners.delete(listener);
}

function publish() {
    for (const listener of listeners) listener(activeOperation);
}

export function getGifVaultOperation() {
    return activeOperation;
}

export function getGifVaultOperationProgressSnapshot() {
    if (
        latestProgressSnapshot &&
        isGifVaultAccountCurrent(latestProgressSnapshot.accountId)
    )
        return latestProgressSnapshot;
}

export function startGifVaultOperation(
    kind: GifVaultOperationKind,
): GifVaultOperationState | undefined {
    if (activeOperation) return;
    reconcileGifVaultOperationAccount();
    if (activeOperation) return;
    const accountId = getCurrentGifVaultAccountId();
    if (!accountId) return;

    activeOperation = {
        id: nextOperationId++,
        kind,
        accountId,
        controller: new AbortController(),
        cancelRequested: false,
        finalizing: false,
    };
    latestProgressSnapshot = getProgressSnapshot(activeOperation);
    publish();
    return activeOperation;
}

export function updateGifVaultOperation(
    id: number,
    progress:
        | { exportProgress: GifFolderExportProgress }
        | { restoreProgress: GifFolderRestoreProgress }
        | { compressionProgress: GifFavoriteCompressionProgress }
        | { previewMigrationProgress: GifFavoritePreviewMigrationProgress }
        | { ffmpegSetupProgress: GifVaultFfmpegSetupProgress },
) {
    if (!activeOperation || activeOperation.id !== id) return;
    if ("exportProgress" in progress) activeOperation.exportProgress = progress.exportProgress;
    else if ("restoreProgress" in progress)
        activeOperation.restoreProgress = progress.restoreProgress;
    else if ("compressionProgress" in progress)
        activeOperation.compressionProgress = progress.compressionProgress;
    else if ("previewMigrationProgress" in progress)
        activeOperation.previewMigrationProgress = progress.previewMigrationProgress;
    else activeOperation.ffmpegSetupProgress = progress.ffmpegSetupProgress;
    latestProgressSnapshot = getProgressSnapshot(activeOperation);
    publish();
}

export function isGifVaultOperationCurrent(id: number) {
    return (
        !!activeOperation &&
        activeOperation.id === id &&
        isGifVaultAccountCurrent(activeOperation.accountId)
    );
}

export function cancelGifVaultOperation(id?: number) {
    if (!activeOperation || (id !== undefined && activeOperation.id !== id)) return false;
    activeOperation.cancelRequested = true;
    if (!activeOperation.finalizing) activeOperation.controller.abort();
    publish();
    return true;
}

export function cancelAndFinishGifVaultOperation(id?: number) {
    if (!activeOperation || (id !== undefined && activeOperation.id !== id)) return false;
    activeOperation.controller.abort();
    activeOperation.cancelRequested = true;
    activeOperation = undefined;
    publish();
    return true;
}

export function markGifVaultOperationFinalizing(id: number) {
    if (!activeOperation || activeOperation.id !== id) return false;
    activeOperation.finalizing = true;
    if (activeOperation.cancelRequested) publish();
    return true;
}

export function resumeGifVaultOperationCancellation(id: number) {
    if (!activeOperation || activeOperation.id !== id) return false;
    activeOperation.finalizing = false;
    if (activeOperation.cancelRequested) activeOperation.controller.abort();
    publish();
    return true;
}

export function isGifVaultOperationCancelRequested(id: number) {
    return !!activeOperation && activeOperation.id === id && activeOperation.cancelRequested;
}

export function reconcileGifVaultOperationAccount() {
    if (activeOperation && !isGifVaultAccountCurrent(activeOperation.accountId)) {
        activeOperation.cancelRequested = true;
        if (!activeOperation.finalizing) activeOperation.controller.abort();
        publish();
        return false;
    }
    return true;
}

export function finishGifVaultOperation(id: number) {
    if (!activeOperation || activeOperation.id !== id) return;
    activeOperation = undefined;
    publish();
}
