/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { SearchableSelect, TextInput, useEffect, useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";

import {
    getGifPreviewFallbackCandidates,
    httpUrl,
    isGifVideoUrl,
    resolveGifPreviewUrl,
    selectedFolderValue,
} from "../data/gifData";
import { type FavoriteGif, UNFILED } from "../data/types";
import { logger } from "../logger";
import {
    acquireGifPreview,
    getGifGridMaxLoadMs,
    getGifGridPreviewMode,
    getGifVideoPosterUrl,
    type GifPreviewKind,
    type GifPreviewLease,
    type GifPreviewSnapshot,
    GRID_STATIC_PREVIEW_THRESHOLD_MS,
} from "../services/mediaPreview";

export function GifPreview({
    gif,
    compact = false,
    resolveGifSrc = false,
    accountId,
}: {
    gif: FavoriteGif;
    compact?: boolean;
    resolveGifSrc?: boolean;
    accountId?: string;
}) {
    if (compact)
        return <AdaptiveGridPreview gif={gif} accountId={accountId} />;

    return <StandardGifPreview gif={gif} resolveGifSrc={resolveGifSrc} />;
}

function StandardGifPreview({
    gif,
    resolveGifSrc,
}: {
    gif: FavoriteGif;
    resolveGifSrc: boolean;
}) {
    const [mediaUrl, setMediaUrl] = useState(gif.previewUrl);
    const [fallbackUrls, setFallbackUrls] = useState<string[]>([]);
    const [fallbackIndex, setFallbackIndex] = useState(-1);
    const [failed, setFailed] = useState(false);
    const [video, setVideo] = useState(isGifVideoUrl(gif.previewUrl));
    const { format, gifSrc, previewUrl } = gif;

    useEffect(() => {
        let cancelled = false;
        setFailed(false);
        setVideo(isGifVideoUrl(previewUrl));
        setMediaUrl(previewUrl);
        setFallbackUrls([]);
        setFallbackIndex(-1);
        if (!resolveGifSrc || !gifSrc) {
            if (isGifVideoUrl(previewUrl)) {
                setVideo(true);
            }
            return;
        }

        void resolveGifPreviewUrl(gif, () => !cancelled).then(url => {
            if (url) {
                setMediaUrl(url);
                setVideo(isGifVideoUrl(url));
            }
        });

        return () => {
            cancelled = true;
        };
    }, [format, gif.key, gif.url, gifSrc, previewUrl, resolveGifSrc]);

    function tryFallback() {
        if (fallbackUrls.length === 0) {
            const candidates = getPreviewFallbackSources(gif, mediaUrl);
            if (!candidates.length) {
                setFailed(true);
                return;
            }
            setFallbackUrls(candidates);
            setFallbackIndex(0);
            setMediaUrl(candidates[0]);
            setVideo(isGifVideoUrl(candidates[0]));
            return;
        }

        const nextIndex = fallbackIndex + 1;
        if (nextIndex < fallbackUrls.length) {
            setFallbackIndex(nextIndex);
            const nextUrl = fallbackUrls[nextIndex];
            setMediaUrl(nextUrl);
            setVideo(isGifVideoUrl(nextUrl));
            return;
        }
        setFailed(true);
    }

    if (failed) {
        return (
            <div
                className="vc-gif-vault-preview vc-gif-vault-previewUnavailable"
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
                className="vc-gif-vault-preview"
                src={mediaUrl}
                poster={
                    getGifVideoPosterUrl(mediaUrl) ??
                    (isGifVideoUrl(gif.previewUrl) ? undefined : httpUrl(gif.previewUrl))
                }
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
            className="vc-gif-vault-preview"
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

function getPreviewKey(
    accountId: string,
    gif: FavoriteGif,
    sourceKinds: GifPreviewKind[],
) {
    return `preview:${JSON.stringify([accountId, gif.key, sourceKinds[0] ?? "image"])}`;
}

function isVisibleInClippingAncestors(element: HTMLElement) {
    const rect = element.getBoundingClientRect();
    let left = 0;
    let top = 0;
    let right = window.innerWidth;
    let bottom = window.innerHeight;

    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        const style = window.getComputedStyle(parent);
        if (/auto|scroll|hidden|clip/.test(style.overflowX)) {
            const parentRect = parent.getBoundingClientRect();
            left = Math.max(left, parentRect.left);
            right = Math.min(right, parentRect.right);
        }
        if (/auto|scroll|hidden|clip/.test(style.overflowY)) {
            const parentRect = parent.getBoundingClientRect();
            top = Math.max(top, parentRect.top);
            bottom = Math.min(bottom, parentRect.bottom);
        }
    }

    return rect.width > 0 &&
        rect.height > 0 &&
        rect.right > left &&
        rect.left < right &&
        rect.bottom > top &&
        rect.top < bottom;
}

function observePreviewVisibility(element: HTMLElement, onChange: (visible: boolean) => void) {
    const update = () => onChange(isVisibleInClippingAncestors(element));
    update();

    if (typeof IntersectionObserver !== "undefined") {
        const observer = new IntersectionObserver(entries => {
            const entry = entries[entries.length - 1];
            onChange(
                entry.isIntersecting &&
                entry.intersectionRect.width > 0 &&
                entry.intersectionRect.height > 0,
            );
        });
        observer.observe(element);
        return () => observer.disconnect();
    }

    const scrollTargets: EventTarget[] = [window];
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        const style = window.getComputedStyle(parent);
        if (/auto|scroll/.test(`${style.overflowX} ${style.overflowY}`))
            scrollTargets.push(parent);
    }
    for (const target of scrollTargets)
        target.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
        for (const target of scrollTargets)
            target.removeEventListener("scroll", update);
        window.removeEventListener("resize", update);
    };
}

function usePreviewFrameUrl(frameBlob?: Blob) {
    const [frameObjectUrl, setFrameObjectUrl] = useState<{ blob: Blob; url: string }>();

    useLayoutEffect(() => {
        if (!frameBlob) {
            setFrameObjectUrl(undefined);
            return;
        }

        const url = URL.createObjectURL(frameBlob);
        let cancelled = false;
        let frameId: number | undefined;
        const image = new Image();
        const markReady = () => {
            frameId = requestAnimationFrame(() => {
                if (!cancelled) setFrameObjectUrl({ blob: frameBlob, url });
            });
        };
        const markError = (error: unknown) => {
            if (!cancelled)
                logger.warn("Failed to decode a captured GIF preview frame", error);
        };
        if (typeof image.decode === "function") {
            image.src = url;
            void image.decode().then(markReady).catch(error => {
                if (!cancelled && image.complete && image.naturalWidth > 0) markReady();
                else markError(error);
            });
        } else {
            image.onload = markReady;
            image.onerror = markError;
            image.src = url;
        }
        return () => {
            cancelled = true;
            if (frameId !== undefined) cancelAnimationFrame(frameId);
            image.onload = null;
            image.onerror = null;
            URL.revokeObjectURL(url);
        };
    }, [frameBlob]);

    return frameObjectUrl && frameObjectUrl.blob === frameBlob ? frameObjectUrl.url : undefined;
}

function samePreviewSnapshot(previous: GifPreviewSnapshot | undefined, next: GifPreviewSnapshot) {
    return previous?.status === next.status &&
        previous.element === next.element &&
        previous.frame === next.frame &&
        previous.startedAt === next.startedAt &&
        previous.firstFrameAt === next.firstFrameAt &&
        previous.frameAvailableAt === next.frameAvailableAt &&
        previous.imageCompleteAt === next.imageCompleteAt &&
        previous.presentationReadyAt === next.presentationReadyAt &&
        previous.videoDataAt === next.videoDataAt &&
        previous.canPlayAt === next.canPlayAt &&
        previous.capturePending === next.capturePending &&
        previous.captureUnavailable === next.captureUnavailable &&
        previous.staticCommitted === next.staticCommitted &&
        previous.mediaOwner === next.mediaOwner &&
        previous.error === next.error;
}

function getPreviewSources(gif: FavoriteGif, primaryUrl: string | undefined) {
    if (!primaryUrl) return { urls: [] as string[], kinds: [] as GifPreviewKind[] };
    const urls = [
        primaryUrl,
        ...getPreviewFallbackSources(gif, primaryUrl),
    ].filter((url, index, sources) => sources.indexOf(url) === index);

    return {
        urls,
        kinds: urls.map(url => isGifVideoUrl(url) ? "video" : "image") as GifPreviewKind[],
    };
}

function getPreviewFallbackSources(gif: FavoriteGif, mediaUrl: string) {
    const urls: string[] = [];
    for (const candidate of [
        getGifVideoPosterUrl(mediaUrl),
        ...getGifPreviewFallbackCandidates(gif, mediaUrl),
    ]) {
        const url = httpUrl(candidate);
        if (url && url !== mediaUrl && !urls.includes(url))
            urls.push(url);
    }
    return urls;
}

function getReadyAt(snapshot: GifPreviewSnapshot) {
    return snapshot.presentationReadyAt;
}

function AdaptiveGridPreview({
    gif,
    accountId,
}: {
    gif: FavoriteGif;
    accountId?: string;
}) {
    const primaryUrl = httpUrl(gif.previewUrl);
    const sourceSet = useMemo(
        () => getPreviewSources(gif, primaryUrl),
        [gif.key, gif.previewUrl, gif.downloadUrl, gif.url, primaryUrl],
    );
    const sources = sourceSet.urls;
    const sourceKinds = sourceSet.kinds;
    const kind = sourceKinds[0] ?? "image";
    const generation = useMemo(
        () => ({}),
        [accountId, gif.key, kind, sources, sourceKinds],
    );
    const [view, setView] = useState<{
        generation: object;
        snapshot: GifPreviewSnapshot;
        staticRequested: boolean;
        staticCommitted: boolean;
        cutoff: boolean;
        keyError?: Error;
    } | undefined>(undefined);
    const latestSnapshot = useRef<GifPreviewSnapshot>({ status: "queued" });
    const mediaHostRef = useRef<HTMLDivElement>(null);
    const previewHostRef = useRef<HTMLDivElement>(null);
    const leaseRef = useRef<GifPreviewLease | undefined>(undefined);
    const commitStaticRef = useRef<(snapshot: GifPreviewSnapshot, cutoff: boolean) => void>(() => {});
    const visibleRef = useRef(false);
    const currentView = view?.generation === generation ? view : undefined;
    const snapshot = currentView?.snapshot;
    const readyAt = snapshot ? getReadyAt(snapshot) : undefined;
    const mediaReady = snapshot?.status === "ready" && readyAt !== undefined;
    const frameBlob = snapshot?.frame?.blob;
    const previewMode = getGifGridPreviewMode(
        snapshot?.startedAt,
        readyAt,
        performance.now(),
        !!frameBlob,
        currentView?.staticRequested ?? false,
        !!(currentView?.staticCommitted || snapshot?.staticCommitted),
        !!snapshot?.captureUnavailable,
    );
    const frameUrl = usePreviewFrameUrl(frameBlob);
    const showMedia = !!snapshot?.element &&
        snapshot.status !== "error" &&
        snapshot.mediaOwner !== "selected" &&
        mediaReady &&
        (previewMode === "media" || previewMode === "compatibility");
    const showFrame = !showMedia && !!frameBlob && !!frameUrl;

    useEffect(() => {
        const element = snapshot?.element;
        if (!element) return;
        element.setAttribute("aria-label", gif.title);
        if (element instanceof HTMLImageElement) element.alt = gif.title;
    }, [gif.title, snapshot?.element]);

    useEffect(() => {
        const host = previewHostRef.current;
        if (!host) return;
        const stopObserving = observePreviewVisibility(host, visible => {
            visibleRef.current = visible;
            leaseRef.current?.setPriority(visible ? "visible" : "grid");
        });
        return () => {
            stopObserving();
            visibleRef.current = false;
            leaseRef.current?.setPriority("grid");
        };
    }, [generation]);

    useEffect(() => {
        if (
            !frameBlob ||
            !frameUrl ||
            !currentView?.staticRequested ||
            currentView.staticCommitted
        )
            return;

        const frameId = requestAnimationFrame(() => {
            commitStaticRef.current(latestSnapshot.current, false);
        });
        return () => cancelAnimationFrame(frameId);
    }, [currentView?.staticCommitted, currentView?.staticRequested, frameBlob, frameUrl]);

    useEffect(() => {
        let cancelled = false;
        let staticRequested = false;
        let staticCommitted = false;
        let lease: GifPreviewLease | undefined;
        let unsubscribe = () => {};
        let detachMedia = () => {};
        let staticTimer: number | undefined;
        let safetyTimer: number | undefined;
        let deadlinesStarted = false;

        latestSnapshot.current = { status: "queued" };

        const stopTimers = () => {
            if (staticTimer !== undefined) window.clearTimeout(staticTimer);
            if (safetyTimer !== undefined) window.clearTimeout(safetyTimer);
        };

        const commitStatic = (lastSnapshot: GifPreviewSnapshot, cutoff: boolean) => {
            if (cancelled || staticCommitted) return;
            staticRequested = true;
            staticCommitted = true;
            stopTimers();
            unsubscribe();
            const currentLease = lease;
            lease = undefined;
            if (leaseRef.current === currentLease)
                leaseRef.current = undefined;
            currentLease?.release(cutoff ? "timeout" : "static");
            setView({
                generation,
                snapshot: {
                    ...lastSnapshot,
                    element: undefined,
                    staticCommitted: true,
                },
                staticRequested: true,
                staticCommitted: true,
                cutoff,
            });
        };
        commitStaticRef.current = commitStatic;

        const requestStatic = (lastSnapshot: GifPreviewSnapshot) => {
            if (cancelled || staticRequested || staticCommitted) return;
            staticRequested = true;
            setView(current => {
                if (current?.generation === generation && current.staticCommitted)
                    return current;
                return {
                    generation,
                    snapshot: lastSnapshot,
                    staticRequested: true,
                    staticCommitted: false,
                    cutoff: false,
                };
            });
        };

        const publishSnapshot = (next: GifPreviewSnapshot) => {
            if (cancelled || staticCommitted) return;
            latestSnapshot.current = next;
            const { startedAt } = next;
            const readyAt = getReadyAt(next);
            if (startedAt !== undefined && !deadlinesStarted) {
                deadlinesStarted = true;
                staticTimer = window.setTimeout(() => {
                    if (cancelled || staticCommitted) return;
                    const latest = latestSnapshot.current;
                    const latestReadyAt = getReadyAt(latest);
                    const compatibilityReady = latest.captureUnavailable &&
                        latestReadyAt !== undefined &&
                        !latest.frame;
                    if (
                        latest.startedAt !== undefined &&
                        latestReadyAt !== undefined &&
                        latestReadyAt - latest.startedAt < GRID_STATIC_PREVIEW_THRESHOLD_MS
                    )
                        return;
                    if (!compatibilityReady) requestStatic(latest);
                }, Math.max(0, startedAt + GRID_STATIC_PREVIEW_THRESHOLD_MS - performance.now()));
                safetyTimer = window.setTimeout(() => {
                    if (cancelled || staticCommitted) return;
                    const latest = latestSnapshot.current;
                    const latestReadyAt = getReadyAt(latest);
                    const compatibilityReady = latest.captureUnavailable &&
                        latestReadyAt !== undefined &&
                        !latest.frame;
                    if (
                        latest.startedAt !== undefined &&
                        latestReadyAt !== undefined &&
                        latestReadyAt - latest.startedAt < GRID_STATIC_PREVIEW_THRESHOLD_MS
                    )
                        return;
                    if (!compatibilityReady)
                        commitStatic(latest, true);
                }, Math.max(0, startedAt + getGifGridMaxLoadMs() - performance.now()));
            }

            if (next.staticCommitted) {
                commitStatic(next, !next.frame);
                return;
            }

            const readyBeforeDeadline = startedAt !== undefined &&
                readyAt !== undefined &&
                readyAt - startedAt < GRID_STATIC_PREVIEW_THRESHOLD_MS;
            const compatibilityReady = !!next.captureUnavailable &&
                readyAt !== undefined &&
                !next.frame;
            if (
                startedAt !== undefined &&
                !readyBeforeDeadline &&
                !compatibilityReady &&
                performance.now() - startedAt >= GRID_STATIC_PREVIEW_THRESHOLD_MS
            )
                requestStatic(next);

            if (
                next.status === "error" &&
                startedAt !== undefined &&
                performance.now() - startedAt >= GRID_STATIC_PREVIEW_THRESHOLD_MS
            ) {
                commitStatic(next, !next.frame);
                return;
            }

            setView(current => {
                const previous = current?.generation === generation ? current.snapshot : undefined;
                const nextStaticRequested = compatibilityReady
                    ? false
                    : staticRequested || (current?.generation === generation && current.staticRequested);
                if (
                    samePreviewSnapshot(previous, next) &&
                    current?.staticRequested === nextStaticRequested
                )
                    return current;
                return {
                    generation,
                    snapshot: next,
                    staticRequested: nextStaticRequested,
                    staticCommitted: false,
                    cutoff: false,
                };
            });
        };

        if (!accountId || !sources.length) {
            setView({
                generation,
                snapshot: { status: "error", error: new Error("The media preview source is unavailable.") },
                staticRequested: false,
                staticCommitted: false,
                cutoff: false,
            });
            return;
        }

        void Promise.resolve().then(() => getPreviewKey(accountId, gif, sourceKinds)).then(key => {
            if (cancelled) return;
            lease = acquireGifPreview({
                key,
                url: sources[0],
                fallbackUrls: sources.slice(1),
                fallbackKinds: sourceKinds.slice(1),
                kind,
                priority: visibleRef.current ? "visible" : "grid",
            });
            leaseRef.current = lease;
            const host = mediaHostRef.current;
            if (host)
                detachMedia = lease.attachMedia(
                    host,
                    "vc-gif-vault-preview vc-gif-vault-previewCompact vc-gif-vault-gridPreviewMedia",
                );
            unsubscribe = lease.subscribe(publishSnapshot);
        }).catch(error => {
            if (cancelled) return;
            logger.error("Failed to create a scoped GIF preview session key", error);
            setView({
                generation,
                snapshot: {
                    status: "error",
                    error: error instanceof Error ? error : new Error("The preview session key could not be created."),
                },
                staticRequested: false,
                staticCommitted: false,
                cutoff: false,
                keyError: error instanceof Error ? error : new Error("The preview session key could not be created."),
            });
        });

        return () => {
            cancelled = true;
            if (commitStaticRef.current === commitStatic)
                commitStaticRef.current = () => {};
            stopTimers();
            unsubscribe();
            detachMedia();
            lease?.release();
            if (leaseRef.current === lease)
                leaseRef.current = undefined;
        };
    }, [accountId, generation, gif.key, kind, sources, sourceKinds]);

    const placeholderText = currentView?.keyError || snapshot?.status === "error"
        ? "GIF unavailable"
        : currentView?.cutoff || (currentView?.staticCommitted && !snapshot?.frame)
            ? "Preview unavailable"
            : "Loading preview…";

    return (
        <div className="vc-gif-vault-gridPreviewHost" ref={previewHostRef}>
            <div
                className="vc-gif-vault-gridPreviewMediaHost"
                ref={mediaHostRef}
                style={{ visibility: showMedia ? "visible" : "hidden" }}
            />
            {showFrame && frameUrl ? (
                <img
                    className="vc-gif-vault-preview vc-gif-vault-previewCompact vc-gif-vault-gridPreviewMedia vc-gif-vault-gridPreviewFrame"
                    src={frameUrl}
                    alt={`${gif.title} preview frame`}
                />
            ) : !showMedia ? (
                <div
                    className="vc-gif-vault-preview vc-gif-vault-previewCompact vc-gif-vault-previewUnavailable vc-gif-vault-gridPreviewPlaceholder"
                    role="img"
                    aria-label={`${gif.title} preview`}
                >
                    {placeholderText}
                </div>
            ) : null}
        </div>
    );
}

export function GifSelectedPreview({
    gif,
    accountId,
}: {
    gif: FavoriteGif;
    accountId?: string;
}) {
    const [resolvedSource, setResolvedSource] = useState<{
        previewUrl: string;
        gifSrc: FavoriteGif["gifSrc"];
        url: string;
    }>();
    const resolvedUrl = resolvedSource?.previewUrl === gif.previewUrl &&
        resolvedSource.gifSrc === gif.gifSrc
        ? resolvedSource.url
        : httpUrl(gif.previewUrl);
    const sourceSet = useMemo(
        () => getPreviewSources(gif, resolvedUrl),
        [gif.key, gif.previewUrl, gif.downloadUrl, gif.url, resolvedUrl],
    );
    const sources = sourceSet.urls;
    const sourceKinds = sourceSet.kinds;
    const kind = sourceKinds[0] ?? "image";
    const generation = useMemo(
        () => ({}),
        [accountId, gif.key, kind, sources, sourceKinds],
    );
    const [view, setView] = useState<{
        generation: object;
        snapshot: GifPreviewSnapshot;
        keyError?: Error;
    }>();
    const mediaHostRef = useRef<HTMLDivElement>(null);
    const currentView = view?.generation === generation ? view : undefined;
    const snapshot = currentView?.snapshot;
    const renderReady = snapshot && getReadyAt(snapshot) !== undefined;
    const showMedia = !!snapshot?.element &&
        snapshot.status === "ready" &&
        snapshot.mediaOwner === "selected" &&
        !!renderReady;
    const frameBlob = showMedia ? undefined : snapshot?.frame?.blob;
    const frameUrl = usePreviewFrameUrl(frameBlob);
    const showFrame = !showMedia && !!frameBlob && !!frameUrl;

    useEffect(() => {
        let cancelled = false;
        if (!gif.gifSrc) return;

        void resolveGifPreviewUrl(gif, () => !cancelled).then(url => {
            if (url)
                setResolvedSource({ previewUrl: gif.previewUrl, gifSrc: gif.gifSrc, url });
        });

        return () => {
            cancelled = true;
        };
    }, [gif.format, gif.key, gif.url, gif.gifSrc, gif.previewUrl]);

    useEffect(() => {
        const element = snapshot?.element;
        if (!element) return;
        element.setAttribute("aria-label", gif.title);
        if (element instanceof HTMLImageElement) element.alt = gif.title;
    }, [gif.title, snapshot?.element]);

    useEffect(() => {
        let cancelled = false;
        let lease: GifPreviewLease | undefined;
        let unsubscribe = () => {};
        let detachMedia = () => {};

        if (!accountId || !sources.length) {
            setView({
                generation,
                snapshot: {
                    status: "error",
                    error: new Error("The media preview source is unavailable."),
                },
                keyError: new Error("The media preview source is unavailable."),
            });
            return;
        }

        void Promise.resolve().then(() => getPreviewKey(accountId, gif, sourceKinds)).then(key => {
            if (cancelled) return;
            lease = acquireGifPreview({
                key,
                url: sources[0],
                fallbackUrls: sources.slice(1),
                fallbackKinds: sourceKinds.slice(1),
                kind,
                priority: "selected",
            });
            lease.updateSources(
                sources[0],
                sources.slice(1),
                kind,
                sourceKinds.slice(1),
            );
            lease.promote();
            const host = mediaHostRef.current;
            if (host)
                detachMedia = lease.attachMedia(
                    host,
                    "vc-gif-vault-preview vc-gif-vault-selectedPreviewMedia",
                );
            unsubscribe = lease.subscribe(snapshot => {
                if (cancelled) return;
                setView(current => {
                    const previous = current?.generation === generation ? current.snapshot : undefined;
                    return samePreviewSnapshot(previous, snapshot)
                        ? current
                        : { generation, snapshot };
                });
            });
        }).catch(error => {
            if (cancelled) return;
            logger.error("Failed to create a scoped selected GIF preview session key", error);
            const keyError = error instanceof Error
                ? error
                : new Error("The selected preview session key could not be created.");
            setView({
                generation,
                snapshot: { status: "error", error: keyError },
                keyError,
            });
        });

        return () => {
            cancelled = true;
            unsubscribe();
            detachMedia();
            lease?.release();
        };
    }, [accountId, generation, gif.key, kind, sources, sourceKinds]);

    const placeholderText = currentView?.keyError || snapshot?.status === "error"
        ? "GIF unavailable"
        : snapshot?.status === "cancelled"
            ? "Preview unavailable"
            : "Loading preview…";

    return (
        <div className="vc-gif-vault-selectedPreviewHost">
            <div
                className="vc-gif-vault-selectedPreviewMediaHost"
                ref={mediaHostRef}
                style={{ visibility: showMedia ? "visible" : "hidden" }}
            />
            {showFrame && frameUrl ? (
                <img
                    className="vc-gif-vault-preview vc-gif-vault-selectedPreviewMedia vc-gif-vault-selectedPreviewFrame"
                    src={frameUrl}
                    alt={`${gif.title} preview frame`}
                />
            ) : !showMedia ? (
                <div
                    className="vc-gif-vault-preview vc-gif-vault-previewUnavailable vc-gif-vault-selectedPreviewPlaceholder"
                    role="img"
                    aria-label={`${gif.title} preview`}
                >
                    {placeholderText}
                </div>
            ) : null}
        </div>
    );
}

export function GifVaultCard({
    gif,
    accountId,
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
    accountId?: string;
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
                <GifPreview gif={gif} compact accountId={accountId} />
            </button>
            <div className="vc-gif-vault-cardTitleRow">
                {editing ? (
                    <>
                        <TextInput
                            value={titleDraft}
                            onChange={onTitleDraftChange}
                            placeholder="GIF title"
                            maxLength={100}
                            className="vc-gif-vault-titleInput"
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
