/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { showToast, UserSettingsActionCreators } from "@webpack/common";

import { FavoriteGIFProto } from "../data/favoriteGifProto";
import {
    cacheGifVaultFolders,
    getFavoriteIdentityUrl,
    getFavorites,
    getGifUrlCandidates,
    getNativeFavoriteMap,
    getSerializableFavoriteMap,
    httpUrl,
    isRecord,
    normalizeGifFavoriteKey,
    readBackupFavorites,
    readLibraryData,
} from "../data/gifData";
import { computeGifSha256, validateGifBytes } from "../data/media";
import {
    DATA_KEY,
    type FavoriteGif,
    type GifFolderExportProgress,
    type GifLibraryData,
    normalizeGifVaultFilename,
    parseGifJsonBackup,
    serializeGifV2Backup,
    serializeGifV2FolderManifest,
} from "../data/types";
import { logger } from "../logger";
import { Native } from "../nativeApi";
import {
    getAccountScopedData,
    getCurrentGifVaultAccountId,
    isGifVaultAccountCurrent,
    updateAccountScopedData,
} from "./accountStorage";
import {
    commitBrowserStagedExport,
    createBrowserExportFileReadAdapter,
    createNativeExportFileReadAdapter,
    type ExistingGifExportEntry,
    type GifExportFileReadAdapter,
    MAX_LEGACY_EXPORT_REUSE_BYTES,
    readExistingGifExportIndex,
} from "./folderFiles";
import { mergeImportedLibrary } from "./libraryMutations";
import {
    cancelGifResponseBody,
    fetchGifWithRetry,
    readResponseBlobWithGifTimeout,
    throwIfGifOperationAborted,
} from "./network";

export interface VerifiedGifFavoriteReplacement {
    nativeKey: string;
    sourceIdentity: string;
}

export async function exportGifVaultBackup(accountId = getCurrentGifVaultAccountId()) {
    if (!accountId)
        throw new Error("GIF Vault is unavailable until Discord identifies the current account.");
    const nativeFavoriteMap = getNativeFavoriteMap();
    const favoriteSnapshot = getSerializableFavoriteMap(nativeFavoriteMap);
    const library = readLibraryData(
        (await getAccountScopedData<unknown>(DATA_KEY, DATA_KEY, accountId)).value,
    );
    if (!isGifVaultAccountCurrent(accountId))
        throw new DOMException("The Discord account changed.", "AbortError");
    const serialized = serializeGifV2Backup(favoriteSnapshot, library);
    const blob = new Blob([serialized], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `gif-vault-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function getSafeFilenamePart(value: string) {
    const safe = value
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
        .replace(/\s+/g, "_")
        .replace(/_+/g, "_")
        .replace(/^[._]+|[._]+$/g, "")
        .slice(0, 80);
    return safe || "gif";
}

export function getGifExportName(
    gif: FavoriteGif,
    library: GifLibraryData,
    nativeFavoriteMap: Record<string, unknown>,
) {
    if (library.titleOverrides[gif.key]) return library.titleOverrides[gif.key];

    const favorite = nativeFavoriteMap[gif.key];
    if (isRecord(favorite)) {
        const title =
            (typeof favorite.title === "string" && favorite.title.trim()) ||
            (typeof favorite.name === "string" && favorite.name.trim());
        if (title) return title;
    }

    return gif.title?.trim() || "GIF";
}

function getGifExtension(contentType: string, url: string, format: number, detectedExtension?: string) {
    if (detectedExtension) return detectedExtension;
    const mimeExtensions: Record<string, string> = {
        "image/avif": "avif",
        "image/gif": "gif",
        "image/jpeg": "jpg",
        "image/png": "png",
        "image/webp": "webp",
        "video/mp4": "mp4",
        "video/webm": "webm",
    };
    const mimeExtension = mimeExtensions[contentType.split(";")[0].trim().toLocaleLowerCase()];
    if (mimeExtension) return mimeExtension;

    const urlExtension = new URL(url).pathname
        .match(/\.([a-z0-9]{1,5})$/i)?.[1]
        ?.toLocaleLowerCase();
    if (urlExtension && Object.values(mimeExtensions).includes(urlExtension)) return urlExtension;
    return format === 2 ? "mp4" : "gif";
}

function getStableExportIdentity(gif: FavoriteGif) {
    let hash = 0x811c9dc5;
    const identity = `${gif.key}\0${gif.url}`;
    for (let index = 0; index < identity.length; index++) {
        hash ^= identity.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, "0");
}

export function allocateExportFilename(
    gif: FavoriteGif,
    title: string,
    extension: string,
    reservedNames: Set<string>,
) {
    const stem = `${getSafeFilenamePart(title)}_${getStableExportIdentity(gif)}`;
    let filename = `${stem}.${extension}`;
    let suffix = 2;
    while ([...reservedNames].some(reserved =>
        normalizeGifVaultFilename(reserved) === normalizeGifVaultFilename(filename)
    )) {
        filename = `${stem}_${suffix}.${extension}`;
        suffix++;
    }
    reservedNames.add(filename);
    return filename;
}

function findExistingExportEntry(
    gif: FavoriteGif,
    index: Awaited<ReturnType<typeof readExistingGifExportIndex>>,
) {
    const byKey = index.byKey.get(gif.key);
    const identityUrl = normalizeGifFavoriteKey(gif.url);
    const byUrl = identityUrl ? index.byUrl.get(identityUrl) : undefined;
    if (byKey && byUrl && byKey.filename !== byUrl.filename)
        return undefined;
    return byKey ?? byUrl;
}

async function validateReusableExportEntry(
    gif: FavoriteGif,
    entry: ExistingGifExportEntry,
    adapter: GifExportFileReadAdapter,
) {
    const size = await adapter.fileSize(entry.filename);
    if (!size || (entry.size !== undefined && entry.size !== size))
        return undefined;

    if (entry.sha256) {
        let actualHash: string;
        try {
            actualHash = await adapter.sha256(entry.filename);
        } catch {
            return undefined;
        }
        if (actualHash.toLocaleLowerCase() !== entry.sha256.toLocaleLowerCase())
            return undefined;
        return { size, sha256: entry.sha256 };
    } else {
        let bytes: Uint8Array;
        try {
            bytes = await adapter.readBytes(entry.filename, MAX_LEGACY_EXPORT_REUSE_BYTES);
            validateGifBytes(bytes);
            const actualHash = await adapter.sha256(entry.filename);
            return { size, sha256: actualHash };
        } catch {
            return undefined;
        }
    }
}

export async function processGifExportItem(
    gif: FavoriteGif,
    index: number,
    title: string,
    library: GifLibraryData,
    existingIndex: Awaited<ReturnType<typeof readExistingGifExportIndex>>,
    adapter: GifExportFileReadAdapter,
    reservedNames: Set<string>,
    claimedFilenames: Map<string, string>,
    signal: AbortSignal,
    stageMedia: (filename: string, bytes: Uint8Array, blob: Blob) => Promise<void>,
) {
    const existingEntry = findExistingExportEntry(gif, existingIndex);
    if (existingEntry) {
        const existingKey = normalizeGifVaultFilename(existingEntry.filename);
        const claimedBy = claimedFilenames.get(existingKey);
        if (!claimedBy || claimedBy === gif.key) {
            const reusable = await validateReusableExportEntry(gif, existingEntry, adapter);
            if (reusable) {
                claimedFilenames.set(existingKey, gif.key);
                return {
                    file: {
                        index: index + 1,
                        filename: existingEntry.filename,
                        key: gif.key,
                        title,
                        folders: library.assignments[gif.key] ?? [],
                        size: reusable.size,
                        sha256: reusable.sha256,
                    },
                };
            }
        }
    }

    let media: Awaited<ReturnType<typeof resolveValidatedGifMedia>>;
    try {
        media = await resolveValidatedGifMedia(gif, signal);
    } catch (error) {
        if (signal.aborted)
            throw new DOMException("The export was cancelled.", "AbortError");
        return {
            failed: {
                title: gif.title,
                error: error instanceof Error ? error.message : "No downloadable URL",
            },
        };
    }
    const { blob, bytes, extension, url } = media;
    const filename = allocateExportFilename(
        gif,
        title,
        getGifExtension(blob.type, url, gif.format, extension),
        reservedNames,
    );
    const sha256 = await computeSha256(bytes);
    try {
        await stageMedia(filename, bytes, blob);
    } catch (error) {
        if (signal.aborted)
            throw new DOMException("The export was cancelled.", "AbortError");
        return {
            failed: {
                title: gif.title,
                error: error instanceof Error ? error.message : "Could not stage the exported file",
            },
        };
    }
    return {
        file: {
            index: index + 1,
            filename,
            key: gif.key,
            title,
            folders: library.assignments[gif.key] ?? [],
            size: bytes.byteLength,
            sha256,
        },
    };
}

export async function validateDownloadedMedia(blob: Blob, _url: string, _format: number) {
    if (!blob.size)
        throw new Error("The downloaded media is empty.");

    const bytes = new Uint8Array(await blob.arrayBuffer());
    const extension = validateGifBytes(bytes);
    return { bytes, extension };
}

export { validateGifBytes } from "../data/media";

async function computeSha256(bytes: Uint8Array) {
    return computeGifSha256(bytes);
}

async function writeDirectoryFile(
    directory: FileSystemDirectoryHandle,
    filename: string,
    content: Blob | string,
) {
    const file = await directory.getFileHandle(filename, { create: true });
    const writable = await file.createWritable();
    await writable.write(content);
    await writable.close();
}

export async function resolveValidatedGifMedia(
    gif: FavoriteGif,
    signal: AbortSignal,
) {
    let lastError: unknown;
    for (const candidate of await getGifUrlCandidates(gif)) {
        throwIfGifOperationAborted(signal);
        let response: Response;
        try {
            response = await fetchGifWithRetry(candidate, signal, 60_000);
        } catch (error) {
            if (signal.aborted)
                throw new DOMException("The export was cancelled.", "AbortError");
            lastError = error;
            continue;
        }
        if (!response.ok) {
            await cancelGifResponseBody(response);
            lastError = new Error(`HTTP ${response.status}`);
            continue;
        }
        try {
            const blob = await readResponseBlobWithGifTimeout(response, signal);
            const validated = await validateDownloadedMedia(blob, candidate, gif.format);
            return {
                blob,
                bytes: validated.bytes,
                extension: validated.extension,
                url: candidate,
            };
        } catch (error) {
            await cancelGifResponseBody(response);
            if (signal.aborted)
                throw new DOMException("The export was cancelled.", "AbortError");
            lastError = error;
        }
    }
    throw lastError instanceof Error ? lastError : new Error("No downloadable URL");
}

export async function exportFavoriteGifsToNativeFolder(
    folderPath: string,
    signal: AbortSignal,
    onProgress: (progress: GifFolderExportProgress) => void,
    accountId = getCurrentGifVaultAccountId(),
) {
    if (!Native) throw new Error("Native folder export is unavailable.");
    if (!accountId)
        throw new Error("GIF Vault is unavailable until Discord identifies the current account.");

    const nativeFavoriteMap = getNativeFavoriteMap();
    const gifs = getFavorites(nativeFavoriteMap);
    const favoriteSnapshot = getSerializableFavoriteMap(nativeFavoriteMap);
    const library = readLibraryData(
        (await getAccountScopedData<unknown>(DATA_KEY, DATA_KEY, accountId)).value,
    );
    if (!isGifVaultAccountCurrent(accountId))
        throw new DOMException("The Discord account changed.", "AbortError");
    if (signal.aborted)
        throw new DOMException("The export was cancelled.", "AbortError");
    const gifsSnapshot = gifs.map(gif => ({ ...gif }));
    if (!gifs.length) throw new Error("No favorite GIFs are currently available to download.");
    const fileAdapter = createNativeExportFileReadAdapter(Native, folderPath);
    const reservedNames = new Set(await fileAdapter.listFiles());
    const existingIndex = await readExistingGifExportIndex(fileAdapter);
    const claimedFilenames = new Map<string, string>();

    const files: Array<{
        index: number;
        filename: string;
        key: string;
        title: string;
        folders: string[];
        size?: number;
        sha256?: string;
    }> = [];
    const failed: Array<{ title: string; error: string; }> = [];
    let stagingId: string | undefined;
    const stagedFilenames = new Set<string>();
    try {
        stagingId = await Native.beginStagedExport(folderPath);
        onProgress({ completed: 0, total: gifs.length, phase: "downloading" });

        for (const [index, gif] of gifsSnapshot.entries()) {
            if (signal.aborted) throw new DOMException("The export was cancelled.", "AbortError");
            if (!isGifVaultAccountCurrent(accountId))
                throw new DOMException("The Discord account changed.", "AbortError");
            const title = getGifExportName(gif, library, favoriteSnapshot);
            const outcome = await processGifExportItem(
                gif,
                index,
                title,
                library,
                existingIndex,
                fileAdapter,
                reservedNames,
                claimedFilenames,
                signal,
                async (filename, bytes) => {
                    await Native!.stageBytes(folderPath, stagingId!, filename, bytes);
                    stagedFilenames.add(filename);
                },
            );
            if (outcome.file) files.push(outcome.file);
            if (outcome.failed) failed.push(outcome.failed);
            onProgress({ completed: index + 1, total: gifs.length, phase: "downloading" });
        }

        if (signal.aborted) throw new DOMException("The export was cancelled.", "AbortError");
        onProgress({
            completed: gifs.length,
            total: gifs.length,
            phase: "manifest",
            failed: failed.length,
        });
        const manifestJson = serializeGifV2FolderManifest(
            favoriteSnapshot,
            library,
            files,
            {
                exportedAt: new Date().toISOString(),
                failed,
            },
        );
        if (stagedFilenames.size) {
            if (!isGifVaultAccountCurrent(accountId))
                throw new DOMException("The Discord account changed.", "AbortError");
            const commitResult = await Native.commitStagedExport(
                folderPath,
                stagingId,
                manifestJson,
                [...stagedFilenames],
            );
            return {
                failedCount: failed.length,
                cleanupWarning: commitResult.cleanupWarning,
            };
        } else {
            if (!isGifVaultAccountCurrent(accountId))
                throw new DOMException("The Discord account changed.", "AbortError");
            const commitResult = await Native.commitStagedExport(
                folderPath,
                stagingId,
                manifestJson,
                [],
            );
            return {
                failedCount: failed.length,
                cleanupWarning: commitResult.cleanupWarning,
            };
        }
    } catch (error) {
        if (stagingId)
            await Native.cleanupStagedExport(folderPath, stagingId).catch(() => undefined);
        throw error;
    }
}

export async function exportFavoriteGifsToFolder(
    directory: FileSystemDirectoryHandle,
    signal: AbortSignal,
    onProgress: (progress: GifFolderExportProgress) => void,
    accountId = getCurrentGifVaultAccountId(),
) {
    if (!accountId)
        throw new Error("GIF Vault is unavailable until Discord identifies the current account.");
    const nativeFavoriteMap = getNativeFavoriteMap();
    const gifs = getFavorites(nativeFavoriteMap);
    const favoriteSnapshot = getSerializableFavoriteMap(nativeFavoriteMap);
    const library = readLibraryData(
        (await getAccountScopedData<unknown>(DATA_KEY, DATA_KEY, accountId)).value,
    );
    if (!isGifVaultAccountCurrent(accountId))
        throw new DOMException("The Discord account changed.", "AbortError");
    if (signal.aborted)
        throw new DOMException("The export was cancelled.", "AbortError");
    const gifsSnapshot = gifs.map(gif => ({ ...gif }));
    if (!gifs.length) throw new Error("No favorite GIFs are currently available to download.");
    const fileAdapter = createBrowserExportFileReadAdapter(directory);
    const reservedNames = new Set(await fileAdapter.listFiles());
    const existingIndex = await readExistingGifExportIndex(fileAdapter);
    const claimedFilenames = new Map<string, string>();

    const files: Array<{
        index: number;
        filename: string;
        key: string;
        title: string;
        folders: string[];
        size?: number;
        sha256?: string;
    }> = [];
    const failed: Array<{ title: string; error: string; }> = [];
    const stagingId = crypto.randomUUID();
    const stagingName = `.gif-vault-staging-${stagingId}`;
    const stagingDirectory = await directory.getDirectoryHandle(stagingName, { create: true });
    const stagedFilenames = new Set<string>();
    try {
        onProgress({ completed: 0, total: gifs.length, phase: "downloading" });

        for (const [index, gif] of gifsSnapshot.entries()) {
            if (signal.aborted) throw new DOMException("The export was cancelled.", "AbortError");
            if (!isGifVaultAccountCurrent(accountId))
                throw new DOMException("The Discord account changed.", "AbortError");
            const title = getGifExportName(gif, library, favoriteSnapshot);
            const outcome = await processGifExportItem(
                gif,
                index,
                title,
                library,
                existingIndex,
                fileAdapter,
                reservedNames,
                claimedFilenames,
                signal,
                async (filename, _bytes, blob) => {
                    await writeDirectoryFile(stagingDirectory, filename, blob);
                    stagedFilenames.add(filename);
                },
            );
            if (outcome.file) files.push(outcome.file);
            if (outcome.failed) failed.push(outcome.failed);
            onProgress({ completed: index + 1, total: gifs.length, phase: "downloading" });
        }

        if (signal.aborted) throw new DOMException("The export was cancelled.", "AbortError");
        onProgress({
            completed: gifs.length,
            total: gifs.length,
            phase: "manifest",
            failed: failed.length,
        });
        const manifestJson = serializeGifV2FolderManifest(
            favoriteSnapshot,
            library,
            files,
            {
                exportedAt: new Date().toISOString(),
                failed,
            },
        );
        if (stagedFilenames.size) {
            if (!isGifVaultAccountCurrent(accountId))
                throw new DOMException("The Discord account changed.", "AbortError");
            const result = await commitBrowserStagedExport(
                directory,
                stagingDirectory,
                stagingName,
                [...stagedFilenames],
                manifestJson,
            );
            return { failedCount: failed.length, cleanupWarning: result.cleanupWarning };
        } else {
            if (!isGifVaultAccountCurrent(accountId))
                throw new DOMException("The Discord account changed.", "AbortError");
            const result = await commitBrowserStagedExport(
                directory,
                stagingDirectory,
                stagingName,
                [],
                manifestJson,
            );
            return { failedCount: failed.length, cleanupWarning: result.cleanupWarning };
        }
    } catch (error) {
        await directory.removeEntry(stagingName, { recursive: true }).catch(() => undefined);
        throw error;
    }
}

export async function importGifVaultBackupData(
    backup: unknown,
    accountId = getCurrentGifVaultAccountId(),
    signal?: AbortSignal,
    verifiedReplacementMap?: ReadonlyMap<string, VerifiedGifFavoriteReplacement>,
) {
    if (!accountId)
        throw new Error("GIF Vault is unavailable until Discord identifies the current account.");
    if (signal?.aborted)
        throw new DOMException("The GIF Vault import was cancelled.", "AbortError");
    const parsedBackup = parseGifJsonBackup(backup);
    if (!parsedBackup)
        throw new Error("This is not a supported GIF Vault backup.");

    const library = readLibraryData(parsedBackup.library);
    const importedFavorites = readBackupFavorites(parsedBackup.favoriteGifs);
    const normalizedVerifiedReplacementMap = verifiedReplacementMap
        ? new Map<string, VerifiedGifFavoriteReplacement>()
        : undefined;
    const ambiguousVerifiedReplacementKeys = new Set<string>();
    if (verifiedReplacementMap && normalizedVerifiedReplacementMap) {
        for (const [url, replacement] of verifiedReplacementMap) {
            const normalizedUrl = normalizeGifFavoriteKey(url) ?? url;
            const normalized = {
                nativeKey: replacement.nativeKey,
                sourceIdentity:
                    normalizeGifFavoriteKey(replacement.sourceIdentity) ??
                    replacement.sourceIdentity,
            };
            const prior = normalizedVerifiedReplacementMap.get(normalizedUrl);
            if (
                prior &&
                (
                    prior.nativeKey !== normalized.nativeKey ||
                    prior.sourceIdentity !== normalized.sourceIdentity
                )
            ) {
                normalizedVerifiedReplacementMap.delete(normalizedUrl);
                ambiguousVerifiedReplacementKeys.add(normalizedUrl);
                continue;
            }
            if (ambiguousVerifiedReplacementKeys.has(normalizedUrl)) continue;
            normalizedVerifiedReplacementMap.set(normalizedUrl, normalized);
        }
    }
    let importCounts = { added: 0, existing: 0, merged: 0 };
    let importedKeyRemap = new Map<string, string>();
    let importedSourceKeyRemap = new Map<string, string>();
    let importedKeyOutcomes = new Map<string, "added" | "existing" | "repaired">();
    if (Object.keys(importedFavorites).length) {
        if (!isGifVaultAccountCurrent(accountId))
            throw new Error("The Discord account changed before the backup could be imported.");
        await UserSettingsActionCreators.FrecencyUserSettingsActionCreators.updateAsync(
            "favoriteGifs",
            current => {
                if (!isGifVaultAccountCurrent(accountId))
                    throw new DOMException("The Discord account changed.", "AbortError");
                if (signal?.aborted)
                    throw new DOMException("The GIF Vault import was cancelled.", "AbortError");
                if (!isRecord(current))
                    throw new Error("Discord's favorite GIF settings are unavailable.");
                const gifs: Record<string, unknown> = isRecord(current.gifs)
                    ? Object.assign(Object.create(null), current.gifs)
                    : Object.create(null);
                current.gifs = gifs;
                let added = 0;
                let existingCount = 0;
                let merged = 0;
                const nextImportedKeyRemap = new Map<string, string>();
                const nextImportedKeyOutcomes = new Map<
                    string,
                    "added" | "existing" | "repaired"
                >();
                const nextImportedSourceKeyRemap = new Map<string, string>();

                const existingUrls = new Set<string>();
                const existingUrlKeys = new Map<string, string>();
                const existingSourceKeys = new Map<string, string>();
                let maxExistingOrder = -1;
                for (const [key, favorite] of Object.entries(gifs)) {
                    if (!isRecord(favorite)) continue;
                    const url = getFavoriteIdentityUrl(key, favorite);
                    if (url) {
                        existingUrls.add(url);
                        existingUrlKeys.set(url, key);
                    }
                    existingSourceKeys.set(normalizeGifFavoriteKey(key) ?? key, key);
                    for (const source of [favorite.url, favorite.src, favorite.downloadUrl]) {
                        const sourceIdentity = normalizeGifFavoriteKey(source);
                        if (sourceIdentity) existingSourceKeys.set(sourceIdentity, key);
                    }
                    if (typeof favorite.order === "number" && Number.isFinite(favorite.order))
                        maxExistingOrder = Math.max(maxExistingOrder, favorite.order);
                }

                let nextOrder = maxExistingOrder + 1;
                for (const favorite of Object.values(gifs)) {
                    if (!isRecord(favorite)) continue;
                    if (typeof favorite.order === "number" && Number.isFinite(favorite.order))
                        continue;
                    favorite.order = nextOrder++;
                }

                const orderedImports = Object.entries(importedFavorites).map(
                    ([key, favorite], fallbackOrder) => ({
                        key,
                        favorite: { ...favorite },
                        fallbackOrder,
                        order:
                            typeof favorite.order === "number" && Number.isFinite(favorite.order)
                                ? favorite.order
                                : undefined,
                    }),
                );
                orderedImports.sort((a, b) =>
                    a.order !== undefined && b.order !== undefined
                        ? a.order - b.order || a.fallbackOrder - b.fallbackOrder
                        : a.order !== undefined
                            ? -1
                            : b.order !== undefined
                                ? 1
                                : a.fallbackOrder - b.fallbackOrder,
                );

                for (const { key, favorite } of orderedImports) {
                    const url = getFavoriteIdentityUrl(key, favorite);
                    if (
                        favorite.gifVaultVerifiedReplacement !== undefined ||
                        favorite.gifVaultSourceIdentity !== undefined
                    ) {
                        throw new Error("External GIF repair trust markers are not allowed.");
                    }
                    const verifiedReplacement = normalizedVerifiedReplacementMap?.get(key);
                    if (verifiedReplacement) {
                        const actualKey =
                            Object.hasOwn(gifs, verifiedReplacement.nativeKey)
                                ? verifiedReplacement.nativeKey
                                : undefined;
                        if (actualKey && isRecord(gifs[actualKey])) {
                            const existing = gifs[actualKey];
                            if (url) {
                                const src = httpUrl(favorite.src) ?? url;
                                existing.url = url;
                                existing.src = src;
                                existing.downloadUrl = src;
                            }
                            if (
                                typeof favorite.format === "number" &&
                                existing.format === undefined
                            ) {
                                existing.format = favorite.format;
                            }
                            if (
                                typeof favorite.width === "number" &&
                                existing.width === undefined
                            ) {
                                existing.width = favorite.width;
                            }
                            if (
                                typeof favorite.height === "number" &&
                                existing.height === undefined
                            ) {
                                existing.height = favorite.height;
                            }
                            const sourceKeys = Object.keys(gifs).filter(nativeKey => {
                                if (!isRecord(gifs[nativeKey])) return false;
                                const nativeFavorite = gifs[nativeKey];
                                if (
                                    (normalizeGifFavoriteKey(nativeKey) ?? nativeKey) ===
                                    verifiedReplacement.sourceIdentity
                                ) return true;
                                return [nativeFavorite.url, nativeFavorite.src, nativeFavorite.downloadUrl]
                                    .some(source => normalizeGifFavoriteKey(source) ===
                                        verifiedReplacement.sourceIdentity);
                            });
                            if (sourceKeys.length === 1) {
                                const [sourceKey] = sourceKeys;
                                const sourceFavorite = gifs[sourceKey];
                                const sourceUrl = isRecord(sourceFavorite)
                                    ? getFavoriteIdentityUrl(sourceKey, sourceFavorite)
                                    : undefined;
                                if (sourceKey === actualKey) {
                                    const replacementKey = httpUrl(key) ?? url;
                                    if (replacementKey && replacementKey !== sourceKey) {
                                        if (Object.hasOwn(gifs, replacementKey)) {
                                            nextImportedKeyOutcomes.set(key, "existing");
                                            existingCount++;
                                            nextImportedKeyRemap.set(key, actualKey);
                                            continue;
                                        }
                                        delete gifs[sourceKey];
                                        gifs[replacementKey] = existing;
                                        nextImportedSourceKeyRemap.set(sourceKey, replacementKey);
                                        if (sourceUrl) {
                                            existingUrlKeys.delete(sourceUrl);
                                            existingUrls.delete(sourceUrl);
                                        }
                                        existingUrlKeys.set(url ?? replacementKey, replacementKey);
                                        existingUrls.add(url ?? replacementKey);
                                        nextImportedKeyRemap.set(key, replacementKey);
                                        nextImportedKeyOutcomes.set(key, "repaired");
                                        merged++;
                                        continue;
                                    }
                                }
                                if (sourceKey !== actualKey) {
                                    delete gifs[sourceKey];
                                    nextImportedSourceKeyRemap.set(sourceKey, actualKey);
                                    if (sourceUrl && existingUrlKeys.get(sourceUrl) === sourceKey) {
                                        const nextExistingKey = Object.entries(gifs).find(
                                            ([nativeKey, value]) =>
                                                isRecord(value) &&
                                                getFavoriteIdentityUrl(nativeKey, value) === sourceUrl,
                                        )?.[0];
                                        if (nextExistingKey) {
                                            existingUrlKeys.set(sourceUrl, nextExistingKey);
                                        } else {
                                            existingUrlKeys.delete(sourceUrl);
                                            existingUrls.delete(sourceUrl);
                                        }
                                    }
                                    nextImportedKeyOutcomes.set(key, "repaired");
                                    merged++;
                                } else {
                                    nextImportedKeyOutcomes.set(key, "existing");
                                    existingCount++;
                                }
                            } else {
                                nextImportedKeyOutcomes.set(key, "existing");
                                existingCount++;
                            }
                            if (!nextImportedKeyRemap.has(key))
                                nextImportedKeyRemap.set(key, actualKey);
                            continue;
                        }
                    }

                    if (url && existingUrls.has(url)) {
                        const actualKey = existingUrlKeys.get(url)!;
                        nextImportedKeyRemap.set(key, actualKey);
                        nextImportedKeyOutcomes.set(key, "existing");
                        existingCount++;
                        continue;
                    }

                    if (Object.hasOwn(gifs, key))
                        throw new Error("A GIF favorite already uses this URL key.");
                    favorite.order = nextOrder++;
                    gifs[key] = FavoriteGIFProto.create(favorite);
                    if (url) {
                        existingUrls.add(url);
                        existingUrlKeys.set(url, key);
                    }
                    nextImportedKeyRemap.set(key, key);
                    nextImportedKeyOutcomes.set(key, "added");
                    added++;
                }

                importCounts = { added, existing: existingCount, merged };
                importedKeyRemap = nextImportedKeyRemap;
                importedKeyOutcomes = nextImportedKeyOutcomes;
                importedSourceKeyRemap = nextImportedSourceKeyRemap;
            },
            0,
            (error: unknown) => {
                logger.error("Failed to save imported favorite GIFs to Discord", error);
                showToast({
                    text: "Discord failed to save the imported favorite changes. The favorites may still appear locally, and GIF Vault folder metadata may already have been imported.",
                    variant: "critical",
                });
            },
        );
    }

    if (!isGifVaultAccountCurrent(accountId))
        throw new Error("The Discord account changed before GIF Vault metadata could be imported.");
    let mergedLibrary: GifLibraryData | undefined;
    await updateAccountScopedData(
        DATA_KEY,
        old => {
            const latest = readLibraryData(old);
            mergedLibrary = mergeImportedLibrary(
                latest,
                library,
                importedKeyRemap,
                importedSourceKeyRemap,
            );
            return mergedLibrary;
        },
        accountId,
    );
    if (!mergedLibrary) throw new Error("GIF Vault import metadata did not commit.");
    cacheGifVaultFolders(mergedLibrary.folders, accountId);
    return {
        ...importCounts,
        keyRemap: importedKeyRemap,
        keyOutcomes: importedKeyOutcomes,
    };
}

export async function importGifVaultBackup(
    file: File,
    accountId = getCurrentGifVaultAccountId(),
    signal?: AbortSignal,
) {
    if (file.size > 5 * 1024 * 1024)
        throw new Error("The GIF Vault backup is too large.");
    return importGifVaultBackupData(
        JSON.parse(await file.text()) as unknown,
        accountId,
        signal,
    );
}
