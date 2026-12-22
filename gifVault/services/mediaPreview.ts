/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export type GifPreviewMedia = HTMLImageElement | HTMLVideoElement;
export type GifPreviewKind = "image" | "video";
export type GifPreviewPriority = "grid" | "visible" | "selected";
export type GifPreviewStatus = "queued" | "loading" | "ready" | "error" | "cancelled" | "cooldown";

export interface GifPreviewFrame {
    blob: Blob;
    width: number;
    height: number;
    bytes: number;
}

export interface GifPreviewSnapshot {
    status: GifPreviewStatus;
    element?: GifPreviewMedia;
    frame?: GifPreviewFrame;
    mediaOwner?: GifPreviewPriority;
    startedAt?: number;
    firstFrameAt?: number;
    frameAvailableAt?: number;
    imageCompleteAt?: number;
    presentationReadyAt?: number;
    metadataAt?: number;
    videoDataAt?: number;
    canPlayAt?: number;
    playingAt?: number;
    capturePending?: boolean;
    captureUnavailable?: boolean;
    staticCommitted?: boolean;
    captureError?: string;
    playbackError?: Error;
    error?: Error;
}

export const GRID_STATIC_PREVIEW_THRESHOLD_MS = 3_000;
export const GRID_MAX_LOAD_MS = 15_000;

export function getGifGridMaxLoadMs() {
    return Math.max(GRID_MAX_LOAD_MS, GRID_STATIC_PREVIEW_THRESHOLD_MS);
}

export type GifGridPreviewMode = "media" | "frame" | "static-pending" | "static" | "compatibility";

export function getGifGridPreviewMode(
    startedAt: number | undefined,
    readyAt: number | undefined,
    now: number,
    frameAvailable: boolean,
    staticRequested: boolean,
    staticCommitted: boolean,
    captureUnavailable: boolean,
): GifGridPreviewMode {
    const maxLoadMs = getGifGridMaxLoadMs();
    if (staticCommitted) return "static";
    if (
        startedAt !== undefined &&
        readyAt !== undefined &&
        readyAt - startedAt < GRID_STATIC_PREVIEW_THRESHOLD_MS
    )
        return "media";
    if (startedAt === undefined)
        return frameAvailable ? "frame" : "media";
    if (captureUnavailable && readyAt !== undefined)
        return "compatibility";
    if (staticRequested || now - startedAt >= GRID_STATIC_PREVIEW_THRESHOLD_MS)
        return now - startedAt >= maxLoadMs ? "static" : "static-pending";
    return frameAvailable ? "frame" : "media";
}

export interface GifPreviewRequest {
    key: string;
    url: string;
    fallbackUrls?: string[];
    fallbackKinds?: GifPreviewKind[];
    kind: GifPreviewKind;
    priority?: GifPreviewPriority;
}

export interface GifPreviewLease {
    getSnapshot(): GifPreviewSnapshot;
    subscribe(listener: (snapshot: GifPreviewSnapshot) => void): () => void;
    attachMedia(host: HTMLElement, className: string): () => void;
    updateSources(url: string, fallbackUrls: string[], kind: GifPreviewKind, fallbackKinds: GifPreviewKind[]): void;
    setPriority(priority: Exclude<GifPreviewPriority, "selected">): void;
    promote(): void;
    release(reason?: "timeout" | "static"): void;
}

interface CachedFrame extends GifPreviewFrame {
    key: string;
    lastUsedAt: number;
}

interface Session {
    key: string;
    sources: string[];
    sourceKinds: GifPreviewKind[];
    url: string;
    sourceIndex: number;
    kind: GifPreviewKind;
    leases: Map<number, GifPreviewPriority>;
    listeners: Map<number, Set<(snapshot: GifPreviewSnapshot) => void>>;
    mediaHosts: Map<number, { host: HTMLElement; className: string; }>;
    status: GifPreviewStatus;
    element?: GifPreviewMedia;
    frame?: GifPreviewFrame;
    startedAt?: number;
    firstFrameAt?: number;
    frameAvailableAt?: number;
    imageCompleteAt?: number;
    presentationReadyAt?: number;
    metadataAt?: number;
    videoDataAt?: number;
    canPlayAt?: number;
    playingAt?: number;
    capturePending: boolean;
    captureUnavailable: boolean;
    presentationFrame?: number;
    presentationPending: boolean;
    staticCommitted: boolean;
    captureError?: string;
    playbackError?: Error;
    error?: Error;
    corsRetried: boolean;
    captureStarted: boolean;
    active: boolean;
    sourceGeneration: number;
    imagePoll?: number;
    frameCallback?: number;
    videoFramePresentation?: number;
    cooldownTimer?: number;
}

interface Attempt {
    status: "failed" | "cancelled" | "completed" | "static";
    expiresAt: number;
}

const MAX_ACTIVE_LOADS = 3;
const MAX_ACTIVE_GRID_LOADS = 2;
const MAX_QUEUED_LOADS = 8;
const MAX_SESSIONS = 24;
const MAX_FRAME_DIMENSION = 320;
const MAX_FRAME_BYTES = 256 * 1024;
const MAX_CACHED_FRAMES = 32;
const MAX_CACHED_BYTES = 8 * 1024 * 1024;
const CACHE_TTL_MS = 5 * 60_000;
const FAILED_COOLDOWN_MS = 30_000;
const CANCELLED_COOLDOWN_MS = 5_000;
const COMPLETED_COOLDOWN_MS = 2_000;
const IMAGE_CAPTURE_POLL_MS = 200;

const sessions = new Map<string, Session>();
const frameCache = new Map<string, CachedFrame>();
const attempts = new Map<string, Attempt>();
let nextLeaseId = 1;
let cachedBytes = 0;
let queuePublishScheduled = false;

export function getGifVideoPosterUrl(value: unknown) {
    if (typeof value !== "string") return;
    try {
        const url = new URL(value);
        const hostname = url.hostname.toLocaleLowerCase();
        if (
            (url.protocol !== "https:" && url.protocol !== "http:") ||
            (hostname !== "media.discordapp.net" && !hostname.endsWith(".discordapp.net")) ||
            !/\.(?:mp4|webm)$/i.test(url.pathname)
        )
            return;
        url.searchParams.set("format", "webp");
        return url.href;
    } catch {
        return;
    }
}

function snapshot(session: Session): GifPreviewSnapshot {
    return {
        status: session.status,
        element: session.element,
        frame: session.frame,
        mediaOwner: session.leases.size ? getPriority(session) : undefined,
        startedAt: session.startedAt,
        firstFrameAt: session.firstFrameAt,
        frameAvailableAt: session.frameAvailableAt,
        imageCompleteAt: session.imageCompleteAt,
        presentationReadyAt: session.presentationReadyAt,
        metadataAt: session.metadataAt,
        videoDataAt: session.videoDataAt,
        canPlayAt: session.canPlayAt,
        playingAt: session.playingAt,
        capturePending: session.capturePending,
        captureUnavailable: session.captureUnavailable,
        staticCommitted: session.staticCommitted,
        captureError: session.captureError,
        playbackError: session.playbackError,
        error: session.error
    };
}

function publish(session: Session) {
    const state = snapshot(session);
    for (const listeners of session.listeners.values())
        for (const listener of listeners)
            listener(state);
}

function removeCachedFrame(key: string) {
    const frame = frameCache.get(key);
    if (!frame) return;
    frameCache.delete(key);
    cachedBytes -= frame.bytes;
}

function pruneCache() {
    const now = Date.now();
    for (const [key, frame] of frameCache) {
        if (now - frame.lastUsedAt > CACHE_TTL_MS)
            removeCachedFrame(key);
    }

    while (frameCache.size > MAX_CACHED_FRAMES || cachedBytes > MAX_CACHED_BYTES) {
        const oldest = frameCache.keys().next().value as string | undefined;
        if (!oldest) break;
        removeCachedFrame(oldest);
    }
}

function getCachedFrame(key: string) {
    pruneCache();
    const frame = frameCache.get(key);
    if (!frame) return;
    frame.lastUsedAt = Date.now();
    frameCache.delete(key);
    frameCache.set(key, frame);
    return frame;
}

function stopImageCapturePolling(session: Session) {
    if (session.imagePoll === undefined) return;
    window.clearInterval(session.imagePoll);
    session.imagePoll = undefined;
}

function stopMedia(session: Session) {
    if (session.imagePoll !== undefined) {
        window.clearInterval(session.imagePoll);
        session.imagePoll = undefined;
    }
    if (session.presentationFrame !== undefined)
        cancelAnimationFrame(session.presentationFrame);
    session.presentationFrame = undefined;
    if (session.videoFramePresentation !== undefined)
        cancelAnimationFrame(session.videoFramePresentation);
    session.videoFramePresentation = undefined;
    session.presentationPending = false;
    session.capturePending = false;

    const { element } = session;
    if (!element) return;

    if (session.kind === "video") {
        const video = element as HTMLVideoElement;
        if (session.frameCallback !== undefined && typeof video.cancelVideoFrameCallback === "function")
            video.cancelVideoFrameCallback(session.frameCallback);
        session.frameCallback = undefined;
        video.pause();
        video.removeAttribute("src");
        video.load();
    } else {
        element.removeAttribute("src");
    }

    element.remove();
    session.element = undefined;
}

function activeCounts() {
    let active = 0;
    let grid = 0;
    for (const session of sessions.values()) {
        if (!session.active) continue;
        active++;
        if (getPriority(session) !== "selected")
            grid++;
    }
    return { active, grid };
}

function getPriority(session: Session): GifPreviewPriority {
    let highestPriority: GifPreviewPriority = "grid";
    for (const priority of session.leases.values())
        if (priority === "selected")
            return "selected";
        else if (priority === "visible")
            highestPriority = "visible";
    return highestPriority;
}

function getPriorityRank(priority: GifPreviewPriority) {
    switch (priority) {
        case "selected": return 2;
        case "visible": return 1;
        case "grid": return 0;
    }
}

function getMediaOwnerId(session: Session) {
    let firstLeaseId: number | undefined;
    for (const [id, priority] of session.leases) {
        firstLeaseId ??= id;
        if (priority === "selected") return id;
    }
    return firstLeaseId;
}

function syncMediaOwner(session: Session) {
    const { element } = session;
    if (!element) return;

    const ownerId = getMediaOwnerId(session);
    const { mediaHosts } = session;
    const owner = ownerId === undefined ? undefined : mediaHosts.get(ownerId);
    const ownerPriority = ownerId === undefined ? undefined : session.leases.get(ownerId);
    if (!owner || (session.staticCommitted && ownerPriority !== "selected")) {
        element.remove();
        return;
    }

    element.className = owner.className;
    if (element.parentNode !== owner.host)
        owner.host.appendChild(element);
}

function recordAttempt(session: Session, status: Attempt["status"]) {
    const previous = attempts.get(session.key);
    if (previous?.status === "static" && status !== "static") return;
    const duration = status === "failed"
        ? FAILED_COOLDOWN_MS
        : status === "cancelled"
            ? CANCELLED_COOLDOWN_MS
            : status === "static"
                ? Number.POSITIVE_INFINITY
                : COMPLETED_COOLDOWN_MS;
    attempts.set(session.key, { status, expiresAt: Date.now() + duration });
    while (attempts.size > 64)
        attempts.delete(attempts.keys().next().value!);
}

function clearCooldownTimer(session: Session) {
    if (session.cooldownTimer === undefined) return;
    window.clearTimeout(session.cooldownTimer);
    session.cooldownTimer = undefined;
}

function scheduleCooldownRetry(session: Session, expiresAt: number) {
    clearCooldownTimer(session);
    session.cooldownTimer = window.setTimeout(() => {
        session.cooldownTimer = undefined;
        const attempt = attempts.get(session.key);
        if (
            sessions.get(session.key) !== session ||
            !session.leases.size ||
            session.status !== "cooldown" ||
            !attempt ||
            attempt.status === "static"
        )
            return;

        if (attempt.expiresAt > Date.now()) {
            scheduleCooldownRetry(session, attempt.expiresAt);
            return;
        }

        attempts.delete(session.key);
        session.status = "queued";
        session.error = undefined;
        publish(session);
        publishQueue();
    }, Math.max(0, expiresAt - Date.now()));
}

function publishQueue() {
    if (queuePublishScheduled) return;
    queuePublishScheduled = true;
    void Promise.resolve().then(() => {
        queuePublishScheduled = false;
        const queued = Array.from(sessions.values())
            .filter(session => session.status === "queued")
            .sort((a, b) => getPriorityRank(getPriority(b)) - getPriorityRank(getPriority(a)));

        while (queued.length) {
            const { active, grid } = activeCounts();
            if (active >= MAX_ACTIVE_LOADS) break;

            const index = queued.findIndex(session =>
                getPriority(session) === "selected" || grid < MAX_ACTIVE_GRID_LOADS
            );
            if (index < 0) break;
            startSession(queued.splice(index, 1)[0]);
        }
    });
}

function enforceQueueLimit() {
    let queued = Array.from(sessions.values()).filter(session => session.status === "queued");
    while (queued.length > MAX_QUEUED_LOADS) {
        let rejected = queued[0];
        for (let i = 1; i < queued.length; i++) {
            if (getPriorityRank(getPriority(queued[i])) <= getPriorityRank(getPriority(rejected)))
                rejected = queued[i];
        }

        rejected.status = "error";
        rejected.error = new Error("The media preview queue is full.");
        publish(rejected);
        queued = queued.filter(session => session !== rejected);
    }
}

function addFrame(session: Session, frame: GifPreviewFrame) {
    session.frame = frame;
    session.captureUnavailable = false;
    session.captureError = undefined;
    session.frameAvailableAt = performance.now();
    if (frame.bytes <= MAX_FRAME_BYTES) {
        removeCachedFrame(session.key);
        const cached: CachedFrame = { ...frame, key: session.key, lastUsedAt: Date.now() };
        frameCache.set(session.key, cached);
        cachedBytes += cached.bytes;
        pruneCache();
    }
    publish(session);
}

function releaseFinishedSlot(session: Session) {
    if (
        !session.active ||
        (session.status !== "ready" && session.status !== "error") ||
        (session.status === "ready" && session.presentationReadyAt === undefined) ||
        (session.kind === "image" && session.imagePoll !== undefined) ||
        session.capturePending
    )
        return;
    session.active = false;
    publishQueue();
}

function markPresentationReady(
    session: Session,
    element: GifPreviewMedia,
    sourceGeneration: number,
) {
    if (
        session.element !== element ||
        session.sourceGeneration !== sourceGeneration ||
        session.status === "cancelled"
    )
        return;
    session.presentationPending = false;
    const readyAt = session.presentationReadyAt ?? performance.now();
    session.presentationReadyAt = readyAt;
    session.presentationFrame = undefined;
    if (
        session.kind === "image" &&
        !session.frame &&
        !session.captureStarted &&
        !session.capturePending &&
        session.startedAt !== undefined &&
        readyAt - session.startedAt < GRID_STATIC_PREVIEW_THRESHOLD_MS
    ) {
        session.captureStarted = true;
        stopImageCapturePolling(session);
    }
    releaseFinishedSlot(session);
    publish(session);
}

function schedulePresentationReady(
    session: Session,
    element: GifPreviewMedia,
    sourceGeneration: number,
) {
    if (
        session.presentationPending ||
        session.presentationReadyAt !== undefined ||
        session.element !== element
    )
        return;
    session.presentationPending = true;
    session.presentationFrame = requestAnimationFrame(() =>
        markPresentationReady(session, element, sourceGeneration)
    );
}

function capture(session: Session) {
    const { element } = session;
    if (!element || session.captureStarted || session.status === "cancelled")
        return;

    let sourceWidth: number;
    let sourceHeight: number;
    if (session.kind === "image") {
        const { naturalWidth, naturalHeight } = element as HTMLImageElement;
        sourceWidth = naturalWidth;
        sourceHeight = naturalHeight;
    } else {
        const { videoWidth, videoHeight } = element as HTMLVideoElement;
        sourceWidth = videoWidth;
        sourceHeight = videoHeight;
    }
    if (!sourceWidth || !sourceHeight) return;

    const scale = Math.min(1, MAX_FRAME_DIMENSION / sourceWidth, MAX_FRAME_DIMENSION / sourceHeight);
    const width = Math.max(1, Math.round(sourceWidth * scale));
    const height = Math.max(1, Math.round(sourceHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const { sourceGeneration } = session;

    try {
        const context = canvas.getContext("2d");
        if (!context) {
            session.captureStarted = true;
            session.captureUnavailable = true;
            session.captureError = "Canvas context unavailable.";
            stopImageCapturePolling(session);
            releaseFinishedSlot(session);
            publish(session);
            return;
        }
        context.drawImage(element, 0, 0, width, height);
        const { data } = context.getImageData(0, 0, width, height);
        let hasUsablePixel = false;
        for (let pixelIndex = 0; pixelIndex < data.length; pixelIndex += 4) {
            if (
                data[pixelIndex + 3] !== 0 &&
                (data[pixelIndex] !== 0 || data[pixelIndex + 1] !== 0 || data[pixelIndex + 2] !== 0)
            ) {
                hasUsablePixel = true;
                break;
            }
        }

        if (!hasUsablePixel) {
            if (
                session.kind === "image" &&
                session.startedAt !== undefined &&
                performance.now() - session.startedAt >= getGifGridMaxLoadMs()
            ) {
                session.captureStarted = true;
                stopImageCapturePolling(session);
                releaseFinishedSlot(session);
            }
            return;
        }

        if (session.kind === "image") {
            session.firstFrameAt ??= performance.now();
            if (session.imageCompleteAt !== undefined)
                schedulePresentationReady(session, element, sourceGeneration);
        }
        session.captureStarted = true;
        session.capturePending = true;
        stopImageCapturePolling(session);
        canvas.toBlob(blob => {
            if (
                session.status === "cancelled" ||
                session.sourceGeneration !== sourceGeneration ||
                sessions.get(session.key) !== session
            )
                return;
            session.capturePending = false;
            if (!blob || blob.type !== "image/webp" || blob.size > MAX_FRAME_BYTES) {
                session.captureUnavailable = true;
                session.captureError = "A bounded WebP frame could not be created.";
                releaseFinishedSlot(session);
                publish(session);
                return;
            }
            addFrame(session, { blob, width, height, bytes: blob.size });
            releaseFinishedSlot(session);
        }, "image/webp", 0.75);
    } catch (error) {
        if (error instanceof DOMException && error.name === "SecurityError") {
            session.captureStarted = true;
            session.captureUnavailable = true;
            stopImageCapturePolling(session);
            session.captureError = "The media source does not permit safe canvas export.";
            releaseFinishedSlot(session);
            publish(session);
            return;
        }
        if (session.status === "ready") {
            session.captureStarted = true;
            session.captureUnavailable = true;
            session.captureError = error instanceof Error ? error.message : "Frame capture failed.";
            releaseFinishedSlot(session);
            publish(session);
        }
    }
}

function finishLoading(session: Session, status: "ready" | "error", beforePublish?: () => void) {
    if (!session.active && session.status !== "loading") return;
    session.status = status;
    if (status === "error") {
        stopImageCapturePolling(session);
        session.error = new Error("The media preview could not be loaded.");
        recordAttempt(session, "failed");
    } else {
        recordAttempt(session, "completed");
    }
    beforePublish?.();
    releaseFinishedSlot(session);
    publish(session);
    if (!session.active) publishQueue();
}

function retryWithoutCors(session: Session) {
    if (session.corsRetried || !session.element) {
        finishLoading(session, "error");
        return;
    }

    session.corsRetried = true;
    session.captureError = "CORS-mode loading failed; retrying ordinary media loading.";
    session.sourceGeneration++;
    const { captureUnavailable } = session;
    resetSourceReadiness(session);
    session.captureUnavailable = captureUnavailable;
    const { element } = session;
    if (!element) return;

    if (session.kind === "video") {
        const video = element as HTMLVideoElement;
        video.pause();
        if (session.frameCallback !== undefined && typeof video.cancelVideoFrameCallback === "function")
            video.cancelVideoFrameCallback(session.frameCallback);
        session.frameCallback = undefined;
        session.playbackError = undefined;
        video.removeAttribute("src");
        video.load();
        video.crossOrigin = null;
        video.poster = getGifVideoPosterUrl(session.url) ?? "";
        video.src = session.url;
        video.load();
        const { sourceGeneration } = session;
        void video.play().catch(error => {
            if (session.status === "cancelled" || sourceGeneration !== session.sourceGeneration) return;
            session.playbackError = error instanceof Error ? error : new Error("Video playback could not start.");
            publish(session);
        });
    } else {
        element.removeAttribute("src");
        element.crossOrigin = null;
        element.src = session.url;
    }

    publish(session);
}

function resetSourceReadiness(session: Session) {
    session.firstFrameAt = undefined;
    session.imageCompleteAt = undefined;
    session.presentationReadyAt = undefined;
    session.metadataAt = undefined;
    session.videoDataAt = undefined;
    session.canPlayAt = undefined;
    session.playingAt = undefined;
    session.captureUnavailable = false;
    session.capturePending = false;
    session.presentationPending = false;
    session.playbackError = undefined;
    if (session.presentationFrame !== undefined)
        cancelAnimationFrame(session.presentationFrame);
    session.presentationFrame = undefined;
    if (session.videoFramePresentation !== undefined)
        cancelAnimationFrame(session.videoFramePresentation);
    session.videoFramePresentation = undefined;
}

function tryFinishVideo(session: Session, video: HTMLVideoElement) {
    if (session.element !== video || (session.status !== "loading" && session.status !== "ready"))
        return;
    if (session.firstFrameAt === undefined || session.canPlayAt === undefined) return;

    if (session.status === "loading")
        finishLoading(session, "ready", () => capture(session));
    else {
        capture(session);
        publish(session);
    }
    schedulePresentationReady(session, video, session.sourceGeneration);
}

function startSource(session: Session, url: string) {
    const nextKind = session.sourceKinds[session.sourceIndex];
    if (session.sourceIndex > 0) {
        stopMedia(session);
        if (!session.frame) session.captureStarted = false;
        createMediaElement(session, nextKind);
    } else if (!session.element || session.kind !== nextKind) {
        stopMedia(session);
        createMediaElement(session, nextKind);
    }

    const { element } = session;
    if (!element) return;

    if (session.sourceIndex > 0) resetSourceReadiness(session);
    session.url = url;
    session.corsRetried = false;
    session.sourceGeneration++;
    session.captureError = undefined;

    if (session.kind === "video") {
        const video = element as HTMLVideoElement;
        video.pause();
        if (session.frameCallback !== undefined && typeof video.cancelVideoFrameCallback === "function")
            video.cancelVideoFrameCallback(session.frameCallback);
        session.frameCallback = undefined;
        video.removeAttribute("src");
        video.load();
        video.crossOrigin = "anonymous";
        video.poster = getGifVideoPosterUrl(url) ?? "";
        session.startedAt ??= performance.now();
        video.src = url;
        video.load();
        const { sourceGeneration } = session;
        void video.play().catch(error => {
            if (session.status === "cancelled" || sourceGeneration !== session.sourceGeneration) return;
            session.playbackError = error instanceof Error ? error : new Error("Video playback could not start.");
            publish(session);
        });
    } else {
        element.removeAttribute("src");
        element.crossOrigin = "anonymous";
        session.startedAt ??= performance.now();
        element.src = url;
    }

    publish(session);
}

function handleSourceError(session: Session, element: GifPreviewMedia) {
    if (session.status !== "loading" || session.element !== element) return;
    if (!session.corsRetried) {
        retryWithoutCors(session);
        return;
    }

    const nextSource = session.sources[session.sourceIndex + 1];
    if (nextSource) {
        session.sourceIndex++;
        startSource(session, nextSource);
        return;
    }

    finishLoading(session, "error");
}

function attachVideoEvents(session: Session, video: HTMLVideoElement) {
    video.addEventListener("loadedmetadata", () => {
        if (session.element !== video || (session.status !== "loading" && session.status !== "ready")) return;
        session.metadataAt ??= performance.now();
        if (typeof video.requestVideoFrameCallback === "function" && session.frameCallback === undefined) {
            const { sourceGeneration } = session;
            session.frameCallback = video.requestVideoFrameCallback(() => {
                session.frameCallback = undefined;
                if (
                    session.element !== video ||
                    session.status === "cancelled" ||
                    sourceGeneration !== session.sourceGeneration
                )
                    return;
                session.firstFrameAt ??= performance.now();
                capture(session);
                tryFinishVideo(session, video);
            });
        }
        publish(session);
    });

    video.addEventListener("loadeddata", () => {
        if (session.element !== video || (session.status !== "loading" && session.status !== "ready")) return;
        session.videoDataAt ??= performance.now();
        capture(session);
        if (
            typeof video.requestVideoFrameCallback !== "function" &&
            video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
            video.videoWidth > 0 &&
            video.videoHeight > 0 &&
            session.firstFrameAt === undefined &&
            session.videoFramePresentation === undefined
        ) {
            const { sourceGeneration } = session;
            session.videoFramePresentation = requestAnimationFrame(() => {
                session.videoFramePresentation = undefined;
                if (
                    session.element !== video ||
                    session.sourceGeneration !== sourceGeneration ||
                    session.status === "cancelled"
                )
                    return;
                session.firstFrameAt ??= performance.now();
                capture(session);
                tryFinishVideo(session, video);
            });
        }
        tryFinishVideo(session, video);
        if (session.status !== "ready") publish(session);
    });

    video.addEventListener("canplay", () => {
        if (session.element !== video || (session.status !== "loading" && session.status !== "ready")) return;
        session.canPlayAt ??= performance.now();
        tryFinishVideo(session, video);
        if (session.status !== "ready") publish(session);
    });

    video.addEventListener("playing", () => {
        if (session.element !== video || (session.status !== "loading" && session.status !== "ready")) return;
        session.playingAt ??= performance.now();
        publish(session);
    });
}

function createMediaElement(session: Session, kind: GifPreviewKind) {
    session.kind = kind;
    const element = session.kind === "video"
        ? document.createElement("video")
        : document.createElement("img");
    element.crossOrigin = "anonymous";
    session.element = element;

    if (session.kind === "video") {
        const video = element as HTMLVideoElement;
        video.preload = "auto";
        video.autoplay = true;
        video.muted = true;
        video.loop = true;
        video.playsInline = true;
        attachVideoEvents(session, video);
        video.addEventListener("error", () => handleSourceError(session, video));
    } else {
        const image = element as HTMLImageElement;
        image.decoding = "async";
        image.addEventListener("load", () => {
            if (session.element !== image || session.status === "cancelled") return;
            const { sourceGeneration } = session;
            session.imageCompleteAt ??= performance.now();
            session.captureUnavailable = false;
            session.captureError = undefined;
            capture(session);
            if (session.status === "loading") {
                finishLoading(session, "ready");
            }
            if (session.frame || session.capturePending)
                schedulePresentationReady(session, image, sourceGeneration);
            if (typeof image.decode !== "function") {
                if (image.naturalWidth > 0 && image.naturalHeight > 0)
                    schedulePresentationReady(session, image, sourceGeneration);
                return;
            }
            void image.decode().then(() => {
                schedulePresentationReady(session, image, sourceGeneration);
            }).catch(error => {
                if (
                    session.element !== image ||
                    session.sourceGeneration !== sourceGeneration ||
                    session.status === "cancelled"
                )
                    return;
                if (session.status !== "error")
                    finishLoading(session, "error");
                session.error = error instanceof Error
                    ? error
                    : new Error("The media image could not be decoded.");
                publish(session);
            });
        });
        image.addEventListener("error", () => handleSourceError(session, image));
        if (!session.captureStarted) {
            session.imagePoll = window.setInterval(() => {
                if (session.element === image) capture(session);
            }, IMAGE_CAPTURE_POLL_MS);
        }
    }

    syncMediaOwner(session);
}

function startSession(session: Session) {
    if (session.status !== "queued" || !session.leases.size) return;
    session.status = "loading";
    session.active = true;
    createMediaElement(session, session.sourceKinds[0]);
    startSource(session, session.url);

    publish(session);
}

function updateSessionSources(
    session: Session,
    url: string,
    fallbackUrls: string[],
    kind: GifPreviewKind,
    fallbackKinds: GifPreviewKind[],
) {
    const sources = [...new Set([url, ...fallbackUrls])];
    if (
        session.sources.length === sources.length &&
        session.sources.every((source, index) => source === sources[index])
    )
        return;

    clearCooldownTimer(session);
    session.status = "queued";
    session.active = false;
    session.sources = sources;
    session.sourceKinds = sources.map((_, index) =>
        index === 0 ? kind : fallbackKinds[index - 1] ?? kind
    );
    session.url = sources[0];
    session.sourceIndex = 0;
    session.corsRetried = false;
    removeCachedFrame(session.key);
    session.frame = undefined;
    session.frameAvailableAt = undefined;
    session.captureStarted = false;
    resetSourceReadiness(session);
    stopMedia(session);
    if (session.staticCommitted && getPriority(session) !== "selected")
        session.status = "cooldown";
    publish(session);
    publishQueue();
}

function makeLease(session: Session, priority: GifPreviewPriority): GifPreviewLease {
    const id = nextLeaseId++;
    session.leases.set(id, priority);
    session.listeners.set(id, new Set());
    syncMediaOwner(session);
    publish(session);

    return {
        getSnapshot: () => snapshot(session),
        subscribe(listener) {
            const listeners = session.listeners.get(id);
            if (!listeners) return () => { };
            listeners.add(listener);
            listener(snapshot(session));
            return () => listeners.delete(listener);
        },
        attachMedia(host, className) {
            if (!session.leases.has(id)) return () => { };
            session.mediaHosts.set(id, { host, className });
            syncMediaOwner(session);
            publish(session);
            return () => {
                if (session.mediaHosts.get(id)?.host !== host) return;
                session.mediaHosts.delete(id);
                syncMediaOwner(session);
                publish(session);
            };
        },
        updateSources(url, fallbackUrls, kind, fallbackKinds) {
            if (!session.leases.has(id)) return;
            updateSessionSources(session, url, fallbackUrls, kind, fallbackKinds);
        },
        setPriority(priority) {
            if (!session.leases.has(id) || session.leases.get(id) === "selected") return;
            const previousPriority = getPriority(session);
            session.leases.set(id, priority);
            if (
                getPriorityRank(getPriority(session)) > getPriorityRank(previousPriority) &&
                session.status === "error" &&
                session.error?.message === "The media preview queue is full."
            ) {
                session.status = "queued";
                session.error = undefined;
            }
            enforceQueueLimit();
            publish(session);
            publishQueue();
        },
        promote() {
            if (!session.leases.has(id)) return;
            session.leases.set(id, "selected");
            if (session.status === "cooldown") {
                clearCooldownTimer(session);
                if (!session.staticCommitted)
                    attempts.delete(session.key);
                session.status = "queued";
                session.error = undefined;
            } else if (session.status === "error" && session.error?.message === "The media preview queue is full.") {
                session.status = "queued";
                session.error = undefined;
            }
            syncMediaOwner(session);
            enforceQueueLimit();
            publish(session);
            publishQueue();
        },
        release(reason) {
            if (!session.leases.delete(id)) return;
            session.listeners.delete(id);
            session.mediaHosts.delete(id);
            if (reason === "timeout" || reason === "static") {
                session.staticCommitted = true;
                recordAttempt(session, "static");
            }
            if (session.leases.size) {
                if (session.staticCommitted && getPriority(session) !== "selected") {
                    session.active = false;
                    session.status = "cooldown";
                    session.error = undefined;
                    stopMedia(session);
                    publish(session);
                    publishQueue();
                    return;
                }
                syncMediaOwner(session);
                publish(session);
                publishQueue();
                return;
            }

            clearCooldownTimer(session);
            if (session.status === "loading" || session.status === "queued") {
                const attempt = attempts.get(session.key);
                if (attempt?.status !== "static")
                    recordAttempt(session, "cancelled");
            }
            session.status = "cancelled";
            session.active = false;
            stopMedia(session);
            session.mediaHosts.clear();
            publish(session);
            if (sessions.get(session.key) === session)
                sessions.delete(session.key);
            publishQueue();
        }
    };
}

export function acquireGifPreview(request: GifPreviewRequest): GifPreviewLease {
    if (!request.key || !request.url)
        throw new Error("A stable preview key and media URL are required.");

    const fallbackUrls = request.fallbackUrls ?? [];
    if (request.fallbackKinds && request.fallbackKinds.length !== fallbackUrls.length)
        throw new Error("Every preview fallback source must have a media kind.");
    const sources: string[] = [];
    const sourceKinds: GifPreviewKind[] = [];
    for (const [index, source] of [request.url, ...fallbackUrls].entries()) {
        if (sources.includes(source)) continue;
        sources.push(source);
        sourceKinds.push(
            index === 0 ? request.kind : request.fallbackKinds?.[index - 1] ?? request.kind,
        );
    }
    let session = sessions.get(request.key);
    if (session && (
        session.sourceKinds[0] !== request.kind ||
        session.sourceKinds.some((kind, index) => kind !== sourceKinds[index])
    )) {
        session.status = "cancelled";
        session.active = false;
        session.frame = undefined;
        stopMedia(session);
        publish(session);
        session.leases.clear();
        session.listeners.clear();
        session.mediaHosts.clear();
        sessions.delete(request.key);
        removeCachedFrame(request.key);
        session = undefined;
    }

    if (
        session?.status === "error" &&
        session.error?.message === "The media preview queue is full." &&
        request.priority === "selected"
    ) {
        session.status = "queued";
        session.error = undefined;
    }

    if (!session) {
        const cachedFrame = getCachedFrame(request.key);
        const attempt = attempts.get(request.key);
        if (attempt && attempt.expiresAt <= Date.now())
            attempts.delete(request.key);
        const currentAttempt = attempts.get(request.key);
        const staticCommitted = currentAttempt?.status === "static";
        const coolingDown = (staticCommitted ||
            (currentAttempt && currentAttempt.expiresAt > Date.now())) &&
            (request.priority ?? "grid") === "grid";

        session = {
            key: request.key,
            sources,
            sourceKinds,
            url: request.url,
            sourceIndex: 0,
            kind: request.kind,
            leases: new Map(),
            listeners: new Map(),
            mediaHosts: new Map(),
            status: coolingDown ? "cooldown" : "queued",
            frame: cachedFrame,
            corsRetried: false,
            captureStarted: !!cachedFrame,
            capturePending: false,
            captureUnavailable: false,
            presentationPending: false,
            staticCommitted,
            active: false,
            sourceGeneration: 0,
        };
        if (sessions.size >= MAX_SESSIONS) {
            session.status = "error";
            session.error = new Error("The media preview session limit has been reached.");
            session.frame = undefined;
        } else {
            sessions.set(request.key, session);
        }

        if (coolingDown)
            session.error = currentAttempt.status === "failed"
                ? new Error("Media loading is temporarily suppressed after a failed attempt.")
                : undefined;
        if (session.status === "cooldown" && currentAttempt && currentAttempt.status !== "static")
            scheduleCooldownRetry(session, currentAttempt.expiresAt);
    }

    const lease = makeLease(session, request.priority ?? "grid");
    enforceQueueLimit();
    publishQueue();
    return lease;
}

export function clearGifPreviewSessions() {
    for (const session of sessions.values()) {
        clearCooldownTimer(session);
        session.status = "cancelled";
        session.active = false;
        session.frame = undefined;
        stopMedia(session);
        publish(session);
        session.leases.clear();
        session.listeners.clear();
        session.mediaHosts.clear();
    }
    sessions.clear();
    frameCache.clear();
    attempts.clear();
    cachedBytes = 0;
}
