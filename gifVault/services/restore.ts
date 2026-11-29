/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { findByPropsLazy } from "@webpack";
import { RestAPI } from "@webpack/common";

import {
    getFavoriteIdentityUrl,
    httpUrl,
    isRecord,
    positiveDimensionOr32,
    readLibraryData,
} from "../data/gifData";
import {
    BACKUP_VERSION,
    type GifFolderDirectory,
    type GifFolderManifestFile,
    type GifFolderRestoreProgress,
    type GifFolderRestoreResult,
    type GifFolderRestoreCheckpoint,
    type GifFolderRestoreUploadCheckpoint,
    type GifLibraryData,
    isGifFolderManifest,
    parseGifFolderManifest,
} from "../data/types";
import { logger } from "../logger";
import { Native } from "../nativeApi";
import {
    fetchGifWithRetry,
    waitForGifOperation,
} from "./network";
import { importGifVaultBackupData } from "./backup";
import {
    getAccountScopedData,
    getCurrentGifVaultAccountId,
    isGifVaultAccountCurrent,
    updateAccountScopedData,
} from "./accountStorage";

const { uniqueId } = findByPropsLazy("uniqueId");
const RESTORE_CHECKPOINT_KEY = "GifVault_restoreCheckpoint";

async function readGifFolderFile(directory: GifFolderDirectory, filename: string) {
    if (typeof directory === "object" && "kind" in directory && directory.kind === "files") {
        const file = directory.files[filename];
        if (!file) throw new Error(`The GIF backup file "${filename}" could not be found.`);
        return file;
    }
    if (typeof directory !== "string") {
        const handle = await directory.getFileHandle(filename);
        return handle.getFile();
    }

    if (!Native) throw new Error("Native GIF folder access is unavailable.");
    const bytes = await Native.readFileBytes(directory, filename);
    if (!(bytes instanceof Uint8Array))
        throw new Error("The native GIF backup returned invalid file bytes.");
    return new File([bytes as Uint8Array<ArrayBuffer>], filename);
}

interface GifFolderManifestCandidate {
    filename: string;
    read: () => Promise<string | undefined>;
}

const MAX_MANIFEST_BYTES = 5 * 1024 * 1024;

async function findGifFolderManifest(candidates: GifFolderManifestCandidate[]) {
    const canonical = candidates.find(
        candidate => candidate.filename === "gif-vault-export.json",
    );
    if (canonical) {
        const content = await canonical.read();
        if (content === undefined)
            throw new Error("The GIF Vault folder manifest could not be read.");
        if (content.length > MAX_MANIFEST_BYTES)
            throw new Error("The GIF Vault folder manifest is too large.");
        let manifest: unknown;
        try {
            manifest = JSON.parse(content) as unknown;
        } catch {
            throw new Error("The GIF Vault folder manifest contains invalid JSON.");
        }
        const parsedManifest = parseGifFolderManifest(manifest);
        if (!parsedManifest)
            throw new Error("The selected GIF Vault folder manifest is not supported.");
        return { manifest: parsedManifest, filename: canonical.filename };
    }

    const validCandidates: Array<{ manifest: unknown; filename: string }> = [];
    for (const candidate of candidates) {
        const content = await candidate.read();
        if (content === undefined) continue;
        if (content.length > MAX_MANIFEST_BYTES)
            throw new Error(`The GIF Vault folder manifest ${candidate.filename} is too large.`);

        try {
            const manifest = JSON.parse(content) as unknown;
            const parsedManifest = parseGifFolderManifest(manifest);
            if (parsedManifest)
                validCandidates.push({ manifest: parsedManifest, filename: candidate.filename });
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
        }
    }

    if (validCandidates.length > 1)
        throw new Error(
            "Multiple GIF Vault folder manifests were found. Keep only one in the folder.",
        );
    return validCandidates[0];
}

export async function readGifFolderManifest(directory: GifFolderDirectory) {
    if (typeof directory === "object" && "kind" in directory && directory.kind === "files") {
        const candidates = Object.entries(directory.files)
            .filter(([filename]) => /\.json$/i.test(filename))
            .map(([filename, file]) => ({
                filename,
                read: () => file.text(),
            }));
        return findGifFolderManifest(candidates);
    }
    if (typeof directory === "string") {
        const native = Native;
        if (!native) throw new Error("Native GIF folder access is unavailable.");
        const filenames = await native.listFiles(directory);
        const candidates = filenames
            .filter(filename => /\.json$/i.test(filename))
            .map(filename => ({
                filename,
                read: () => native.readTextFile(directory, filename),
            }));
        return findGifFolderManifest(candidates);
    }

    const candidates: GifFolderManifestCandidate[] = [];
    for await (const entry of (directory as any).values()) {
        if (entry.kind !== "file") continue;
        const file = await entry.getFile();
        if (/\.json$/i.test(file.name))
            candidates.push({ filename: file.name, read: () => file.text() });
    }
    return findGifFolderManifest(candidates);
}

async function listGifFolderFilenames(directory: GifFolderDirectory, manifestFilename?: string) {
    if (typeof directory === "object" && "kind" in directory && directory.kind === "files") {
        return Object.keys(directory.files).filter(filename => filename !== manifestFilename);
    }
    if (typeof directory === "string") {
        if (!Native) throw new Error("Native GIF folder access is unavailable.");
        const filenames = await Native.listFiles(directory);
        return filenames.filter(filename => filename !== manifestFilename);
    }

    const filenames: string[] = [];
    for await (const entry of (directory as any).values()) {
        if (entry.kind !== "file") continue;
        if (entry.name !== manifestFilename) filenames.push(entry.name);
    }
    return filenames;
}

type GifUrlReachability = "reachable" | "expired" | "indeterminate";

async function checkGifUrlReachability(
    url: string,
    signal: AbortSignal,
): Promise<GifUrlReachability> {
    try {
        const response = await fetchGifWithRetry(url, signal, 10_000, {
            headers: { Range: "bytes=0-1023" },
        }, 3);
        if (signal.aborted)
            throw new DOMException("The restore was cancelled.", "AbortError");
        if (response.status === 404 || response.status === 410)
            return "expired";
        if (
            response.status === 401 ||
            response.status === 403 ||
            response.status === 408 ||
            response.status === 425 ||
            response.status === 429 ||
            response.status >= 500
        )
            return "indeterminate";
        if (!response.ok)
            return "expired";
        const contentType = response.headers.get("content-type")?.toLocaleLowerCase() ?? "";
        if (contentType)
            return contentType.startsWith("image/") || contentType.startsWith("video/")
                ? "reachable"
                : "expired";
        return /\.(gif|avif|webp|jpe?g|png|mp4|webm)(?:$|[?#])/i.test(url)
            ? "reachable"
            : "expired";
    } catch (error) {
        if (signal.aborted)
            throw new DOMException("The restore was cancelled.", "AbortError");
        if (error instanceof DOMException && error.name === "AbortError")
            throw error;
        return "indeterminate";
    }
}

function isTransientRestoreError(error: unknown) {
    if (!isRecord(error)) return false;
    const status =
        typeof error.status === "number"
            ? error.status
            : typeof error.statusCode === "number"
              ? error.statusCode
              : undefined;
    return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

async function withRestoreTimeout<T>(
    promise: Promise<T>,
    signal: AbortSignal,
    milliseconds: number,
    timeoutMessage: string,
) {
    if (signal.aborted) throw new DOMException("The restore was cancelled.", "AbortError");
    let timeout: number | undefined;
    let abortListener: (() => void) | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
        timeout = window.setTimeout(
            () => reject(new DOMException(timeoutMessage, "TimeoutError")),
            milliseconds,
        );
    });
    const abortPromise = new Promise<never>((_, reject) => {
        abortListener = () =>
            reject(new DOMException("The restore was cancelled.", "AbortError"));
        signal.addEventListener("abort", abortListener, { once: true });
    });
    try {
        return await Promise.race([promise, timeoutPromise, abortPromise]);
    } finally {
        if (timeout !== undefined) window.clearTimeout(timeout);
        if (abortListener) signal.removeEventListener("abort", abortListener);
    }
}

interface UploadedGifFile {
    name: string;
    url: string;
    proxyUrl: string;
    file: File;
    width?: number;
    height?: number;
    sourceIdentity?: string;
    messageId?: string;
    attachmentId?: string;
}

type DiscordAttachmentId = string | number;

function isDiscordAttachmentId(value: unknown): value is DiscordAttachmentId {
    return typeof value === "string"
        ? value.length > 0
        : typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

class AmbiguousAttachmentMappingError extends Error {
    constructor(message: string, readonly messageCreated = false) {
        super(message);
        this.name = "AmbiguousAttachmentMappingError";
    }
}

const MAX_ATTACHMENTS_PER_MESSAGE = 10;
const MIN_ATTACHMENT_UPLOAD_TIMEOUT_MS = 120_000;
const MAX_ATTACHMENT_UPLOAD_TIMEOUT_MS = 15 * 60_000;
const ATTACHMENT_UPLOAD_TIMEOUT_OVERHEAD_MS = 60_000;
const MIN_ATTACHMENT_UPLOAD_BYTES_PER_SECOND = 256 * 1024;

function getAttachmentUploadTimeoutMs(fileSize: number) {
    const estimatedUploadTime =
        Math.ceil(fileSize / MIN_ATTACHMENT_UPLOAD_BYTES_PER_SECOND * 1000) +
        ATTACHMENT_UPLOAD_TIMEOUT_OVERHEAD_MS;
    return Math.min(
        MAX_ATTACHMENT_UPLOAD_TIMEOUT_MS,
        Math.max(MIN_ATTACHMENT_UPLOAD_TIMEOUT_MS, estimatedUploadTime),
    );
}

export interface DiscordAttachmentMappingResponse {
    id?: DiscordAttachmentId;
    filename?: string;
    uploaded_filename?: string;
    url?: string;
    proxy_url?: string;
    width?: number;
    height?: number;
}

export interface DiscordAttachmentMappingResult {
    uploadedFilename: string;
    filename: string;
}

export interface DiscordAttachmentAllocation {
    id?: DiscordAttachmentId;
    upload_url?: string;
    upload_filename?: string;
}

export function mapDiscordAttachmentAllocations<T extends { requestId: string }>(
    allocations: DiscordAttachmentAllocation[],
    requests: T[],
) {
    if (allocations.length !== requests.length)
        throw new AmbiguousAttachmentMappingError(
            "Discord returned an ambiguous or incomplete attachment allocation.",
        );

    if (
        allocations.some(allocation => !isDiscordAttachmentId(allocation.id)) ||
        new Set(allocations.map(allocation => String(allocation.id))).size !== allocations.length
    ) {
        throw new AmbiguousAttachmentMappingError(
            "Discord returned missing or duplicate attachment allocation identifiers.",
        );
    }

    const requestById = new Map(requests.map(request => [request.requestId, request]));
    const allocationById = new Map(
        allocations.map(allocation => [String(allocation.id), allocation]),
    );
    if (
        requestById.size === requests.length &&
        allocations.every(allocation => requestById.has(String(allocation.id)))
    ) {
        return requests.map(request => ({
            request,
            allocation: allocationById.get(request.requestId)!,
        }));
    }

    if (requests.length === 1) {
        return [{ request: requests[0], allocation: allocations[0] }];
    }

    throw new AmbiguousAttachmentMappingError(
        "Discord attachment allocations did not match the verified request IDs.",
    );
}

export function mapDiscordAttachmentResponses<T extends DiscordAttachmentMappingResult>(
    attachments: DiscordAttachmentMappingResponse[],
    results: T[],
) {
    if (attachments.length !== results.length)
        throw new AmbiguousAttachmentMappingError(
            "Discord returned an ambiguous or incomplete attachment mapping.",
        );

    for (const attachment of attachments) {
        if (!isDiscordAttachmentId(attachment.id))
            throw new AmbiguousAttachmentMappingError("Discord did not return an attachment identifier.");
    }

    const useUploadedFilenames = attachments.every(
        attachment =>
            typeof attachment.uploaded_filename === "string" &&
            attachment.uploaded_filename.length > 0,
    );
    const attachmentIdentities = attachments.map(attachment =>
        useUploadedFilenames ? attachment.uploaded_filename : attachment.filename,
    );
    const resultIdentities = results.map(result =>
        useUploadedFilenames ? result.uploadedFilename : result.filename,
    );
    if (
        attachmentIdentities.some(identity => typeof identity !== "string" || !identity) ||
        resultIdentities.some(identity => typeof identity !== "string" || !identity) ||
        new Set(attachmentIdentities).size !== attachments.length ||
        new Set(resultIdentities).size !== results.length
    ) {
        throw new AmbiguousAttachmentMappingError(
            "Discord did not return unique attachment filenames for identity mapping.",
        );
    }

    const resultsByIdentity = new Map<string, T>();
    for (let index = 0; index < results.length; index++) {
        const identity = resultIdentities[index];
        if (!identity)
            throw new AmbiguousAttachmentMappingError(
                "Discord did not return unique attachment filenames for identity mapping.",
            );
        resultsByIdentity.set(identity, results[index]);
    }

    const mapped = attachments.map((attachment, index) => {
        const identity = attachmentIdentities[index];
        if (!identity)
            throw new AmbiguousAttachmentMappingError(
                "Discord did not return unique attachment filenames for identity mapping.",
            );
        const result = resultsByIdentity.get(identity);
        if (!result)
            throw new AmbiguousAttachmentMappingError(
                "Discord attachment identity could not be verified.",
            );
        return { attachment, result };
    });

    return mapped;
}

async function uploadGifBatchToChannel(
    channelId: string,
    batch: Array<{ file: File; name: string; sourceIdentity?: string }>,
    signal: AbortSignal,
    onProgress: (completed: number) => void,
    uploaded: UploadedGifFile[],
) {
    let uploadedBatch: Array<{ id: string; upload_url: string; upload_filename: string }>;
    const allocationRequests = batch.map(upload => ({
        upload,
        requestId: uniqueId(),
    }));

    for (let attempt = 0; attempt < 4; attempt++) {
        if (signal.aborted) throw new DOMException("The restore was cancelled.", "AbortError");
        try {
            const response = (await withRestoreTimeout(
                RestAPI.post({
                    url: `/channels/${channelId}/attachments`,
                    body: {
                        files: allocationRequests.map(({ upload, requestId }) => ({
                            filename: upload.file.name,
                            file_size: upload.file.size,
                            id: requestId,
                            is_clip: false,
                        })),
                    },
                }),
                signal,
                120_000,
                "Discord attachment allocation timed out.",
            )) as {
                body: {
                    attachments: Array<{
                        id: string;
                        upload_url: string;
                        upload_filename: string;
                    }>;
                };
            };
            uploadedBatch = response.body.attachments;
            break;
        } catch (error) {
            if (
                attempt === 3 ||
                signal.aborted ||
                (error instanceof DOMException && error.name === "TimeoutError") ||
                !isTransientRestoreError(error)
            ) throw error;
            await waitForGifOperation(signal, 1500 * 2 ** attempt);
        }
    }
    if (!uploadedBatch!) throw new Error("Failed to allocate Discord attachments.");

    const allocationByRequestId = new Map(
        mapDiscordAttachmentAllocations(uploadedBatch!, allocationRequests)
            .map(({ request, allocation }) => [request.requestId, allocation]),
    );

    const uploadControllers: AbortController[] = [];
    const attachmentResults = await Promise.all(
        allocationRequests.map(async ({ upload, requestId }) => {
            if (signal.aborted)
                throw new DOMException("The restore was cancelled.", "AbortError");
            const allocation = allocationByRequestId.get(requestId);
            if (!allocation)
                throw new AmbiguousAttachmentMappingError(
                    `Discord did not allocate ${upload.file.name}.`,
                );
            if (
                typeof allocation.upload_url !== "string" ||
                !httpUrl(allocation.upload_url) ||
                typeof allocation.upload_filename !== "string" ||
                !allocation.upload_filename
            ) {
                throw new AmbiguousAttachmentMappingError(
                    `Discord returned an invalid allocation for ${upload.file.name}.`,
                );
            }

            const uploadController = new AbortController();
            uploadControllers.push(uploadController);
            const abortFromCaller = () => uploadController.abort(signal.reason);
            if (signal.aborted) abortFromCaller();
            else signal.addEventListener("abort", abortFromCaller, { once: true });
            const timeout = window.setTimeout(
                () => uploadController.abort(
                    new DOMException(`The upload of "${upload.file.name}" timed out.`, "TimeoutError"),
                ),
                getAttachmentUploadTimeoutMs(upload.file.size),
            );
            let putResponse: Response;
            try {
                putResponse = await fetch(allocation.upload_url, {
                    method: "PUT",
                    body: upload.file,
                    signal: uploadController.signal,
                });
            } finally {
                window.clearTimeout(timeout);
                signal.removeEventListener("abort", abortFromCaller);
            }
            if (signal.aborted)
                throw new DOMException("The restore was cancelled.", "AbortError");
            if (!putResponse.ok)
                throw new Error(`Failed to upload ${upload.file.name}: HTTP ${putResponse.status}`);

            return {
                requestId,
                attachmentId: allocation.id!,
                name: upload.name,
                uploadedFilename: allocation.upload_filename,
                filename: upload.file.name,
                file: upload.file,
                sourceIdentity: upload.sourceIdentity,
            };
        }),
    ).catch(error => {
        for (const uploadController of uploadControllers) {
            if (!uploadController.signal.aborted)
                uploadController.abort(error);
        }
        throw error;
    });

    if (new Set(attachmentResults.map(result => result.uploadedFilename)).size !== attachmentResults.length) {
        throw new AmbiguousAttachmentMappingError(
            "Discord allocated duplicate uploaded filenames.",
        );
    }

    const attachmentPayload = attachmentResults.map(attachment => ({
        id: attachment.attachmentId,
        uploaded_filename: attachment.uploadedFilename,
        filename: attachment.filename,
    }));
    const message = (await withRestoreTimeout(
        RestAPI.post({
            url: `/channels/${channelId}/messages`,
            body: {
                channel_id: channelId,
                content: "",
                nonce: uniqueId(),
                flags: 0,
                type: 0,
                attachments: attachmentPayload,
            },
        }),
        signal,
        120_000,
        "Discord restore message creation timed out.",
    )) as {
        body: {
            id?: string;
            attachments?: Array<{
                id?: DiscordAttachmentId;
                filename?: string;
                uploaded_filename?: string;
                url?: string;
                proxy_url?: string;
                width?: number;
                height?: number;
            }>;
        };
    };

    if (!message.body.id)
        throw new AmbiguousAttachmentMappingError(
            "Discord did not return a message identifier.",
            true,
        );

    const attachments = message.body.attachments ?? [];
    if (attachments.length !== attachmentResults.length)
        throw new AmbiguousAttachmentMappingError(
            "Discord returned an ambiguous or incomplete attachment mapping.",
            true,
        );

    const batchUploaded: UploadedGifFile[] = [];
    let mappedAttachments: ReturnType<typeof mapDiscordAttachmentResponses<typeof attachmentResults[number]>>;
    try {
        mappedAttachments = mapDiscordAttachmentResponses(attachments, attachmentResults);
    } catch (error) {
        if (error instanceof AmbiguousAttachmentMappingError)
            throw new AmbiguousAttachmentMappingError(error.message, true);
        throw error;
    }

    for (const { attachment, result: attachmentResult } of mappedAttachments) {
        const url = httpUrl(attachment.url);
        if (!url || !isDiscordAttachmentId(attachment.id))
            throw new AmbiguousAttachmentMappingError(
                "Discord returned an attachment without a valid identifier or URL.",
                true,
            );

        const confirmed: UploadedGifFile = {
            name: attachmentResult.name,
            url,
            proxyUrl: httpUrl(attachment.proxy_url) ?? url,
            file: attachmentResult.file,
            width: attachment.width,
            height: attachment.height,
            sourceIdentity: attachmentResult.sourceIdentity,
            messageId: message.body.id,
            attachmentId: String(attachment.id),
        };
        uploaded.push(confirmed);
        batchUploaded.push(confirmed);
        onProgress(uploaded.length);
    }

    return batchUploaded;
}

export async function uploadGifFilesToChannel(
    channelId: string,
    uploads: Array<{ file: File; name: string; sourceIdentity?: string }>,
    signal: AbortSignal,
    onProgress: (completed: number) => void,
    onUploadedBatch?: (uploaded: UploadedGifFile[]) => void | Promise<void>,
) {
    const uploaded: UploadedGifFile[] = [];

    for (let batchStart = 0; batchStart < uploads.length; batchStart += MAX_ATTACHMENTS_PER_MESSAGE) {
        if (signal.aborted) throw new DOMException("The restore was cancelled.", "AbortError");
        const batch = uploads.slice(batchStart, batchStart + MAX_ATTACHMENTS_PER_MESSAGE);

        let batchUploaded: UploadedGifFile[];
        let usedSingleAttachmentFallback =
            new Set(batch.map(upload => upload.file.name)).size !== batch.length;
        try {
            if (usedSingleAttachmentFallback)
                throw new AmbiguousAttachmentMappingError(
                    "Duplicate filenames require individual attachment messages.",
                );
            batchUploaded = await uploadGifBatchToChannel(
                channelId,
                batch,
                signal,
                onProgress,
                uploaded,
            );
        } catch (error) {
            if (
                !(error instanceof AmbiguousAttachmentMappingError) ||
                error.messageCreated
            ) throw error;
            usedSingleAttachmentFallback = true;
            batchUploaded = [];
            for (const upload of batch) {
                if (signal.aborted)
                    throw new DOMException("The restore was cancelled.", "AbortError");
                const confirmedBatch = await uploadGifBatchToChannel(
                    channelId,
                    [upload],
                    signal,
                    onProgress,
                    uploaded,
                );
                batchUploaded.push(...confirmedBatch);
                await onUploadedBatch?.(confirmedBatch);
            }
        }

        if (!usedSingleAttachmentFallback) {
            await onUploadedBatch?.(batchUploaded);
        }

        if (batchStart + batch.length < uploads.length)
            await waitForGifOperation(signal, 1500);
    }

    return uploaded;
}

export async function restoreGifFolder(
    directory: GifFolderDirectory,
    uploadExpired: boolean,
    channelId: string | undefined,
    signal: AbortSignal,
    onProgress: (progress: GifFolderRestoreProgress) => void,
    selectedManifest?: Awaited<ReturnType<typeof readGifFolderManifest>>,
    confirmIndeterminateUpload?: (filename: string) => Promise<boolean>,
): Promise<GifFolderRestoreResult> {
    onProgress({ completed: 0, total: 0, phase: "preparing" });
    const accountId = getCurrentGifVaultAccountId();
    if (!accountId)
        throw new Error("GIF Vault is unavailable until Discord identifies the current account.");
    if (!isGifVaultAccountCurrent(accountId))
        throw new Error("The Discord account changed.");
    const manifestResult = selectedManifest ?? await readGifFolderManifest(directory);
    const manifestValue = manifestResult?.manifest;
    const manifest = isGifFolderManifest(manifestValue) ? manifestValue : undefined;
    const manifestFavoriteMap = manifest?.favoriteGifs ?? {};
    const manifestLibrary = readLibraryData(manifest?.library);
    const entries =
        manifest?.files?.filter(
            (file): file is GifFolderManifestFile =>
                isRecord(file) && typeof file.filename === "string" && typeof file.key === "string",
        ) ?? [];

    const directoryFilenames = await listGifFolderFilenames(directory, manifestResult?.filename);
    const entryByKey = new Map(entries.map(entry => [entry.key, entry]));
    const originalKeys = new Set<string>([
        ...Object.keys(manifestFavoriteMap),
        ...entries.map(entry => entry.key),
    ]);
    if (!manifest) {
        for (const filename of directoryFilenames) {
            if (/^.*\.(gif|avif|webp|jpe?g|png|mp4|webm)$/i.test(filename))
                originalKeys.add(filename);
        }
    }

    const restoredFavorites: Record<string, Record<string, unknown>> = {};
    const expiredUploads: Array<{
        file: File;
        name: string;
        manifestKey: string;
        manifestEntry?: Record<string, unknown>;
        folders: string[];
        order?: number;
    }> = [];
    let reusedLinks = 0;
    let missingMedia = 0;
    let errors = 0;
    let recoveredUploads = 0;
    const replacementUrlsBySource = new Map<string, string>();
    const createExpiredUpload = (
        file: File,
        key: string,
        title: string,
        favorite: unknown,
        entry: GifFolderManifestFile,
    ) => ({
        file,
        name: title,
        manifestKey: key,
        manifestEntry: isRecord(favorite) ? favorite : undefined,
        folders: [
            ...new Set([
                ...(entry.folders ?? []),
                ...(manifestLibrary.assignments[key] ?? []),
            ]),
        ],
        order:
            isRecord(favorite) && typeof favorite.order === "number"
                ? favorite.order
                : entry.index,
    });
    const readManifestFile = async (entry: GifFolderManifestFile) => {
        try {
            return await readGifFolderFile(directory, entry.filename);
        } catch (error) {
            missingMedia++;
            logger.error(`Missing restored GIF file: ${entry.filename}`, error);
        }
    };
    const checkpoint = (
        await getAccountScopedData<GifFolderRestoreCheckpoint>(
            RESTORE_CHECKPOINT_KEY,
            RESTORE_CHECKPOINT_KEY,
            accountId,
        )
    ).value;
    const checkpointUploads = new Map(
        Array.isArray(checkpoint?.uploads)
            ? checkpoint.uploads
                .filter(upload =>
                    (upload.status === "confirmed" || upload.status === undefined) &&
                    typeof upload.sourceIdentity === "string" &&
                    httpUrl(upload.url)
                )
                .map(upload => [upload.sourceIdentity!, upload])
            : [],
    );

    onProgress({
        completed: 0,
        total: originalKeys.size,
        phase: "checking",
    });

    const restoreFromCheckpoint = async (
        sourceIdentity: string,
        title: string,
        favorite: unknown,
        fallbackOrder?: number,
    ) => {
        const checkpointUpload = checkpointUploads.get(sourceIdentity);
        const checkpointUrl = httpUrl(checkpointUpload?.url);
        if (
            !checkpointUpload ||
            !checkpointUrl ||
            await checkGifUrlReachability(checkpointUrl, signal) !== "reachable"
        ) return false;

        recoveredUploads++;
        replacementUrlsBySource.set(sourceIdentity, checkpointUrl);
        restoredFavorites[checkpointUrl] = {
            key: checkpointUrl,
            keyIsUrl: true,
            url: checkpointUrl,
            src: httpUrl(checkpointUpload.proxyUrl) ?? checkpointUrl,
            title: checkpointUpload.name ?? title,
            width: positiveDimensionOr32(checkpointUpload.width),
            height: positiveDimensionOr32(checkpointUpload.height),
            order: isRecord(favorite) && typeof favorite.order === "number"
                ? favorite.order
                : fallbackOrder,
            gifVaultSourceIdentity: sourceIdentity,
            gifVaultVerifiedReplacement: true,
        };
        return true;
    };

    let checked = 0;
    for (const key of originalKeys) {
        if (signal.aborted) throw new DOMException("The restore was cancelled.", "AbortError");
        const entry = entryByKey.get(key);
        const favorite = manifestFavoriteMap[key];
        const nativeTitle = isRecord(favorite)
            ? (typeof favorite.title === "string" && favorite.title.trim()) ||
              (typeof favorite.name === "string" && favorite.name.trim())
            : undefined;
        const title =
            manifestLibrary.titleOverrides[key] ||
            nativeTitle ||
            entry?.title ||
            (entry ? entry.filename.replace(/\.[^.]+$/, "") : key);
        const candidates = [
            httpUrl(key),
            httpUrl(isRecord(favorite) ? favorite.src : undefined),
            httpUrl(isRecord(favorite) ? favorite.url : undefined),
            httpUrl(isRecord(favorite) ? favorite.downloadUrl : undefined),
            httpUrl(entry?.key),
        ].filter((url, index, urls): url is string => !!url && urls.indexOf(url) === index);

        let reachableUrl: string | undefined;
        let indeterminateReachability = false;
        for (const candidate of candidates) {
            const reachability = await checkGifUrlReachability(candidate, signal);
            if (reachability === "reachable") {
                reachableUrl = candidate;
                break;
            }
            if (reachability === "indeterminate")
                indeterminateReachability = true;
        }

        if (reachableUrl) {
            reusedLinks++;
            if (isRecord(favorite)) {
                const favoriteCopy = { ...favorite };
                favoriteCopy.url =
                    getFavoriteIdentityUrl(key, favoriteCopy) ?? reachableUrl;
                favoriteCopy.src = reachableUrl;
                favoriteCopy.title = title;
                restoredFavorites[key] = favoriteCopy;
            } else {
                restoredFavorites[key] = {
                    key,
                    keyIsUrl: true,
                    url: reachableUrl,
                    src: reachableUrl,
                    title,
                    order: entry?.index,
                };
            }
        } else if (indeterminateReachability) {
            if (uploadExpired && channelId && entry && confirmIndeterminateUpload) {
                const file = await readManifestFile(entry);
                if (file && await confirmIndeterminateUpload(entry.filename))
                    expiredUploads.push(createExpiredUpload(file, key, title, favorite, entry));
            } else {
                errors++;
            }
            checked++;
            onProgress({ completed: checked, total: originalKeys.size, phase: "checking" });
            continue;
        } else {
            const restoredFromCheckpoint = await restoreFromCheckpoint(
                key,
                title,
                favorite,
                entry?.index,
            );
            if (!restoredFromCheckpoint && entry) {
                if (uploadExpired && channelId) {
                    const file = await readManifestFile(entry);
                    if (file)
                        expiredUploads.push(createExpiredUpload(file, key, title, favorite, entry));
                } else {
                    missingMedia++;
                }
            } else if (!restoredFromCheckpoint && !manifest) {
                const filename = key;
                if (/^.*\.(gif|avif|webp|jpe?g|png|mp4|webm)$/i.test(filename)) {
                    if (uploadExpired && channelId) {
                        try {
                            const file = await readGifFolderFile(directory, filename);
                            expiredUploads.push({
                                file,
                                name: filename.replace(/\.[^.]+$/, ""),
                                manifestKey: filename,
                                folders: [],
                            });
                        } catch (error) {
                            missingMedia++;
                            logger.error(`Missing restored GIF file: ${filename}`, error);
                        }
                    } else {
                        missingMedia++;
                    }
                } else {
                    missingMedia++;
                }
            } else if (!restoredFromCheckpoint) {
                missingMedia++;
            }
        }

        checked++;
        onProgress({ completed: checked, total: originalKeys.size, phase: "checking" });
    }

    onProgress({
        completed: 0,
        total: expiredUploads.length,
        phase: "uploading",
    });
    const uploaded =
        uploadExpired && channelId
            ? await uploadGifFilesToChannel(
                  channelId,
                  expiredUploads.map(upload => ({
                      file: upload.file,
                      name: upload.name,
                      sourceIdentity: upload.manifestKey,
                  })),
                  signal,
                  completed =>
                      onProgress({
                          completed,
                          total: expiredUploads.length,
                          phase: "uploading",
                      }),
                  async batch => {
                      await updateAccountScopedData<GifFolderRestoreCheckpoint>(
                          RESTORE_CHECKPOINT_KEY,
                          old => {
                              const uploads = new Map(
                                  Array.isArray(old?.uploads)
                                      ? old.uploads
                                          .filter(upload => typeof upload.sourceIdentity === "string")
                                          .map(upload => [upload.sourceIdentity!, upload])
                                      : [],
                              );
                              for (const upload of batch) {
                                  if (!upload.sourceIdentity) continue;
                                  uploads.set(upload.sourceIdentity, {
                                      sourceIdentity: upload.sourceIdentity,
                                      url: upload.url,
                                      proxyUrl: upload.proxyUrl,
                                      name: upload.name,
                                      width: upload.width,
                                      height: upload.height,
                                      messageId: upload.messageId,
                                      attachmentId: upload.attachmentId,
                                      status: "confirmed",
                                  });
                              }
                              return {
                                  channelId,
                                  completedAt: Date.now(),
                                  completed: false,
                                  total: originalKeys.size,
                                  uploads: [...uploads.values()],
                              };
                          },
                          accountId,
                      );
                  },
              )
            : [];

    const library: GifLibraryData = {
        folders: [...new Set(manifestLibrary.folders)],
        assignments: {},
        titleOverrides: {},
        layoutSize: manifestLibrary.layoutSize,
    };

    for (const upload of uploaded) {
        const source = expiredUploads.find(
            uploadSource => uploadSource.manifestKey === upload.sourceIdentity,
        );
        if (!source) {
            errors++;
            continue;
        }
        const key = upload.url;
        restoredFavorites[key] = {
            key,
            keyIsUrl: true,
            url: upload.url,
            src: upload.proxyUrl,
            title: source.name,
            format: /\.(mp4|webm)$/i.test(source.file.name) ? 2 : 1,
            width: positiveDimensionOr32(source.manifestEntry?.width ?? upload.width),
            height: positiveDimensionOr32(source.manifestEntry?.height ?? upload.height),
            order: source.order,
            gifVaultSourceIdentity: source.manifestKey,
            gifVaultVerifiedReplacement: true,
        };
        for (const folder of source.folders) {
            if (!library.folders.includes(folder)) library.folders.push(folder);
        }
        if (source.folders.length) library.assignments[key] = [...source.folders];
        library.titleOverrides[key] = source.name;
    }

    for (const [key, assignedFolders] of Object.entries(manifestLibrary.assignments)) {
        const restoredKey = replacementUrlsBySource.get(key) ?? key;
        if (restoredFavorites[restoredKey]) {
            library.assignments[key] = [
                ...new Set([
                    ...(library.assignments[restoredKey] ?? []),
                    ...assignedFolders,
                ]),
            ];
            library.assignments[restoredKey] = library.assignments[key];
        }
    }
    for (const [key, title] of Object.entries(manifestLibrary.titleOverrides)) {
        const restoredKey = replacementUrlsBySource.get(key) ?? key;
        if (restoredFavorites[restoredKey]) library.titleOverrides[restoredKey] = title;
    }

    onProgress({
        completed: Object.keys(restoredFavorites).length,
        total: originalKeys.size,
        phase: "importing",
    });
    if (signal.aborted)
        throw new DOMException("The restore was cancelled.", "AbortError");
    if (!isGifVaultAccountCurrent(accountId))
        throw new DOMException("The Discord account changed.", "AbortError");
    const importResult = await importGifVaultBackupData({
        version: BACKUP_VERSION,
        favoriteGifs: restoredFavorites,
        library,
    });
    const recovered = Math.max(
        0,
        uploaded.length + recoveredUploads -
            importResult.existing -
            importResult.merged,
    );
    const reused = Math.max(
        0,
        reusedLinks - importResult.existing,
    );
    const completed = recovered + reused + importResult.existing + importResult.merged;
    const skipped = Math.max(
        0,
        originalKeys.size -
            (completed + missingMedia + errors),
    );
    onProgress({
        completed,
        total: originalKeys.size,
        phase: "complete",
    });
    if (signal.aborted)
        throw new DOMException("The restore was cancelled.", "AbortError");
    await updateAccountScopedData<GifFolderRestoreCheckpoint>(
        RESTORE_CHECKPOINT_KEY,
        old => ({
            channelId,
            completedAt: Date.now(),
            completed: true,
            total: originalKeys.size,
            uploads: Array.isArray(old?.uploads)
                ? old.uploads.filter(upload =>
                    (upload.status === "confirmed" || upload.status === undefined) &&
                    typeof upload.sourceIdentity === "string" &&
                    httpUrl(upload.url)
                )
                : [],
        }),
        accountId,
    );

    return {
        originalTotal: originalKeys.size,
        reusedLinks: reused,
        existing: importResult.existing,
        merged: importResult.merged,
        recoveredUploads: recovered,
        skipped,
        missingMedia,
        errors,
        cancelled: false,
        completedWithErrors: missingMedia > 0 || errors > 0,
        added: importResult.added,
    };
}
