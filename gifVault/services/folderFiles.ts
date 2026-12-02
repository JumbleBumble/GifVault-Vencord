/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { getFavoriteIdentityUrl, isRecord } from "../data/gifData";
import { isGifFolderManifest } from "../data/types";

export interface ExistingGifExportEntry {
        filename: string;
        size?: number;
        sha256?: string;
}

export interface GifExportFileReadAdapter {
        listFiles(): Promise<string[]>;
        readTextFile(filename: string): Promise<string | undefined>;
        fileSize(filename: string): Promise<number>;
        sha256(filename: string): Promise<string>;
        readBytes(filename: string): Promise<Uint8Array>;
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
                    if (entry.kind === "file") names.push(entry.name);
                }
                return names;
            },
            async readTextFile(filename) {
                try {
                    const handle = await directory.getFileHandle(filename);
                    return await (await handle.getFile()).text();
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
                const bytes = new Uint8Array(await file.arrayBuffer());
                const digest = await crypto.subtle.digest("SHA-256", bytes);
                return [...new Uint8Array(digest)]
                    .map(byte => byte.toString(16).padStart(2, "0"))
                    .join("");
            },
            async readBytes(filename) {
                const file = await (await directory.getFileHandle(filename)).getFile();
                return new Uint8Array(await file.arrayBuffer());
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
            readTextFile: filename => native.readTextFile(folderToken, filename),
            fileSize: filename => native.fileSize(folderToken, filename),
            sha256: filename => native.sha256File(folderToken, filename),
            readBytes: filename => native.readFileBytes(folderToken, filename),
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
): Promise<{ cleanupWarning?: string }> {
    let previousManifest: Blob | undefined;
    try {
        previousManifest = await (await directory.getFileHandle("gif-vault-export.json")).getFile();
    } catch (error) {
        if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
    }
    const published = new Set<string>();
    let manifestAttempted = false;
    try {
        for (const filename of filenames) {
            try {
                await directory.getFileHandle(filename);
                throw new Error(`The export target already exists: ${filename}`);
            } catch (error) {
                if (!(error instanceof DOMException && error.name === "NotFoundError"))
                    throw error;
            }
        }
        for (const filename of filenames) {
            try {
                await directory.getFileHandle(filename);
                throw new Error(`The export target already exists: ${filename}`);
            } catch (error) {
                if (!(error instanceof DOMException && error.name === "NotFoundError"))
                    throw error;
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

        if (manifestRecoveryFailed) {
            throw new Error(
                `The browser export manifest commit failed and its previous state could not be recovered; the published media was retained because the manifest state is uncertain. Commit error: ${error instanceof Error ? error.message : "unknown commit error"}. Recovery error: ${manifestRecoveryError instanceof Error ? manifestRecoveryError.message : "unknown recovery error"}`,
            );
        }

        const cleanupErrors: string[] = [];
        for (const filename of published) {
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
