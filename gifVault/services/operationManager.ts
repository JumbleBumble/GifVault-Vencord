/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { GifFolderExportProgress, GifFolderRestoreProgress } from "../data/types";
import { getCurrentGifVaultAccountId, isGifVaultAccountCurrent } from "./accountStorage";

export type GifVaultOperationKind = "export" | "import" | "restore";

export interface GifVaultOperationState {
    id: number;
    kind: GifVaultOperationKind;
    accountId: string;
    controller: AbortController;
    exportProgress?: GifFolderExportProgress;
    restoreProgress?: GifFolderRestoreProgress;
}

type OperationListener = (operation: GifVaultOperationState | undefined) => void;

let nextOperationId = 1;
let activeOperation: GifVaultOperationState | undefined;
const listeners = new Set<OperationListener>();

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

export function startGifVaultOperation(
    kind: GifVaultOperationKind,
): GifVaultOperationState | undefined {
    if (activeOperation && !isGifVaultAccountCurrent(activeOperation.accountId)) {
        activeOperation.controller.abort();
        activeOperation = undefined;
        publish();
    }
    if (activeOperation) return;
    const accountId = getCurrentGifVaultAccountId();
    if (!accountId) return;

    activeOperation = {
        id: nextOperationId++,
        kind,
        accountId,
        controller: new AbortController(),
    };
    publish();
    return activeOperation;
}

export function updateGifVaultOperation(
    id: number,
    progress:
        | { exportProgress: GifFolderExportProgress }
        | { restoreProgress: GifFolderRestoreProgress },
) {
    if (!activeOperation || activeOperation.id !== id) return;
    if ("exportProgress" in progress)
        activeOperation.exportProgress = progress.exportProgress;
    else
        activeOperation.restoreProgress = progress.restoreProgress;
    publish();
}

export function isGifVaultOperationCurrent(id: number) {
    return !!activeOperation &&
        activeOperation.id === id &&
        isGifVaultAccountCurrent(activeOperation.accountId);
}

export function cancelGifVaultOperation(id?: number) {
    if (!activeOperation || (id !== undefined && activeOperation.id !== id)) return false;
    activeOperation.controller.abort();
    return true;
}

export function cancelAndFinishGifVaultOperation(id?: number) {
    if (!activeOperation || (id !== undefined && activeOperation.id !== id)) return false;
    activeOperation.controller.abort();
    activeOperation = undefined;
    publish();
    return true;
}

export function finishGifVaultOperation(id: number) {
    if (!activeOperation || activeOperation.id !== id) return;
    activeOperation = undefined;
    publish();
}
