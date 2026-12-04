/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { MAX_RESTORE_FILE_BYTES } from "../data/restoreLimits";

export type GifRestoreDiscordLimit =
    | {
        status: "verified";
        bytes: number;
        source: "discord-attachment-target";
    }
    | {
        status: "unknown";
        reason: "missing-account"
        | "account-mismatch"
        | "invalid-channel-id"
        | "destination-error"
        | "host-unavailable"
        | "malformed-resolver"
        | "missing-resolver";
    };

export interface GifRestoreUploadLimitPolicy {
    discord: GifRestoreDiscordLimit;
    localSafetyBytes: number;
    effectiveBytes: number | undefined;
}

export type GifRestoreUploadFailureReason =
    | "invalid-size"
    | "local-resource-limit"
    | "discord-upload-limit"
    | "server-file-size";

export class GifRestoreUploadFailure extends Error {
    readonly reason: GifRestoreUploadFailureReason;
    readonly filename: string;
    readonly fileSizeBytes: number;
    readonly limitBytes?: number;
    readonly statusCode?: number;

    constructor(
        reason: GifRestoreUploadFailureReason,
        filename: string,
        fileSizeBytes: number,
        message: string,
        limitBytes?: number,
        statusCode?: number,
    ) {
        super(message);
        this.name = "GifRestoreUploadFailure";
        this.reason = reason;
        this.filename = filename;
        this.fileSizeBytes = fileSizeBytes;
        this.limitBytes = limitBytes;
        this.statusCode = statusCode;
    }
}

export interface GifRestoreUploadLimitHost {
    getDestinationError: (channelId: string) => string | undefined;
    getInitiatingAccountId: () => string | undefined;
    getDiscordAttachmentLimit: (channelId: string) => unknown;
}

export function getGifRestoreUploadSizeError(
    filename: string,
    size: number,
    policy: GifRestoreUploadLimitPolicy,
) {
    if (!Number.isSafeInteger(size) || size <= 0)
        return new GifRestoreUploadFailure(
            "invalid-size",
            filename,
            size,
            `"${filename}" is empty or has an invalid size.`,
        );
    if (
        policy.discord.status === "verified" &&
        policy.discord.bytes < policy.localSafetyBytes &&
        size > policy.discord.bytes
    )
        return new GifRestoreUploadFailure(
            "discord-upload-limit",
            filename,
            size,
            `"${filename}" exceeds Discord's verified attachment size limit for the selected channel.`,
            policy.discord.bytes,
        );
    if (size > policy.localSafetyBytes)
        return new GifRestoreUploadFailure(
            "local-resource-limit",
            filename,
            size,
            `"${filename}" exceeds GIF Vault's local restore resource limit.`,
            policy.localSafetyBytes,
        );
    if (policy.discord.status === "verified" && size > policy.discord.bytes)
        return new GifRestoreUploadFailure(
            "discord-upload-limit",
            filename,
            size,
            `"${filename}" exceeds Discord's verified attachment size limit for the selected channel.`,
            policy.discord.bytes,
        );
}

export function partitionGifRestoreUploadsByLimit<T extends { filename: string; size: number; }>(
    uploads: T[],
    policy: GifRestoreUploadLimitPolicy,
) {
    const eligible: T[] = [];
    const rejected: Array<{ upload: T; error: GifRestoreUploadFailure; }> = [];
    for (const upload of uploads) {
        const error = getGifRestoreUploadSizeError(upload.filename, upload.size, policy);
        if (error)
            rejected.push({ upload, error });
        else
            eligible.push(upload);
    }
    return { eligible, rejected };
}

function isVerifiedByteLimit(value: unknown): value is number {
    return Number.isSafeInteger(value) &&
        typeof value === "number" &&
        value > 0;
}

export function resolveGifRestoreUploadLimit(
    channelId: string,
    initiatingAccountId: string | undefined,
    host: GifRestoreUploadLimitHost,
): GifRestoreUploadLimitPolicy {
    const unknownPolicy = (reason: Extract<GifRestoreDiscordLimit, { status: "unknown"; }>["reason"]) => ({
        discord: { status: "unknown", reason } as GifRestoreDiscordLimit,
        localSafetyBytes: MAX_RESTORE_FILE_BYTES,
        effectiveBytes: undefined,
    });

    if (!initiatingAccountId)
        return unknownPolicy("missing-account");

    if (!/^\d{17,20}$/.test(channelId))
        return unknownPolicy("invalid-channel-id");

    if (host.getInitiatingAccountId() !== initiatingAccountId)
        return unknownPolicy("account-mismatch");

    if (host.getDestinationError(channelId))
        return unknownPolicy("destination-error");

    let discordLimit: unknown;
    try {
        discordLimit = host.getDiscordAttachmentLimit(channelId);
    } catch {
        return unknownPolicy("host-unavailable");
    }

    if (discordLimit === undefined)
        return unknownPolicy("missing-resolver");

    if (!isVerifiedByteLimit(discordLimit))
        return unknownPolicy("malformed-resolver");

    return {
        discord: {
            status: "verified",
            bytes: discordLimit,
            source: "discord-attachment-target",
        },
        localSafetyBytes: MAX_RESTORE_FILE_BYTES,
        effectiveBytes: Math.min(discordLimit, MAX_RESTORE_FILE_BYTES),
    };
}
