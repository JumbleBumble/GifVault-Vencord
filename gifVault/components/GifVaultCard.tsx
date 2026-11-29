/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { SearchableSelect, TextInput, useEffect, useState } from "@webpack/common";

import { httpUrl, selectedFolderValue } from "../data/gifData";
import { type FavoriteGif, UNFILED } from "../data/types";
import { logger } from "../logger";

export function GifPreview({
    gif,
    compact = false,
    resolveGifSrc = false,
}: {
    gif: FavoriteGif;
    compact?: boolean;
    resolveGifSrc?: boolean;
}) {
    const [mediaUrl, setMediaUrl] = useState(gif.previewUrl);
    const [fallbackUrls, setFallbackUrls] = useState<string[]>([]);
    const [fallbackIndex, setFallbackIndex] = useState(-1);
    const [failed, setFailed] = useState(false);
    const [video, setVideo] = useState(gif.format === 2);
    const { format, gifSrc, previewUrl } = gif;

    useEffect(() => {
        let cancelled = false;
        setFailed(false);
        setVideo(format === 2);
        setMediaUrl(previewUrl);
        setFallbackUrls([]);
        setFallbackIndex(-1);
        if (!resolveGifSrc || !gifSrc) {
            if (format === 2 || /\.(?:mp4|webm)(?:$|[?])/i.test(previewUrl)) {
                setVideo(true);
            }
            return;
        }

        Promise.resolve()
            .then(() => gifSrc())
            .then(value => {
                const url = httpUrl(value);
                if (!cancelled && url) {
                    setMediaUrl(url);
                    setVideo(format === 2 || /\.(?:mp4|webm)(?:$|[?])/i.test(url));
                }
            })
            .catch(error => logger.error("Failed to resolve a favorite GIF preview", error));

        return () => {
            cancelled = true;
        };
    }, [format, gif.key, gif.url, gifSrc, previewUrl, resolveGifSrc]);

    function tryFallback() {
        if (fallbackUrls.length === 0) {
            const candidates = [gif.previewUrl, gif.url].filter(
                (url, index, urls): url is string =>
                    typeof url === "string" &&
                    !!httpUrl(url) &&
                    httpUrl(url) !== mediaUrl &&
                    urls.indexOf(url) === index,
            );
            if (!candidates.length) {
                setFailed(true);
                return;
            }
            setFallbackUrls(candidates);
            setFallbackIndex(0);
            setMediaUrl(candidates[0]);
            setVideo(gif.format === 2 || /\.(?:mp4|webm)(?:$|[?])/i.test(candidates[0]));
            return;
        }

        const nextIndex = fallbackIndex + 1;
        if (nextIndex < fallbackUrls.length) {
            setFallbackIndex(nextIndex);
            const nextUrl = fallbackUrls[nextIndex];
            setMediaUrl(nextUrl);
            setVideo(gif.format === 2 || /\.(?:mp4|webm)(?:$|[?])/i.test(nextUrl));
            return;
        }
        setFailed(true);
    }

    if (failed) {
        return (
            <div
                className={
                    compact
                        ? "vc-gif-vault-preview vc-gif-vault-previewUnavailable vc-gif-vault-previewCompact"
                        : "vc-gif-vault-preview vc-gif-vault-previewUnavailable"
                }
                role="img"
                aria-label={`${gif.title} preview unavailable`}
            >
                GIF unavailable
            </div>
        );
    }

    if (video) {
        return (
            <video
                className={
                    compact
                        ? "vc-gif-vault-preview vc-gif-vault-previewCompact"
                        : "vc-gif-vault-preview"
                }
                src={mediaUrl}
                poster={httpUrl(gif.previewUrl) || undefined}
                muted
                loop
                autoPlay
                playsInline
                onError={event => {
                    event.currentTarget.style.visibility = "hidden";
                    tryFallback();
                }}
                aria-label={gif.title}
                key={mediaUrl}
            />
        );
    }

    return (
        <img
            className={
                compact
                    ? "vc-gif-vault-preview vc-gif-vault-previewCompact"
                    : "vc-gif-vault-preview"
            }
            src={mediaUrl}
            alt={gif.title}
            loading="lazy"
            onError={event => {
                event.currentTarget.style.visibility = "hidden";
                tryFallback();
            }}
            key={mediaUrl}
        />
    );
}

export function GifVaultCard({
    gif,
    assignedFolders,
    folders,
    selected,
    saving,
    editing,
    titleDraft,
    onPreview,
    onToggleFolder,
    onTitleDraftChange,
    onStartRename,
    onSaveRename,
    onCancelRename,
    onDelete,
}: {
    gif: FavoriteGif;
    assignedFolders: string[];
    folders: string[];
    selected: boolean;
    saving: boolean;
    editing: boolean;
    titleDraft: string;
    onPreview(): void;
    onToggleFolder(folder: string): void;
    onTitleDraftChange(value: string): void;
    onStartRename(): void;
    onSaveRename(): void;
    onCancelRename(): void;
    onDelete(): void;
}) {
    return (
        <article className="vc-gif-vault-card">
            <button
                type="button"
                className={`vc-gif-vault-cardPreview${selected ? " vc-gif-vault-cardSelected" : ""}`}
                onClick={onPreview}
                aria-label={`Preview ${gif.title} above`}
                aria-pressed={selected}
            >
                <GifPreview gif={gif} compact />
            </button>
            <div className="vc-gif-vault-cardTitleRow">
                {editing ? (
                    <>
                        <TextInput
                            value={titleDraft}
                            onChange={onTitleDraftChange}
                            placeholder="GIF title"
                            maxLength={100}
                            inputClassName="vc-gif-vault-titleInput"
                        />
                        <button
                            type="button"
                            className="vc-gif-vault-cardAction"
                            aria-label={`Save ${gif.title} title`}
                            title="Save title"
                            onClick={onSaveRename}
                            disabled={!titleDraft.trim() || saving}
                        >
                            ✓
                        </button>
                        <button
                            type="button"
                            className="vc-gif-vault-cardAction"
                            aria-label="Cancel GIF rename"
                            title="Cancel"
                            onClick={onCancelRename}
                            disabled={saving}
                        >
                            ×
                        </button>
                    </>
                ) : (
                    <>
                        <span className="vc-gif-vault-cardTitle" title={gif.title}>
                            {gif.title}
                        </span>
                        <button
                            type="button"
                            className="vc-gif-vault-cardAction"
                            aria-label={`Rename ${gif.title}`}
                            title={`Rename ${gif.title}`}
                            onClick={onStartRename}
                            disabled={saving}
                        >
                            ✎
                        </button>
                        <button
                            type="button"
                            className="vc-gif-vault-cardAction vc-gif-vault-cardDelete"
                            aria-label={`Remove ${gif.title} from favorites`}
                            title="Remove from favorites"
                            onClick={onDelete}
                            disabled={saving}
                        >
                            ×
                        </button>
                    </>
                )}
            </div>
            <div
                className="vc-gif-vault-folderSelectWrapper"
                title={assignedFolders.length ? assignedFolders.join(", ") : UNFILED}
            >
                <SearchableSelect
                    className="vc-gif-vault-folderSelect"
                    placeholder={assignedFolders.length ? assignedFolders.join(", ") : UNFILED}
                    options={[
                        { label: UNFILED, value: "" },
                        ...folders.map(folder => ({
                            label: folder,
                            value: folder,
                        })),
                    ]}
                    value={null}
                    onChange={value => {
                        const folder = selectedFolderValue(value);
                        if (folder !== undefined) onToggleFolder(folder);
                    }}
                    renderOptionPrefix={option =>
                        assignedFolders.includes(option.value) ? (
                            <span className="vc-gif-vault-folderOptionSelected">✓</span>
                        ) : null
                    }
                    closeOnSelect
                    isDisabled={saving}
                    maxVisibleItems={6}
                />
            </div>
        </article>
    );
}
