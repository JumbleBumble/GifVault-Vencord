/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {
    MAX_RESTORE_BATCH_COUNT,
    MAX_RESTORE_BATCH_MEMORY_BYTES,
    MAX_RESTORE_FILE_BYTES,
    MAX_RESTORE_LARGE_SINGLETON_MEMORY_BYTES,
    RESTORE_MEMORY_ESTIMATE_MULTIPLIER,
} from "../data/restoreLimits";
import {
    type GifFolderFileDirectory,
    type GifFolderManifest,
    parseGifFolderManifest,
} from "../data/types";

export {
    MAX_RESTORE_BATCH_COUNT,
    MAX_RESTORE_BATCH_MEMORY_BYTES,
    MAX_RESTORE_FILE_BYTES,
    MAX_RESTORE_LARGE_SINGLETON_MEMORY_BYTES,
};
export const MAX_RESTORE_FILE_COUNT = 50_000;

export interface GifFolderManifestCandidate {
    filename: string;
    getSize: () => Promise<number>;
    read: () => Promise<string | undefined>;
}

const MAX_MANIFEST_BYTES = 5 * 1024 * 1024;

function utf8Length(value: string) {
    return new TextEncoder().encode(value).length;
}

export async function findGifFolderManifest(candidates: GifFolderManifestCandidate[]) {
    if (candidates.length > MAX_RESTORE_FILE_COUNT)
        throw new Error("The folder contains too many JSON files to safely inspect.");
    const canonical = candidates.find(
        candidate => candidate.filename === "gif-vault-export.json",
    );
    if (canonical) {
        if (await canonical.getSize() > MAX_MANIFEST_BYTES)
            throw new Error("The GIF Vault folder manifest is too large.");
        let content: string | undefined;
        try {
            content = await canonical.read();
        } catch (error) {
            throw new Error("The canonical GIF Vault folder manifest could not be read.", { cause: error });
        }
        if (content === undefined)
            throw new Error("The canonical GIF Vault folder manifest could not be read.");
        if (utf8Length(content) > MAX_MANIFEST_BYTES)
            throw new Error("The GIF Vault folder manifest is too large.");
        let manifest: unknown;
        try {
            manifest = JSON.parse(content) as unknown;
        } catch {
            throw new Error("The GIF Vault folder manifest contains invalid JSON.");
        }
        const parsedManifest = parseGifFolderManifest(manifest);
        if (!parsedManifest)
            throw new Error("The canonical GIF Vault folder manifest is invalid or unsupported.");
        return { manifest: parsedManifest, filename: canonical.filename };
    }

    let validCandidate: { manifest: GifFolderManifest; filename: string } | undefined;
    for (const candidate of candidates) {
        if (await candidate.getSize() > MAX_MANIFEST_BYTES) continue;
        let content: string | undefined;
        try {
            content = await candidate.read();
        } catch (error) {
            throw new Error(`The alternate GIF Vault manifest ${candidate.filename} could not be read.`, { cause: error });
        }
        if (content === undefined)
            throw new Error(`The alternate GIF Vault manifest ${candidate.filename} could not be read.`);

        try {
            const manifest = JSON.parse(content) as unknown;
            const parsedManifest = parseGifFolderManifest(manifest);
            if (parsedManifest) {
                if (validCandidate)
                    throw new Error(
                        "Multiple GIF Vault folder manifests were found. Keep only one in the folder.",
                    );
                validCandidate = { manifest: parsedManifest, filename: candidate.filename };
            } else if (
                typeof manifest === "object" &&
                manifest !== null &&
                "format" in manifest &&
                manifest.format === "gif-vault-folder-export"
            ) {
                throw new Error(`The alternate GIF Vault manifest ${candidate.filename} is invalid.`);
            }
        } catch (error) {
            if (error instanceof SyntaxError) continue;
            throw error;
        }
    }
    return validCandidate ?? {};
}

export interface PreparedRestoreFile<T> {
    upload: T;
    file: File;
}

export function createSelectedGifFolderFileDirectory(files: File[]): GifFolderFileDirectory {
    const filesByName = Object.create(null) as Record<string, File>;
    for (const file of files) {
        if (Object.hasOwn(filesByName, file.name))
            throw new Error(`Multiple selected files use the filename "${file.name}".`);
        filesByName[file.name] = file;
    }
    return { kind: "files", files: filesByName };
}

export function createRestoreUploadBatches<T extends { size: number }>(uploads: T[]) {
    const batches: T[][] = [];
    let batch: T[] = [];
    let estimatedBytes = 0;
    for (const upload of uploads) {
        if (
            !Number.isSafeInteger(upload.size) ||
            upload.size <= 0 ||
            upload.size > MAX_RESTORE_FILE_BYTES
        ) throw new Error("A restore file is empty or exceeds the local restore resource limit.");
        const cost = upload.size * RESTORE_MEMORY_ESTIMATE_MULTIPLIER;
        if (cost > MAX_RESTORE_LARGE_SINGLETON_MEMORY_BYTES)
            throw new Error("A restore file exceeds the in-flight memory limit.");
        if (cost > MAX_RESTORE_BATCH_MEMORY_BYTES) {
            if (batch.length) {
                batches.push(batch);
                batch = [];
                estimatedBytes = 0;
            }
            batches.push([upload]);
            continue;
        }
        if (
            batch.length === MAX_RESTORE_BATCH_COUNT ||
            estimatedBytes + cost > MAX_RESTORE_BATCH_MEMORY_BYTES
        ) {
            batches.push(batch);
            batch = [];
            estimatedBytes = 0;
        }
        batch.push(upload);
        estimatedBytes += cost;
    }
    if (batch.length) batches.push(batch);
    return batches;
}

export async function processRestoreUploadBatches<T extends { size: number }>(
    uploads: T[],
    readFile: (upload: T) => Promise<File>,
    processBatch: (batch: PreparedRestoreFile<T>[]) => Promise<void>,
    onReadError: (upload: T, error: unknown) => void,
    signal: AbortSignal,
    afterBatch?: () => Promise<void>,
) {
    let skipped = 0;
    const batches = createRestoreUploadBatches(uploads);
    for (const [index, batch] of batches.entries()) {
        if (signal.aborted)
            throw new DOMException("The restore was cancelled.", "AbortError");
        const prepared: PreparedRestoreFile<T>[] = [];
        for (const upload of batch) {
            if (signal.aborted)
                throw new DOMException("The restore was cancelled.", "AbortError");
            try {
                prepared.push({ upload, file: await readFile(upload) });
            } catch (error) {
                if (signal.aborted)
                    throw new DOMException("The restore was cancelled.", "AbortError");
                skipped++;
                onReadError(upload, error);
            }
        }
        try {
            if (prepared.length) await processBatch(prepared);
        } finally {
            prepared.length = 0;
        }
        if (index < batches.length - 1) await afterBatch?.();
    }
    return skipped;
}
