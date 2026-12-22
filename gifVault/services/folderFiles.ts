/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { getFavoriteIdentityUrl, isRecord } from "../data/gifData";
import { isGifFolderManifest, normalizeGifVaultFilename } from "../data/types";

const MAX_EXPORT_MANIFEST_BYTES = 5 * 1024 * 1024;
export const MAX_LEGACY_EXPORT_REUSE_BYTES = 128 * 1024 * 1024;

export interface ExistingGifExportEntry {
    filename: string;
    size?: number;
    sha256?: string;
    mediaFormat?: string;
    width?: number;
    height?: number;
    compressionTargetBytes?: number;
    compressionProfile?: string;
    compressionApplied?: boolean;
    compressionOriginalSize?: number;
}

export interface GifExportFileReadAdapter {
        listFiles(): Promise<string[]>;
        readTextFile(filename: string): Promise<string | undefined>;
        fileSize(filename: string): Promise<number>;
        sha256(filename: string): Promise<string>;
        readBytes(filename: string, maxBytes?: number): Promise<Uint8Array>;
}

export interface ExistingGifExportIndex {
        byKey: Map<string, ExistingGifExportEntry>;
        byUrl: Map<string, ExistingGifExportEntry>;
}

export async function readExistingGifExportIndex(
    adapter: GifExportFileReadAdapter,
): Promise<ExistingGifExportIndex> {
    const byKey = new Map<string, ExistingGifExportEntry>();
    const byUrl = new Map<string, ExistingGifExportEntry>();
    const ambiguousKey = new Set<string>();
    const ambiguousUrl = new Set<string>();
    const manifestJson = await adapter.readTextFile("gif-vault-export.json");
    if (!manifestJson) return { byKey, byUrl };

    try {
        const manifest = JSON.parse(manifestJson) as unknown;
        if (!isGifFolderManifest(manifest) || !Array.isArray(manifest.files))
            return { byKey, byUrl };

        for (const file of manifest.files) {
            if (!isRecord(file) ||
                typeof file.filename !== "string" ||
                typeof file.key !== "string")
                continue;
            const entry: ExistingGifExportEntry = {
                filename: file.filename,
                size: typeof file.size === "number" ? file.size : undefined,
                sha256: typeof file.sha256 === "string" ? file.sha256 : undefined,
                mediaFormat: typeof file.mediaFormat === "string" ? file.mediaFormat : undefined,
                width: typeof file.width === "number" ? file.width : undefined,
                height: typeof file.height === "number" ? file.height : undefined,
                compressionTargetBytes: typeof file.compressionTargetBytes === "number"
                    ? file.compressionTargetBytes
                    : undefined,
                compressionProfile: typeof file.compressionProfile === "string"
                    ? file.compressionProfile
                    : undefined,
                compressionApplied: typeof file.compressionApplied === "boolean"
                    ? file.compressionApplied
                    : undefined,
                compressionOriginalSize: typeof file.compressionOriginalSize === "number"
                    ? file.compressionOriginalSize
                    : undefined,
            };
            if (byKey.has(file.key) && byKey.get(file.key)?.filename !== file.filename)
                ambiguousKey.add(file.key);
            else if (!ambiguousKey.has(file.key))
                byKey.set(file.key, entry);

            const favorite = manifest.favoriteGifs?.[file.key];
            if (isRecord(favorite)) {
                const identityUrl = getFavoriteIdentityUrl(file.key, favorite);
                if (identityUrl) {
                    if (byUrl.has(identityUrl) && byUrl.get(identityUrl)?.filename !== file.filename)
                        ambiguousUrl.add(identityUrl);
                    else if (!ambiguousUrl.has(identityUrl))
                        byUrl.set(identityUrl, entry);
                }
            }
        }
    } catch {
        return { byKey: new Map(), byUrl: new Map() };
    }

    for (const key of ambiguousKey) byKey.delete(key);
    for (const url of ambiguousUrl) byUrl.delete(url);
    return { byKey, byUrl };
}

export function createBrowserExportFileReadAdapter(
        directory: FileSystemDirectoryHandle,
    ): GifExportFileReadAdapter {
        return {
            async listFiles() {
                const names: string[] = [];
                for await (const entry of (directory as any).values()) {
                    names.push(entry.name);
                }
                return names;
            },
            async readTextFile(filename) {
                try {
                    const handle = await directory.getFileHandle(filename);
                    const file = await handle.getFile();
                    if (file.size > MAX_EXPORT_MANIFEST_BYTES)
                        throw new Error("The GIF Vault export manifest exceeds the 5 MB read limit.");
                    const content = await file.text();
                    if (new TextEncoder().encode(content).length > MAX_EXPORT_MANIFEST_BYTES)
                        throw new Error("The GIF Vault export manifest exceeds the 5 MB read limit.");
                    return content;
                } catch (error) {
                    if (error instanceof DOMException && error.name === "NotFoundError")
                        return undefined;
                    throw error;
                }
            },
            async fileSize(filename) {
                try {
                    return (await (await directory.getFileHandle(filename)).getFile()).size;
                } catch (error) {
                    if (error instanceof DOMException && error.name === "NotFoundError")
                        return 0;
                    throw error;
                }
            },
            async sha256(filename) {
                const file = await (await directory.getFileHandle(filename)).getFile();
                if (file.size > MAX_LEGACY_EXPORT_REUSE_BYTES)
                    throw new Error("The export file exceeds the bounded reuse read limit.");
                const bytes = new Uint8Array(await file.arrayBuffer());
                if (bytes.byteLength !== file.size)
                    throw new Error("The export file changed while it was being read.");
                const digest = await crypto.subtle.digest("SHA-256", bytes);
                return [...new Uint8Array(digest)]
                    .map(byte => byte.toString(16).padStart(2, "0"))
                    .join("");
            },
            async readBytes(filename, maxBytes) {
                const file = await (await directory.getFileHandle(filename)).getFile();
                if (maxBytes !== undefined &&
                    (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || file.size > maxBytes))
                    throw new Error("The export file exceeds the read limit.");
                const bytes = new Uint8Array(await file.arrayBuffer());
                if (bytes.byteLength !== file.size)
                    throw new Error("The export file changed while it was being read.");
                return bytes;
            },
        };
}

export function createNativeExportFileReadAdapter(
        native: {
            listFiles(folderToken: string): Promise<string[]>;
            readTextFile(folderToken: string, filename: string, maxBytes?: number): Promise<string | undefined>;
            fileSize(folderToken: string, filename: string): Promise<number>;
            sha256File(folderToken: string, filename: string): Promise<string>;
            readFileBytes(folderToken: string, filename: string, maxBytes?: number): Promise<Uint8Array>;
        },
        folderToken: string,
    ): GifExportFileReadAdapter {
        return {
            listFiles: () => native.listFiles(folderToken),
            readTextFile: filename =>
                native.readTextFile(folderToken, filename, MAX_EXPORT_MANIFEST_BYTES),
            fileSize: filename => native.fileSize(folderToken, filename),
            sha256: filename => native.sha256File(folderToken, filename),
            readBytes: (filename, maxBytes) =>
                native.readFileBytes(folderToken, filename, maxBytes),
        };
}

async function writeBrowserDirectoryFile(
    directory: FileSystemDirectoryHandle,
    filename: string,
    content: Blob | string,
) {
    const file = await directory.getFileHandle(filename, { create: true });
    const writable = await file.createWritable();
    await writable.write(content);
    await writable.close();
}

export async function commitBrowserStagedExport(
    directory: FileSystemDirectoryHandle,
    stagingDirectory: FileSystemDirectoryHandle,
    stagingName: string,
    filenames: string[],
    manifest: string,
    replacementFilenames: string[] = [],
): Promise<{ cleanupWarning?: string }> {
    let previousManifest: Blob | undefined;
    try {
        previousManifest = await (await directory.getFileHandle("gif-vault-export.json")).getFile();
    } catch (error) {
        if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
    }
    const published = new Set<string>();
    const replaced = new Map<string, Blob>();
    const replacements = new Set(replacementFilenames.map(normalizeGifVaultFilename));
    if (replacementFilenames.some(filename =>
        !filenames.some(candidate =>
            normalizeGifVaultFilename(candidate) === normalizeGifVaultFilename(filename)
        )
    ))
        throw new Error("The browser export replacement is missing from the staged export.");
    let manifestAttempted = false;
    try {
        const normalizedFilenames = new Set<string>();
        for (const filename of filenames) {
            const normalized = normalizeGifVaultFilename(filename);
            if (normalizedFilenames.has(normalized))
                throw new Error(`The browser export contains duplicate filename aliases: ${filename}`);
            normalizedFilenames.add(normalized);
            try {
                const existing = await directory.getFileHandle(filename);
                if (!replacements.has(normalized))
                    throw new Error(`The export target already exists: ${filename}`);
                replaced.set(filename, await existing.getFile());
            } catch (error) {
                if (!(error instanceof DOMException && error.name === "NotFoundError"))
                    throw error;
            }
            try {
                await directory.getDirectoryHandle(filename);
                throw new Error(`The export target is a directory: ${filename}`);
            } catch (error) {
                if (!(error instanceof DOMException && error.name === "NotFoundError"))
                    throw error;
            }
        }
        for (const filename of filenames) {
            const normalized = normalizeGifVaultFilename(filename);
            if (!replacements.has(normalized)) {
                try {
                    await directory.getFileHandle(filename);
                    throw new Error(`The export target already exists: ${filename}`);
                } catch (error) {
                    if (!(error instanceof DOMException && error.name === "NotFoundError"))
                        throw error;
                }
            }
            const stagedBlob = await (await stagingDirectory.getFileHandle(filename)).getFile();
            await writeBrowserDirectoryFile(directory, filename, stagedBlob);
            published.add(filename);
        }
        manifestAttempted = true;
        await writeBrowserDirectoryFile(directory, "gif-vault-export.json", manifest);
    } catch (error) {
        let manifestRecoveryFailed = false;
        let manifestRecoveryError: unknown;
        if (manifestAttempted) {
            try {
                if (previousManifest)
                    await writeBrowserDirectoryFile(directory, "gif-vault-export.json", previousManifest);
                else
                    await directory.removeEntry("gif-vault-export.json");
            } catch (restoreError) {
                manifestRecoveryFailed = true;
                manifestRecoveryError = restoreError;
            }
        }

        for (const [filename, previousBlob] of replaced)
            await writeBrowserDirectoryFile(directory, filename, previousBlob).catch(() => undefined);

        if (manifestRecoveryFailed) {
            throw new Error(
                `The browser export manifest commit failed and its previous state could not be recovered; the published media was retained because the manifest state is uncertain. Commit error: ${error instanceof Error ? error.message : "unknown commit error"}. Recovery error: ${manifestRecoveryError instanceof Error ? manifestRecoveryError.message : "unknown recovery error"}`,
            );
        }

        const cleanupErrors: string[] = [];
        for (const filename of published) {
            if (replaced.has(filename)) continue;
            try {
                await directory.removeEntry(filename);
            } catch (cleanupError) {
                cleanupErrors.push(
                    `${filename}: ${cleanupError instanceof Error ? cleanupError.message : "unknown cleanup error"}`,
                );
            }
        }
        if (cleanupErrors.length) {
            const failureContext = manifestAttempted
                ? "The browser export manifest failed but its previous state was recovered"
                : "The browser export failed before the manifest was committed";
            throw new Error(
                `${failureContext}; some newly published media could not be removed and may remain as orphan files: ${cleanupErrors.join("; ")}`,
            );
        }
        throw error;
    }
    let cleanupWarning: string | undefined;
    try {
        await directory.removeEntry(stagingName, { recursive: true });
    } catch {
        cleanupWarning = "The export was committed, but the temporary staging directory could not be cleaned up.";
    }
    return { cleanupWarning };
}
