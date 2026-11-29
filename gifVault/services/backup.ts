/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { showToast, UserSettingsActionCreators } from "@webpack/common";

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
import {
    BACKUP_VERSION,
    DATA_KEY,
    type FavoriteGif,
    type GifFolderExportProgress,
    type GifLibraryData,
    isGifFolderManifest,
    parseGifJsonBackup,
} from "../data/types";
import { logger } from "../logger";
import { Native } from "../nativeApi";
import {
    fetchGifWithRetry,
    readResponseBlobWithGifTimeout,
} from "./network";
import {
    getAccountScopedData,
    getCurrentGifVaultAccountId,
    isGifVaultAccountCurrent,
    updateAccountScopedData,
} from "./accountStorage";
import {
    createBrowserExportFileReadAdapter,
    createNativeExportFileReadAdapter,
    readDirectoryManifest,
} from "./folderFiles";
import { mergeImportedLibrary } from "./libraryMutations";

export async function exportGifVaultBackup() {
    const library = readLibraryData(
        (await getAccountScopedData<unknown>(DATA_KEY, DATA_KEY)).value,
    );
    const backup = {
        version: BACKUP_VERSION,
        favoriteGifs: getSerializableFavoriteMap(),
        library,
    };
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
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

function getGifExportName(gif: FavoriteGif, library: GifLibraryData) {
    if (library.titleOverrides[gif.key]) return library.titleOverrides[gif.key];

    const favorite = getNativeFavoriteMap()[gif.key];
    if (isRecord(favorite)) {
        const title =
            (typeof favorite.title === "string" && favorite.title.trim()) ||
            (typeof favorite.name === "string" && favorite.name.trim());
        if (title) return title;
    }

    return library.assignments[gif.key]?.join("_") || "unfiled";
}

function getGifExtension(contentType: string, url: string, format: number) {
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

function allocateExportFilename(
    gif: FavoriteGif,
    title: string,
    extension: string,
    reservedNames: Set<string>,
) {
    const stem = `${getSafeFilenamePart(title)}_${getStableExportIdentity(gif)}`;
    let filename = `${stem}.${extension}`;
    let suffix = 2;
    while ([...reservedNames].some(reserved =>
        reserved.normalize("NFKC").toLocaleLowerCase() ===
        filename.normalize("NFKC").toLocaleLowerCase()
    )) {
        filename = `${stem}_${suffix}.${extension}`;
        suffix++;
    }
    reservedNames.add(filename);
    return filename;
}

async function validateDownloadedMedia(blob: Blob, url: string, format: number) {
    if (!blob.size)
        throw new Error("The downloaded media is empty.");

    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.length < 6)
        throw new Error("The downloaded media is too short to be recognized.");

    const ascii = String.fromCharCode(...bytes.subarray(0, 12));
    const isGif = ascii.startsWith("GIF87a") || ascii.startsWith("GIF89a");
    const isPng = bytes[0] === 0x89 && ascii.slice(1, 4) === "PNG";
    const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    const isWebp = ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP";
    const isWebm = bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
    const isAvif = ascii.slice(4, 12).includes("ftyp") &&
        (ascii.includes("avif") || ascii.includes("avis"));
    const isMp4 = ascii.slice(4, 12).includes("ftyp");

    if (!(isGif || isPng || isJpeg || isWebp || isAvif || isMp4 || isWebm))
        throw new Error("The downloaded response is not recognizable media.");

    const mime = blob.type.split(";")[0].trim().toLocaleLowerCase();
    if (mime && ![
        "application/octet-stream",
        "binary/octet-stream",
        "image/gif",
        "image/jpeg",
        "image/png",
        "image/webp",
        "image/avif",
        "video/mp4",
        "video/webm",
    ].includes(mime))
        throw new Error(`Unsupported media type: ${mime}`);

    return bytes;
}

async function computeSha256(bytes: Uint8Array) {
    const digest = await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes).buffer);
    return [...new Uint8Array(digest)]
        .map(byte => byte.toString(16).padStart(2, "0"))
        .join("");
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

async function computeBlobSha256(blob: Blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return computeSha256(bytes);
}

async function commitBrowserStagedExport(
    directory: FileSystemDirectoryHandle,
    stagingDirectory: FileSystemDirectoryHandle,
    stagingName: string,
    filenames: string[],
    manifest: string,
) {
    const backedUp = new Map<string, Blob>();
    const attempted = new Set<string>();
    let previousManifest: Blob | undefined;
    try {
        previousManifest = await (await directory.getFileHandle("gif-vault-export.json")).getFile();
    } catch {
        previousManifest = undefined;
    }
    try {
        for (const filename of filenames) {
            attempted.add(filename);
            try {
                const existingHandle = await directory.getFileHandle(filename);
                backedUp.set(filename, await existingHandle.getFile());
            } catch { }

            const stagedHandle = await stagingDirectory.getFileHandle(filename);
            const stagedBlob = await stagedHandle.getFile();
            await writeDirectoryFile(directory, filename, stagedBlob);
        }

        await writeDirectoryFile(directory, "gif-vault-export.json", manifest);
    } catch (error) {
        for (const filename of [...attempted].reverse()) {
            const previous = backedUp.get(filename);
            if (previous)
                await writeDirectoryFile(directory, filename, previous).catch(() => undefined);
            else
                await directory.removeEntry(filename).catch(() => undefined);
        }
        if (previousManifest)
            await writeDirectoryFile(directory, "gif-vault-export.json", previousManifest).catch(() => undefined);
        else
            await directory.removeEntry("gif-vault-export.json").catch(() => undefined);
        throw error;
    } finally {
        await directory.removeEntry(stagingName, { recursive: true }).catch(() => undefined);
    }
}

let gifExportProgress: GifFolderExportProgress | undefined;
let gifExportBusy = false;
const gifExportSubscribers = new Set<
    (progress: GifFolderExportProgress | undefined, busy: boolean) => void
>();

export function updateGifExportStatus(
    progress: GifFolderExportProgress | undefined,
    busy = gifExportBusy,
) {
    gifExportProgress = progress;
    gifExportBusy = busy;
    for (const subscriber of gifExportSubscribers) subscriber(gifExportProgress, gifExportBusy);
}

export function subscribeGifExportStatus(
    subscriber: (progress: GifFolderExportProgress | undefined, busy: boolean) => void,
) {
    gifExportSubscribers.add(subscriber);
    subscriber(gifExportProgress, gifExportBusy);
    return () => {
        gifExportSubscribers.delete(subscriber);
    };
}

export function getGifExportProgress() {
    return gifExportProgress;
}

export async function exportFavoriteGifsToNativeFolder(
    folderPath: string,
    signal: AbortSignal,
    onProgress: (progress: GifFolderExportProgress) => void,
) {
    if (!Native) throw new Error("Native folder export is unavailable.");

    const library = readLibraryData(
        (await getAccountScopedData<unknown>(DATA_KEY, DATA_KEY)).value,
    );
    const gifs = getFavorites();
    const favoriteSnapshot = getSerializableFavoriteMap();
    const gifsSnapshot = gifs.map(gif => ({ ...gif }));
    if (!gifs.length) throw new Error("No favorite GIFs are currently available to download.");
    const fileAdapter = createNativeExportFileReadAdapter(Native, folderPath);
    const reservedNames = new Set(await fileAdapter.listFiles());

    const existingByKey = new Map<string, { filename: string; size?: number; sha256?: string; }>();
    const existingByUrl = new Map<string, { filename: string; size?: number; sha256?: string; }>();
    const manifestJson = await fileAdapter.readTextFile("gif-vault-export.json");
    if (manifestJson) {
        try {
            const existingManifest = JSON.parse(manifestJson) as unknown;
            if (isGifFolderManifest(existingManifest) && Array.isArray(existingManifest.files)) {
                for (const file of existingManifest.files) {
                    if (
                        !isRecord(file) ||
                        typeof file.filename !== "string" ||
                        typeof file.key !== "string"
                    )
                        continue;
                    existingByKey.set(file.key, {
                        filename: file.filename,
                        size: typeof file.size === "number" ? file.size : undefined,
                        sha256: typeof file.sha256 === "string" ? file.sha256 : undefined,
                    });
                    const favorite = existingManifest.favoriteGifs?.[file.key];
                    if (isRecord(favorite)) {
                        const identityUrl = getFavoriteIdentityUrl(file.key, favorite);
                        if (identityUrl)
                            existingByUrl.set(identityUrl, {
                                filename: file.filename,
                                size: typeof file.size === "number" ? file.size : undefined,
                                sha256: typeof file.sha256 === "string" ? file.sha256 : undefined,
                            });
                    }
                }
            }
        } catch (error) {
            logger.error("Could not parse an existing GIF folder manifest", error);
        }
    }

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
    const stagedFilenames = new Set<string>();
    try {
        onProgress({ completed: 0, total: gifs.length, phase: "downloading" });

        for (const [index, gif] of gifsSnapshot.entries()) {
            if (signal.aborted) throw new DOMException("The export was cancelled.", "AbortError");
            const title = getGifExportName(gif, library);
            const existingEntry = existingByKey.get(gif.key) ?? existingByUrl.get(gif.url);
            if (existingEntry) {
                const size = await fileAdapter.fileSize(existingEntry.filename);
                const sizeMatches = size > 0 &&
                    (existingEntry.size === undefined || existingEntry.size === size);
                let hashMatches = !existingEntry.sha256;
                if (!hashMatches && sizeMatches) {
                    try {
                        hashMatches = await fileAdapter.sha256(existingEntry.filename) === existingEntry.sha256;
                    } catch {
                        hashMatches = false;
                    }
                }
                if (sizeMatches && hashMatches) {
                    files.push({
                        index: index + 1,
                        filename: existingEntry.filename,
                        key: gif.key,
                        title,
                        folders: library.assignments[gif.key] ?? [],
                        size,
                        sha256: existingEntry.sha256,
                    });
                    onProgress({ completed: index + 1, total: gifs.length, phase: "downloading" });
                    continue;
                }
            }

            let response: Response | undefined;
            let url: string | undefined;
            let lastError: unknown;
            for (const candidate of await getGifUrlCandidates(gif)) {
                if (signal.aborted) throw new DOMException("The export was cancelled.", "AbortError");
                try {
                    const candidateResponse = await fetchGifWithRetry(candidate, signal, 60_000);
                    if (candidateResponse.ok) {
                        response = candidateResponse;
                        url = candidate;
                        break;
                    }
                    lastError = new Error(`HTTP ${candidateResponse.status}`);
                } catch (error) {
                    if (signal.aborted)
                        throw new DOMException("The export was cancelled.", "AbortError");
                    lastError = error;
                }
            }
            if (!response || !url) {
                failed.push({
                    title: gif.title,
                    error: lastError instanceof Error ? lastError.message : "No downloadable URL",
                });
                onProgress({ completed: index + 1, total: gifs.length, phase: "downloading" });
                continue;
            }

            let blob: Blob;
            let bytes: Uint8Array;
            try {
                blob = await readResponseBlobWithGifTimeout(response, signal);
                bytes = await validateDownloadedMedia(blob, url, gif.format);
            } catch (error) {
                failed.push({
                    title: gif.title,
                    error: error instanceof Error ? error.message : "Could not validate downloaded data",
                });
                onProgress({ completed: index + 1, total: gifs.length, phase: "downloading" });
                continue;
            }
            const filename = existingEntry
                ? existingEntry.filename
                : allocateExportFilename(
                    gif,
                    title,
                    getGifExtension(blob.type, url, gif.format),
                    reservedNames,
                );
            const sha256 = await computeSha256(bytes);
            try {
                await Native.stageBytes(folderPath, stagingId, filename, bytes);
                stagedFilenames.add(filename);
            } catch (error) {
                if (signal.aborted)
                    throw new DOMException("The export was cancelled.", "AbortError");
                failed.push({
                    title: gif.title,
                    error: error instanceof Error ? error.message : "Could not stage the exported file",
                });
                onProgress({ completed: index + 1, total: gifs.length, phase: "downloading" });
                continue;
            }
            files.push({
                index: index + 1,
                filename,
                key: gif.key,
                title,
                folders: library.assignments[gif.key] ?? [],
                size: bytes.byteLength,
                sha256,
            });
            onProgress({ completed: index + 1, total: gifs.length, phase: "downloading" });
        }

        if (signal.aborted) throw new DOMException("The export was cancelled.", "AbortError");
        onProgress({
            completed: gifs.length,
            total: gifs.length,
            phase: "manifest",
            failed: failed.length,
        });
        const manifest = {
            format: "gif-vault-folder-export",
            version: BACKUP_VERSION,
            exportedAt: new Date().toISOString(),
            favoriteGifs: favoriteSnapshot,
            library,
            files,
            failed,
        };
        if (stagedFilenames.size) {
            await Native.commitStagedExport(
                folderPath,
                stagingId,
                JSON.stringify(manifest, null, 2),
                [...stagedFilenames],
            );
        } else {
            await Native.writeTextFile(
                folderPath,
                "gif-vault-export.json",
                JSON.stringify(manifest, null, 2),
            );
        }
        return failed.length;
    } catch (error) {
        await Native.cleanupStagedExport(folderPath, stagingId).catch(() => undefined);
        throw error;
    }
}

export async function exportFavoriteGifsToFolder(
    directory: FileSystemDirectoryHandle,
    signal: AbortSignal,
    onProgress: (progress: GifFolderExportProgress) => void,
) {
    const library = readLibraryData(
        (await getAccountScopedData<unknown>(DATA_KEY, DATA_KEY)).value,
    );
    const gifs = getFavorites();
    const favoriteSnapshot = getSerializableFavoriteMap();
    const gifsSnapshot = gifs.map(gif => ({ ...gif }));
    if (!gifs.length) throw new Error("No favorite GIFs are currently available to download.");
    const fileAdapter = createBrowserExportFileReadAdapter(directory);
    const reservedNames = new Set(await fileAdapter.listFiles());
    const existingFilesByKey = new Map<
        string,
        {
            index: number;
            filename: string;
            key: string;
            title: string;
            folders: string[];
            size?: number;
            sha256?: string;
        }
    >();
    const existingFilesByUrl = new Map<
        string,
        {
            index: number;
            filename: string;
            key: string;
            title: string;
            folders: string[];
            size?: number;
            sha256?: string;
        }
    >();
    try {
        const manifestJson = await fileAdapter.readTextFile("gif-vault-export.json");
        const existingManifest = manifestJson ? JSON.parse(manifestJson) as unknown : undefined;
        if (isGifFolderManifest(existingManifest) && Array.isArray(existingManifest.files)) {
            for (const file of existingManifest.files) {
                if (
                    !isRecord(file) ||
                    typeof file.filename !== "string" ||
                    typeof file.key !== "string"
                )
                    continue;

                const existingFile = {
                    index: typeof file.index === "number" ? file.index : 0,
                    filename: file.filename,
                    key: file.key,
                    title: typeof file.title === "string" ? file.title : "gif",
                    folders: Array.isArray(file.folders)
                        ? file.folders.filter(
                            (folder): folder is string => typeof folder === "string",
                        )
                        : [],
                    size: typeof file.size === "number" ? file.size : undefined,
                    sha256: typeof file.sha256 === "string" ? file.sha256 : undefined,
                };
                existingFilesByKey.set(existingFile.key, existingFile);

                const favorite = existingManifest.favoriteGifs?.[existingFile.key];
                if (isRecord(favorite)) {
                    const identityUrl = getFavoriteIdentityUrl(existingFile.key, favorite);
                    if (identityUrl) existingFilesByUrl.set(identityUrl, existingFile);
                }
            }
        }
    } catch (error) {
        logger.error("Could not read an existing GIF folder manifest; downloading normally", error);
    }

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
            const title = getGifExportName(gif, library);
            const existingEntry = existingFilesByKey.get(gif.key) ?? existingFilesByUrl.get(gif.url);
            let existingFileExists = false;
            let existingFileSize = 0;
            if (existingEntry) {
                try {
                    existingFileSize = await fileAdapter.fileSize(existingEntry.filename);
                    existingFileExists = existingFileSize > 0;
                } catch {
                    existingFileExists = false;
                }
            }
            let hashMatches = !existingEntry?.sha256;
            if (existingFileExists && existingEntry?.sha256) {
                try {
                    hashMatches =
                        await fileAdapter.sha256(existingEntry.filename) === existingEntry.sha256;
                } catch {
                    hashMatches = false;
                }
            }
            if (
                existingFileExists &&
                existingEntry &&
                (existingEntry.size === undefined || existingEntry.size === existingFileSize) &&
                hashMatches
            ) {
                files.push({
                    index: index + 1,
                    filename: existingEntry.filename,
                    key: gif.key,
                    title,
                    folders: library.assignments[gif.key] ?? [],
                    size: existingFileSize,
                    sha256: existingEntry.sha256,
                });
                onProgress({ completed: index + 1, total: gifs.length, phase: "downloading" });
                continue;
            }

            let response: Response | undefined;
            let url: string | undefined;
            let lastError: unknown;
            for (const candidate of await getGifUrlCandidates(gif)) {
                if (signal.aborted) throw new DOMException("The export was cancelled.", "AbortError");
                try {
                    const candidateResponse = await fetchGifWithRetry(candidate, signal, 60_000);
                    if (candidateResponse.ok) {
                        response = candidateResponse;
                        url = candidate;
                        break;
                    }
                    lastError = new Error(`HTTP ${candidateResponse.status}`);
                } catch (error) {
                    if (signal.aborted)
                        throw new DOMException("The export was cancelled.", "AbortError");
                    lastError = error;
                }
            }
            if (!response || !url) {
                failed.push({
                    title: gif.title,
                    error: lastError instanceof Error ? lastError.message : "No downloadable URL",
                });
                onProgress({ completed: index + 1, total: gifs.length, phase: "downloading" });
                continue;
            }
            let blob: Blob;
            try {
                blob = await readResponseBlobWithGifTimeout(response, signal);
                await validateDownloadedMedia(blob, url, gif.format);
            } catch (error) {
                failed.push({
                    title: gif.title,
                    error: error instanceof Error ? error.message : "Could not validate downloaded data",
                });
                onProgress({ completed: index + 1, total: gifs.length, phase: "downloading" });
                continue;
            }
            const filename = existingEntry
                ? existingEntry.filename
                : allocateExportFilename(
                    gif,
                    title,
                    getGifExtension(blob.type, url, gif.format),
                    reservedNames,
                );
            const sha256 = await computeBlobSha256(blob);
            try {
                await writeDirectoryFile(stagingDirectory, filename, blob);
                stagedFilenames.add(filename);
            } catch (error) {
                if (signal.aborted)
                    throw new DOMException("The export was cancelled.", "AbortError");
                failed.push({
                    title: gif.title,
                    error: error instanceof Error ? error.message : "Could not stage the exported file",
                });
                onProgress({ completed: index + 1, total: gifs.length, phase: "downloading" });
                continue;
            }
            files.push({
                index: index + 1,
                filename,
                key: gif.key,
                title,
                folders: library.assignments[gif.key] ?? [],
                size: blob.size,
                sha256,
            });
            onProgress({ completed: index + 1, total: gifs.length, phase: "downloading" });
        }

        if (signal.aborted) throw new DOMException("The export was cancelled.", "AbortError");
        onProgress({
            completed: gifs.length,
            total: gifs.length,
            phase: "manifest",
            failed: failed.length,
        });
        const manifest = {
            format: "gif-vault-folder-export",
            version: BACKUP_VERSION,
            exportedAt: new Date().toISOString(),
            favoriteGifs: favoriteSnapshot,
            library,
            files,
            failed,
        };
        if (stagedFilenames.size) {
            await commitBrowserStagedExport(
                directory,
                stagingDirectory,
                stagingName,
                [...stagedFilenames],
                JSON.stringify(manifest, null, 2),
            );
        } else {
            await writeDirectoryFile(directory, "gif-vault-export.json", JSON.stringify(manifest, null, 2));
        }
        return failed.length;
    } catch (error) {
        await directory.removeEntry(stagingName, { recursive: true }).catch(() => undefined);
        throw error;
    }
}

export async function importGifVaultBackupData(backup: unknown) {
    const accountId = getCurrentGifVaultAccountId();
    if (!accountId)
        throw new Error("GIF Vault is unavailable until Discord identifies the current account.");
    const parsedBackup = parseGifJsonBackup(backup);
    if (!parsedBackup)
        throw new Error("This is not a supported GIF Vault backup.");

    const library = readLibraryData(parsedBackup.library);
    const importedFavorites = readBackupFavorites(parsedBackup.favoriteGifs);
    let importCounts = { added: 0, existing: 0, merged: 0 };
    let importedKeyRemap = new Map<string, string>();
    if (Object.keys(importedFavorites).length) {
        if (!isGifVaultAccountCurrent(accountId))
            throw new Error("The Discord account changed before the backup could be imported.");
        await UserSettingsActionCreators.FrecencyUserSettingsActionCreators.updateAsync(
            "favoriteGifs",
            current => {
                if (!isRecord(current))
                    throw new Error("Discord's favorite GIF settings are unavailable.");
                const gifs = isRecord(current.gifs) ? current.gifs : {};
                current.gifs = gifs;
                let added = 0;
                let existingCount = 0;
                let merged = 0;
                const nextImportedKeyRemap = new Map<string, string>();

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
                        favorite.gifVaultVerifiedReplacement === true &&
                        typeof favorite.gifVaultSourceIdentity === "string"
                    ) {
                        const sourceIdentity =
                            normalizeGifFavoriteKey(favorite.gifVaultSourceIdentity) ??
                            favorite.gifVaultSourceIdentity;
                        const actualKey =
                            existingSourceKeys.get(sourceIdentity) ??
                            existingUrlKeys.get(sourceIdentity);
                        if (actualKey && isRecord(gifs[actualKey])) {
                            const existing = gifs[actualKey];
                            if (url) {
                                const src = httpUrl(favorite.src) ?? url;
                                existing.url = url;
                                existing.src = src;
                            }
                            if (
                                typeof favorite.format === "number" &&
                                existing.format !== favorite.format
                            ) {
                                existing.format = favorite.format;
                            }
                            if (
                                typeof favorite.width === "number" &&
                                existing.width !== favorite.width
                            ) {
                                existing.width = favorite.width;
                            }
                            if (
                                typeof favorite.height === "number" &&
                                existing.height !== favorite.height
                            ) {
                                existing.height = favorite.height;
                            }
                            nextImportedKeyRemap.set(key, actualKey);
                            merged++;
                            continue;
                        }
                    }

                    if (url && existingUrls.has(url)) {
                        const actualKey = existingUrlKeys.get(url)!;
                        nextImportedKeyRemap.set(key, actualKey);
                        existingCount++;
                        continue;
                    }

                    if (Object.hasOwn(gifs, key))
                        throw new Error("A GIF favorite already uses this URL key.");
                    gifs[key] = favorite;
                    if (url) {
                        existingUrls.add(url);
                        existingUrlKeys.set(url, key);
                        nextImportedKeyRemap.set(key, key);
                    }
                    favorite.order = nextOrder++;
                    added++;
                }

                importCounts = { added, existing: existingCount, merged };
                importedKeyRemap = nextImportedKeyRemap;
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
            mergedLibrary = mergeImportedLibrary(latest, library, importedKeyRemap);
            return mergedLibrary;
        },
        accountId,
    );
    if (!mergedLibrary) throw new Error("GIF Vault import metadata did not commit.");
    cacheGifVaultFolders(mergedLibrary.folders);
    return importCounts;
}

export async function importGifVaultBackup(file: File) {
    return importGifVaultBackupData(JSON.parse(await file.text()) as unknown);
}
