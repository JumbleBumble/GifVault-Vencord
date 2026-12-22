/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { UserSettingsProtoStore } from "@webpack/common";

import { ALL, EMPTY_LIBRARY, type FavoriteGif, type GifLibraryData, type GifSortOrder, UNFILED } from "./types";

let gifVaultFolderCache: { accountId: string; folders: string[] } | undefined;

export function cacheGifVaultFolders(folders: string[], accountId: string) {
    gifVaultFolderCache = { accountId, folders: [...folders] };
}

export function getCachedGifVaultFolders(accountId: string) {
    return gifVaultFolderCache?.accountId === accountId
        ? [...gifVaultFolderCache.folders]
        : [];
}

export function clearGifVaultFolderCache(accountId?: string) {
    if (!accountId || gifVaultFolderCache?.accountId === accountId)
        gifVaultFolderCache = undefined;
}

export function isGifSortOrder(value: string): value is GifSortOrder {
    return (
        value === "added-oldest" ||
        value === "added-newest" ||
        value === "title-asc" ||
        value === "title-desc"
    );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
    return (
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        (Object.getPrototypeOf(value) === Object.prototype ||
            Object.getPrototypeOf(value) === null)
    );
}

function uint32OrZero(value: unknown): number {
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff
        ? value
        : 0;
}

export function positiveDimensionOr32(value: unknown): number {
    return uint32OrZero(value) || 32;
}

export function httpUrl(value: unknown): string | undefined {
    if (typeof value !== "string") return;
    try {
        const url = new URL(value);
        if (url.protocol === "https:" || url.protocol === "http:") return url.href;
    } catch {
        return;
    }
}

export function normalizeGifProxyUrl(value: unknown): string | undefined {
    const validUrl = httpUrl(value);
    if (!validUrl) return;

    const url = new URL(validUrl);
    const hostname = url.hostname.toLocaleLowerCase();
    if (hostname !== "media.discordapp.net" && !hostname.endsWith(".discordapp.net"))
        return url.href;

    const extension = url.pathname.match(/\.([a-z0-9]+)$/i)?.[1]?.toLocaleLowerCase();
    if (extension === "gif" || extension === "webp") {
        url.searchParams.set("format", "webp");
        url.searchParams.set("animated", "true");
    }

    for (const param of ["width", "height", "size"]) url.searchParams.delete(param);
    return url.href;
}

export function normalizeGifFavoriteKey(value: unknown): string | undefined {
    const validUrl = httpUrl(value);
    if (!validUrl) return;

    const url = new URL(validUrl);
    const hostname = url.hostname.toLocaleLowerCase();
    const isDiscordAttachment =
        (hostname === "cdn.discordapp.com" ||
            hostname === "media.discordapp.net" ||
            hostname.endsWith(".discordapp.net")) &&
        (url.pathname.startsWith("/attachments/") ||
            url.pathname.startsWith("/ephemeral-attachments/"));
    if (isDiscordAttachment) {
        for (const param of ["ex", "is", "hm"]) url.searchParams.delete(param);
        if (hostname === "media.discordapp.net") {
            url.hostname = "cdn.discordapp.com";
            for (const param of ["width", "height", "size"]) url.searchParams.delete(param);
        }
    }
    return url.href;
}

export function getFavoriteIdentityUrl(
    key: string,
    value: Record<string, unknown>,
): string | undefined {
    return (
        normalizeGifFavoriteKey(key) ??
        normalizeGifFavoriteKey(value.url) ??
        normalizeGifFavoriteKey(value.src)
    );
}

function getFavoriteDownloadUrl(key: string, value: Record<string, unknown>): string | undefined {
    const keyUrl = httpUrl(key);
    const srcUrl = normalizeGifProxyUrl(value.src);
    if (keyUrl && srcUrl) {
        const key = new URL(keyUrl);
        const src = new URL(srcUrl);
        const hostname = key.hostname.toLocaleLowerCase();
        if (hostname === "cdn.discordapp.com" && key.pathname === src.pathname) {
            const expires = src.searchParams.get("ex");
            const issuedAt = src.searchParams.get("is");
            const hash = src.searchParams.get("hm");
            if (expires && issuedAt && hash) {
                key.searchParams.set("ex", expires);
                key.searchParams.set("is", issuedAt);
                key.searchParams.set("hm", hash);
                return key.href;
            }
        }
        if (
            hostname === "cdn.discordapp.com" ||
            hostname === "media.discordapp.net" ||
            hostname.endsWith(".discordapp.net")
        )
            return srcUrl;
    }
    return keyUrl ?? httpUrl(value.url) ?? srcUrl;
}

export function getFavorites(nativeMapOverride?: Record<string, unknown>): FavoriteGif[] {
    const nativeMap = nativeMapOverride ?? (() => {
        const favoriteGifs = UserSettingsProtoStore.frecencyWithoutFetchingLatest.favoriteGifs as
            | {
                gifs?: Record<string, unknown>;
            }
            | undefined;
        return favoriteGifs?.gifs ?? {};
    })();

    const favorites = Object.entries(nativeMap).flatMap(([key, value], fallbackOrder) => {
        if (!isRecord(value)) return [];

        const url = getFavoriteIdentityUrl(key, value);
        const previewUrl =
            normalizeGifProxyUrl(value.src) ??
            normalizeGifProxyUrl(value.url) ??
            normalizeGifProxyUrl(value.gifSrc) ??
            normalizeGifProxyUrl(key);
        if (!url || !previewUrl) return [];
        const downloadUrl = getFavoriteDownloadUrl(key, value);

        return [
            {
                gif: {
                    key,
                    title:
                        typeof value.title === "string" && value.title
                            ? value.title
                            : typeof value.name === "string" && value.name
                                ? value.name
                                : new URL(url).hostname,
                    url,
                    previewUrl,
                    format: value.format === 2 ? 2 : 1,
                    width:
                        typeof value.width === "number" && Number.isFinite(value.width)
                            ? value.width
                            : undefined,
                    height:
                        typeof value.height === "number" && Number.isFinite(value.height)
                            ? value.height
                            : undefined,
                    downloadUrl,
                    gifSrc:
                        typeof value.gifSrc === "function"
                            ? (value.gifSrc as () => unknown)
                            : undefined,
                },
                fallbackOrder,
                order:
                    typeof value.order === "number" && Number.isFinite(value.order)
                        ? value.order
                        : undefined,
            },
        ];
    });

    favorites.sort((a, b) => {
        if (a.order !== undefined && b.order !== undefined)
            return a.order - b.order || a.fallbackOrder - b.fallbackOrder;
        if (a.order !== undefined) return -1;
        if (b.order !== undefined) return 1;
        return a.fallbackOrder - b.fallbackOrder;
    });
    return favorites.map(({ gif }) => gif);
}

export function getNativeFavoriteMap(): Record<string, unknown> {
    const favoriteGifs = UserSettingsProtoStore.frecencyWithoutFetchingLatest.favoriteGifs as
        | {
            gifs?: Record<string, unknown>;
        }
        | undefined;
    return favoriteGifs?.gifs ?? {};
}

export async function resolveGifSrcWithTimeout(gif: FavoriteGif, timeoutMilliseconds = 3_000) {
    if (!gif.gifSrc) return undefined;
    let timeout: number | undefined;
    try {
        return await Promise.race([
            Promise.resolve().then(() => gif.gifSrc?.()),
            new Promise<never>((_, reject) => {
                timeout = window.setTimeout(
                    () => reject(new DOMException("The GIF preview URL timed out.", "TimeoutError")),
                    timeoutMilliseconds,
                );
            }),
        ]);
    } catch {
        return undefined;
    } finally {
        if (timeout !== undefined)
            window.clearTimeout(timeout);
    }
}

export function isGifVideoUrl(url: string) {
    if (!/\.(?:mp4|webm)(?:$|[?])/i.test(url)) return false;
    try {
        const parsed = new URL(url);
        const hostname = parsed.hostname.toLocaleLowerCase();
        return !(
            parsed.searchParams.get("format")?.toLocaleLowerCase() === "webp" &&
            (hostname === "media.discordapp.net" || hostname.endsWith(".discordapp.net"))
        );
    } catch {
        return true;
    }
}

export async function resolveGifPreviewUrl(
    gif: FavoriteGif,
    isCurrent: () => boolean,
    timeoutMilliseconds = 3_000,
) {
    const resolved = httpUrl(await resolveGifSrcWithTimeout(gif, timeoutMilliseconds));
    return isCurrent() ? resolved : undefined;
}

export function getGifPreviewFallbackCandidates(gif: FavoriteGif, mediaUrl: string) {
    return [gif.previewUrl, gif.downloadUrl, gif.url].filter(
        (url, index, urls): url is string =>
            typeof url === "string" &&
            !!httpUrl(url) &&
            httpUrl(url) !== mediaUrl &&
            urls.indexOf(url) === index,
    );
}

export async function getGifUrl(gif: FavoriteGif): Promise<string> {
    const resolved = httpUrl(await resolveGifSrcWithTimeout(gif));
    if (resolved) return resolved;
    return gif.downloadUrl ?? gif.url;
}

export async function getGifUrlCandidates(gif: FavoriteGif): Promise<string[]> {
    const candidates: string[] = [];
    function addCandidate(value: unknown) {
        const url = normalizeGifProxyUrl(value);
        if (url && !candidates.includes(url)) candidates.push(url);
    }
    addCandidate(await resolveGifSrcWithTimeout(gif));
    for (const url of [gif.downloadUrl, gif.url, gif.previewUrl]) addCandidate(url);
    return candidates;
}

export function readLibraryData(value: unknown): GifLibraryData {
    if (!isRecord(value)) return EMPTY_LIBRARY;
    const rawFolders = Array.isArray(value.folders)
        ? value.folders.filter((folder): folder is string =>
            typeof folder === "string" &&
            folder.trim().length > 0 &&
            folder.trim().length <= 100 &&
            folder.trim().toLocaleLowerCase() !== UNFILED.toLocaleLowerCase() &&
            folder.trim().toLocaleLowerCase() !== ALL.toLocaleLowerCase()
        )
        : [];

    const folderAliases = new Map<string, string>();
    const folders: string[] = [];
    for (const rawFolder of rawFolders) {
        const name = rawFolder.trim();
        const identity = name.toLocaleLowerCase();
        if (folderAliases.has(identity)) continue;
        folderAliases.set(identity, name);
        folders.push(name);
    }

    const usedIds = new Set<string>();
    const folderIds: Record<string, string> = Object.create(null);
    const folderNamesById: Record<string, string> = Object.create(null);
    for (const [index, folder] of folders.entries()) {
        const aliases = rawFolders.filter(raw =>
            raw.trim().toLocaleLowerCase() === folder.toLocaleLowerCase()
        );
        let suppliedId: string | undefined;
        if (isRecord(value.folderIds)) {
            for (const alias of aliases) {
                const candidate = Object.hasOwn(value.folderIds, alias)
                    ? value.folderIds[alias]
                    : undefined;
                if (
                    typeof candidate === "string" &&
                    candidate.length > 0 &&
                    candidate.length <= 100 &&
                    !usedIds.has(candidate)
                ) {
                    suppliedId = candidate;
                    break;
                }
            }
        }
        if (!suppliedId && isRecord(value.folderNamesById)) {
            for (const [candidateId, candidateName] of Object.entries(value.folderNamesById)) {
                if (
                    typeof candidateName === "string" &&
                    candidateName.trim().toLocaleLowerCase() === folder.toLocaleLowerCase() &&
                    candidateId.length > 0 &&
                    candidateId.length <= 100 &&
                    !usedIds.has(candidateId)
                ) {
                    suppliedId = candidateId;
                    break;
                }
            }
        }
        let id = suppliedId ?? `folder-${index + 1}`;
        while (usedIds.has(id)) id = `${id}-normalized`;
        usedIds.add(id);
        folderIds[folder] = id;
        folderNamesById[id] = folder;
    }

    const assignments: Record<string, string[]> = Object.create(null);
    if (isRecord(value.assignments)) {
        for (const [key, assignedFolders] of Object.entries(value.assignments)) {
            if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
            const values =
                typeof assignedFolders === "string"
                    ? [assignedFolders]
                    : Array.isArray(assignedFolders)
                        ? assignedFolders.filter(
                            (folder): folder is string => typeof folder === "string",
                        )
                        : [];
            const validFolders = [...new Set(values.flatMap(folder => {
                const canonical = folderAliases.get(folder.trim().toLocaleLowerCase());
                return canonical ? [canonical] : [];
            }))];
            if (validFolders.length) assignments[key] = validFolders;
        }
    }
    const titleOverrides: Record<string, string> = Object.create(null);
    if (isRecord(value.titleOverrides)) {
        for (const [key, title] of Object.entries(value.titleOverrides)) {
            if (
                key === "__proto__" ||
                key === "constructor" ||
                key === "prototype" ||
                typeof title !== "string"
            )
                continue;
            const trimmedTitle = title.trim();
            if (trimmedTitle) titleOverrides[key] = trimmedTitle;
        }
    }
    const layoutSize =
        value.layoutSize === "medium" || value.layoutSize === "large" ? value.layoutSize : "small";
    const folderAssignmentsById: Record<string, string[]> = Object.create(null);
    if (isRecord(value.folderAssignmentsById)) {
        for (const [key, assignedIds] of Object.entries(value.folderAssignmentsById)) {
            if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
            if (!Array.isArray(assignedIds)) continue;
            const validIds = [...new Set(assignedIds.flatMap(id => {
                if (typeof id !== "string") return [];
                if (Object.hasOwn(folderNamesById, id)) return [id];
                const name =
                    isRecord(value.folderNamesById) &&
                    typeof value.folderNamesById[id] === "string"
                        ? value.folderNamesById[id].trim()
                        : "";
                const canonical = folderAliases.get(name.toLocaleLowerCase());
                const currentId = canonical ? folderIds[canonical] : undefined;
                return currentId ? [currentId] : [];
            }))];
            if (validIds.length) folderAssignmentsById[key] = validIds;
        }
    }
    for (const [key, assignedFolders] of Object.entries(assignments)) {
        const assignedIds = assignedFolders
            .map(folder => folderIds[folder])
            .filter((id): id is string => typeof id === "string");
        if (assignedIds.length)
            folderAssignmentsById[key] = [
                ...new Set([...(folderAssignmentsById[key] ?? []), ...assignedIds]),
            ];
    }

    return {
        folders,
        assignments,
        titleOverrides,
        layoutSize,
        folderIds,
        folderNamesById,
        folderAssignmentsById,
    };
}

export function selectedFolderValue(value: unknown): string | undefined {
    if (typeof value === "string") return value;
    if (isRecord(value) && typeof value.value === "string") return value.value;
}

export function getSerializableFavoriteMap(nativeMapOverride?: Record<string, unknown>) {
    const favorites = Object.create(null) as Record<string, Record<string, unknown>>;
    for (const [key, value] of Object.entries(nativeMapOverride ?? getNativeFavoriteMap())) {
        if (!isRecord(value)) continue;

        const serializable = Object.fromEntries(
            Object.entries(value).filter(
                ([field, fieldValue]) =>
                    field !== "gifVaultVerifiedReplacement" &&
                    field !== "gifVaultSourceIdentity" &&
                    (
                        typeof fieldValue === "string" ||
                        typeof fieldValue === "number" ||
                        typeof fieldValue === "boolean" ||
                        fieldValue === null
                    ),
            ),
        );
        const src = normalizeGifProxyUrl(value.src);
        if (src) serializable.src = src;
        if (httpUrl(value.url) || httpUrl(value.src) || httpUrl(key)) favorites[key] = serializable;
    }
    return favorites;
}

export function readBackupFavorites(value: unknown): Record<string, Record<string, unknown>> {
    if (!isRecord(value)) return {};

    const favorites = Object.create(null) as Record<string, Record<string, unknown>>;
    for (const [key, entry] of Object.entries(value)) {
        if (!isRecord(entry)) continue;

        const url = getFavoriteIdentityUrl(key, entry);
        if (!url) continue;

        const favorite = Object.fromEntries(
            Object.entries(entry).filter(
                ([field, value]) =>
                    field !== "gifVaultVerifiedReplacement" &&
                    field !== "gifVaultSourceIdentity" &&
                    (
                        typeof value === "string" ||
                        typeof value === "number" ||
                        typeof value === "boolean" ||
                        value === null
                    ),
            ),
        );
        favorite.format = entry.format === 2 ? 2 : 1;
        favorite.url = url;
        favorite.src = httpUrl(entry.src) ?? url;
        favorite.width = positiveDimensionOr32(entry.width);
        favorite.height = positiveDimensionOr32(entry.height);
        const favoriteKey = normalizeGifFavoriteKey(httpUrl(key) ? key : url);
        if (favoriteKey) favorites[favoriteKey] = favorite;
    }
    return favorites;
}
