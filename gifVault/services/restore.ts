/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { findByPropsLazy } from "@webpack";
import { ChannelStore, PermissionsBits, PermissionStore, RestAPI } from "@webpack/common";

import {
    getFavoriteIdentityUrl,
    getFavorites,
    getGifUrlCandidates,
    getNativeFavoriteMap,
    httpUrl,
    isRecord,
    normalizeGifFavoriteKey,
    positiveDimensionOr32,
    readLibraryData,
} from "../data/gifData";
import { validateAndHashRestoreMediaBytes, validateGifBytes } from "../data/media";
import {
    BACKUP_VERSION,
    decodeGifFolderManifestLibrary,
    encodeGifV2Library,
    type FavoriteGif,
    type GifFavoriteCompressionProgress,
    type GifFavoritePreviewMigrationProgress,
    type GifFolderDirectory,
    type GifFolderFileDirectory,
    type GifFolderManifestFile,
    type GifFolderRestoreCheckpoint,
    type GifFolderRestoreDisposition,
    type GifFolderRestoreEntry,
    type GifFolderRestoreProgress,
    type GifFolderRestoreResult,
    type GifFolderRestoreSource,
    type GifFolderRestoreUploadCheckpoint,
    type GifLibraryData,
    isGifFolderManifest,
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
    importGifVaultBackupData,
    resolveValidatedGifMedia,
    type VerifiedGifFavoriteReplacement,
} from "./backup";
import { createMediaCompressor } from "./compression";
import {
    cancelGifResponseBody,
    fetchGifWithRetry,
    fetchWithGifTimeout,
    throwIfGifOperationAborted,
    waitForGifOperation,
} from "./network";
import {
    findGifFolderManifest,
    type GifFolderManifestCandidate,
    MAX_RESTORE_FILE_BYTES,
    MAX_RESTORE_FILE_COUNT,
    processRestoreUploadBatches,
} from "./restoreFiles";
import {
    correlateRestoreImportResults,
    hasRestoreCheckpointForSource,
} from "./restoreResultCorrelation";
import {
    getDiscordAttachmentLimitForChannel,
    getGifRestoreUploadSizeError,
    GifRestoreUploadFailure,
    type GifRestoreUploadFailureReason,
    type GifRestoreUploadLimitPolicy,
    partitionGifRestoreUploadsByLimit,
    resolveGifRestoreUploadLimit as resolveGifRestoreUploadLimitPolicy,
} from "./restoreUploadLimit";

const { uniqueId } = findByPropsLazy("uniqueId");
const RESTORE_CHECKPOINT_KEY = "GifVault_restoreCheckpoint";

interface AttributedRestoreUploadFailure {
    sourceIdentity?: string;
    failure: GifRestoreUploadFailure;
}

class RestoreUploadBatchFailure extends Error {
    readonly failures: AttributedRestoreUploadFailure[];

    constructor(message: string, failures: AttributedRestoreUploadFailure[]) {
        super(message);
        this.name = "RestoreUploadBatchFailure";
        this.failures = failures;
    }
}

function getScopedCheckpointUploads(checkpoint: GifFolderRestoreCheckpoint | undefined) {
    return (checkpoint?.uploads ?? []).map((upload) =>
        upload.channelId || !checkpoint?.channelId
            ? upload
            : { ...upload, channelId: checkpoint.channelId },
    );
}

export { MAX_RESTORE_BATCH_MEMORY_BYTES, MAX_RESTORE_FILE_BYTES } from "./restoreFiles";
export type { GifRestoreUploadLimitPolicy } from "./restoreUploadLimit";

export function getGifRestoreDestinationError(channelId: string) {
    if (!/^\d{17,20}$/.test(channelId)) return "Enter a valid Discord channel ID.";
    const channel = ChannelStore.getChannel(channelId);
    if (!channel)
        return "The selected channel is unavailable. Check the ID and make sure Discord can access it.";
    if (!channel.isPrivate()) {
        if (!PermissionStore.can(PermissionsBits.SEND_MESSAGES, channel))
            return "Discord does not currently allow sending messages in the selected channel.";
        if (!PermissionStore.can(PermissionsBits.ATTACH_FILES, channel))
            return "Discord does not currently allow attaching files in the selected channel.";
    }
}

export function resolveGifRestoreUploadLimit(
    channelId: string,
    initiatingAccountId: string | undefined,
): GifRestoreUploadLimitPolicy {
    return resolveGifRestoreUploadLimitPolicy(channelId, initiatingAccountId, {
        getDestinationError: getGifRestoreDestinationError,
        getInitiatingAccountId: getCurrentGifVaultAccountId,
        getDiscordAttachmentLimit: getDiscordAttachmentLimitForChannel,
    });
}

function assertGifRestoreDestination(channelId: string) {
    const error = getGifRestoreDestinationError(channelId);
    if (error) throw new Error(error);
}

function getRestoreUploadLimitFailures(
    channelId: string,
    accountId: string,
    uploads: Array<{ filename: string; size: number; sourceIdentity?: string }>,
) {
    if (!isGifVaultAccountCurrent(accountId))
        throw new DOMException("The Discord account changed.", "AbortError");
    const policy = resolveGifRestoreUploadLimit(channelId, accountId);
    assertGifRestoreDestination(channelId);
    return uploads.flatMap((upload) => {
        const failure = getGifRestoreUploadSizeError(upload.filename, upload.size, policy);
        return failure ? [{ sourceIdentity: upload.sourceIdentity, failure }] : [];
    });
}

function assertRestoreUploadDescriptorWithinLimit(
    channelId: string,
    accountId: string,
    upload: RestoreUploadDescriptor,
) {
    const [rejection] = getRestoreUploadLimitFailures(channelId, accountId, [
        {
            filename: upload.filename,
            size: upload.size,
            sourceIdentity: upload.manifestKey,
        },
    ]);
    if (rejection) throw rejection.failure;
}

function assertRestoreUploadBatchWithinLimit(
    channelId: string,
    accountId: string,
    batch: Array<{ file: File; sourceIdentity?: string }>,
) {
    const failures = getRestoreUploadLimitFailures(
        channelId,
        accountId,
        batch.map(({ file, sourceIdentity }) => ({
            filename: file.name,
            size: file.size,
            sourceIdentity,
        })),
    );
    if (failures.length) throw new RestoreUploadBatchFailure(failures[0].failure.message, failures);
}

function getRestoreUploadBatchDiagnostics(
    channelId: string,
    accountId: string,
    batch: Array<{ file: File }>,
) {
    const policy = resolveGifRestoreUploadLimit(channelId, accountId);
    const discordLimit =
        policy.discord.status === "verified"
            ? `${policy.discord.bytes} bytes`
            : "unavailable (not verified)";
    return batch
        .map(
            ({ file }) =>
                `"${file.name}": ${file.size} bytes (GIF Vault local ceiling ${policy.localSafetyBytes} bytes; Discord-reported allowance ${discordLimit})`,
        )
        .join("; ");
}

function getAttributedRestoreUploadFailures(error: unknown) {
    return error instanceof RestoreUploadBatchFailure ? error.failures : [];
}

function reportAttributedRestoreUploadFailures(
    error: unknown,
    uploads: RestoreUploadDescriptor[],
    onFileError?: (upload: RestoreUploadDescriptor, error: unknown) => void,
) {
    for (const { sourceIdentity, failure } of getAttributedRestoreUploadFailures(error)) {
        if (!sourceIdentity) continue;
        const upload = uploads.find((candidate) => candidate.manifestKey === sourceIdentity);
        if (upload) onFileError?.(upload, failure);
    }
}

async function readGifFolderFileBytes(
    directory: GifFolderDirectory,
    filename: string,
    expectedSize?: number,
    maxBytes = MAX_RESTORE_FILE_BYTES,
    fileSnapshot?: File,
) {
    if (typeof directory !== "string") {
        const file = fileSnapshot ?? (await getGifFolderFileSnapshot(directory, filename));
        if (file.size > maxBytes)
            throw new Error(`"${filename}" exceeds the local restore resource limit.`);
        const buffer = await file.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        if (bytes.byteLength !== file.size)
            throw new Error(`"${filename}" changed size while restore was in progress.`);
        if (expectedSize !== undefined && bytes.byteLength !== expectedSize)
            throw new Error(`"${filename}" has a size that does not match its manifest.`);
        return bytes;
    }

    if (!Native) throw new Error("Native GIF folder access is unavailable.");
    const bytes = await Native.readFileBytes(directory, filename, maxBytes);
    if (!(bytes instanceof Uint8Array))
        throw new Error("The native GIF backup returned invalid file bytes.");
    return bytes;
}

async function getGifFolderFileSnapshot(
    directory: Exclude<GifFolderDirectory, string>,
    filename: string,
) {
    if ("kind" in directory && directory.kind === "files") {
        const file = directory.files[filename];
        if (!file) throw new Error(`The GIF backup file "${filename}" could not be found.`);
        return file;
    }
    return await (await directory.getFileHandle(filename)).getFile();
}

export async function readGifFolderManifest(directory: GifFolderDirectory) {
    if (typeof directory === "object" && "kind" in directory && directory.kind === "files") {
        const candidates = Object.entries(directory.files)
            .filter(([filename]) => /\.json$/i.test(filename))
            .map(([filename, file]) => ({
                filename,
                getSize: async () => file.size,
                read: () => file.text(),
            }));
        return findGifFolderManifest(candidates);
    }
    if (typeof directory === "string") {
        const native = Native;
        if (!native) throw new Error("Native GIF folder access is unavailable.");
        const filenames = await native.listFiles(directory);
        const candidates: GifFolderManifestCandidate[] = [];
        for (const filename of filenames.filter((name) => /\.json$/i.test(name))) {
            candidates.push({
                filename,
                getSize: () => native.fileSize(directory, filename),
                read: () => native.readTextFile(directory, filename, 5 * 1024 * 1024),
            });
        }
        return findGifFolderManifest(candidates);
    }

    const candidates: GifFolderManifestCandidate[] = [];
    for await (const entry of (directory as any).values()) {
        if (entry.kind !== "file" || !/\.json$/i.test(entry.name)) continue;
        let file: File | undefined;
        const getFile = async () => (file ??= await entry.getFile());
        candidates.push({
            filename: entry.name,
            getSize: async () => (await getFile()).size,
            read: async () => (await getFile()).text(),
        });
    }
    return findGifFolderManifest(candidates);
}

async function listGifFolderFilenames(directory: GifFolderDirectory, manifestFilename?: string) {
    const isSupportedMedia = (filename: string) =>
        filename !== manifestFilename && /^.*\.(gif|avif|webp|jpe?g|png|mp4|webm)$/i.test(filename);
    const bounded = (filenames: string[]) => {
        const mediaFilenames = filenames.filter(isSupportedMedia);
        if (mediaFilenames.length > MAX_RESTORE_FILE_COUNT)
            throw new Error(
                "The folder contains too many media files to restore in one operation.",
            );
        return mediaFilenames;
    };
    if (typeof directory === "object" && "kind" in directory && directory.kind === "files") {
        return bounded(Object.keys(directory.files));
    }
    if (typeof directory === "string") {
        if (!Native) throw new Error("Native GIF folder access is unavailable.");
        const filenames = await Native.listFiles(directory);
        return bounded(filenames);
    }

    const filenames: string[] = [];
    for await (const entry of (directory as any).values()) {
        if (entry.kind !== "file" || !isSupportedMedia(entry.name)) continue;
        filenames.push(entry.name);
        if (filenames.length > MAX_RESTORE_FILE_COUNT)
            throw new Error(
                "The folder contains too many media files to restore in one operation.",
            );
    }
    return filenames;
}

async function getGifFolderFileSize(
    directory: GifFolderDirectory,
    filename: string,
    fileSnapshot?: File,
) {
    if (typeof directory !== "string") {
        const file = fileSnapshot ?? (await getGifFolderFileSnapshot(directory, filename));
        return file.size;
    }
    if (!Native) throw new Error("Native GIF folder access is unavailable.");
    return Native.fileSize(directory, filename);
}

interface RestoreUploadDescriptor {
    filename: string;
    name: string;
    size: number;
    manifestKey: string;
    manifestEntry?: Record<string, unknown>;
    folders: string[];
    folderIds: string[];
    mediaFormat?: string;
    width?: number;
    height?: number;
    order?: number;
    sha256?: string;
    getSha256: () => Promise<string>;
    readFile: () => Promise<File>;
}

const MIME_TYPES: Record<string, string> = {
    avif: "image/avif",
    gif: "image/gif",
    jpg: "image/jpeg",
    mp4: "video/mp4",
    png: "image/png",
    webm: "video/webm",
    webp: "image/webp",
};

async function createRestoreUploadDescriptor(
    directory: GifFolderDirectory,
    filename: string,
    details: Omit<
        RestoreUploadDescriptor,
        "filename" | "size" | "sha256" | "getSha256" | "readFile"
    >,
    expectedSize?: number,
    expectedSha256?: string,
): Promise<RestoreUploadDescriptor> {
    const fileSnapshot =
        typeof directory === "string"
            ? undefined
            : await getGifFolderFileSnapshot(directory, filename);
    const size = await getGifFolderFileSize(directory, filename, fileSnapshot);
    if (!Number.isSafeInteger(size) || size <= 0)
        throw new Error(`"${filename}" is empty or could not be read.`);
    if (size > MAX_RESTORE_FILE_BYTES)
        throw new Error(`"${filename}" exceeds the local restore resource limit.`);
    if (expectedSize !== undefined && size !== expectedSize)
        throw new Error(`"${filename}" has a size that does not match its manifest.`);

    const descriptor: RestoreUploadDescriptor = {
        ...details,
        filename,
        size,
        getSha256: async () => {
            if (descriptor.sha256) return descriptor.sha256;
            const bytes = await readGifFolderFileBytes(
                directory,
                filename,
                size,
                MAX_RESTORE_FILE_BYTES,
                fileSnapshot,
            );
            try {
                if (bytes.byteLength !== size)
                    throw new Error(`"${filename}" changed size while restore was in progress.`);
                const { sha256 } = await validateAndHashRestoreMediaBytes(
                    bytes,
                    expectedSize,
                    expectedSha256,
                );
                descriptor.sha256 = sha256;
                return sha256;
            } finally {
                bytes.fill(0);
            }
        },
        readFile: async () => {
            const bytes = await readGifFolderFileBytes(
                directory,
                filename,
                size,
                MAX_RESTORE_FILE_BYTES,
                fileSnapshot,
            );
            try {
                if (bytes.byteLength !== size)
                    throw new Error(`"${filename}" changed size while restore was in progress.`);
                const { extension, sha256 } = await validateAndHashRestoreMediaBytes(
                    bytes,
                    expectedSize,
                    expectedSha256,
                );
                descriptor.sha256 = sha256;
                descriptor.mediaFormat = extension;
                const normalizedFilename = filename.replace(/\.[^.]+$/, `.${extension}`);
                if (
                    fileSnapshot &&
                    normalizedFilename === fileSnapshot.name &&
                    fileSnapshot.type === MIME_TYPES[extension]
                )
                    return fileSnapshot;
                return new File([bytes as Uint8Array<ArrayBuffer>], normalizedFilename, {
                    type: MIME_TYPES[extension],
                });
            } finally {
                bytes.fill(0);
            }
        },
    };
    return descriptor;
}

type GifUrlReachability = "reachable" | "expired" | "indeterminate";

async function checkGifUrlReachability(
    url: string,
    signal: AbortSignal,
): Promise<GifUrlReachability> {
    try {
        const response = await fetchGifWithRetry(
            url,
            signal,
            10_000,
            {
                headers: { Range: "bytes=0-1023" },
            },
            3,
        );
        if (signal.aborted) throw new DOMException("The restore was cancelled.", "AbortError");
        if (response.status === 404 || response.status === 410) {
            if (typeof cancelGifResponseBody === "function") await cancelGifResponseBody(response);
            return "expired";
        }
        if (
            response.status === 401 ||
            response.status === 403 ||
            response.status === 408 ||
            response.status === 425 ||
            response.status === 429 ||
            response.status >= 500
        ) {
            if (typeof cancelGifResponseBody === "function") await cancelGifResponseBody(response);
            return "indeterminate";
        }
        if (!response.ok) {
            if (typeof cancelGifResponseBody === "function") await cancelGifResponseBody(response);
            return "indeterminate";
        }
        const contentType = response.headers.get("content-type")?.toLocaleLowerCase() ?? "";
        const result = contentType
            ? contentType.startsWith("image/") || contentType.startsWith("video/")
                ? "reachable"
                : "indeterminate"
            : /\.(gif|avif|webp|jpe?g|png|mp4|webm)(?:$|[?#])/i.test(url)
              ? "reachable"
              : "indeterminate";
        if (typeof cancelGifResponseBody === "function") await cancelGifResponseBody(response);
        return result;
    } catch (error) {
        if (signal.aborted) throw new DOMException("The restore was cancelled.", "AbortError");
        if (error instanceof DOMException && error.name === "AbortError") throw error;
        return "indeterminate";
    }
}

function getRestoreHttpStatus(error: unknown) {
    if (typeof error !== "object" || error === null) return undefined;
    if ("status" in error && typeof error.status === "number") return error.status;
    if ("statusCode" in error && typeof error.statusCode === "number") return error.statusCode;
}

function isTransientRestoreError(error: unknown) {
    const status = getRestoreHttpStatus(error);
    return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function isDefiniteMessageCreateRejection(error: unknown) {
    const status = getRestoreHttpStatus(error);
    return (
        status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 425
    );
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
        abortListener = () => reject(new DOMException("The restore was cancelled.", "AbortError"));
        signal.addEventListener("abort", abortListener, { once: true });
    });
    try {
        return await Promise.race([promise, timeoutPromise, abortPromise]);
    } finally {
        if (timeout !== undefined) window.clearTimeout(timeout);
        if (abortListener) signal.removeEventListener("abort", abortListener);
    }
}

async function findCheckpointAttachmentUrl(
    channelId: string,
    checkpointUpload: GifFolderRestoreUploadCheckpoint,
    signal: AbortSignal,
    accountId: string,
) {
    const expectedAttachmentId =
        checkpointUpload.attachmentId ?? checkpointUpload.allocatedAttachmentId;
    if (
        !checkpointUpload ||
        typeof checkpointUpload.messageId !== "string" ||
        !checkpointUpload.messageId ||
        typeof expectedAttachmentId !== "string" ||
        !expectedAttachmentId ||
        !isGifVaultAccountCurrent(accountId)
    )
        return undefined;

    try {
        const response = (await withRestoreTimeout(
            RestAPI.get({
                url: `/channels/${channelId}/messages`,
                query: { limit: 1, around: checkpointUpload.messageId },
            }),
            signal,
            10_000,
            "GIF Vault checkpoint lookup timed out.",
        )) as {
            body?: Array<{
                id?: string;
                channel_id?: string;
                attachments?: Array<{ id?: DiscordAttachmentId; url?: string }>;
            }>;
        };
        if (!isGifVaultAccountCurrent(accountId))
            throw new DOMException("The Discord account changed.", "AbortError");
        const message = response.body?.find(
            (candidate) =>
                candidate.id === checkpointUpload.messageId && candidate.channel_id === channelId,
        );
        if (!message) return undefined;
        const matches = (message.attachments ?? []).filter(
            (attachment) =>
                isDiscordAttachmentId(attachment.id) &&
                String(attachment.id) === expectedAttachmentId,
        );
        if (matches.length !== 1) return undefined;
        return httpUrl(matches[0].url);
    } catch (error) {
        if (signal.aborted || (error instanceof DOMException && error.name === "AbortError"))
            throw error;
        logger.error("Could not verify the saved GIF Vault checkpoint attachment.");
        return undefined;
    }
}

interface UploadedGifFile {
    name: string;
    filename: string;
    url: string;
    proxyUrl: string;
    width?: number;
    height?: number;
    sourceIdentity?: string;
    sha256?: string;
    messageId?: string;
    attachmentId?: string;
    publicationNonce?: string;
}

interface RestorePublicationCallbacks {
    beforePublish: (
        nonce: string,
        batch: Array<{ sourceIdentity?: string; sha256?: string; allocatedAttachmentId: string }>,
    ) => Promise<void>;
    uncertain: (nonce: string, messageId?: string) => Promise<void>;
    rejected: (nonce: string) => Promise<void>;
    confirmed: (uploads: UploadedGifFile[]) => Promise<void>;
}

export function preserveUnresolvedRestoreCheckpoint(
    existing: GifFolderRestoreUploadCheckpoint | undefined,
    pending: GifFolderRestoreUploadCheckpoint,
): GifFolderRestoreUploadCheckpoint {
    if (
        existing &&
        (existing.status === "uncertain" ||
            existing.status === "pending" ||
            existing.status === undefined)
    )
        return { ...existing, sha256: pending.sha256, name: existing.name ?? pending.name };
    return pending;
}

export function isRejectedRestoreCheckpoint(
    upload: GifFolderRestoreUploadCheckpoint,
    nonce: string,
    channelId: string | undefined,
): boolean {
    return upload.publicationNonce === nonce && (upload.channelId ?? channelId) === channelId;
}

export function markUncertainRestoreCheckpoints(
    uploads: GifFolderRestoreUploadCheckpoint[],
    nonce: string,
    messageId: string | undefined,
    channelId: string | undefined,
    pendingSourceIds: ReadonlySet<string>,
): GifFolderRestoreUploadCheckpoint[] {
    return uploads.map((upload) =>
        (upload.publicationNonce === nonce || pendingSourceIds.has(upload.sourceIdentity ?? "")) &&
        (upload.channelId ?? channelId) === channelId
            ? { ...upload, status: "uncertain", messageId }
            : upload,
    );
}

export function rejectRestoreCheckpoints(
    uploads: GifFolderRestoreUploadCheckpoint[],
    nonce: string,
    channelId: string | undefined,
): GifFolderRestoreUploadCheckpoint[] {
    return uploads.filter((upload) => !isRejectedRestoreCheckpoint(upload, nonce, channelId));
}

export function confirmRestoreCheckpoints(
    uploads: GifFolderRestoreUploadCheckpoint[],
    oldChannelId: string | undefined,
    channelId: string,
    batch: UploadedGifFile[],
): GifFolderRestoreUploadCheckpoint[] {
    const records = new Map(
        uploads.map((upload) => [
            `${upload.channelId ?? oldChannelId ?? ""}\u0000${upload.sourceIdentity ?? ""}`,
            upload,
        ]),
    );
    for (const upload of batch) {
        if (!upload.sourceIdentity || !upload.sha256) continue;
        records.set(`${channelId}\u0000${upload.sourceIdentity}`, {
            sourceIdentity: upload.sourceIdentity,
            channelId,
            url: upload.url,
            proxyUrl: upload.proxyUrl,
            name: upload.name,
            width: upload.width,
            height: upload.height,
            messageId: upload.messageId,
            attachmentId: upload.attachmentId,
            allocatedAttachmentId: upload.attachmentId,
            sha256: upload.sha256,
            status: "confirmed",
        });
    }
    return [...records.values()];
}

type DiscordAttachmentId = string | number;

function isDiscordAttachmentId(value: unknown): value is DiscordAttachmentId {
    return typeof value === "string"
        ? value.length > 0
        : typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

class AmbiguousAttachmentMappingError extends Error {
    constructor(
        message: string,
        readonly messageCreated = false,
    ) {
        super(message);
        this.name = "AmbiguousAttachmentMappingError";
    }
}

const MIN_ATTACHMENT_UPLOAD_TIMEOUT_MS = 120_000;
const MAX_ATTACHMENT_UPLOAD_TIMEOUT_MS = 15 * 60_000;
const ATTACHMENT_UPLOAD_TIMEOUT_OVERHEAD_MS = 60_000;
const MIN_ATTACHMENT_UPLOAD_BYTES_PER_SECOND = 256 * 1024;

function getAttachmentUploadTimeoutMs(fileSize: number) {
    const estimatedUploadTime =
        Math.ceil((fileSize / MIN_ATTACHMENT_UPLOAD_BYTES_PER_SECOND) * 1000) +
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
        allocations.some((allocation) => !isDiscordAttachmentId(allocation.id)) ||
        new Set(allocations.map((allocation) => String(allocation.id))).size !== allocations.length
    ) {
        throw new AmbiguousAttachmentMappingError(
            "Discord returned missing or duplicate attachment allocation identifiers.",
        );
    }

    const requestById = new Map(requests.map((request) => [request.requestId, request]));
    const allocationById = new Map(
        allocations.map((allocation) => [String(allocation.id), allocation]),
    );
    if (
        requestById.size === requests.length &&
        allocations.every((allocation) => requestById.has(String(allocation.id)))
    ) {
        return requests.map((request) => ({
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
            throw new AmbiguousAttachmentMappingError(
                "Discord did not return an attachment identifier.",
            );
    }
    if (new Set(attachments.map((attachment) => String(attachment.id))).size !== attachments.length)
        throw new AmbiguousAttachmentMappingError(
            "Discord returned duplicate attachment identifiers.",
        );

    const useUploadedFilenames = attachments.every(
        (attachment) =>
            typeof attachment.uploaded_filename === "string" &&
            attachment.uploaded_filename.length > 0,
    );
    const attachmentIdentities = attachments.map((attachment) =>
        useUploadedFilenames ? attachment.uploaded_filename : attachment.filename,
    );
    const resultIdentities = results.map((result) =>
        useUploadedFilenames ? result.uploadedFilename : result.filename,
    );
    if (
        attachmentIdentities.some((identity) => typeof identity !== "string" || !identity) ||
        resultIdentities.some((identity) => typeof identity !== "string" || !identity) ||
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
    batch: Array<{ file: File; name: string; sourceIdentity?: string; sha256?: string }>,
    signal: AbortSignal,
    onProgress: (completed: number) => void,
    uploaded: UploadedGifFile[],
    accountId: string,
    publication: RestorePublicationCallbacks,
) {
    if (!isGifVaultAccountCurrent(accountId))
        throw new DOMException("The Discord account changed.", "AbortError");
    assertGifRestoreDestination(channelId);
    let uploadedBatch: Array<{ id: string; upload_url: string; upload_filename: string }>;
    const allocationRequests = batch.map((upload) => ({
        upload,
        requestId: uniqueId(),
    }));

    for (let attempt = 0; attempt < 4; attempt++) {
        if (signal.aborted) throw new DOMException("The restore was cancelled.", "AbortError");
        if (!isGifVaultAccountCurrent(accountId))
            throw new DOMException("The Discord account changed.", "AbortError");
        assertRestoreUploadBatchWithinLimit(channelId, accountId, batch);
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
            if (getRestoreHttpStatus(error) === 413) {
                const policy = resolveGifRestoreUploadLimit(channelId, accountId);
                const [onlyUpload] = batch;
                if (batch.length === 1 && onlyUpload) {
                    throw new RestoreUploadBatchFailure(
                        `Discord rejected "${onlyUpload.file.name}" for file size with HTTP 413.`,
                        [
                            {
                                sourceIdentity: onlyUpload.sourceIdentity,
                                failure: new GifRestoreUploadFailure(
                                    "server-file-size",
                                    onlyUpload.file.name,
                                    onlyUpload.file.size,
                                    `Discord rejected "${onlyUpload.file.name}" for file size with HTTP 413.`,
                                    policy.discord.status === "verified"
                                        ? policy.discord.bytes
                                        : undefined,
                                    413,
                                ),
                            },
                        ],
                    );
                }
                throw new Error(
                    `Discord rejected a ${batch.length}-file attachment allocation for size with HTTP 413. ` +
                        `The affected file could not be attributed. ${getRestoreUploadBatchDiagnostics(channelId, accountId, batch)}`,
                    { cause: error },
                );
            }
            if (
                attempt === 3 ||
                signal.aborted ||
                (error instanceof DOMException && error.name === "TimeoutError") ||
                !isTransientRestoreError(error)
            )
                throw error;
            await waitForGifOperation(signal, 1500 * 2 ** attempt);
        }
    }
    if (!uploadedBatch!) throw new Error("Failed to allocate Discord attachments.");

    const allocationByRequestId = new Map(
        mapDiscordAttachmentAllocations(uploadedBatch!, allocationRequests).map(
            ({ request, allocation }) => [request.requestId, allocation],
        ),
    );

    const uploadControllers: AbortController[] = [];
    const uploadRequests = allocationRequests.map(async ({ upload, requestId }) => {
        if (signal.aborted) throw new DOMException("The restore was cancelled.", "AbortError");
        if (!isGifVaultAccountCurrent(accountId))
            throw new DOMException("The Discord account changed.", "AbortError");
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
            () =>
                uploadController.abort(
                    new DOMException(
                        `The upload of "${upload.file.name}" timed out.`,
                        "TimeoutError",
                    ),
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
        if (!isGifVaultAccountCurrent(accountId))
            throw new DOMException("The Discord account changed.", "AbortError");
        if (signal.aborted) throw new DOMException("The restore was cancelled.", "AbortError");
        if (putResponse.status === 413) {
            const policy = resolveGifRestoreUploadLimit(channelId, accountId);
            throw new GifRestoreUploadFailure(
                "server-file-size",
                upload.file.name,
                upload.file.size,
                `Discord rejected "${upload.file.name}" for file size with HTTP 413.`,
                policy.discord.status === "verified" ? policy.discord.bytes : undefined,
                413,
            );
        }
        if (!putResponse.ok)
            throw new Error(`Failed to upload ${upload.file.name}: HTTP ${putResponse.status}`);

        return {
            requestId,
            attachmentId: allocation.id!,
            name: upload.name,
            uploadedFilename: allocation.upload_filename,
            filename: upload.file.name,
            sourceIdentity: upload.sourceIdentity,
            sha256: upload.sha256,
            file: upload.file,
        };
    });
    let attachmentResults: Awaited<(typeof uploadRequests)[number]>[];
    try {
        attachmentResults = await Promise.all(uploadRequests);
    } catch (error) {
        for (const uploadController of uploadControllers) {
            if (!uploadController.signal.aborted) uploadController.abort(error);
        }
        const settledUploads = await Promise.allSettled(uploadRequests);
        const sizeFailures = settledUploads.flatMap((result, index) => {
            const request = allocationRequests[index];
            return result.status === "rejected" &&
                result.reason instanceof GifRestoreUploadFailure &&
                result.reason.reason === "server-file-size" &&
                request
                ? [
                      {
                          sourceIdentity: request.upload.sourceIdentity,
                          failure: result.reason,
                      },
                  ]
                : [];
        });
        if (sizeFailures.length)
            throw new RestoreUploadBatchFailure(
                `Discord rejected ${sizeFailures.length} upload${sizeFailures.length === 1 ? "" : "s"} for file size with HTTP 413.`,
                sizeFailures,
            );
        throw error;
    }

    if (
        new Set(attachmentResults.map((result) => result.uploadedFilename)).size !==
        attachmentResults.length
    ) {
        throw new AmbiguousAttachmentMappingError(
            "Discord allocated duplicate uploaded filenames.",
        );
    }

    const attachmentPayload = attachmentResults.map((attachment) => ({
        id: attachment.attachmentId,
        uploaded_filename: attachment.uploadedFilename,
        filename: attachment.filename,
    }));
    if (!isGifVaultAccountCurrent(accountId))
        throw new DOMException("The Discord account changed.", "AbortError");
    if (signal.aborted) throw new DOMException("The restore was cancelled.", "AbortError");
    assertRestoreUploadBatchWithinLimit(channelId, accountId, batch);
    const nonce = uniqueId();
    await publication.beforePublish(
        nonce,
        attachmentResults.map((attachment) => ({
            sourceIdentity: attachment.sourceIdentity,
            sha256: attachment.sha256,
            allocatedAttachmentId: String(attachment.attachmentId),
        })),
    );
    try {
        if (!isGifVaultAccountCurrent(accountId))
            throw new DOMException("The Discord account changed.", "AbortError");
        if (signal.aborted) throw new DOMException("The restore was cancelled.", "AbortError");
        assertRestoreUploadBatchWithinLimit(channelId, accountId, batch);
    } catch (error) {
        await publication.rejected(nonce);
        throw error;
    }

    let message: {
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
    try {
        message = (await withRestoreTimeout(
            RestAPI.post({
                url: `/channels/${channelId}/messages`,
                body: {
                    channel_id: channelId,
                    content: "",
                    nonce,
                    flags: 0,
                    type: 0,
                    attachments: attachmentPayload,
                },
            }),
            signal,
            120_000,
            "Discord restore message creation timed out.",
        )) as typeof message;
    } catch (error) {
        const status = getRestoreHttpStatus(error);
        if (isDefiniteMessageCreateRejection(error)) await publication.rejected(nonce);
        else await publication.uncertain(nonce);
        if (status === 413) {
            const policy = resolveGifRestoreUploadLimit(channelId, accountId);
            const [onlyUpload] = batch;
            if (batch.length === 1 && onlyUpload) {
                throw new RestoreUploadBatchFailure(
                    `Discord rejected "${onlyUpload.file.name}" for file size with HTTP 413.`,
                    [
                        {
                            sourceIdentity: onlyUpload.sourceIdentity,
                            failure: new GifRestoreUploadFailure(
                                "server-file-size",
                                onlyUpload.file.name,
                                onlyUpload.file.size,
                                `Discord rejected "${onlyUpload.file.name}" for file size with HTTP 413.`,
                                policy.discord.status === "verified"
                                    ? policy.discord.bytes
                                    : undefined,
                                413,
                            ),
                        },
                    ],
                );
            }
            throw new Error(
                `Discord rejected a ${batch.length}-file message for size with HTTP 413. ` +
                    `The affected file could not be attributed. ${getRestoreUploadBatchDiagnostics(channelId, accountId, batch)}`,
                { cause: error },
            );
        }
        throw error;
    }

    if (!message.body.id) {
        await publication.uncertain(nonce);
        throw new AmbiguousAttachmentMappingError(
            "Discord did not return a message identifier.",
            true,
        );
    }

    const attachments = message.body.attachments ?? [];
    try {
        if (attachments.length !== attachmentResults.length)
            throw new AmbiguousAttachmentMappingError(
                "Discord returned an ambiguous or incomplete attachment mapping.",
            );

        const mappedAttachments = mapDiscordAttachmentResponses(attachments, attachmentResults);
        const batchUploaded = mappedAttachments.map(({ attachment, result: attachmentResult }) => {
            const url = httpUrl(attachment.url);
            if (!url || !isDiscordAttachmentId(attachment.id))
                throw new AmbiguousAttachmentMappingError(
                    "Discord returned an attachment without a valid identifier or URL.",
                );
            return {
                name: attachmentResult.name,
                filename: attachmentResult.filename,
                url,
                proxyUrl: httpUrl(attachment.proxy_url) ?? url,
                width: attachment.width,
                height: attachment.height,
                sourceIdentity: attachmentResult.sourceIdentity,
                sha256: attachmentResult.sha256,
                messageId: message.body.id!,
                attachmentId: String(attachment.id),
                publicationNonce: nonce,
            };
        });
        await publication.confirmed(batchUploaded);
        for (const confirmed of batchUploaded) {
            uploaded.push(confirmed);
            onProgress(uploaded.length);
        }
        return batchUploaded;
    } catch (error) {
        await publication.uncertain(nonce, message.body.id);
        if (error instanceof AmbiguousAttachmentMappingError)
            throw new AmbiguousAttachmentMappingError(error.message, true);
        throw error;
    }
}

export async function uploadGifFilesToChannel(
    channelId: string,
    uploads: RestoreUploadDescriptor[],
    signal: AbortSignal,
    onProgress: (completed: number) => void,
    publication: RestorePublicationCallbacks,
    onFileError?: (upload: RestoreUploadDescriptor, error: unknown) => void,
    accountId = getCurrentGifVaultAccountId(),
    onFileStart?: (upload: RestoreUploadDescriptor) => void,
) {
    if (!uploads.length) return [];
    if (!accountId)
        throw new Error("GIF Vault is unavailable until Discord identifies the current account.");
    const activeAccountId = accountId;
    if (!isGifVaultAccountCurrent(activeAccountId))
        throw new DOMException("The Discord account changed.", "AbortError");
    assertGifRestoreDestination(channelId);
    const uploaded: UploadedGifFile[] = [];
    let readErrors = 0;
    const uploadPolicy = resolveGifRestoreUploadLimit(channelId, accountId);
    const { eligible: eligibleUploads, rejected } = partitionGifRestoreUploadsByLimit(
        uploads,
        uploadPolicy,
    );
    for (const { upload, error } of rejected) {
        readErrors++;
        onFileError?.(upload, error);
        onProgress(uploaded.length + readErrors);
    }
    await processRestoreUploadBatches(
        eligibleUploads,
        (upload) => {
            if (!isGifVaultAccountCurrent(activeAccountId))
                throw new DOMException("The Discord account changed.", "AbortError");
            assertRestoreUploadDescriptorWithinLimit(channelId, accountId, upload);
            onFileStart?.(upload);
            return upload.readFile();
        },
        async (preparedFiles) => {
            if (!isGifVaultAccountCurrent(activeAccountId))
                throw new DOMException("The Discord account changed.", "AbortError");
            assertGifRestoreDestination(channelId);
            const prepared = preparedFiles.map(({ upload, file }) => ({
                file,
                name: upload.name,
                sourceIdentity: upload.manifestKey,
                sha256: upload.sha256,
            }));
            const usedSingleAttachmentFallback =
                new Set(prepared.map((upload) => upload.file.name)).size !== prepared.length;
            try {
                if (usedSingleAttachmentFallback)
                    throw new AmbiguousAttachmentMappingError(
                        "Duplicate filenames require individual attachment messages.",
                    );
                await uploadGifBatchToChannel(
                    channelId,
                    prepared,
                    signal,
                    (completed) => onProgress(completed + readErrors),
                    uploaded,
                    accountId,
                    publication,
                );
            } catch (error) {
                if (!(error instanceof AmbiguousAttachmentMappingError) || error.messageCreated) {
                    reportAttributedRestoreUploadFailures(error, uploads, onFileError);
                    throw error;
                }
                for (const upload of prepared) {
                    if (signal.aborted)
                        throw new DOMException("The restore was cancelled.", "AbortError");
                    try {
                        await uploadGifBatchToChannel(
                            channelId,
                            [upload],
                            signal,
                            (completed) => onProgress(completed + readErrors),
                            uploaded,
                            accountId,
                            publication,
                        );
                    } catch (fallbackError) {
                        reportAttributedRestoreUploadFailures(fallbackError, uploads, onFileError);
                        throw fallbackError;
                    }
                }
            }
        },
        (upload, error) => {
            readErrors++;
            onFileError?.(upload, error);
            onProgress(uploaded.length + readErrors);
        },
        signal,
        () => waitForGifOperation(signal, 1500),
    );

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
    confirmUnresolvedUpload?: (filename: string) => Promise<boolean>,
    accountId = getCurrentGifVaultAccountId(),
): Promise<GifFolderRestoreResult> {
    onProgress({ completed: 0, total: 0, phase: "preparing" });
    if (!accountId)
        throw new Error("GIF Vault is unavailable until Discord identifies the current account.");
    if (!isGifVaultAccountCurrent(accountId)) throw new Error("The Discord account changed.");
    const manifestResult = selectedManifest ?? (await readGifFolderManifest(directory));
    const manifestValue = manifestResult?.manifest;
    const manifest = isGifFolderManifest(manifestValue) ? manifestValue : undefined;
    const manifestFavoriteMap = manifest?.favoriteGifs ?? {};
    const manifestLibrary = manifest
        ? (decodeGifFolderManifestLibrary(manifest.library, manifest.version) ??
          readLibraryData(manifest.library))
        : readLibraryData(undefined);
    const entries =
        manifest?.files?.filter(
            (file): file is GifFolderManifestFile =>
                isRecord(file) && typeof file.filename === "string" && typeof file.key === "string",
        ) ?? [];

    const directoryFilenames = manifest
        ? []
        : await listGifFolderFilenames(directory, manifestResult?.filename);
    const entryByKey = new Map(entries.map((entry) => [entry.key, entry]));
    const originalKeys = new Set<string>([
        ...Object.keys(manifestFavoriteMap),
        ...entries.map((entry) => entry.key),
    ]);
    if (!manifest) {
        for (const filename of directoryFilenames) {
            originalKeys.add(filename);
        }
    }
    if (originalKeys.size > MAX_RESTORE_FILE_COUNT)
        throw new Error("The restore contains too many favorite entries to process safely.");
    if (!originalKeys.size) {
        onProgress({ completed: 0, total: 0, phase: "complete" });
        return {
            originalTotal: 0,
            entries: [],
            sourceCounts: { link: 0, checkpoint: 0, upload: 0, unclassified: 0 },
            limitFailureCounts: {
                localResourceLimit: 0,
                verifiedDiscordLimit: 0,
                serverFileSize: 0,
            },
            existing: 0,
            merged: 0,
            uploaded: 0,
            skipped: 0,
            missingMedia: 0,
            errors: 0,
            unknown: 0,
            unprocessed: 0,
            cancelled: false,
            interrupted: false,
            checkpointCleanupFailed: false,
            completedWithErrors: false,
            added: 0,
        };
    }

    const restoredFavorites: Record<string, Record<string, unknown>> = Object.create(null);
    const expiredUploads: RestoreUploadDescriptor[] = [];
    const entryStates = new Map<string, GifFolderRestoreEntry>(
        [...originalKeys].map((sourceKey) => [sourceKey, { sourceKey, outcome: "unprocessed" }]),
    );
    const uploadFailureReasons = new Map<string, GifRestoreUploadFailureReason>();
    const importKeyBySource = new Map<string, string>();
    const uploadDescriptorBySource = new Map<string, string>();
    const sourceMetadataByKey = new Map<
        string,
        { folders: string[]; folderIds: string[]; title: string; order?: number }
    >();
    const library: GifLibraryData = {
        folders: [...new Set(manifestLibrary.folders)],
        assignments: Object.create(null),
        titleOverrides: Object.create(null),
        layoutSize: manifestLibrary.layoutSize,
        folderIds: Object.assign(Object.create(null), manifestLibrary.folderIds),
        folderNamesById: Object.assign(Object.create(null), manifestLibrary.folderNamesById),
        folderAssignmentsById: Object.create(null),
    };
    const countOutcomes = (outcome: GifFolderRestoreDisposition) =>
        [...entryStates.values()].filter((entry) => entry.outcome === outcome).length;
    const buildResult = ({
        cancelled = false,
        interrupted = false,
        uploaded = 0,
    }: {
        cancelled?: boolean;
        interrupted?: boolean;
        uploaded?: number;
    } = {}): GifFolderRestoreResult => {
        const entries = [...entryStates.values()];
        const sourceCounts = {
            link: entries.filter((entry) => entry.source === "link").length,
            checkpoint: entries.filter((entry) => entry.source === "checkpoint").length,
            upload: entries.filter((entry) => entry.source === "upload").length,
            unclassified: entries.filter((entry) => !entry.source).length,
        };
        const skipped = countOutcomes("skipped");
        const missingMedia = countOutcomes("missing");
        const errors = countOutcomes("failed");
        const unknown = countOutcomes("unknown");
        const unprocessed = countOutcomes("unprocessed");
        const existing = countOutcomes("existing");
        const merged = countOutcomes("repaired");
        const added = countOutcomes("added");
        const countFailedForReason = (reason: GifRestoreUploadFailureReason) =>
            entries.filter(
                (entry) =>
                    entry.outcome === "failed" &&
                    uploadFailureReasons.get(entry.sourceKey) === reason,
            ).length;
        const limitFailureCounts = {
            localResourceLimit: countFailedForReason("local-resource-limit"),
            verifiedDiscordLimit: countFailedForReason("discord-upload-limit"),
            serverFileSize: countFailedForReason("server-file-size"),
        };
        if (
            limitFailureCounts.localResourceLimit +
                limitFailureCounts.verifiedDiscordLimit +
                limitFailureCounts.serverFileSize >
            errors
        )
            throw new Error("GIF Vault restore limit-failure counts exceed failed entries.");
        if (
            added + existing + merged + skipped + missingMedia + errors + unknown + unprocessed !==
                originalKeys.size ||
            sourceCounts.link +
                sourceCounts.checkpoint +
                sourceCounts.upload +
                sourceCounts.unclassified !==
                originalKeys.size
        ) {
            throw new Error(
                "GIF Vault restore accounting did not classify every original entry exactly once.",
            );
        }
        return {
            originalTotal: originalKeys.size,
            entries,
            sourceCounts,
            limitFailureCounts,
            existing,
            merged,
            uploaded,
            skipped,
            missingMedia,
            errors,
            unknown,
            unprocessed,
            cancelled,
            interrupted,
            checkpointCleanupFailed: false,
            completedWithErrors:
                skipped > 0 || missingMedia > 0 || errors > 0 || unknown > 0 || unprocessed > 0,
            added,
        };
    };
    const markSource = (sourceKey: string, source: GifFolderRestoreSource) => {
        const entry = entryStates.get(sourceKey);
        if (entry) entry.source = source;
    };
    const setOutcome = (sourceKey: string, outcome: GifFolderRestoreDisposition) => {
        const entry = entryStates.get(sourceKey);
        if (entry) {
            entry.outcome = outcome;
            if (outcome !== "failed") uploadFailureReasons.delete(sourceKey);
        }
    };
    const getSourceMetadata = (
        key: string,
        title: string,
        favorite: unknown,
        entry: GifFolderManifestFile | undefined,
    ) => {
        const favoriteOrder =
            isRecord(favorite) &&
            typeof favorite.order === "number" &&
            Number.isFinite(favorite.order)
                ? favorite.order
                : undefined;
        const folderIds = [
            ...new Set([
                ...(entry?.folderIds ?? []),
                ...(manifestLibrary.folderAssignmentsById?.[key] ?? []),
            ]),
        ];
        return {
            folders: [
                ...new Set([
                    ...(entry?.folders ?? []),
                    ...folderIds.flatMap((id) => manifestLibrary.folderNamesById?.[id] ?? []),
                    ...(manifestLibrary.assignments[key] ?? []),
                ]),
            ],
            folderIds,
            title,
            order: favoriteOrder ?? entry?.index,
        };
    };
    const addRestoredFavorite = (
        sourceKey: string,
        importKey: string,
        favorite: Record<string, unknown>,
        source: GifFolderRestoreSource,
        metadata: { folders: string[]; folderIds: string[]; title: string; order?: number },
    ) => {
        markSource(sourceKey, source);
        importKeyBySource.set(sourceKey, importKey);
        sourceMetadataByKey.set(sourceKey, metadata);
        const existing = restoredFavorites[importKey];
        if (existing) {
            if (
                typeof metadata.order === "number" &&
                (typeof existing.order !== "number" || metadata.order < existing.order)
            )
                existing.order = metadata.order;
        } else {
            restoredFavorites[importKey] = favorite;
        }
        for (const folder of metadata.folders)
            if (!library.folders.includes(folder)) library.folders.push(folder);
        if (metadata.folders.length)
            library.assignments[importKey] = [
                ...new Set([...(library.assignments[importKey] ?? []), ...metadata.folders]),
            ];
        if (metadata.folderIds.length)
            library.folderAssignmentsById![importKey] = [
                ...new Set([
                    ...(library.folderAssignmentsById?.[importKey] ?? []),
                    ...metadata.folderIds,
                ]),
            ];
        if (!Object.hasOwn(library.titleOverrides, importKey))
            library.titleOverrides[importKey] = metadata.title;
    };
    const setUploadOutcomeForDescriptor = (
        descriptorKey: string,
        outcome: GifFolderRestoreDisposition,
        error?: unknown,
    ) => {
        for (const [sourceKey, sourceDescriptorKey] of uploadDescriptorBySource) {
            if (sourceDescriptorKey !== descriptorKey) continue;
            setOutcome(sourceKey, outcome);
            if (outcome === "failed" && error instanceof GifRestoreUploadFailure)
                uploadFailureReasons.set(sourceKey, error.reason);
        }
    };
    const createExpiredUpload = async (
        key: string,
        title: string,
        favorite: unknown,
        entry: GifFolderManifestFile,
    ) => {
        const folderIds = [
            ...new Set([
                ...(entry.folderIds ?? []),
                ...(manifestLibrary.folderAssignmentsById?.[key] ?? []),
            ]),
        ];
        const folders = [
            ...new Set([
                ...(entry.folders ?? []),
                ...folderIds.flatMap((id) => manifestLibrary.folderNamesById?.[id] ?? []),
                ...(manifestLibrary.assignments[key] ?? []),
            ]),
        ];
        return createRestoreUploadDescriptor(
            directory,
            entry.filename,
            {
                name: title,
                manifestKey: key,
                manifestEntry: isRecord(favorite) ? favorite : undefined,
                folders,
                folderIds,
                mediaFormat: entry.mediaFormat,
                width: entry.compressionApplied ? entry.width : undefined,
                height: entry.compressionApplied ? entry.height : undefined,
                order:
                    isRecord(favorite) && typeof favorite.order === "number"
                        ? favorite.order
                        : entry.index,
            },
            entry.size,
            entry.sha256,
        );
    };
    const queueManifestUpload = async (
        key: string,
        title: string,
        favorite: unknown,
        entry: GifFolderManifestFile,
    ) => {
        try {
            const descriptor = await createExpiredUpload(key, title, favorite, entry);
            expiredUploads.push(descriptor);
            uploadDescriptorBySource.set(key, descriptor.manifestKey);
            markSource(key, "upload");
        } catch (error) {
            setOutcome(key, "failed");
            logger.error(`Could not prepare restored GIF file "${entry.filename}"`, error);
        }
    };
    const createLooseUpload = (filename: string) =>
        createRestoreUploadDescriptor(directory, filename, {
            name: filename.replace(/\.[^.]+$/, ""),
            manifestKey: filename,
            folders: [],
            folderIds: [],
        });
    const queueLooseUpload = async (key: string, filename: string) => {
        try {
            const descriptor = await createLooseUpload(filename);
            expiredUploads.push(descriptor);
            sourceDescriptors.set(key, descriptor);
            uploadDescriptorBySource.set(key, descriptor.manifestKey);
            markSource(key, "upload");
        } catch (error) {
            setOutcome(key, "failed");
            logger.error(`Could not prepare restored GIF file "${filename}"`, error);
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
                  .filter(
                      (upload) =>
                          typeof upload.sourceIdentity === "string" &&
                          (upload.status === "pending" ||
                              upload.status === "uncertain" ||
                              upload.status === "confirmed" ||
                              upload.status === undefined),
                  )
                  .map((upload) => [
                      `${upload.channelId ?? checkpoint?.channelId ?? ""}\u0000${upload.sourceIdentity}`,
                      upload,
                  ])
            : [],
    );
    const sourceDescriptors = new Map<string, RestoreUploadDescriptor>();
    const checkpointIdentity = (sourceIdentity: string) =>
        `${channelId ?? ""}\u0000${sourceIdentity}`;

    onProgress({
        completed: 0,
        total: originalKeys.size,
        phase: "checking",
    });

    const restoreFromCheckpoint = async (
        sourceIdentity: string,
        title: string,
        favorite: unknown,
        entry: GifFolderManifestFile | undefined,
        looseFilename: string | undefined,
        fallbackOrder?: number,
    ): Promise<"restored" | "unresolved" | "none"> => {
        const checkpointUpload = checkpointUploads.get(checkpointIdentity(sourceIdentity));
        if (!checkpointUpload) return "none";
        const checkpointChannel = checkpointUpload.channelId ?? checkpoint?.channelId;
        if (!channelId || checkpointChannel !== channelId) return "none";

        let descriptor = sourceDescriptors.get(sourceIdentity);
        if (!descriptor && entry) {
            descriptor = await createExpiredUpload(sourceIdentity, title, favorite, entry);
            sourceDescriptors.set(sourceIdentity, descriptor);
        } else if (!descriptor && looseFilename) {
            descriptor = await createLooseUpload(looseFilename);
            sourceDescriptors.set(sourceIdentity, descriptor);
        }

        let sourceSha256: string | undefined;
        if (descriptor) {
            sourceSha256 = await descriptor.getSha256();
            if (checkpointUpload.sha256 && checkpointUpload.sha256 !== sourceSha256) return "none";
            if (!checkpointUpload.sha256 && !/^https?:\/\//i.test(sourceIdentity)) return "none";
        } else if (!/^https?:\/\//i.test(sourceIdentity)) {
            return "none";
        }

        const isPending =
            checkpointUpload.status === "pending" || checkpointUpload.status === "uncertain";
        let checkpointUrl = httpUrl(checkpointUpload.url);
        let reachable = checkpointUrl
            ? (await checkGifUrlReachability(checkpointUrl, signal)) === "reachable"
            : false;
        let refreshedUrl: string | undefined;

        if (
            !reachable &&
            checkpointUpload.messageId &&
            (checkpointUpload.attachmentId || checkpointUpload.allocatedAttachmentId)
        ) {
            refreshedUrl = await findCheckpointAttachmentUrl(
                channelId,
                checkpointUpload,
                signal,
                accountId,
            );
            if (refreshedUrl) {
                checkpointUrl = refreshedUrl;
                reachable = (await checkGifUrlReachability(refreshedUrl, signal)) === "reachable";
                if (reachable) {
                    await updateAccountScopedData<GifFolderRestoreCheckpoint>(
                        RESTORE_CHECKPOINT_KEY,
                        (old) => ({
                            ...old,
                            channelId,
                            uploads: getScopedCheckpointUploads(old).map((upload) =>
                                upload.sourceIdentity === sourceIdentity &&
                                (upload.channelId ?? old?.channelId) === channelId
                                    ? {
                                          ...upload,
                                          url: refreshedUrl,
                                          proxyUrl: refreshedUrl,
                                          attachmentId:
                                              upload.attachmentId ?? upload.allocatedAttachmentId,
                                          status: "confirmed",
                                      }
                                    : upload,
                            ),
                        }),
                        accountId,
                    );
                }
            }
        }

        if (!reachable || !checkpointUrl)
            return isPending ||
                checkpointUpload.status === "confirmed" ||
                checkpointUpload.status === undefined
                ? "unresolved"
                : "none";

        const mediaFilename = entry?.filename ?? looseFilename;
        const currentFavorite = isRecord(favorite) ? { ...favorite } : {};
        const mediaFormat =
            entry?.mediaFormat ?? mediaFilename?.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
        const video = mediaFormat
            ? mediaFormat === "mp4" || mediaFormat === "webm"
            : /\.(mp4|webm)$/i.test(mediaFilename ?? sourceIdentity);
        const metadata = getSourceMetadata(sourceIdentity, title, favorite, entry);
        const order =
            typeof currentFavorite.order === "number"
                ? currentFavorite.order
                : (fallbackOrder ?? entry?.index);
        const favoriteValue = {
            ...currentFavorite,
            key: checkpointUrl,
            keyIsUrl: true,
            url: checkpointUrl,
            src: refreshedUrl ?? httpUrl(checkpointUpload.proxyUrl) ?? checkpointUrl,
            downloadUrl: refreshedUrl ?? httpUrl(checkpointUpload.proxyUrl) ?? checkpointUrl,
            title,
            format: mediaFormat
                ? video
                    ? 2
                    : 1
                : typeof currentFavorite.format === "number"
                  ? currentFavorite.format
                  : video
                    ? 2
                    : 1,
            width: positiveDimensionOr32(
                checkpointUpload.width ??
                    (entry?.compressionApplied ? entry.width : undefined) ??
                    currentFavorite.width,
            ),
            height: positiveDimensionOr32(
                checkpointUpload.height ??
                    (entry?.compressionApplied ? entry.height : undefined) ??
                    currentFavorite.height,
            ),
            order,
        };
        addRestoredFavorite(sourceIdentity, checkpointUrl, favoriteValue, "checkpoint", metadata);
        if (isPending && sourceSha256) {
            await updateAccountScopedData<GifFolderRestoreCheckpoint>(
                RESTORE_CHECKPOINT_KEY,
                (old) => ({
                    ...old,
                    channelId,
                    uploads: getScopedCheckpointUploads(old).map((upload) =>
                        upload.sourceIdentity === sourceIdentity &&
                        (upload.channelId ?? old?.channelId) === channelId
                            ? {
                                  ...upload,
                                  channelId,
                                  sha256: sourceSha256,
                                  url: checkpointUrl,
                                  status: "confirmed",
                              }
                            : upload,
                    ),
                }),
                accountId,
            );
        }
        return "restored";
    };

    let checked = 0;
    for (const key of originalKeys) {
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
            (entry
                ? entry.filename.replace(/\.[^.]+$/, "")
                : !manifest
                  ? key.replace(/\.[^.]+$/, "")
                  : key);
        const metadata = getSourceMetadata(key, title, favorite, entry);
        sourceMetadataByKey.set(key, metadata);
        if (signal.aborted) {
            onProgress({
                completed: checked,
                total: originalKeys.size,
                phase: "cancelled",
            });
            return buildResult({ cancelled: true, interrupted: true });
        }
        const candidates = [
            httpUrl(key),
            httpUrl(isRecord(favorite) ? favorite.src : undefined),
            httpUrl(isRecord(favorite) ? favorite.url : undefined),
            httpUrl(isRecord(favorite) ? favorite.downloadUrl : undefined),
            httpUrl(entry?.key),
        ].filter((url, index, urls): url is string => !!url && urls.indexOf(url) === index);

        let reachableUrl: string | undefined;
        let indeterminateReachability = false;
        try {
            for (const candidate of candidates) {
                const reachability = await checkGifUrlReachability(candidate, signal);
                if (reachability === "reachable") {
                    reachableUrl = candidate;
                    break;
                }
                if (reachability === "indeterminate") indeterminateReachability = true;
            }
        } catch (error) {
            if (signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
                onProgress({
                    completed: checked,
                    total: originalKeys.size,
                    phase: "cancelled",
                });
                return buildResult({ cancelled: true, interrupted: true });
            }
            setOutcome(key, "failed");
            logger.error(`Could not check restored GIF "${entry?.filename ?? key}"`, error);
            checked++;
            onProgress({ completed: checked, total: originalKeys.size, phase: "checking" });
            continue;
        }

        const looseFilename =
            !entry && !manifest && /\.(gif|avif|webp|jpe?g|png|mp4|webm)$/i.test(key)
                ? key
                : undefined;
        let checkpointResult: "restored" | "unresolved" | "none" = "none";
        let checkpointCheckFailed = false;
        if (!reachableUrl) {
            try {
                checkpointResult = await restoreFromCheckpoint(
                    key,
                    title,
                    favorite,
                    entry,
                    looseFilename,
                    entry?.index,
                );
            } catch (error) {
                if (
                    signal.aborted ||
                    (error instanceof DOMException && error.name === "AbortError")
                ) {
                    onProgress({
                        completed: checked,
                        total: originalKeys.size,
                        phase: "cancelled",
                    });
                    return buildResult({ cancelled: true, interrupted: true });
                }
                checkpointCheckFailed = true;
                setOutcome(key, "unknown");
                logger.error(
                    `Could not verify the saved restore for "${entry?.filename ?? key}"`,
                    error,
                );
            }
        }

        if (reachableUrl) {
            const favoriteCopy = isRecord(favorite)
                ? { ...favorite }
                : {
                      key,
                      keyIsUrl: true,
                      url: reachableUrl,
                      src: reachableUrl,
                      title,
                      order: entry?.index,
                  };
            favoriteCopy.url = getFavoriteIdentityUrl(key, favoriteCopy) ?? reachableUrl;
            favoriteCopy.src = reachableUrl;
            favoriteCopy.title = title;
            addRestoredFavorite(key, key, favoriteCopy, "link", metadata);
        } else if (checkpointResult === "restored") {
            // checkpoint already staged this entry
        } else if (checkpointCheckFailed) {
            // failed checkpoint check unknown
        } else if (checkpointResult === "unresolved") {
            setOutcome(key, "unknown");
            if (uploadExpired && channelId && (entry || looseFilename) && confirmUnresolvedUpload) {
                const filename = entry?.filename ?? looseFilename!;
                const approved = await confirmUnresolvedUpload(filename);
                if (signal.aborted) {
                    onProgress({
                        completed: checked,
                        total: originalKeys.size,
                        phase: "cancelled",
                    });
                    return buildResult({ cancelled: true, interrupted: true });
                }
                if (approved) {
                    if (entry) await queueManifestUpload(key, title, favorite, entry);
                    else await queueLooseUpload(key, looseFilename!);
                    if (entryStates.get(key)?.outcome === "unknown") setOutcome(key, "unprocessed");
                }
            }
        } else if (indeterminateReachability) {
            if (
                uploadExpired &&
                channelId &&
                (entry || looseFilename) &&
                confirmIndeterminateUpload
            ) {
                const filename = entry?.filename ?? looseFilename!;
                const approved = await confirmIndeterminateUpload(filename);
                if (signal.aborted) {
                    onProgress({
                        completed: checked,
                        total: originalKeys.size,
                        phase: "cancelled",
                    });
                    return buildResult({ cancelled: true, interrupted: true });
                }
                if (approved) {
                    if (entry) await queueManifestUpload(key, title, favorite, entry);
                    else await queueLooseUpload(key, looseFilename!);
                } else {
                    setOutcome(key, "skipped");
                }
            } else {
                setOutcome(key, "skipped");
            }
        } else if (entry) {
            if (uploadExpired && channelId) {
                await queueManifestUpload(key, title, favorite, entry);
            } else if (uploadExpired) {
                setOutcome(key, "failed");
            } else {
                setOutcome(key, "skipped");
            }
        } else if (looseFilename) {
            if (uploadExpired && channelId) {
                await queueLooseUpload(key, looseFilename);
            } else if (uploadExpired) {
                setOutcome(key, "failed");
            } else {
                setOutcome(key, "skipped");
            }
        } else {
            setOutcome(key, "missing");
        }

        checked++;
        onProgress({ completed: checked, total: originalKeys.size, phase: "checking" });
    }

    onProgress({
        completed: 0,
        total: expiredUploads.length,
        phase: "uploading",
    });
    const writeCheckpointUploads = (
        update: (
            uploads: GifFolderRestoreUploadCheckpoint[],
            old: GifFolderRestoreCheckpoint | undefined,
        ) => GifFolderRestoreUploadCheckpoint[],
    ) =>
        updateAccountScopedData<GifFolderRestoreCheckpoint>(
            RESTORE_CHECKPOINT_KEY,
            (old) => ({
                ...old,
                channelId: channelId ?? old?.channelId,
                completedAt: Date.now(),
                completed: false,
                total: originalKeys.size,
                uploads: update(getScopedCheckpointUploads(old), old),
            }),
            accountId,
        );
    const startedUploads = new Set<string>();
    const pendingUploads = new Set<string>();
    const uncertainUploads = new Set<string>();
    const rejectedUploads = new Set<string>();
    const confirmedUploads = new Map<string, UploadedGifFile>();
    const publication: RestorePublicationCallbacks = {
        beforePublish: async (nonce, batch) => {
            if (!channelId || batch.some((item) => !item.sourceIdentity || !item.sha256))
                throw new Error(
                    "GIF Vault could not persist a complete pending restore checkpoint.",
                );
            await writeCheckpointUploads((oldUploads, old) => {
                const records = new Map(
                    oldUploads.map((upload) => [
                        `${upload.channelId ?? old?.channelId ?? ""}\u0000${upload.sourceIdentity ?? ""}`,
                        upload,
                    ]),
                );
                for (const item of batch) {
                    const source = expiredUploads.find(
                        (upload) => upload.manifestKey === item.sourceIdentity,
                    );
                    const recordKey = `${channelId}\u0000${item.sourceIdentity}`;
                    const existing = records.get(recordKey);
                    records.set(
                        recordKey,
                        preserveUnresolvedRestoreCheckpoint(existing, {
                            sourceIdentity: item.sourceIdentity,
                            channelId,
                            allocatedAttachmentId: item.allocatedAttachmentId,
                            publicationNonce: nonce,
                            sha256: item.sha256,
                            name: source?.name,
                            status: "pending",
                        }),
                    );
                }
                return [...records.values()];
            });
            for (const item of batch)
                if (item.sourceIdentity) pendingUploads.add(item.sourceIdentity);
        },
        uncertain: async (nonce, messageId) => {
            const identities = new Set(pendingUploads);
            await writeCheckpointUploads((uploads, old) =>
                markUncertainRestoreCheckpoints(uploads, nonce, messageId, channelId, identities),
            );
            for (const identity of pendingUploads) uncertainUploads.add(identity);
            pendingUploads.clear();
        },
        rejected: async (nonce) => {
            await writeCheckpointUploads((uploads, old) =>
                rejectRestoreCheckpoints(uploads, nonce, channelId),
            );
            for (const identity of pendingUploads) rejectedUploads.add(identity);
            pendingUploads.clear();
        },
        confirmed: async (batch) => {
            await writeCheckpointUploads((oldUploads, old) => {
                return confirmRestoreCheckpoints(oldUploads, old?.channelId, channelId!, batch);
            });
            for (const upload of batch) {
                if (!upload.sourceIdentity) continue;
                confirmedUploads.set(upload.sourceIdentity, upload);
                pendingUploads.delete(upload.sourceIdentity);
            }
        },
    };
    let uploaded: UploadedGifFile[] = [];
    if (uploadExpired && channelId) {
        try {
            uploaded = await uploadGifFilesToChannel(
                channelId,
                expiredUploads,
                signal,
                (completed) =>
                    onProgress({
                        completed,
                        total: expiredUploads.length,
                        phase: "uploading",
                    }),
                publication,
                (upload, error) => {
                    setUploadOutcomeForDescriptor(upload.manifestKey, "failed", error);
                    const policy = resolveGifRestoreUploadLimit(channelId, accountId);
                    const discordLimit =
                        policy.discord.status === "verified"
                            ? `${policy.discord.bytes} bytes`
                            : "unavailable (not verified)";
                    const applicableLimit =
                        error instanceof GifRestoreUploadFailure && error.limitBytes !== undefined
                            ? `; rejection limit ${error.limitBytes} bytes`
                            : "";
                    logger.error(
                        `GIF Vault could not complete upload for "${upload.filename}" ` +
                            `(size ${upload.size} bytes; local ceiling ${policy.localSafetyBytes} bytes; ` +
                            `Discord-reported allowance ${discordLimit}${applicableLimit})`,
                        error,
                    );
                },
                accountId,
                (upload) => startedUploads.add(upload.manifestKey),
            );
        } catch (error) {
            logger.error("GIF Vault restore stopped before favorite import completed", error);
            for (const [sourceKey, descriptorKey] of uploadDescriptorBySource) {
                if (confirmedUploads.has(descriptorKey)) {
                    setOutcome(sourceKey, "unprocessed");
                } else if (
                    uncertainUploads.has(descriptorKey) ||
                    pendingUploads.has(descriptorKey)
                ) {
                    setOutcome(sourceKey, "unknown");
                } else if (rejectedUploads.has(descriptorKey)) {
                    setOutcome(sourceKey, "failed");
                } else if (
                    startedUploads.has(descriptorKey) &&
                    entryStates.get(sourceKey)?.outcome === "unprocessed"
                ) {
                    setOutcome(sourceKey, "failed");
                }
            }
            const cancelled =
                signal.aborted || (error instanceof DOMException && error.name === "AbortError");
            onProgress({
                completed: originalKeys.size - countOutcomes("unprocessed"),
                total: originalKeys.size,
                phase: cancelled ? "cancelled" : "error",
            });
            return buildResult({
                cancelled,
                interrupted: true,
                uploaded: confirmedUploads.size,
            });
        }
    }

    for (const upload of uploaded) {
        const source = expiredUploads.find(
            (uploadSource) => uploadSource.manifestKey === upload.sourceIdentity,
        );
        if (!source) {
            logger.error("Confirmed GIF Vault upload did not match a restore source.");
            continue;
        }
        const key = upload.url;
        const sourceKeys = [...uploadDescriptorBySource]
            .filter(([, descriptorKey]) => descriptorKey === upload.sourceIdentity)
            .map(([sourceKey]) => sourceKey);
        for (const sourceKey of sourceKeys) {
            const metadata = sourceMetadataByKey.get(sourceKey);
            if (!metadata) continue;
            const originalFavorite = manifestFavoriteMap[sourceKey];
            const favorite = isRecord(originalFavorite) ? { ...originalFavorite } : {};
            const mediaFormat =
                source.mediaFormat ?? upload.filename.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
            const video = mediaFormat
                ? mediaFormat === "mp4" || mediaFormat === "webm"
                : /\.(mp4|webm)$/i.test(upload.filename);
            favorite.key = key;
            favorite.keyIsUrl = true;
            favorite.url = key;
            favorite.src = upload.proxyUrl;
            favorite.title = metadata.title;
            favorite.format = mediaFormat
                ? video
                    ? 2
                    : 1
                : typeof favorite.format === "number"
                  ? favorite.format
                  : video
                    ? 2
                    : 1;
            favorite.width = positiveDimensionOr32(upload.width ?? source.width ?? favorite.width);
            favorite.height = positiveDimensionOr32(
                upload.height ?? source.height ?? favorite.height,
            );
            favorite.order = metadata.order;
            addRestoredFavorite(sourceKey, key, favorite, "upload", metadata);
        }
    }

    if (!Object.keys(restoredFavorites).length) {
        const result = buildResult({ uploaded: uploaded.length });
        onProgress({
            completed: originalKeys.size - result.unprocessed,
            total: originalKeys.size,
            phase: "complete",
        });
        return result;
    }

    onProgress({
        completed: Object.keys(restoredFavorites).length,
        total: originalKeys.size,
        phase: "finalizing",
    });
    const verifiedReplacementMap = new Map<string, VerifiedGifFavoriteReplacement>();
    const ambiguousReplacementUrls = new Set<string>();
    const nativeFavoriteMap = getNativeFavoriteMap();
    for (const [sourceIdentity, replacementUrl] of importKeyBySource) {
        const source = entryStates.get(sourceIdentity)?.source;
        if (source === "link") continue;
        const sourceIdentityNormalized = normalizeGifFavoriteKey(sourceIdentity) ?? sourceIdentity;
        const replacementIdentity = normalizeGifFavoriteKey(replacementUrl);
        const nativeEntries = Object.entries(nativeFavoriteMap).flatMap(
            ([nativeKey, nativeFavorite]) => {
                if (!isRecord(nativeFavorite)) return [];
                const nativeIdentity =
                    getFavoriteIdentityUrl(nativeKey, nativeFavorite) ??
                    normalizeGifFavoriteKey(nativeKey);
                return nativeIdentity ? [{ nativeKey, nativeIdentity }] : [];
            },
        );
        const replacementMatches = replacementIdentity
            ? nativeEntries.filter((entry) => entry.nativeIdentity === replacementIdentity)
            : [];
        const sourceMatches = nativeEntries.filter(
            (entry) => entry.nativeIdentity === sourceIdentityNormalized,
        );
        if (replacementMatches.length > 1 || sourceMatches.length > 1) continue;
        if (ambiguousReplacementUrls.has(replacementUrl)) continue;
        const matchingNativeFavorite =
            replacementMatches.length === 1
                ? replacementMatches[0]
                : sourceMatches.length === 1
                  ? sourceMatches[0]
                  : undefined;
        if (!matchingNativeFavorite) continue;
        const prior = verifiedReplacementMap.get(replacementUrl);
        if (
            prior &&
            (prior.nativeKey !== matchingNativeFavorite.nativeKey ||
                prior.sourceIdentity !== sourceIdentityNormalized)
        ) {
            verifiedReplacementMap.delete(replacementUrl);
            ambiguousReplacementUrls.add(replacementUrl);
            continue;
        }
        verifiedReplacementMap.set(replacementUrl, {
            nativeKey: matchingNativeFavorite.nativeKey,
            sourceIdentity: sourceIdentityNormalized,
        });
    }
    if (signal.aborted || !isGifVaultAccountCurrent(accountId)) {
        const cancelled = signal.aborted;
        onProgress({
            completed: originalKeys.size - countOutcomes("unprocessed"),
            total: originalKeys.size,
            phase: cancelled ? "cancelled" : "error",
        });
        return buildResult({
            cancelled,
            interrupted: true,
            uploaded: uploaded.length,
        });
    }
    let importResult: Awaited<ReturnType<typeof importGifVaultBackupData>>;
    try {
        importResult = await importGifVaultBackupData(
            {
                version: BACKUP_VERSION,
                favoriteGifs: restoredFavorites,
                library: encodeGifV2Library(library),
            },
            accountId,
            signal,
            verifiedReplacementMap,
        );
    } catch (error) {
        logger.error("GIF Vault local favorite import did not complete", error);
        for (const sourceKey of importKeyBySource.keys())
            if (entryStates.get(sourceKey)?.outcome === "unprocessed")
                setOutcome(sourceKey, "unknown");
        onProgress({
            completed: originalKeys.size - countOutcomes("unprocessed"),
            total: originalKeys.size,
            phase: "error",
        });
        return buildResult({
            interrupted: true,
            uploaded: uploaded.length,
        });
    }

    const correlatedResults = correlateRestoreImportResults(importKeyBySource, importResult);
    for (const [sourceKey, correlation] of correlatedResults) {
        if (correlation.outcome === "failed") {
            setOutcome(sourceKey, "failed");
            continue;
        }
        entryStates.get(sourceKey)!.nativeKey = correlation.nativeKey;
        setOutcome(sourceKey, correlation.outcome);
    }

    const result = buildResult({ uploaded: uploaded.length });
    onProgress({
        completed: originalKeys.size - result.unprocessed,
        total: originalKeys.size,
        phase: "complete",
    });
    try {
        await updateAccountScopedData<GifFolderRestoreCheckpoint>(
            RESTORE_CHECKPOINT_KEY,
            (old) => ({
                channelId: channelId ?? old?.channelId,
                completedAt: Date.now(),
                completed: true,
                total: originalKeys.size,
                uploads: getScopedCheckpointUploads(old).filter(
                    (upload) =>
                        typeof upload.sourceIdentity === "string" &&
                        (upload.status === "pending" ||
                            upload.status === "uncertain" ||
                            ((upload.status === "confirmed" || upload.status === undefined) &&
                                !!httpUrl(upload.url))),
                ),
            }),
            accountId,
        );
    } catch (error) {
        logger.error(
            "GIF Vault restore completed but its checkpoint could not be finalized",
            error,
        );
        result.checkpointCleanupFailed = true;
        result.completedWithErrors = true;
    }

    return result;
}

export interface GifFavoriteCompressionCandidate {
    favorite: FavoriteGif;
    sourceIdentity: string;
    urls: string[];
    estimatedOriginalSize?: number;
}

export interface GifFavoriteCompressionPreflight {
    candidates: GifFavoriteCompressionCandidate[];
    estimatedOriginalBytes: number;
    unknownOriginalSizes: number;
    unsupportedCount: number;
}

function isDiscordHostedGifPreview(value: string) {
    try {
        const hostname = new URL(value).hostname.toLowerCase();
        return (
            hostname === "discordapp.com" ||
            hostname.endsWith(".discordapp.com") ||
            hostname === "discordapp.net" ||
            hostname.endsWith(".discordapp.net") ||
            hostname === "discord.com" ||
            hostname.endsWith(".discord.com")
        );
    } catch {
        return false;
    }
}

export function getGifFavoritesWithoutDiscordPreview() {
    return getFavorites().filter(favorite => !isDiscordHostedGifPreview(favorite.previewUrl));
}

const GIF_COMPRESSION_SIZE_ESTIMATE_CACHE_LIMIT = 2048;
const gifCompressionSizeEstimateCache = new Map<string, number | null>();

function getCachedGifCompressionSizeEstimate(accountId: string, url: string) {
    return gifCompressionSizeEstimateCache.get(`${accountId}\n${url}`);
}

function cacheGifCompressionSizeEstimate(
    accountId: string,
    url: string,
    bytes: number | null,
) {
    const key = `${accountId}\n${url}`;
    if (gifCompressionSizeEstimateCache.has(key)) {
        gifCompressionSizeEstimateCache.set(key, bytes);
        return;
    }
    if (gifCompressionSizeEstimateCache.size >= GIF_COMPRESSION_SIZE_ESTIMATE_CACHE_LIMIT) {
        const oldestKey = gifCompressionSizeEstimateCache.keys().next().value;
        if (oldestKey) gifCompressionSizeEstimateCache.delete(oldestKey);
    }
    gifCompressionSizeEstimateCache.set(key, bytes);
}

export function getGifFavoriteCompressionCandidates(
    preflight: GifFavoriteCompressionPreflight,
    targetBytes: number,
) {
    return preflight.candidates.filter(
        (candidate) =>
            candidate.estimatedOriginalSize !== undefined &&
            candidate.estimatedOriginalSize > targetBytes,
    );
}

export interface GifFavoriteCompressionResult {
    compressed: number;
    unchanged: number;
    skipped: number;
    failed: number;
    bytesSaved: number;
    cancelled: boolean;
}

function getCompressionSourceIdentity(nativeKey: string, favorite: Record<string, unknown>) {
    return (
        getFavoriteIdentityUrl(nativeKey, favorite) ??
        normalizeGifFavoriteKey(nativeKey) ??
        httpUrl(favorite.url) ??
        httpUrl(favorite.src)
    );
}

function getUniqueNativeFavorite(sourceIdentity: string, nativeMap: Record<string, unknown>) {
    const matches = Object.entries(nativeMap).filter(
        ([nativeKey, favorite]) =>
            isRecord(favorite) &&
            getCompressionSourceIdentity(nativeKey, favorite) === sourceIdentity,
    );
    if (matches.length !== 1) return;
    const [nativeKey, favorite] = matches[0];
    if (!isRecord(favorite)) return;
    return { nativeKey, favorite };
}

export async function preflightGifFavoriteCompression(
    signal: AbortSignal,
    onProgress: (progress: GifFavoriteCompressionProgress) => void,
    accountId = getCurrentGifVaultAccountId(),
): Promise<GifFavoriteCompressionPreflight> {
    if (!accountId)
        throw new Error("GIF Vault is unavailable until Discord identifies the current account.");
    const activeAccountId = accountId;
    if (!isGifVaultAccountCurrent(activeAccountId)) throw new Error("The Discord account changed.");

    const nativeMap = getNativeFavoriteMap();
    const favorites = getFavorites(nativeMap);
    const initial: GifFavoriteCompressionProgress = {
        completed: 0,
        total: favorites.length,
        phase: "preflight",
        preflightStage: "resolving",
        candidateCount: 0,
        estimatedOriginalBytes: 0,
        unknownOriginalSizes: 0,
    };
    onProgress(initial);

    let resolvedFavorites = 0;
    let sourceCandidateCount = 0;
    const sourceCandidates = await Promise.all(
        favorites.map(async (favorite) => {
            try {
                const nativeFavorite = nativeMap[favorite.key];
                if (!isRecord(nativeFavorite)) return;
                const sourceIdentity = getCompressionSourceIdentity(favorite.key, nativeFavorite);
                if (!sourceIdentity) return;
                const urls = await getGifUrlCandidates(favorite);
                if (!urls.length) return;
                sourceCandidateCount++;
                return { favorite, sourceIdentity, urls };
            } finally {
                resolvedFavorites++;
                onProgress({
                    ...initial,
                    completed: resolvedFavorites,
                    candidateCount: sourceCandidateCount,
                });
            }
        }),
    );

    const identities = new Map<string, number>();
    for (const candidate of sourceCandidates) {
        if (!candidate) continue;
        identities.set(
            candidate.sourceIdentity,
            (identities.get(candidate.sourceIdentity) ?? 0) + 1,
        );
    }
    const uniqueCandidates = sourceCandidates.filter(
        (candidate): candidate is NonNullable<typeof candidate> =>
            !!candidate && identities.get(candidate.sourceIdentity) === 1,
    );
    const checkingProgress: GifFavoriteCompressionProgress = {
        ...initial,
        completed: 0,
        total: uniqueCandidates.length,
        preflightStage: "checking",
        candidateCount: uniqueCandidates.length,
        estimatedOriginalBytes: 0,
        unknownOriginalSizes: uniqueCandidates.length,
    };
    onProgress(checkingProgress);
    const results: Array<GifFavoriteCompressionCandidate | undefined> = new Array(
        uniqueCandidates.length,
    );
    let cursor = 0;
    let completed = 0;
    let checkedCandidateCount = 0;
    let checkedEstimatedOriginalBytes = 0;
    let checkedUnknownOriginalSizes = 0;

    async function checkNext() {
        while (cursor < uniqueCandidates.length) {
            const index = cursor++;
            const candidate = uniqueCandidates[index];
            const url = candidate.urls[0];
            if (!url) {
                completed++;
                onProgress({
                    ...checkingProgress,
                    completed,
                    candidateCount: results.filter(Boolean).length,
                });
                continue;
            }
            const cachedEstimate = getCachedGifCompressionSizeEstimate(activeAccountId, url);
            let estimatedOriginalSize = cachedEstimate ?? undefined;
            if (cachedEstimate === undefined) {
                try {
                    throwIfGifOperationAborted(signal);
                    if (!isGifVaultAccountCurrent(activeAccountId))
                        throw new DOMException("The Discord account changed.", "AbortError");
                    const response = await fetchWithGifTimeout(url, signal, 8_000, {
                        method: "HEAD",
                    });
                    const contentLength = response.headers.get("content-length");
                    const parsedSize = contentLength ? Number(contentLength) : Number.NaN;
                    if (response.ok && Number.isSafeInteger(parsedSize) && parsedSize > 0) {
                        estimatedOriginalSize = parsedSize;
                        cacheGifCompressionSizeEstimate(activeAccountId, url, parsedSize);
                    } else if (response.ok) {
                        cacheGifCompressionSizeEstimate(activeAccountId, url, null);
                    }
                    await cancelGifResponseBody(response);
                } catch (error) {
                    if (
                        signal.aborted ||
                        (error instanceof DOMException && error.name === "AbortError")
                    )
                        throw error;
                }
            }
            results[index] = { ...candidate, estimatedOriginalSize };
            completed++;
            checkedCandidateCount++;
            if (estimatedOriginalSize === undefined) checkedUnknownOriginalSizes++;
            else checkedEstimatedOriginalBytes += estimatedOriginalSize;
            onProgress({
                ...checkingProgress,
                completed,
                candidateCount: checkedCandidateCount,
                estimatedOriginalBytes: checkedEstimatedOriginalBytes,
                unknownOriginalSizes: checkedUnknownOriginalSizes,
            });
        }
    }

    await Promise.all(
        Array.from({ length: Math.min(4, uniqueCandidates.length) }, () => checkNext()),
    );
    if (!isGifVaultAccountCurrent(activeAccountId))
        throw new DOMException("The Discord account changed.", "AbortError");
    const candidates = results.filter(
        (result): result is GifFavoriteCompressionCandidate => !!result,
    );
    const estimatedOriginalBytes = candidates.reduce(
        (total, candidate) => total + (candidate.estimatedOriginalSize ?? 0),
        0,
    );
    const unknownOriginalSizes = candidates.filter(
        (candidate) => candidate.estimatedOriginalSize === undefined,
    ).length;
    onProgress({
        ...checkingProgress,
        completed: uniqueCandidates.length,
        candidateCount: candidates.length,
        estimatedOriginalBytes,
        unknownOriginalSizes,
    });
    return {
        candidates,
        estimatedOriginalBytes,
        unknownOriginalSizes,
        unsupportedCount: favorites.length - candidates.length,
    };
}

export async function compressGifFavorites(
    candidates: GifFavoriteCompressionCandidate[],
    targetBytes: number,
    channelId: string,
    signal: AbortSignal,
    onProgress: (progress: GifFavoriteCompressionProgress) => void,
    accountId = getCurrentGifVaultAccountId(),
    allowFpsReduction = false,
): Promise<GifFavoriteCompressionResult> {
    if (!accountId)
        throw new Error("GIF Vault is unavailable until Discord identifies the current account.");
    const activeAccountId = accountId;
    if (
        !Number.isSafeInteger(targetBytes) ||
        targetBytes < 1024 * 1024 ||
        targetBytes > 80 * 1024 * 1024
    )
        throw new Error("The compression target must be between 1 and 80 MiB.");
    const eligible = candidates;
    const result: GifFavoriteCompressionResult = {
        compressed: 0,
        unchanged: 0,
        skipped: 0,
        failed: 0,
        bytesSaved: 0,
        cancelled: false,
    };
    const progress: GifFavoriteCompressionProgress = {
        completed: 0,
        total: eligible.length,
        phase: "preparing",
        candidateCount: eligible.length,
        estimatedOriginalBytes: eligible.reduce(
            (total, candidate) => total + (candidate.estimatedOriginalSize ?? 0),
            0,
        ),
        unknownOriginalSizes: eligible.filter(
            (candidate) => candidate.estimatedOriginalSize === undefined,
        ).length,
        compressed: 0,
        unchanged: 0,
        skipped: result.skipped,
        failed: 0,
        bytesSaved: 0,
    };
    onProgress({ ...progress });

    if (!isGifVaultAccountCurrent(activeAccountId))
        throw new DOMException("The Discord account changed.", "AbortError");
    assertGifRestoreDestination(channelId);
    const compressor = createMediaCompressor(signal);
    let activeSourceIdentity: string | undefined;

    const writeCheckpoint = (
        update: (
            uploads: GifFolderRestoreUploadCheckpoint[],
            old: GifFolderRestoreCheckpoint | undefined,
        ) => GifFolderRestoreUploadCheckpoint[],
    ) =>
        updateAccountScopedData<GifFolderRestoreCheckpoint>(
            RESTORE_CHECKPOINT_KEY,
            (old) => ({
                ...old,
                channelId,
                completedAt: Date.now(),
                completed: false,
                total: eligible.length,
                uploads: update(getScopedCheckpointUploads(old), old),
            }),
            activeAccountId,
        );

    const publication: RestorePublicationCallbacks = {
        beforePublish: async (nonce, batch) => {
            if (batch.length !== 1 || !batch[0].sourceIdentity || !batch[0].sha256 || !channelId)
                throw new Error(
                    "GIF Vault could not persist a complete pending compression checkpoint.",
                );
            const [upload] = batch;
            const sourceIdentity = upload.sourceIdentity!;
            if (!isGifVaultAccountCurrent(activeAccountId))
                throw new DOMException("The Discord account changed.", "AbortError");
            await writeCheckpoint((uploads, old) => {
                if (hasRestoreCheckpointForSource(uploads, sourceIdentity))
                    throw new Error(
                        "A previous publication checkpoint for this favorite must be resolved first.",
                    );
                const records = new Map(
                    uploads.map((existing) => [
                        `${existing.channelId ?? old?.channelId ?? ""}\u0000${existing.sourceIdentity ?? ""}`,
                        existing,
                    ]),
                );
                records.set(`${channelId}\u0000${sourceIdentity}`, {
                    sourceIdentity,
                    channelId,
                    allocatedAttachmentId: upload.allocatedAttachmentId,
                    publicationNonce: nonce,
                    sha256: upload.sha256,
                    status: "pending",
                });
                return [...records.values()];
            });
            activeSourceIdentity = sourceIdentity;
        },
        uncertain: async (nonce, messageId) => {
            const identities = new Set(activeSourceIdentity ? [activeSourceIdentity] : []);
            await writeCheckpoint((uploads) =>
                markUncertainRestoreCheckpoints(uploads, nonce, messageId, channelId, identities),
            );
        },
        rejected: async (nonce) => {
            await writeCheckpoint((uploads) => rejectRestoreCheckpoints(uploads, nonce, channelId));
        },
        confirmed: async (uploaded) => {
            await writeCheckpoint((uploads, old) =>
                confirmRestoreCheckpoints(uploads, old?.channelId, channelId, uploaded),
            );
        },
    };

    try {
        for (const [index, candidate] of eligible.entries()) {
            if (signal.aborted) {
                result.cancelled = true;
                break;
            }
            if (!isGifVaultAccountCurrent(activeAccountId))
                throw new DOMException("The Discord account changed.", "AbortError");
            activeSourceIdentity = candidate.sourceIdentity;
            progress.currentTitle = candidate.favorite.title;
            progress.completed = index;
            progress.phase = "preparing";
            onProgress({ ...progress });
            if (signal.aborted) {
                result.cancelled = true;
                break;
            }

            try {
                const checkpoint = (
                    await getAccountScopedData<GifFolderRestoreCheckpoint>(
                        RESTORE_CHECKPOINT_KEY,
                        RESTORE_CHECKPOINT_KEY,
                        activeAccountId,
                    )
                ).value;
                if (
                    hasRestoreCheckpointForSource(
                        getScopedCheckpointUploads(checkpoint),
                        candidate.sourceIdentity,
                    )
                ) {
                    result.skipped++;
                    continue;
                }
                const nativeMap = getNativeFavoriteMap();
                const source = getUniqueNativeFavorite(candidate.sourceIdentity, nativeMap);
                if (!source || source.nativeKey !== candidate.favorite.key) {
                    result.skipped++;
                    continue;
                }
                const currentFavorite = getFavorites(nativeMap).find(
                    (gif) => gif.key === source.nativeKey,
                );
                if (!currentFavorite) {
                    result.skipped++;
                    continue;
                }
                const urls = await getGifUrlCandidates(currentFavorite);
                if (!urls.length) {
                    result.skipped++;
                    continue;
                }
                progress.phase = "downloading";
                onProgress({ ...progress });
                const media = await resolveValidatedGifMedia(currentFavorite, signal, false, urls);
                if (media.extension === "mp4" || media.extension === "webm") {
                    result.skipped++;
                    continue;
                }
                if (media.blob.size <= targetBytes) {
                    result.unchanged++;
                    continue;
                }
                progress.phase = "compressing";
                onProgress({ ...progress });
                const compressed = await compressor.compress(
                    media.blob,
                    media.extension,
                    targetBytes,
                    { allowFpsReduction },
                );
                throwIfGifOperationAborted(signal);
                if (compressed.status !== "compressed") {
                    result.unchanged++;
                    continue;
                }
                if (
                    !compressed.bytes ||
                    !compressed.extension ||
                    !compressed.width ||
                    !compressed.height ||
                    compressed.bytes.byteLength >= media.blob.size ||
                    compressed.bytes.byteLength > targetBytes ||
                    validateGifBytes(compressed.bytes) !== compressed.extension
                ) {
                    result.unchanged++;
                    continue;
                }

                const mimeType = compressed.extension === "gif" ? "image/gif" : "image/webp";
                const filename = `gif-vault-compressed-${index + 1}.${compressed.extension}`;
                const file = new File([Uint8Array.from(compressed.bytes).buffer], filename, {
                    type: mimeType,
                });
                const files = Object.create(null) as Record<string, File>;
                files[filename] = file;
                const directory: GifFolderFileDirectory = { kind: "files", files };
                const descriptor = await createRestoreUploadDescriptor(
                    directory,
                    filename,
                    {
                        name: currentFavorite.title,
                        manifestKey: candidate.sourceIdentity,
                        manifestEntry: source.favorite,
                        folders: [],
                        folderIds: [],
                        mediaFormat: compressed.extension,
                        width: compressed.width,
                        height: compressed.height,
                    },
                    file.size,
                );
                descriptor.sha256 = await descriptor.getSha256();
                throwIfGifOperationAborted(signal);

                progress.phase = "uploading";
                onProgress({ ...progress });
                let uploadFailure: unknown;
                const uploaded = await uploadGifFilesToChannel(
                    channelId,
                    [descriptor],
                    signal,
                    () => undefined,
                    publication,
                    (_upload, error) => {
                        uploadFailure = error;
                    },
                    activeAccountId,
                );
                if (uploaded.length !== 1) {
                    if (uploadFailure instanceof Error) throw uploadFailure;
                    throw new Error("Discord did not confirm the compressed favorite upload.");
                }
                throwIfGifOperationAborted(signal);
                progress.phase = "replacing";
                onProgress({ ...progress });

                const [confirmed] = uploaded;
                const replacement = {
                    url: confirmed.url,
                    src: confirmed.proxyUrl,
                    downloadUrl: confirmed.url,
                    format: 1,
                    width: confirmed.width ?? compressed.width,
                    height: confirmed.height ?? compressed.height,
                };
                const emptyLibrary = encodeGifV2Library(readLibraryData(undefined));
                const imported = await importGifVaultBackupData(
                    {
                        version: BACKUP_VERSION,
                        favoriteGifs: { [confirmed.url]: replacement },
                        library: emptyLibrary,
                    },
                    activeAccountId,
                    signal,
                    new Map<string, VerifiedGifFavoriteReplacement>([
                        [
                            confirmed.url,
                            {
                                nativeKey: source.nativeKey,
                                sourceIdentity: candidate.sourceIdentity,
                                requireSourceKeyMatch: true,
                            },
                        ],
                    ]),
                );
                if (imported.merged !== 1 || imported.added !== 0)
                    throw new Error(
                        "The compressed favorite was uploaded but its source identity could not be safely replaced.",
                    );

                result.compressed++;
                result.bytesSaved += media.blob.size - compressed.bytes.byteLength;
            } catch (error) {
                if (
                    signal.aborted ||
                    (error instanceof DOMException && error.name === "AbortError")
                ) {
                    result.cancelled = true;
                    break;
                }
                result.failed++;
                logger.error(`Failed to compress favorite "${candidate.favorite.title}"`, error);
            } finally {
                progress.completed = index + 1;
                progress.compressed = result.compressed;
                progress.unchanged = result.unchanged;
                progress.skipped = result.skipped;
                progress.failed = result.failed;
                progress.bytesSaved = result.bytesSaved;
                if (result.cancelled) progress.phase = "cancelled";
                else if (index + 1 < eligible.length) {
                    progress.phase = "preparing";
                    progress.currentTitle = eligible[index + 1].favorite.title;
                } else progress.phase = "complete";
                onProgress({ ...progress });
            }
            if (!result.cancelled && signal.aborted) {
                result.cancelled = true;
                break;
            }
        }
    } finally {
        compressor.dispose();
    }

    progress.phase = result.cancelled ? "cancelled" : "complete";
    progress.compressed = result.compressed;
    progress.unchanged = result.unchanged;
    progress.skipped = result.skipped;
    progress.failed = result.failed;
    progress.bytesSaved = result.bytesSaved;
    onProgress({ ...progress });
    return result;
}

export interface GifFavoritePreviewMigrationResult {
    migrated: number;
    failed: number;
    skipped: number;
    cancelled: boolean;
    complete: boolean;
}

export async function migrateGifFavoritePreviews(
    channelId: string,
    signal: AbortSignal,
    onProgress: (progress: GifFavoritePreviewMigrationProgress) => void,
    confirmUnresolvedUpload: (filename: string) => Promise<boolean>,
    accountId = getCurrentGifVaultAccountId(),
): Promise<GifFavoritePreviewMigrationResult> {
    if (!accountId)
        throw new Error("GIF Vault is unavailable until Discord identifies the current account.");
    if (!isGifVaultAccountCurrent(accountId))
        throw new DOMException("The Discord account changed.", "AbortError");
    assertGifRestoreDestination(channelId);

    const nativeMap = getNativeFavoriteMap();
    const candidates = getFavorites(nativeMap).filter(
        favorite => !isDiscordHostedGifPreview(favorite.previewUrl),
    );
    const result: GifFavoritePreviewMigrationResult = {
        migrated: 0,
        failed: 0,
        skipped: 0,
        cancelled: false,
        complete: false,
    };
    const progress: GifFavoritePreviewMigrationProgress = {
        completed: 0,
        total: candidates.length,
        phase: "preparing",
        migrated: 0,
        failed: 0,
        skipped: 0,
    };
    onProgress({ ...progress });

    const writeCheckpoint = (
        update: (
            uploads: GifFolderRestoreUploadCheckpoint[],
            old: GifFolderRestoreCheckpoint | undefined,
        ) => GifFolderRestoreUploadCheckpoint[],
    ) =>
        updateAccountScopedData<GifFolderRestoreCheckpoint>(
            RESTORE_CHECKPOINT_KEY,
            old => ({
                ...old,
                channelId,
                completedAt: Date.now(),
                completed: false,
                total: candidates.length,
                uploads: update(getScopedCheckpointUploads(old), old),
            }),
            accountId,
        );

    const replaceFavorite = async (
        nativeKey: string,
        sourceIdentity: string,
        mediaExtension: string,
        confirmed: UploadedGifFile,
    ) => {
        if (!isGifVaultAccountCurrent(accountId))
            throw new DOMException("The Discord account changed.", "AbortError");
        const replacement = {
            url: confirmed.url,
            src: confirmed.proxyUrl,
            downloadUrl: confirmed.url,
            format:
                mediaExtension === "mp4" || mediaExtension === "webm"
                    ? 2
                    : 1,
            width: confirmed.width,
            height: confirmed.height,
        };
        const imported = await importGifVaultBackupData(
            {
                version: BACKUP_VERSION,
                favoriteGifs: { [confirmed.url]: replacement },
                library: encodeGifV2Library(readLibraryData(undefined)),
            },
            accountId,
            signal,
            new Map<string, VerifiedGifFavoriteReplacement>([
                [
                    confirmed.url,
                    {
                        nativeKey,
                        sourceIdentity,
                        requireSourceKeyMatch: true,
                    },
                ],
            ]),
        );
        if (imported.merged !== 1 || imported.added !== 0)
            throw new Error(
                "The uploaded preview could not safely replace its original Discord favorite.",
            );
    };

    try {
        for (const [index, favorite] of candidates.entries()) {
            if (signal.aborted) {
                result.cancelled = true;
                break;
            }
            if (!isGifVaultAccountCurrent(accountId))
                throw new DOMException("The Discord account changed.", "AbortError");

            progress.currentTitle = favorite.title;
            progress.completed = index;
            progress.phase = "preparing";
            onProgress({ ...progress });

            try {
                const nativeFavorite = nativeMap[favorite.key];
                if (!isRecord(nativeFavorite)) {
                    result.skipped++;
                    continue;
                }
                const sourceIdentity = getCompressionSourceIdentity(favorite.key, nativeFavorite);
                if (!sourceIdentity) {
                    result.skipped++;
                    continue;
                }
                const source = getUniqueNativeFavorite(sourceIdentity, nativeMap);
                if (!source || source.nativeKey !== favorite.key) {
                    result.failed++;
                    logger.error(
                        `Could not uniquely identify favorite "${favorite.title}" for preview migration`,
                    );
                    continue;
                }

                const currentFavorite = getFavorites(getNativeFavoriteMap()).find(
                    item => item.key === source.nativeKey,
                );
                if (!currentFavorite || isDiscordHostedGifPreview(currentFavorite.previewUrl)) {
                    result.skipped++;
                    continue;
                }
                const urls = await getGifUrlCandidates(currentFavorite);
                if (!urls.length) throw new Error("No downloadable media URL was found.");

                progress.phase = "downloading";
                onProgress({ ...progress });
                const media = await resolveValidatedGifMedia(currentFavorite, signal, true, urls);
                const filename = `gif-vault-preview-migration-${index + 1}.${media.extension}`;
                const file = new File([await media.blob.arrayBuffer()], filename, {
                    type:
                        MIME_TYPES[media.extension] ??
                        media.blob.type ??
                        "application/octet-stream",
                });
                const files = Object.create(null) as Record<string, File>;
                files[filename] = file;
                const descriptor = await createRestoreUploadDescriptor(
                    { kind: "files", files },
                    filename,
                    {
                        name: currentFavorite.title,
                        manifestKey: sourceIdentity,
                        manifestEntry: source.favorite,
                        folders: [],
                        folderIds: [],
                        mediaFormat: media.extension,
                        width: currentFavorite.width,
                        height: currentFavorite.height,
                    },
                    file.size,
                );
                descriptor.sha256 = await descriptor.getSha256();
                throwIfGifOperationAborted(signal);

                const { value: checkpoint } =
                    await getAccountScopedData<GifFolderRestoreCheckpoint>(
                        RESTORE_CHECKPOINT_KEY,
                        RESTORE_CHECKPOINT_KEY,
                        accountId,
                    );
                let checkpointUpload = getScopedCheckpointUploads(checkpoint).find(
                    upload =>
                        upload.sourceIdentity === sourceIdentity &&
                        (upload.channelId ?? checkpoint?.channelId) === channelId,
                );
                if (checkpointUpload) {
                    let checkpointUrl =
                        checkpointUpload.sha256 === descriptor.sha256
                            ? httpUrl(checkpointUpload.url)
                            : undefined;
                    if (
                        checkpointUrl &&
                        (await checkGifUrlReachability(checkpointUrl, signal)) !== "reachable"
                    )
                        checkpointUrl = undefined;
                    if (!checkpointUrl && checkpointUpload.messageId) {
                        checkpointUrl = await findCheckpointAttachmentUrl(
                            channelId,
                            checkpointUpload,
                            signal,
                            accountId,
                        );
                        if (checkpointUrl && checkpointUpload.sha256 === descriptor.sha256) {
                            const refreshedUrl = checkpointUrl;
                            await updateAccountScopedData<GifFolderRestoreCheckpoint>(
                                RESTORE_CHECKPOINT_KEY,
                                old => ({
                                    ...old,
                                    channelId,
                                    uploads: getScopedCheckpointUploads(old).map(upload =>
                                        upload.sourceIdentity === sourceIdentity &&
                                        (upload.channelId ?? old?.channelId) === channelId
                                            ? {
                                                  ...upload,
                                                  url: refreshedUrl,
                                                  proxyUrl: refreshedUrl,
                                                  attachmentId:
                                                      upload.attachmentId ??
                                                      upload.allocatedAttachmentId,
                                                  status: "confirmed",
                                              }
                                            : upload,
                                    ),
                                }),
                                accountId,
                            );
                            checkpointUpload = {
                                ...checkpointUpload,
                                url: refreshedUrl,
                                proxyUrl: refreshedUrl,
                                status: "confirmed",
                            };
                        }
                    }

                    if (checkpointUrl && checkpointUpload.sha256 === descriptor.sha256) {
                        progress.phase = "replacing";
                        onProgress({ ...progress });
                        await replaceFavorite(source.nativeKey, sourceIdentity, media.extension, {
                            name: currentFavorite.title,
                            filename,
                            url: checkpointUrl,
                            proxyUrl: httpUrl(checkpointUpload.proxyUrl) ?? checkpointUrl,
                            width: checkpointUpload.width,
                            height: checkpointUpload.height,
                        });
                        result.migrated++;
                        continue;
                    }

                    if (!(await confirmUnresolvedUpload(filename))) {
                        result.failed++;
                        continue;
                    }
                    await updateAccountScopedData<GifFolderRestoreCheckpoint>(
                        RESTORE_CHECKPOINT_KEY,
                        old => ({
                            ...old,
                            uploads: getScopedCheckpointUploads(old).filter(
                                upload =>
                                    upload.sourceIdentity !== sourceIdentity ||
                                    (upload.channelId ?? old?.channelId) !== channelId,
                            ),
                        }),
                        accountId,
                    );
                }

                let activeSourceIdentity: string | undefined;
                const publication: RestorePublicationCallbacks = {
                    beforePublish: async (nonce, batch) => {
                        if (
                            batch.length !== 1 ||
                            !batch[0].sourceIdentity ||
                            !batch[0].sha256 ||
                            !batch[0].allocatedAttachmentId
                        )
                            throw new Error(
                                "GIF Vault could not persist a complete pending migration checkpoint.",
                            );
                        if (!isGifVaultAccountCurrent(accountId))
                            throw new DOMException("The Discord account changed.", "AbortError");
                        const upload = batch[0];
                        await writeCheckpoint((uploads, old) => {
                            if (
                                uploads.some(
                                    item =>
                                        item.sourceIdentity === sourceIdentity &&
                                        (item.channelId ?? old?.channelId) === channelId,
                                )
                            )
                                throw new Error(
                                    "A previous upload checkpoint for this favorite must be resolved first.",
                                );
                            const records = new Map(
                                uploads.map(item => [
                                    `${item.channelId ?? old?.channelId ?? ""}\u0000${item.sourceIdentity ?? ""}`,
                                    item,
                                ]),
                            );
                            records.set(`${channelId}\u0000${sourceIdentity}`, {
                                sourceIdentity,
                                channelId,
                                allocatedAttachmentId: upload.allocatedAttachmentId,
                                publicationNonce: nonce,
                                sha256: upload.sha256,
                                status: "pending",
                            });
                            return [...records.values()];
                        });
                        activeSourceIdentity = sourceIdentity;
                    },
                    uncertain: async (nonce, messageId) => {
                        await writeCheckpoint(uploads =>
                            markUncertainRestoreCheckpoints(
                                uploads,
                                nonce,
                                messageId,
                                channelId,
                                new Set(activeSourceIdentity ? [activeSourceIdentity] : []),
                            ),
                        );
                    },
                    rejected: async nonce => {
                        await writeCheckpoint(uploads =>
                            rejectRestoreCheckpoints(uploads, nonce, channelId),
                        );
                    },
                    confirmed: async uploads => {
                        await writeCheckpoint((existing, old) =>
                            confirmRestoreCheckpoints(existing, old?.channelId, channelId, uploads),
                        );
                    },
                };
                progress.phase = "uploading";
                onProgress({ ...progress });
                let uploadFailure: unknown;
                const uploaded = await uploadGifFilesToChannel(
                    channelId,
                    [descriptor],
                    signal,
                    () => undefined,
                    publication,
                    (_upload, error) => {
                        uploadFailure = error;
                    },
                    accountId,
                );
                if (uploaded.length !== 1) {
                    if (uploadFailure instanceof Error) throw uploadFailure;
                    throw new Error("Discord did not confirm the preview migration upload.");
                }
                throwIfGifOperationAborted(signal);

                progress.phase = "replacing";
                onProgress({ ...progress });
                await replaceFavorite(
                    source.nativeKey,
                    sourceIdentity,
                    media.extension,
                    uploaded[0],
                );
                result.migrated++;
            } catch (error) {
                if (
                    signal.aborted ||
                    (error instanceof DOMException && error.name === "AbortError")
                ) {
                    result.cancelled = true;
                    break;
                }
                result.failed++;
                logger.error(`Failed to migrate preview for "${favorite.title}"`, error);
            } finally {
                progress.completed = index + 1;
                progress.migrated = result.migrated;
                progress.failed = result.failed;
                progress.skipped = result.skipped;
                progress.phase = result.cancelled ? "cancelled" : "preparing";
                progress.currentTitle = candidates[index + 1]?.title;
                onProgress({ ...progress });
            }
            if (result.cancelled) break;
        }
    } finally {
        result.complete =
            !result.cancelled &&
            result.failed === 0 &&
            getGifFavoritesWithoutDiscordPreview().length === 0;
        progress.phase = result.cancelled
            ? "cancelled"
            : result.complete
              ? "complete"
              : "error";
        progress.migrated = result.migrated;
        progress.failed = result.failed;
        progress.skipped = result.skipped;
        onProgress({ ...progress });
    }

    return result;
}
