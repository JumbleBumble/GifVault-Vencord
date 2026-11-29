/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as DataStore from "@api/DataStore";
import { UserStore } from "@webpack/common";

const LEGACY_MIGRATION_KEY = "GifVault_legacyMigrationAccounts";

export function getCurrentGifVaultAccountId(): string | undefined {
    return UserStore.getCurrentUser()?.id;
}

export function getGifVaultAccountDataKey(baseKey: string, accountId?: string): string {
    const pinnedAccountId = accountId ?? getCurrentGifVaultAccountId();
    return pinnedAccountId ? `${baseKey}:${pinnedAccountId}` : `${baseKey}:unknown`;
}

export function isGifVaultAccountCurrent(accountId: string): boolean {
    return getCurrentGifVaultAccountId() === accountId;
}

export async function getAccountScopedData<T>(
    baseKey: string,
    legacyKey: string,
    accountId = getCurrentGifVaultAccountId(),
): Promise<{ accountId: string | undefined; value: T | undefined }> {
    if (!accountId)
        return { accountId: undefined, value: undefined };

    const accountKey = getGifVaultAccountDataKey(baseKey, accountId);
    const accountValue = await DataStore.get<T>(accountKey);
    if (accountValue !== undefined)
        return { accountId, value: accountValue };

    const migratedAccounts =
        await DataStore.get<Record<string, boolean>>(LEGACY_MIGRATION_KEY) ?? {};
    if (migratedAccounts[accountId])
        return { accountId, value: undefined };

    const legacyValue = await DataStore.get<T>(legacyKey);
    if (legacyValue !== undefined) {
        await DataStore.set(accountKey, legacyValue);
        await DataStore.update<Record<string, boolean>>(LEGACY_MIGRATION_KEY, current => ({
            ...((current && typeof current === "object" && !Array.isArray(current)) ? current : {}),
            [accountId]: true,
        }));
    }

    return { accountId, value: legacyValue };
}

export function setAccountScopedData<T>(
    baseKey: string,
    value: T,
    accountId = getCurrentGifVaultAccountId(),
) {
    if (!accountId)
        throw new Error("GIF Vault is unavailable until Discord identifies the current account.");
    return DataStore.set(getGifVaultAccountDataKey(baseKey, accountId), value);
}

export function updateAccountScopedData<T>(
    baseKey: string,
    updater: (oldValue: T | undefined) => T,
    accountId = getCurrentGifVaultAccountId(),
) {
    if (!accountId)
        throw new Error("GIF Vault is unavailable until Discord identifies the current account.");
    return DataStore.update<T>(getGifVaultAccountDataKey(baseKey, accountId), updater);
}
