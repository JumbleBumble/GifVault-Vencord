/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { findByCodeLazy, findByPropsLazy, findLazy } from "@webpack";

export type {
    GifRestoreDiscordLimit,
    GifRestoreUploadFailureReason,
    GifRestoreUploadLimitHost,
    GifRestoreUploadLimitPolicy,
} from "./restoreUploadLimitPolicy";
export {
    getGifRestoreUploadSizeError,
    GifRestoreUploadFailure,
    partitionGifRestoreUploadsByLimit,
    resolveGifRestoreUploadLimit,
} from "./restoreUploadLimitPolicy";

const discordAttachmentTargetModule = findByCodeLazy(
    "getCreateAttachmentURL",
    "getMaxFileSize",
    "getMaxAttachmentsCount",
);

const directDiscordAttachmentTargetModule = findByPropsLazy(
    "getCreateAttachmentURL",
    "getMaxFileSize",
    "getMaxAttachmentsCount",
);

const shapedDiscordAttachmentTargetModule = findLazy(mod => {
    if (!isRecord(mod))
        return false;
    const exports = Object.values(mod);
    const hasAttachmentEnum = exports.some(value =>
        isRecord(value) &&
        Object.values(value).some(entry => entry === "MESSAGE_ATTACHMENT"),
    );
    const hasFactory = exports.some(value => typeof value === "function");
    return hasAttachmentEnum && hasFactory;
});

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
    return typeof value === "object" && value !== null;
}

function readLazyModule(getModule: () => unknown): unknown {
    try {
        return getModule();
    } catch {
        return undefined;
    }
}

function readDirectTargetLimit(target: unknown, channelId: string): unknown {
    if (!isRecord(target))
        return undefined;
    const { getMaxFileSize } = target;
    if (typeof getMaxFileSize !== "function")
        return undefined;
    try {
        return Reflect.apply(getMaxFileSize, target, [channelId]);
    } catch {
        return undefined;
    }
}

function getMessageAttachmentType(targetModule: Record<PropertyKey, unknown>) {
    for (const candidate of Object.values(targetModule)) {
        if (!isRecord(candidate))
            continue;
        for (const [key, value] of Object.entries(candidate)) {
            if (value === "MESSAGE_ATTACHMENT")
                return candidate[key];
        }
    }
}

function readTargetModuleLimit(targetModule: unknown, channelId: string): unknown {
    if (!isRecord(targetModule))
        return undefined;
    const messageAttachmentType = getMessageAttachmentType(targetModule);
    if (messageAttachmentType === undefined)
        return undefined;
    for (const candidate of Object.values(targetModule)) {
        if (typeof candidate !== "function")
            continue;
        let target: unknown;
        try {
            target = Reflect.apply(candidate, undefined, [messageAttachmentType]);
        } catch {
            continue;
        }
        if (!isRecord(target))
            continue;
        const { getCreateAttachmentURL, getMaxFileSize, getMaxAttachmentsCount } = target;
        if (
            typeof getCreateAttachmentURL !== "function" ||
            typeof getMaxFileSize !== "function" ||
            typeof getMaxAttachmentsCount !== "function"
        ) continue;
        try {
            return Reflect.apply(getMaxFileSize, target, [channelId]);
        } catch {
            return undefined;
        }
    }
}

function findAttachmentTargetLimit(channelId: string): unknown {
    try {
        const directTarget = readLazyModule(() => directDiscordAttachmentTargetModule as unknown);
        const directLimit = readDirectTargetLimit(directTarget, channelId);
        if (directLimit !== undefined)
            return directLimit;

        const semanticModule = readLazyModule(() => discordAttachmentTargetModule as unknown);
        const semanticLimit = readTargetModuleLimit(semanticModule, channelId);
        if (semanticLimit !== undefined)
            return semanticLimit;

        return readTargetModuleLimit(
            readLazyModule(() => shapedDiscordAttachmentTargetModule as unknown),
            channelId,
        );
    } catch {
        return undefined;
    }

    return undefined;
}

export function getDiscordAttachmentLimitForChannel(channelId: string): unknown {
    return findAttachmentTargetLimit(channelId);
}
