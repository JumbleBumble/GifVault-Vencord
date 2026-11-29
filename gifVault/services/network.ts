/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export type GifNetworkFailureKind =
    | "cancelled"
    | "timeout"
    | "http"
    | "expired"
    | "temporary"
    | "indeterminate";

export function throwIfGifOperationAborted(signal: AbortSignal) {
    if (signal.aborted)
        throw new DOMException("The GIF Vault operation was cancelled.", "AbortError");
}

export function isGifAbortError(error: unknown) {
    return error instanceof DOMException && error.name === "AbortError";
}

export function isGifTimeoutError(error: unknown) {
    return error instanceof DOMException && error.name === "TimeoutError";
}

export function waitForGifOperation(signal: AbortSignal, milliseconds: number) {
    return new Promise<void>((resolve, reject) => {
        throwIfGifOperationAborted(signal);
        const timeout = window.setTimeout(() => {
            signal.removeEventListener("abort", abort);
            resolve();
        }, milliseconds);
        const abort = () => {
            window.clearTimeout(timeout);
            signal.removeEventListener("abort", abort);
            reject(new DOMException("The GIF Vault operation was cancelled.", "AbortError"));
        };
        signal.addEventListener("abort", abort, { once: true });
    });
}

export async function fetchWithGifTimeout(
    url: string,
    signal: AbortSignal,
    timeoutMilliseconds: number,
    init: RequestInit = {},
) {
    throwIfGifOperationAborted(signal);
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(signal.reason);
    signal.addEventListener("abort", abortFromCaller, { once: true });
    const timeout = window.setTimeout(
        () => controller.abort(new DOMException("The GIF Vault request timed out.", "TimeoutError")),
        timeoutMilliseconds,
    );
    try {
        return await fetch(url, { ...init, signal: controller.signal });
    } finally {
        window.clearTimeout(timeout);
        signal.removeEventListener("abort", abortFromCaller);
    }
}

export async function readResponseBlobWithGifTimeout(
    response: Response,
    signal: AbortSignal,
    timeoutMilliseconds = 60_000,
) {
    throwIfGifOperationAborted(signal);
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(signal.reason);
    signal.addEventListener("abort", abortFromCaller, { once: true });
    const timeout = window.setTimeout(
        () => controller.abort(new DOMException("The GIF Vault response timed out.", "TimeoutError")),
        timeoutMilliseconds,
    );
    try {
        if (typeof response.body?.cancel !== "function")
            return await response.blob();
        return await Promise.race([
            response.blob(),
            new Promise<never>((_, reject) => {
                controller.signal.addEventListener("abort", () => reject(controller.signal.reason), {
                    once: true,
                });
            }),
        ]);
    } finally {
        window.clearTimeout(timeout);
        signal.removeEventListener("abort", abortFromCaller);
    }
}

export function getRetryAfterMilliseconds(response: Response, fallbackMilliseconds: number) {
    const retryAfter = response.headers.get("retry-after");
    if (!retryAfter) return fallbackMilliseconds;
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0)
        return Math.min(seconds * 1000, 60_000);
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date))
        return Math.min(Math.max(date - Date.now(), 0), 60_000);
    return fallbackMilliseconds;
}

export function isTemporaryHttpStatus(status: number) {
    return status === 408 || status === 425 || status === 429 ||
        status === 500 || status === 502 || status === 503 || status === 504;
}

export function classifyGifNetworkError(error: unknown, status?: number): GifNetworkFailureKind {
    if (isGifAbortError(error))
        return "cancelled";
    if (isGifTimeoutError(error))
        return "timeout";
    if (status !== undefined) {
        if (status === 404 || status === 410)
            return "expired";
        if (isTemporaryHttpStatus(status))
            return "temporary";
        return "http";
    }
    if (error instanceof TypeError)
        return "indeterminate";
    return "indeterminate";
}

export async function fetchGifWithRetry(
    url: string,
    signal: AbortSignal,
    timeoutMilliseconds: number,
    init: RequestInit = {},
    maxAttempts = 3,
) {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        throwIfGifOperationAborted(signal);
        try {
            const response = await fetchWithGifTimeout(url, signal, timeoutMilliseconds, init);
            if (!isTemporaryHttpStatus(response.status) || attempt === maxAttempts - 1)
                return response;
            if (typeof response.body?.cancel === "function")
                await response.body.cancel();
            await waitForGifOperation(
                signal,
                getRetryAfterMilliseconds(response, 500 * 2 ** attempt) + Math.floor(Math.random() * 250),
            );
        } catch (error) {
            if (isGifAbortError(error) || isGifTimeoutError(error) || signal.aborted)
                throw error;
            if (attempt === maxAttempts - 1)
                throw error;
            await waitForGifOperation(
                signal,
                300 * 2 ** attempt + Math.floor(Math.random() * 200),
            );
        }
    }
    throw new Error("GIF Vault fetch retry attempts were exhausted.");
}
