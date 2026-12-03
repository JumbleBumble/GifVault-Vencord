/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as DataStore from "@api/DataStore";
import { UserStore } from "@webpack/common";

const LEGACY_MIGRATION_KEY = "GifVault_legacyMigrationAccounts";
const LEGACY_MIGRATION_STATE_KEY = "GifVault_legacyMigrationState";

export const LEGACY_SCOPED_KEYS = [
    { baseKey: "GifVault_library", legacyKey: "GifVault_library", label: "library" },
    { baseKey: "GifVault_sortOrder", legacyKey: "GifVault_sortOrder", label: "sort preference" },
    { baseKey: "GifVault_restoreChannelId", legacyKey: "GifVault_restoreChannelId", label: "restore channel" },
    { baseKey: "GifVault_restoreCheckpoint", legacyKey: "GifVault_restoreCheckpoint", label: "restore checkpoint" },
] as const;

let migrationQueue: Promise<unknown> = Promise.resolve();

function withMigrationLock<T>(work: () => Promise<T>): Promise<T> {
    const result = migrationQueue.then(work, work);
    migrationQueue = result.then(() => undefined, () => undefined);
    return result;
}

export function getCurrentGifVaultAccountId(): string | undefined {
    return UserStore.getCurrentUser()?.id;
}

export function getGifVaultAccountDataKey(baseKey: string, accountId?: string): string {
    const pinnedAccountId = accountId ?? getCurrentGifVaultAccountId();
    if (!pinnedAccountId)
        throw new Error("GIF Vault is unavailable until Discord identifies the current account.");
    return `${baseKey}:${pinnedAccountId}`;
}

export function isGifVaultAccountCurrent(accountId: string): boolean {
    return getCurrentGifVaultAccountId() === accountId;
}

export async function getAccountScopedData<T>(
    baseKey: string,
    legacyKey: string,
    accountId = getCurrentGifVaultAccountId(),
): Promise<{ accountId: string | undefined; value: T | undefined; legacyMigrationBlocked?: boolean }> {
    if (!accountId)
        return { accountId: undefined, value: undefined };

    return withMigrationLock(async () => {
        const accountKey = getGifVaultAccountDataKey(baseKey, accountId);
        const [accountValue, legacyValue] = await DataStore.getMany<T>([
            accountKey,
            legacyKey,
        ]);
        if (accountValue !== undefined)
            return { accountId, value: accountValue };
        return {
            accountId,
            value: undefined,
            legacyMigrationBlocked: legacyValue !== undefined,
        };
    });
}

export async function getLegacyGifVaultMigrationStatus(
    accountId = getCurrentGifVaultAccountId(),
): Promise<{ blocked: boolean; labels: string[] }> {
    if (!accountId)
        return { blocked: false, labels: [] };

    return withMigrationLock(async () => {
        const keys = LEGACY_SCOPED_KEYS.flatMap(({ baseKey, legacyKey }) => [
            getGifVaultAccountDataKey(baseKey, accountId),
            legacyKey,
        ]);
        const values = await DataStore.getMany<unknown>(keys);
        const labels: string[] = [];
        for (const [index, key] of LEGACY_SCOPED_KEYS.entries()) {
            const target = values[index * 2];
            const legacy = values[index * 2 + 1];
            if (target === undefined && legacy !== undefined)
                labels.push(key.label);
        }
        return { blocked: labels.length > 0, labels };
    });
}

export async function claimLegacyGifVaultData(
    accountId = getCurrentGifVaultAccountId(),
): Promise<{ migrated: string[]; unchanged: string[] }> {
    if (!accountId)
        throw new Error("GIF Vault is unavailable until Discord identifies the current account.");
    if (!isGifVaultAccountCurrent(accountId))
        throw new Error("The Discord account changed before legacy GIF Vault data could be claimed.");

    return withMigrationLock(async () => {
        if (!isGifVaultAccountCurrent(accountId))
            throw new Error("The Discord account changed before legacy GIF Vault data could be claimed.");
        const keys = LEGACY_SCOPED_KEYS.flatMap(({ baseKey, legacyKey }) => [
            getGifVaultAccountDataKey(baseKey, accountId),
            legacyKey,
        ]);
        const values = await DataStore.getMany<unknown>(keys);
        const migrated: string[] = [];
        const unchanged: string[] = [];

        for (const [index, key] of LEGACY_SCOPED_KEYS.entries()) {
            const target = values[index * 2];
            const legacy = values[index * 2 + 1];
            if (target !== undefined) {
                unchanged.push(key.label);
            } else if (legacy !== undefined) {
                migrated.push(key.label);
            }
        }

        if (migrated.length) {
            const state = await DataStore.get<Record<string, Record<string, boolean>>>(
                LEGACY_MIGRATION_STATE_KEY,
            );
            if (!isGifVaultAccountCurrent(accountId))
                throw new DOMException("The Discord account changed.", "AbortError");
            const marker = await DataStore.get<Record<string, boolean>>(LEGACY_MIGRATION_KEY);
            const nextState =
                state && typeof state === "object" && !Array.isArray(state)
                    ? Object.fromEntries(
                        Object.entries(state).map(([key, accounts]) => [
                            key,
                            { ...(accounts ?? {}) },
                        ]),
                    )
                    : {};
            const actuallyMigrated: string[] = [];
            for (const label of migrated) {
                const key = LEGACY_SCOPED_KEYS.find(candidate => candidate.label === label);
                if (!key) continue;
                const targetKey = getGifVaultAccountDataKey(key.baseKey, accountId);
                const legacyIndex = LEGACY_SCOPED_KEYS.findIndex(candidate => candidate.label === label);
                const legacyValue = values[legacyIndex * 2 + 1];
                let changed = false;
                await DataStore.update<unknown>(
                    targetKey,
                    oldValue => {
                        if (!isGifVaultAccountCurrent(accountId))
                            throw new DOMException("The Discord account changed.", "AbortError");
                        if (oldValue !== undefined)
                            return oldValue;
                        changed = true;
                        return legacyValue;
                    },
                );
                if (!changed) continue;
                actuallyMigrated.push(key.label);
                nextState[key.baseKey] = {
                    ...(nextState[key.baseKey] ?? {}),
                    [accountId]: true,
                };
            }
            if (actuallyMigrated.length)
                await DataStore.setMany([
                    [LEGACY_MIGRATION_STATE_KEY, nextState],
                    [
                        LEGACY_MIGRATION_KEY,
                        {
                            ...(marker && typeof marker === "object" && !Array.isArray(marker) ? marker : {}),
                            [accountId]: true,
                        },
                    ],
                ]);
            migrated.splice(0, migrated.length, ...actuallyMigrated);
        }

        return { migrated, unchanged };
    });
}

export function setAccountScopedData<T>(
    baseKey: string,
    value: T,
    accountId = getCurrentGifVaultAccountId(),
) {
    if (!accountId)
        throw new Error("GIF Vault is unavailable until Discord identifies the current account.");
    if (!isGifVaultAccountCurrent(accountId))
        return Promise.reject(new DOMException("The Discord account changed.", "AbortError"));
    return withMigrationLock(() =>
        isGifVaultAccountCurrent(accountId)
            ? DataStore.set(getGifVaultAccountDataKey(baseKey, accountId), value)
            : Promise.reject(new DOMException("The Discord account changed.", "AbortError")),
    );
}

export function updateAccountScopedData<T>(
    baseKey: string,
    updater: (oldValue: T | undefined) => T,
    accountId = getCurrentGifVaultAccountId(),
) {
    if (!accountId)
        throw new Error("GIF Vault is unavailable until Discord identifies the current account.");
    if (!isGifVaultAccountCurrent(accountId))
        throw new Error("The Discord account changed before GIF Vault metadata could be updated.");
    return withMigrationLock(() =>
        DataStore.update<T>(
            getGifVaultAccountDataKey(baseKey, accountId),
            oldValue => {
                if (!isGifVaultAccountCurrent(accountId))
                    throw new DOMException("The Discord account changed.", "AbortError");
                return updater(oldValue);
            },
        ),
    );
}
