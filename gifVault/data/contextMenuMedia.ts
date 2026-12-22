/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { EmbedMedia, MessageAttachment } from "@vencord/discord-types";

type MediaKind = "image" | "video";
type ExpectedMediaKind = "IMAGE" | "VIDEO" | "CLIP" | undefined;

type ContextAttachment = Pick<
    MessageAttachment,
    "id" | "url" | "proxy_url" | "content_type" | "width" | "height"
>;
type ContextEmbedMedia = Pick<EmbedMedia, "url" | "proxyURL" | "contentType" | "width" | "height">;

interface ContextEmbed {
    id?: string;
    image?: ContextEmbedMedia;
    images?: ContextEmbedMedia[];
    video?: ContextEmbedMedia;
    thumbnail?: ContextEmbedMedia;
}

interface ContextMessage {
    content?: string;
    attachments?: ContextAttachment[];
    embeds?: ContextEmbed[];
    messageSnapshots?: { message: ContextMessage; }[];
}

interface ContextMediaItem {
    id?: string;
    url?: string;
    original?: string;
    src?: string;
    type?: string;
    contentType?: string;
    originalContentType?: string;
    proxyURL?: string;
    proxyUrl?: string;
    width?: number;
    height?: number;
}

export interface GifVaultContextMenuMediaProps {
    favoriteableType?: string;
    favoriteableId?: string;
    src?: string;
    itemHref?: string;
    itemSrc?: string;
    itemVideoSrc?: string;
    itemSafeSrc?: string;
    mediaItem?: ContextMediaItem;
    message?: ContextMessage;
    targetMediaUrl?: string;
    targetMediaType?: ExpectedMediaKind;
}

export interface ResolvedGifVaultContextMedia {
    url: string;
    previewUrl?: string;
    contentType?: string;
    width?: number;
    height?: number;
}

interface CandidateMetadata {
    contentType?: string;
    originalContentType?: string;
    previewUrl?: string;
    width?: number;
    height?: number;
}

interface MediaCandidate extends ResolvedGifVaultContextMedia {
    kind: MediaKind;
}

interface MatchedSource {
    identity: string;
    priority: number;
    candidate?: MediaCandidate;
    url: string;
}

const imageContentTypes = new Set([
    "image/avif",
    "image/gif",
    "image/jpeg",
    "image/png",
    "image/webp",
]);
const videoContentTypes = new Set(["video/mp4", "video/webm"]);

function validHttpUrl(value: unknown): value is string {
    if (typeof value !== "string" || !value || value !== value.trim()) return false;
    try {
        const url = new URL(value);
        return url.protocol === "http:" || url.protocol === "https:";
    } catch {
        return false;
    }
}

function getSupportedContentType(value: string | undefined) {
    if (!value) return;
    const contentType = value.split(";", 1)[0].trim().toLowerCase();
    return imageContentTypes.has(contentType) || videoContentTypes.has(contentType)
        ? contentType
        : undefined;
}

function getContentTypeKind(value: string | undefined): MediaKind | undefined {
    const contentType = getSupportedContentType(value);
    if (!contentType) return;
    return contentType.startsWith("video/") ? "video" : "image";
}

function getUrlExtension(value: string) {
    try {
        return new URL(value).pathname.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
    } catch {
        return;
    }
}

function getUrlKind(value: string): MediaKind | undefined {
    switch (getUrlExtension(value)) {
        case "gif":
        case "webp":
        case "png":
        case "jpg":
        case "jpeg":
        case "avif":
            return "image";
        case "gifv":
        case "mp4":
        case "webm":
            return "video";
        default:
            return;
    }
}

function getMatchingPreviewUrl(value: string | undefined, kind: MediaKind) {
    if (!value || !validHttpUrl(value) || getUrlKind(value) !== kind) return;
    if (kind === "video") {
        try {
            if (new URL(value).searchParams.get("format")?.toLowerCase() === "webp") return;
        } catch {
            return;
        }
    }
    return value;
}

function getExpectedKind(value: string | undefined): MediaKind | undefined {
    switch (value?.toUpperCase()) {
        case "VIDEO":
        case "CLIP":
            return "video";
        case "IMAGE":
            return "image";
    }
}

function makeCandidate(
    value: unknown,
    metadata: CandidateMetadata,
    expectedKind: MediaKind | undefined,
    embeds: ContextEmbed[],
): MediaCandidate | undefined {
    if (!validHttpUrl(value)) return;

    const contentType =
        getSupportedContentType(metadata.originalContentType) ??
        getSupportedContentType(metadata.contentType);
    const contentTypeKind = getContentTypeKind(contentType);
    const extension = getUrlExtension(value);
    const urlKind = extension === "gifv" && contentTypeKind
        ? contentTypeKind
        : getUrlKind(value);
    if (contentTypeKind && urlKind && contentTypeKind !== urlKind) return;

    const kind = contentTypeKind ?? urlKind;
    if (!kind) return;
    if (
        expectedKind &&
        kind !== expectedKind &&
        !(extension === "gifv" && expectedKind === "video")
    ) return;
    if (kind === "image" && isEmbedThumbnail(value, embeds)) return;

    return {
        url: value,
        previewUrl: getMatchingPreviewUrl(metadata.previewUrl, kind),
        contentType,
        width: metadata.width,
        height: metadata.height,
        kind,
    };
}

function getActiveMessage(message: ContextMessage | undefined) {
    return message?.messageSnapshots?.[0]?.message ?? message;
}

function getMessageContentReferences(message: ContextMessage | undefined) {
    const content = getActiveMessage(message)?.content;
    if (!content) return [];

    return (content.match(/https?:\/\/[^\s<>"'`]+/gi) ?? [])
        .map(url => url.replace(/[),.!?]+$/g, ""))
        .filter(validHttpUrl);
}

function getUrlResource(value: string) {
    try {
        const url = new URL(value);
        return `${url.hostname.toLowerCase()}${url.pathname}`;
    } catch {
        return;
    }
}

function getDiscordAttachmentId(value: string) {
    try {
        const url = new URL(value);
        const hostname = url.hostname.toLowerCase();
        const isDiscordHost =
            hostname === "discord.com" ||
            hostname.endsWith(".discord.com") ||
            hostname === "discordapp.com" ||
            hostname.endsWith(".discordapp.com") ||
            hostname.endsWith(".discordapp.net");
        if (!isDiscordHost) return;

        return url.pathname.match(/^\/(?:ephemeral-)?attachments\/[^/]+\/([^/]+)(?:\/|$)/)?.[1];
    } catch {
        return;
    }
}

function getMediaIdentity(value: string) {
    const attachmentId = getDiscordAttachmentId(value);
    return attachmentId
        ? `attachment:${attachmentId}`
        : `url:${getUrlResource(value)}`;
}

function sameMediaResource(left: string, right: string) {
    if (!validHttpUrl(left) || !validHttpUrl(right)) return false;

    const leftAttachmentId = getDiscordAttachmentId(left);
    const rightAttachmentId = getDiscordAttachmentId(right);
    if (leftAttachmentId && rightAttachmentId)
        return leftAttachmentId === rightAttachmentId;

    return getUrlResource(left) === getUrlResource(right);
}

function isEmbedThumbnail(value: string, embeds: ContextEmbed[]) {
    return embeds.some(embed => {
        const { thumbnail } = embed;
        return !!thumbnail && [thumbnail.url, thumbnail.proxyURL].some(
            candidate => typeof candidate === "string" && sameMediaResource(value, candidate),
        );
    });
}

function isUnmatchedVideoPoster(value: string, embeds: ContextEmbed[]) {
    if (getUrlKind(value) !== "image") return false;

    const hasVideoEmbed = embeds.some(embed => {
        const { video } = embed;
        return !!video && !!makeCandidate(video.url, video, "video", []);
    });
    if (!hasVideoEmbed) return false;

    return !embeds.some(embed =>
        [embed.image, ...(embed.images ?? [])].some(item =>
            !!item &&
            !!makeCandidate(item.url, item, "image", []) &&
            [item.url, item.proxyURL].some(
                source => typeof source === "string" && sameMediaResource(value, source),
            ),
        ),
    );
}

function hasMatchingReference(value: string, references: string[]) {
    return references.some(reference => sameMediaResource(value, reference));
}

function hasMatchingId(id: string | undefined, ids: string[]) {
    return !!id && ids.includes(id);
}

function addMatchedSource(
    matches: MatchedSource[],
    value: string,
    metadata: CandidateMetadata,
    expectedKind: MediaKind | undefined,
    embeds: ContextEmbed[],
    priority: number,
) {
    matches.push({
        identity: getMediaIdentity(value),
        priority,
        candidate: makeCandidate(value, metadata, expectedKind, embeds),
        url: value,
    });
}

function findMessageMedia(
    message: ContextMessage | undefined,
    references: string[],
    ids: string[],
    expectedKind: MediaKind | undefined,
): { matched: boolean; ambiguous: boolean; candidate?: MediaCandidate; } {
    if (!message) return { matched: false, ambiguous: false };

    const activeMessage = getActiveMessage(message);
    if (!activeMessage) return { matched: false, ambiguous: false };
    const { attachments = [], embeds = [] } = activeMessage;
    const matches: MatchedSource[] = [];

    for (const attachment of attachments) {
        const matched =
            hasMatchingId(attachment.id, ids) ||
            [attachment.url, attachment.proxy_url].some(
                value => hasMatchingReference(value, references),
            );
        if (!matched) continue;

        addMatchedSource(
            matches,
            attachment.url,
            {
                contentType: attachment.content_type,
                previewUrl: attachment.proxy_url,
                width: attachment.width,
                height: attachment.height,
            },
            expectedKind,
            embeds,
            0,
        );
    }

    for (const embed of embeds) {
        const matchedById = hasMatchingId(embed.id, ids);
        const media = [
            ...(embed.image ? [embed.image] : []),
            ...(embed.images ?? []),
            ...(embed.video ? [embed.video] : []),
        ];
        for (const item of media) {
            const metadata = {
                contentType: item.contentType,
                previewUrl: item.proxyURL,
                width: item.width,
                height: item.height,
            };
            const candidateKind = matchedById
                ? makeCandidate(item.url, metadata, undefined, [])?.kind
                : undefined;
            if (candidateKind && expectedKind && candidateKind !== expectedKind)
                continue;
            if (
                !matchedById &&
                ![item.url, item.proxyURL].some(
                    value => typeof value === "string" && hasMatchingReference(value, references),
                )
            ) continue;

            addMatchedSource(
                matches,
                item.url,
                metadata,
                expectedKind,
                embeds,
                1,
            );
        }
    }

    const uniqueMatches = new Map<string, MatchedSource>();
    for (const match of matches) {
        const existing = uniqueMatches.get(match.identity);
        if (!existing) {
            uniqueMatches.set(match.identity, match);
            continue;
        }

        if (
            existing.candidate?.kind !== match.candidate?.kind ||
            !sameMediaResource(existing.url, match.url) ||
            (match.candidate && match.priority < existing.priority)
        ) uniqueMatches.set(match.identity, match);
    }

    if (!uniqueMatches.size) return { matched: false, ambiguous: false };
    if (uniqueMatches.size !== 1) return { matched: true, ambiguous: true };

    return {
        matched: true,
        ambiguous: false,
        candidate: [...uniqueMatches.values()][0].candidate,
    };
}

function toResolvedMedia(candidate: MediaCandidate): ResolvedGifVaultContextMedia {
    return {
        url: candidate.url,
        ...(candidate.previewUrl ? { previewUrl: candidate.previewUrl } : {}),
        contentType: candidate.contentType,
        width: candidate.width,
        height: candidate.height,
    };
}

export function resolveGifVaultContextMedia(
    props: GifVaultContextMenuMediaProps,
): ResolvedGifVaultContextMedia | undefined {
    const { message, mediaItem } = props;
    const embeds = getActiveMessage(message)?.embeds ?? [];

    if (mediaItem) {
        const references = [mediaItem.original, mediaItem.url, mediaItem.src]
            .filter((value): value is string => validHttpUrl(value));
        const ids = mediaItem.id ? [mediaItem.id] : [];
        const expectedKind = getExpectedKind(mediaItem.type);
        const matched = findMessageMedia(message, references, ids, expectedKind);
        if (matched.matched)
            return !matched.ambiguous && matched.candidate
                ? toResolvedMedia(matched.candidate)
                : undefined;

        const mediaMetadata: CandidateMetadata = {
            ...mediaItem,
            previewUrl: mediaItem.proxyURL ?? mediaItem.proxyUrl,
        };
        for (const url of [mediaItem.original, mediaItem.url, mediaItem.src]) {
            const candidate = makeCandidate(url, mediaMetadata, expectedKind, embeds);
            if (candidate) return toResolvedMedia(candidate);
        }

        if (props.favoriteableType === "gif" && expectedKind !== "video") {
            for (const url of [mediaItem.original, mediaItem.url, mediaItem.src]) {
                if (
                    validHttpUrl(url) &&
                    !getUrlKind(url) &&
                    !getSupportedContentType(mediaItem.originalContentType ?? mediaItem.contentType) &&
                    !isEmbedThumbnail(url, embeds)
                ) return { url, width: mediaItem.width, height: mediaItem.height };
            }
        }
        return;
    }

    const targetUrl = props.targetMediaUrl;
    const targetKind =
        getExpectedKind(props.targetMediaType) ?? getExpectedKind(props.favoriteableType);
    const videoHint = !targetUrl ? props.itemVideoSrc : undefined;
    const expectedKind = targetKind ?? (videoHint ? "video" : undefined);
    const references = [
        props.itemHref,
        ...(expectedKind === "video" ? [] : [props.src]),
        targetUrl,
        ...(expectedKind === "video" ? [] : [props.itemSrc, props.itemSafeSrc]),
        ...(expectedKind === "video" ? [videoHint] : []),
        ...(props.favoriteableId?.includes("://") ? [props.favoriteableId] : []),
    ].filter((value): value is string => validHttpUrl(value));
    const ids = props.favoriteableId && !props.favoriteableId.includes("://")
        ? [props.favoriteableId]
        : [];
    const matched = findMessageMedia(message, references, ids, expectedKind);
    if (matched.matched)
        return !matched.ambiguous && matched.candidate
            ? toResolvedMedia(matched.candidate)
            : undefined;

    const directUrls = [
        props.itemHref,
        targetUrl,
        ...(expectedKind === "video" ? [] : [props.src]),
        ...(expectedKind === "video" ? [] : [props.itemSrc, props.itemSafeSrc]),
        props.favoriteableId,
    ];
    for (const url of directUrls) {
        if (typeof url === "string" && isUnmatchedVideoPoster(url, embeds)) continue;
        const candidate = makeCandidate(url, {}, expectedKind, embeds);
        if (candidate) return toResolvedMedia(candidate);
    }

    if (props.favoriteableType === "gif") {
        const providerUrls = [
            props.src,
            targetUrl,
            ...(expectedKind === "video" ? [] : [props.itemSrc]),
            props.favoriteableId,
        ];
        for (const url of providerUrls) {
            if (
                validHttpUrl(url) &&
                !isEmbedThumbnail(url, embeds) &&
                !isUnmatchedVideoPoster(url, embeds)
            )
                return { url };
        }
    }

    const contentMatch = findMessageMedia(
        message,
        getMessageContentReferences(message),
        [],
        undefined,
    );
    if (contentMatch.matched)
        return !contentMatch.ambiguous && contentMatch.candidate
            ? toResolvedMedia(contentMatch.candidate)
            : undefined;
}
