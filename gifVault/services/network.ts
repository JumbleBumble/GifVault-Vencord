/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Native } from "../nativeApi";

export const GIF_VAULT_FAKE_USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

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
    const method = typeof init.method === "string" && init.method.toUpperCase() === "HEAD"
        ? "HEAD"
        : "GET";
    const headers = new Headers(init.headers);
    headers.set("User-Agent", GIF_VAULT_FAKE_USER_AGENT);
    const range = headers.get("Range");
    if (Native && method !== undefined) {
        try {
            const nativeResult = await Native.fetchGifRequest({
                url,
                method,
                range: range ?? undefined,
                timeoutMs: timeoutMilliseconds,
                maxBytes: 100 * 1024 * 1024,
            });
            const responseHeaders = new Headers(nativeResult.headers);
            const body = method === "HEAD" ? null : Uint8Array.from(nativeResult.bytes ?? []).buffer;
            return new Response(body, {
                status: nativeResult.status,
                statusText: nativeResult.statusText,
                headers: responseHeaders,
            });
        } catch (error) {
            throwIfGifOperationAborted(signal);
            throw error;
        }
    }
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(signal.reason);
    signal.addEventListener("abort", abortFromCaller, { once: true });
    const timeout = window.setTimeout(
        () => controller.abort(new DOMException("The GIF Vault request timed out.", "TimeoutError")),
        timeoutMilliseconds,
    );
    try {
        return await fetch(url, {
            ...init,
            method,
            headers,
            signal: controller.signal,
        });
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
    const timeoutError = new DOMException("The GIF Vault response timed out.", "TimeoutError");
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const cancelReader = (reason: unknown) => {
        void reader?.cancel(reason).catch(() => {});
    };
    const abortFromCaller = () => {
        controller.abort(signal.reason);
        cancelReader(signal.reason);
    };
    const timeoutAbort = () => {
        controller.abort(timeoutError);
        cancelReader(timeoutError);
    };
    signal.addEventListener("abort", abortFromCaller, { once: true });
    const timeout = window.setTimeout(timeoutAbort, timeoutMilliseconds);
    try {
        if (!response.body || typeof response.body.getReader !== "function") {
            const blobPromise = response.blob();
            const abortPromise = new Promise<never>((_, reject) => {
                const rejectAborted = () => reject(controller.signal.reason);
                if (controller.signal.aborted)
                    rejectAborted();
                else
                    controller.signal.addEventListener("abort", rejectAborted, { once: true });
            });
            return await Promise.race([blobPromise, abortPromise]);
        }

        reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        const readPromise = (async () => {
            while (true) {
                throwIfGifOperationAborted(signal);
                if (controller.signal.aborted)
                    throw controller.signal.reason;
                const { done, value } = await reader!.read();
                if (done) break;
                if (value) {
                    chunks.push(value);
                    size += value.byteLength;
                }
            }
            const bytes = new Uint8Array(size);
            let offset = 0;
            for (const chunk of chunks) {
                bytes.set(chunk, offset);
                offset += chunk.byteLength;
            }
            return new Blob([bytes], { type: response.headers.get("content-type") ?? response.type });
        })();
        const abortPromise = new Promise<never>((_, reject) => {
            const rejectAborted = () => reject(controller.signal.reason);
            if (controller.signal.aborted)
                rejectAborted();
            else
                controller.signal.addEventListener("abort", rejectAborted, { once: true });
        });
        return await Promise.race([readPromise, abortPromise]);
    } finally {
        window.clearTimeout(timeout);
        signal.removeEventListener("abort", abortFromCaller);
        try {
            reader?.releaseLock();
        } catch { }
    }
}

export async function cancelGifResponseBody(response: Response) {
    if (typeof response.body?.cancel === "function") {
        try {
            await response.body.cancel();
        } catch { }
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
            await cancelGifResponseBody(response);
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
