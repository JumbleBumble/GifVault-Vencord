/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import gifencSource from "file://../../../../node_modules/gifenc/dist/gifenc.js?minify";

import { validateGifBytes } from "../data/media";
import type { GifVaultFfmpegStatus } from "../data/types";
import { logger } from "../logger";
import { Native } from "../nativeApi";
import { readGifRepeatCount } from "./gifLoopMetadata";

type SupportedExtension = "gif" | "png" | "jpg" | "webp" | "avif";

export interface GifValidationMetadata {
    width: number;
    height: number;
    frameCount: number;
    durationMs: number;
    frameDurationsMs: number[];
    repeatCount: number;
    hasTransparency: boolean;
}

export interface MediaCompressionResult {
    status: "compressed" | "unchanged" | "unavailable";
    reason: string;
    bytes?: Uint8Array;
    extension?: "gif" | "webp";
    width?: number;
    height?: number;
    frameCount?: number;
    profile?: string;
    metadata?: GifValidationMetadata;
}

interface WorkerRequest {
    id: number;
    action?: "compress" | "inspect";
    blob: Blob;
    extension: SupportedExtension;
    targetBytes?: number;
}

interface WorkerResponse {
    id: number;
    status: MediaCompressionResult["status"];
    reason: string;
    bytes?: ArrayBuffer;
    extension?: "gif" | "webp";
    width?: number;
    height?: number;
    frameCount?: number;
    metadata?: GifValidationMetadata;
}

type WorkerResult = Omit<WorkerResponse, "id" | "bytes"> & {
    bytes?: Uint8Array;
};

function mediaCompressionWorker(readRepeatCount: (bytes: Uint8Array) => number | undefined) {
    type DecoderFrame = CanvasImageSource & {
        displayWidth: number;
        displayHeight: number;
        duration: number | null;
        close(): void;
    };
    type ImageTrack = {
        frameCount: number;
    };
    type Decoder = {
        tracks: { ready: Promise<void>; selectedTrack: ImageTrack | null };
        decode(options: { frameIndex: number }): Promise<{ image: DecoderFrame }>;
        close(): void;
    };
    type DecoderConstructor = {
        new (options: { data: BufferSource; type: string }): Decoder;
        isTypeSupported(type: string): Promise<boolean>;
    };
    type Encoder = {
        writeFrame(
            indexedPixels: Uint8Array,
            width: number,
            height: number,
            options: {
                palette: number[][];
                repeat: number;
                delay: number;
                dispose: number;
                transparent: boolean;
                transparentIndex: number;
            },
        ): void;
        finish(): void;
        bytes(): Uint8Array;
        bytesView(): Uint8Array;
    };
    type Gifenc = {
        GIFEncoder(): Encoder;
        quantize(
            rgba: Uint8Array | Uint8ClampedArray,
            maxColors: number,
            options: { format: "rgba4444"; oneBitAlpha: true },
        ): number[][];
        applyPalette(
            rgba: Uint8Array | Uint8ClampedArray,
            palette: number[][],
            format: "rgba4444",
        ): Uint8Array;
    };
    type WorkerSelf = typeof self & {
        exports: Gifenc;
        ImageDecoder?: DecoderConstructor;
        OffscreenCanvas?: typeof OffscreenCanvas;
        addEventListener(
            type: "message",
            listener: (event: MessageEvent<WorkerRequest>) => void,
        ): void;
        postMessage(message: WorkerResponse, transfer?: Transferable[]): void;
    };

    const worker = self as unknown as WorkerSelf;
    const MAX_INPUT = 100 * 1024 * 1024;
    const MAX_STATIC_PIXELS_LOCAL = 12_000_000;
    const MAX_FRAME_PIXELS_LOCAL = 8_000_000;
    const MAX_FRAME_COUNT_LOCAL = 200;
    const MAX_TOTAL_WORK_PIXELS_LOCAL = 250_000_000;
    const MAX_GIF_SAMPLE_FRAMES = 8;
    const GIF_SAMPLE_EDGE = 128;
    const GIF_MIN_COLORS = 128;
    const STATIC_MIN_SCALE = 0.75;
    const STATIC_MIN_QUALITY = 0.8;

    const unchanged = (reason: string): WorkerResult => ({
        status: "unchanged",
        reason,
    });

    function postResult(id: number, result: WorkerResult) {
        const { bytes: resultBytes, ...details } = result;
        const response: WorkerResponse = { id, ...details };
        if (resultBytes) {
            const bytes = Uint8Array.from(resultBytes);
            response.bytes = bytes.buffer;
            worker.postMessage(response, [bytes.buffer]);
        } else {
            worker.postMessage(response);
        }
    }

    function readDecoder(data: ArrayBuffer, extension: SupportedExtension) {
        const DecoderCtor = worker.ImageDecoder;
        if (!DecoderCtor) throw new Error("ImageDecoder is unavailable in this Worker.");

        const mime = extension === "jpg" ? "image/jpeg" : `image/${extension}`;
        return (async () => {
            const supported = await DecoderCtor.isTypeSupported(mime);
            if (!supported) throw new Error(`ImageDecoder does not support ${mime}.`);
            const decoder = new DecoderCtor({ data, type: mime });
            await decoder.tracks.ready;
            const track = decoder.tracks.selectedTrack;
            if (!track) {
                decoder.close();
                throw new Error("The media has no decodable image track.");
            }
            return { decoder, track };
        })();
    }

    function drawFrame(
        frame: DecoderFrame,
        width: number,
        height: number,
        canvas: OffscreenCanvas,
        context: OffscreenCanvasRenderingContext2D,
    ) {
        context.clearRect(0, 0, width, height);
        context.drawImage(frame, 0, 0, width, height);
        return context.getImageData(0, 0, width, height);
    }

    async function inspectGif(data: ArrayBuffer, work: { pixels: number }) {
        const repeatCount = readRepeatCount(new Uint8Array(data));
        if (repeatCount === undefined)
            throw new Error("The GIF loop metadata could not be safely parsed.");
        const { decoder, track } = await readDecoder(data, "gif");
        const { frameCount } = track;
        if (!Number.isSafeInteger(frameCount) || frameCount < 1 || frameCount > MAX_FRAME_COUNT_LOCAL) {
            decoder.close();
            throw new Error("The animation frame count is outside the supported range.");
        }

        let canvas: OffscreenCanvas | undefined;
        let context: OffscreenCanvasRenderingContext2D | null = null;
        let width = 0;
        let height = 0;
        let durationMs = 0;
        let hasTransparency = false;
        const frameDurationsMs: number[] = [];
        try {
            for (let frameIndex = 0; frameIndex < frameCount; frameIndex++) {
                const { image } = await decoder.decode({ frameIndex });
                try {
                    if (
                        frameCount > 1 &&
                        (!Number.isFinite(image.duration) ||
                            image.duration! < 10_000 ||
                            image.duration! > 655_350_000)
                    )
                        throw new Error("The animation has an unsupported or missing frame delay.");
                    if (frameIndex === 0) {
                        width = image.displayWidth;
                        height = image.displayHeight;
                        if (
                            !Number.isSafeInteger(width) ||
                            !Number.isSafeInteger(height) ||
                            width < 1 ||
                            height < 1 ||
                            width * height > MAX_FRAME_PIXELS_LOCAL
                        )
                            throw new Error("The animation dimensions exceed the processing limit.");
                        canvas = new worker.OffscreenCanvas!(width, height);
                        context = canvas.getContext("2d", { willReadFrequently: true });
                        if (!context)
                            throw new Error("The Worker cannot create a 2D canvas context.");
                    }
                    if (
                        !Number.isSafeInteger(image.displayWidth) ||
                        !Number.isSafeInteger(image.displayHeight) ||
                        image.displayWidth < 1 ||
                        image.displayHeight < 1 ||
                        image.displayWidth * image.displayHeight > MAX_FRAME_PIXELS_LOCAL
                    )
                        throw new Error("An animation frame exceeds the pixel limit.");
                    work.pixels += image.displayWidth * image.displayHeight;
                    if (work.pixels > MAX_TOTAL_WORK_PIXELS_LOCAL)
                        throw new Error("The animation exceeds the bounded processing-work limit.");
                    if (image.displayWidth !== width || image.displayHeight !== height)
                        throw new Error("The animation contains inconsistent frame dimensions.");
                    const pixels = drawFrame(image, width, height, canvas!, context!);
                    for (let i = 3; i < pixels.data.length; i += 4) {
                        if (pixels.data[i] < 255) {
                            hasTransparency = true;
                            break;
                        }
                    }
                    if (frameCount > 1) {
                        const frameDurationMs = Math.round(image.duration! / 10_000) * 10;
                        frameDurationsMs.push(frameDurationMs);
                        durationMs += frameDurationMs;
                    }
                } finally {
                    image.close();
                }
            }
        } finally {
            decoder.close();
            if (canvas) {
                canvas.width = 1;
                canvas.height = 1;
            }
        }
        return {
            width,
            height,
            frameCount,
            durationMs,
            frameDurationsMs,
            repeatCount,
            hasTransparency,
        } satisfies GifValidationMetadata;
    }

    function resize(width: number, height: number, scale: number) {
        return {
            width: Math.max(1, Math.round(width * scale)),
            height: Math.max(1, Math.round(height * scale)),
        };
    }

    function makePalette(samples: Uint8ClampedArray, maxColors: number) {
        const colors = worker.exports.quantize(samples, maxColors, {
            format: "rgba4444",
            oneBitAlpha: true,
        });
        const opaque = colors.filter((color) => color[3] !== 0).slice(0, maxColors - 1);
        return [[0, 0, 0, 0], ...opaque];
    }

    async function samplePalette(
        data: ArrayBuffer,
        extension: SupportedExtension,
        width: number,
        height: number,
        frameCount: number,
        work: { pixels: number },
    ) {
        const opened = await readDecoder(data, extension);
        const { decoder } = opened;
        const sampleCount = Math.min(frameCount, MAX_GIF_SAMPLE_FRAMES);
        const selected = new Set<number>();
        for (let i = 0; i < sampleCount; i++)
            selected.add(Math.round((i * (frameCount - 1)) / Math.max(1, sampleCount - 1)));

        const sampleBuffer = new Uint8ClampedArray(
            sampleCount * GIF_SAMPLE_EDGE * GIF_SAMPLE_EDGE * 4,
        );
        let sampleOffset = 0;
        try {
            for (const frameIndex of selected) {
                work.pixels += width * height;
                if (work.pixels > MAX_TOTAL_WORK_PIXELS_LOCAL)
                    throw new Error("The animation exceeds the bounded processing-work limit.");
                const { image } = await decoder.decode({ frameIndex });
                try {
                    if (image.displayWidth * image.displayHeight > MAX_FRAME_PIXELS_LOCAL)
                        throw new Error("An animation frame exceeds the pixel limit.");
                    const scale = Math.min(
                        GIF_SAMPLE_EDGE / image.displayWidth,
                        GIF_SAMPLE_EDGE / image.displayHeight,
                    );
                    const sampleSize = resize(image.displayWidth, image.displayHeight, scale);
                    const canvas = new worker.OffscreenCanvas!(sampleSize.width, sampleSize.height);
                    const context = canvas.getContext("2d", { willReadFrequently: true });
                    if (!context) throw new Error("The Worker cannot create a 2D canvas context.");
                    context.imageSmoothingEnabled = false;
                    const pixels = drawFrame(
                        image,
                        sampleSize.width,
                        sampleSize.height,
                        canvas,
                        context,
                    );
                    sampleBuffer.set(pixels.data, sampleOffset);
                    sampleOffset += pixels.data.length;
                    canvas.width = 1;
                    canvas.height = 1;
                } finally {
                    image.close();
                }
            }
        } finally {
            decoder.close();
        }

        return sampleBuffer.subarray(0, sampleOffset);
    }

    async function encodeGifAttempt(
        data: ArrayBuffer,
        extension: SupportedExtension,
        originalWidth: number,
        originalHeight: number,
        frameCount: number,
        palette: number[][],
        repeatCount: number,
        scale: number,
        work: { pixels: number },
        inputSize: number,
    ) {
        const { width, height } = resize(originalWidth, originalHeight, scale);
        const canvas = new worker.OffscreenCanvas!(width, height);
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (!context) throw new Error("The Worker cannot create a 2D canvas context.");

        const opened = await readDecoder(data, extension);
        const { decoder } = opened;
        const encoder = worker.exports.GIFEncoder();
        const durations: number[] = [];
        let hasTransparency = false;
        try {
            for (let frameIndex = 0; frameIndex < frameCount; frameIndex++) {
                work.pixels += width * height;
                if (work.pixels > MAX_TOTAL_WORK_PIXELS_LOCAL)
                    throw new Error("The animation exceeds the bounded processing-work limit.");
                const { image } = await decoder.decode({ frameIndex });
                try {
                    if (
                        !Number.isFinite(image.duration) ||
                        image.duration! < 10_000 ||
                        image.duration! > 655_350_000
                    )
                        throw new Error("The animation has an unsupported or missing frame delay.");
                    const pixels = drawFrame(image, width, height, canvas, context);
                    for (let i = 3; i < pixels.data.length; i += 4) {
                        if (pixels.data[i] < 128) {
                            hasTransparency = true;
                            break;
                        }
                    }
                    const indexed = worker.exports.applyPalette(pixels.data, palette, "rgba4444");
                    durations.push(image.duration!);
                    encoder.writeFrame(indexed, width, height, {
                        palette,
                        repeat: repeatCount,
                        delay: image.duration! / 1000,
                        dispose: 2,
                        transparent: true,
                        transparentIndex: 0,
                    });
                    if (encoder.bytesView().byteLength > inputSize) return;
                } finally {
                    image.close();
                }
            }
            encoder.finish();
            const bytes = encoder.bytes();
            return {
                bytes,
                width,
                height,
                frameCount,
                durations,
                hasTransparency,
                complete: bytes.byteLength <= inputSize,
            };
        } finally {
            decoder.close();
            canvas.width = 1;
            canvas.height = 1;
        }
    }

    async function validateGifOutput(
        bytes: Uint8Array,
        width: number,
        height: number,
        durations: number[],
        expectedRepeatCount: number,
        expectedTransparency: boolean,
        work: { pixels: number },
    ) {
        if (readRepeatCount(bytes) !== expectedRepeatCount) return false;
        const decoder = new worker.ImageDecoder!({ data: bytes, type: "image/gif" });
        const canvas = new worker.OffscreenCanvas!(width, height);
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (!context) {
            decoder.close();
            return false;
        }
        try {
            await decoder.tracks.ready;
            const track = decoder.tracks.selectedTrack;
            if (!track || track.frameCount !== durations.length) return false;

            let hasTransparency = false;
            for (let frameIndex = 0; frameIndex < durations.length; frameIndex++) {
                work.pixels += width * height;
                if (work.pixels > MAX_TOTAL_WORK_PIXELS_LOCAL)
                    throw new Error("The animation exceeds the bounded processing-work limit.");
                const { image } = await decoder.decode({ frameIndex });
                try {
                    if (image.displayWidth !== width || image.displayHeight !== height)
                        return false;
                    const expectedDuration = Math.round(durations[frameIndex] / 10_000) * 10_000;
                    if (
                        image.duration === null ||
                        Math.abs(image.duration - expectedDuration) > 5_000
                    )
                        return false;
                    if (!hasTransparency) {
                        const pixels = drawFrame(image, width, height, canvas, context);
                        for (let i = 3; i < pixels.data.length; i += 4) {
                            if (pixels.data[i] < 128) {
                                hasTransparency = true;
                                break;
                            }
                        }
                    }
                } finally {
                    image.close();
                }
            }
            return !expectedTransparency || hasTransparency;
        } finally {
            decoder.close();
            canvas.width = 1;
            canvas.height = 1;
        }
    }

    async function compressGif(
        data: ArrayBuffer,
        extension: SupportedExtension,
        targetBytes: number,
        repeatCount: number,
    ) {
        if (!worker.OffscreenCanvas)
            return unchanged("OffscreenCanvas is unavailable in this Worker.");
        const initial = await readDecoder(data, extension);
        const { decoder, track } = initial;
        const { frameCount } = track;
        let width: number;
        let height: number;
        try {
            const { image } = await decoder.decode({ frameIndex: 0 });
            width = image.displayWidth;
            height = image.displayHeight;
            image.close();
        } finally {
            decoder.close();
        }

        if (
            !Number.isSafeInteger(width) ||
            !Number.isSafeInteger(height) ||
            width < 1 ||
            height < 1 ||
            width * height > MAX_FRAME_PIXELS_LOCAL
        )
            return unchanged("The animation dimensions exceed the processing limit.");
        if (
            !Number.isSafeInteger(frameCount) ||
            frameCount < 2 ||
            frameCount > MAX_FRAME_COUNT_LOCAL
        )
            return unchanged("The animation frame count is outside the supported range.");

        const work = { pixels: 0 };
        const samples = await samplePalette(data, extension, width, height, frameCount, work);
        const palette256 = makePalette(samples, 256);
        const first = await encodeGifAttempt(
            data,
            extension,
            width,
            height,
            frameCount,
            palette256,
            repeatCount,
            1,
            work,
            data.byteLength,
        );
        if (!first?.complete)
            return unchanged("The animation could not be encoded within the bounded input size.");
        if (
            first.bytes.byteLength < data.byteLength &&
            first.bytes.byteLength <= targetBytes &&
            (await validateGifOutput(
                first.bytes,
                first.width,
                first.height,
                first.durations,
                repeatCount,
                first.hasTransparency,
                work,
            ))
        )
            return {
                status: "compressed" as const,
                reason: "GIF palette optimized.",
                bytes: first.bytes,
                extension: "gif" as const,
                width: first.width,
                height: first.height,
                frameCount,
            };

        const palette128 = makePalette(samples, GIF_MIN_COLORS);
        const second = await encodeGifAttempt(
            data,
            extension,
            width,
            height,
            frameCount,
            palette128,
            repeatCount,
            1,
            work,
            data.byteLength,
        );
        if (!second?.complete)
            return unchanged("The animation could not be encoded within the bounded input size.");
        if (
            second.bytes.byteLength < data.byteLength &&
            second.bytes.byteLength <= targetBytes &&
            (await validateGifOutput(
                second.bytes,
                second.width,
                second.height,
                second.durations,
                repeatCount,
                second.hasTransparency,
                work,
            ))
        )
            return {
                status: "compressed" as const,
                reason: "GIF palette optimized.",
                bytes: second.bytes,
                extension: "gif" as const,
                width: second.width,
                height: second.height,
                frameCount,
            };

        const scale = Math.max(
            0.75,
            Math.min(0.95, Math.sqrt(targetBytes / second.bytes.byteLength) * 0.97),
        );
        if (scale >= 0.999)
            return unchanged(
                "The animation does not meet the target without further quality loss.",
            );
        const resized = await encodeGifAttempt(
            data,
            extension,
            width,
            height,
            frameCount,
            palette128,
            repeatCount,
            scale,
            work,
            data.byteLength,
        );
        if (
            !resized?.complete ||
            resized.bytes.byteLength >= data.byteLength ||
            resized.bytes.byteLength > targetBytes
        )
            return unchanged("The animation cannot meet the target within the quality limits.");
        if (
            !(await validateGifOutput(
                resized.bytes,
                resized.width,
                resized.height,
                resized.durations,
                repeatCount,
                resized.hasTransparency,
                work,
            ))
        )
            return unchanged("The GIF output did not preserve its animation metadata.");
        return {
            status: "compressed" as const,
            reason: "GIF palette optimized and proportionally resized.",
            bytes: resized.bytes,
            extension: "gif" as const,
            width: resized.width,
            height: resized.height,
            frameCount,
        };
    }

    async function makeWebp(
        data: ArrayBuffer,
        extension: SupportedExtension,
        width: number,
        height: number,
        quality: number,
    ) {
        const canvas = new worker.OffscreenCanvas!(width, height);
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (!context) throw new Error("The Worker cannot create a 2D canvas context.");
        const { decoder, track } = await readDecoder(data, extension);
        try {
            if (track.frameCount !== 1) return;
            const { image } = await decoder.decode({ frameIndex: 0 });
            try {
                drawFrame(image, width, height, canvas, context);
                return await canvas.convertToBlob({ type: "image/webp", quality });
            } finally {
                image.close();
            }
        } finally {
            decoder.close();
            canvas.width = 1;
            canvas.height = 1;
        }
    }

    async function compressStaticImage(
        data: ArrayBuffer,
        extension: SupportedExtension,
        targetBytes: number,
    ) {
        if (!worker.OffscreenCanvas)
            return unchanged("OffscreenCanvas is unavailable in this Worker.");
        const opened = await readDecoder(data, extension);
        const { decoder, track } = opened;
        const { frameCount } = track;
        let width: number;
        let height: number;
        try {
            const { image } = await decoder.decode({ frameIndex: 0 });
            width = image.displayWidth;
            height = image.displayHeight;
            image.close();
        } finally {
            decoder.close();
        }
        if (frameCount !== 1) return unchanged("Animated non-GIF media is not converted.");
        if (
            !Number.isSafeInteger(width) ||
            !Number.isSafeInteger(height) ||
            width < 1 ||
            height < 1 ||
            width * height > MAX_STATIC_PIXELS_LOCAL
        )
            return unchanged("The image dimensions exceed the processing limit.");

        if (!(await worker.ImageDecoder!.isTypeSupported("image/webp")))
            return unchanged("WebP decoding is unavailable for output validation.");
        let output: Blob | undefined;
        for (const quality of [0.92, 0.86, 0.8]) {
            output = await makeWebp(data, extension, width, height, quality);
            if (!output) return unchanged("The media is not a single-frame image.");
            if (output.size < data.byteLength && output.size <= targetBytes) break;
        }

        let outputWidth = width;
        let outputHeight = height;
        let resized = false;
        if (!output || output.size >= data.byteLength || output.size > targetBytes) {
            const currentSize = output?.size ?? data.byteLength;
            const scale = Math.max(
                STATIC_MIN_SCALE,
                Math.min(0.95, Math.sqrt(targetBytes / currentSize) * 0.97),
            );
            if (scale >= 0.999)
                return unchanged(
                    "The image does not meet the target without further quality loss.",
                );
            const dimensions = resize(width, height, scale);
            output = await makeWebp(
                data,
                extension,
                dimensions.width,
                dimensions.height,
                STATIC_MIN_QUALITY,
            );
            if (!output || output.size >= data.byteLength || output.size > targetBytes)
                return unchanged("The image cannot meet the target within the quality limits.");
            outputWidth = dimensions.width;
            outputHeight = dimensions.height;
            resized = true;
        }

        const outputDecoder = new worker.ImageDecoder!({
            data: await output.arrayBuffer(),
            type: "image/webp",
        });
        try {
            await outputDecoder.tracks.ready;
            const decodedTrack = outputDecoder.tracks.selectedTrack;
            if (!decodedTrack || decodedTrack.frameCount !== 1)
                return unchanged("The WebP output failed dimension validation.");
            const { image } = await outputDecoder.decode({ frameIndex: 0 });
            const validDimensions =
                image.displayWidth === outputWidth && image.displayHeight === outputHeight;
            image.close();
            if (!validDimensions) return unchanged("The WebP output failed dimension validation.");
        } finally {
            outputDecoder.close();
        }

        return {
            status: "compressed" as const,
            reason: resized
                ? "Image converted to WebP and proportionally resized."
                : "Image converted to WebP.",
            bytes: new Uint8Array(await output.arrayBuffer()),
            extension: "webp" as const,
            width: outputWidth,
            height: outputHeight,
            frameCount: 1,
        };
    }

    worker.addEventListener("message", async (event: MessageEvent<WorkerRequest>) => {
        const request = event.data;
        const { extension } = request;
        const action = request.action ?? "compress";
        let mediaBuffer: ArrayBuffer | undefined;
        try {
            if (
                request.blob.size > MAX_INPUT ||
                (action === "compress" &&
                    request.targetBytes !== undefined &&
                    request.blob.size <= request.targetBytes)
            ) {
                postResult(
                    request.id,
                    unchanged(
                        request.blob.size > MAX_INPUT
                            ? "The input exceeds the encoded-size limit."
                            : "The input already meets the selected target.",
                    ),
                );
                return;
            }
            if (
                action === "compress" &&
                (!Number.isSafeInteger(request.targetBytes) ||
                    request.targetBytes! < 1 ||
                    request.targetBytes! > MAX_INPUT)
            ) {
                postResult(request.id, unchanged("The selected target size is invalid."));
                return;
            }
            if (action === "inspect" && request.extension !== "gif") {
                postResult(request.id, unchanged("Only GIF animation metadata can be inspected."));
                return;
            }
            if (!worker.ImageDecoder || !worker.OffscreenCanvas) {
                worker.postMessage({
                    id: request.id,
                    status: "unavailable",
                    reason: "Required image decoding or canvas APIs are unavailable in this Worker.",
                } satisfies WorkerResponse);
                return;
            }

            const data = await request.blob.arrayBuffer();
            mediaBuffer = data;
            if (data.byteLength !== request.blob.size) {
                postResult(request.id, unchanged("Media changed size while being read."));
                return;
            }
            if (action === "inspect") {
                postResult(request.id, {
                    status: "unchanged",
                    reason: "GIF metadata inspected.",
                    metadata: await inspectGif(data, { pixels: 0 }),
                });
                return;
            }
            let result: WorkerResult;
            if (extension === "gif") {
                const { decoder, track } = await readDecoder(data, extension);
                const { frameCount } = track;
                decoder.close();
                if (frameCount === 1) {
                    result = await compressStaticImage(
                        data,
                        extension,
                        request.targetBytes!,
                    );
                } else {
                    const repeatCount = readRepeatCount(new Uint8Array(data));
                    result =
                        repeatCount === undefined
                            ? unchanged("The GIF loop metadata could not be safely parsed.")
                            : await compressGif(
                                  data,
                                  extension,
                                  request.targetBytes!,
                                  repeatCount,
                              );
                }
            } else {
                result = await compressStaticImage(data, extension, request.targetBytes!);
            }
            postResult(request.id, result);
        } catch (error) {
            worker.postMessage({
                id: request.id,
                status: "unchanged",
                reason:
                    error instanceof Error ? error.message : "The media could not be compressed.",
            } satisfies WorkerResponse);
        } finally {
            if (mediaBuffer) new Uint8Array(mediaBuffer).fill(0);
        }
    });
}

function createAbortError() {
    return new DOMException("Media compression was cancelled.", "AbortError");
}

function isSupportedExtension(extension: string): extension is SupportedExtension {
    return (
        extension === "gif" ||
        extension === "png" ||
        extension === "jpg" ||
        extension === "webp" ||
        extension === "avif"
    );
}

export function createMediaCompressor(signal: AbortSignal) {
    let worker: Worker | undefined;
    let workerUrl: string | undefined;
    let ffmpegStatus: Promise<GifVaultFfmpegStatus | undefined> | undefined;
    let nextId = 0;
    let pending:
        | {
              id: number;
              resolve: (result: MediaCompressionResult) => void;
              reject: (error: Error) => void;
              abort: () => void;
          }
        | undefined;
    let disposed = false;

    function disposeWorker() {
        worker?.terminate();
        worker = undefined;
        if (workerUrl) {
            URL.revokeObjectURL(workerUrl);
            workerUrl = undefined;
        }
    }

    function dispose() {
        if (disposed) return;
        disposed = true;
        disposeWorker();
        if (pending) {
            signal.removeEventListener("abort", pending.abort);
            pending.reject(createAbortError());
            pending = undefined;
        }
        signal.removeEventListener("abort", dispose);
    }

    function ensureWorker() {
        if (worker) return worker;
        if (
            typeof Worker === "undefined" ||
            typeof Blob === "undefined" ||
            typeof URL.createObjectURL !== "function"
        )
            return;
        const source = `var exports = {};\n${gifencSource}\n(${mediaCompressionWorker.toString()})(${readGifRepeatCount.toString()});`;
        workerUrl = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
        worker = new Worker(workerUrl);
        worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
            const response = event.data;
            if (!pending || response.id !== pending.id) return;
            const current = pending;
            pending = undefined;
            signal.removeEventListener("abort", current.abort);
            current.resolve({
                status: response.status,
                reason: response.reason,
                bytes: response.bytes ? new Uint8Array(response.bytes) : undefined,
                extension: response.extension,
                width: response.width,
                height: response.height,
                frameCount: response.frameCount,
                metadata: response.metadata,
            });
        };
        worker.onerror = (event) => {
            event.preventDefault();
            if (pending) {
                const current = pending;
                pending = undefined;
                signal.removeEventListener("abort", current.abort);
                current.reject(new Error(event.message || "The media compression Worker failed."));
            }
            disposeWorker();
        };
        return worker;
    }

    signal.addEventListener("abort", dispose, { once: true });

    async function getFfmpegStatus() {
        if (!Native) return;
        ffmpegStatus ??= Native.getFfmpegStatus().catch(error => {
            logger.error("Could not check the GIF Vault FFmpeg installation.", error);
            return undefined;
        });
        return ffmpegStatus;
    }

    async function getCompressionProfile(
        allowFpsReduction = false,
        extension?: SupportedExtension | string,
    ) {
        const status = await getFfmpegStatus();
        const backend =
            extension === "gif" && status?.state === "installed"
                ? `ffmpeg-${status.version}`
                : "worker";
        const fpsMode =
            extension === "gif" && status?.state === "installed" && allowFpsReduction
                ? "fps-opt-in"
                : "fps-preserved";
        return `gif-vault-media-v3-${backend}-static-worker-v2-${fpsMode}`;
    }

    async function requestWorker(
        action: WorkerRequest["action"],
        blob: Blob,
        extension: SupportedExtension,
        targetBytes?: number,
    ): Promise<MediaCompressionResult> {
        if (signal.aborted || disposed) throw createAbortError();
        let activeWorker: Worker | undefined;
        try {
            activeWorker = ensureWorker();
        } catch (error) {
            return {
                status: "unavailable",
                reason:
                    error instanceof Error
                        ? `Blob Worker initialization failed: ${error.message}`
                        : "Blob Worker initialization failed.",
            };
        }
        if (!activeWorker)
            return {
                status: "unavailable",
                reason: "Blob Workers are unavailable in this runtime.",
            };
        if (pending)
            throw new Error("Media compression requests must be processed sequentially.");

        const id = ++nextId;
        return new Promise<MediaCompressionResult>((resolve, reject) => {
            const abort = () => {
                if (!pending || pending.id !== id) return;
                const current = pending;
                pending = undefined;
                disposeWorker();
                current.reject(createAbortError());
            };
            pending = { id, resolve, reject, abort };
            signal.addEventListener("abort", abort, { once: true });
            try {
                activeWorker.postMessage({
                    id,
                    action,
                    blob,
                    extension,
                    targetBytes,
                } satisfies WorkerRequest);
            } catch (error) {
                pending = undefined;
                signal.removeEventListener("abort", abort);
                disposeWorker();
                reject(
                    error instanceof Error
                        ? error
                        : new Error("The compression request could not be sent."),
                );
            }
        });
    }

    async function inspectGif(blob: Blob): Promise<GifValidationMetadata | undefined> {
        const response = await requestWorker("inspect", blob, "gif");
        return response.metadata;
    }

    async function compressGifWithNative(
        blob: Blob,
        targetBytes: number,
        allowFpsReduction: boolean,
        profile: string,
    ): Promise<MediaCompressionResult> {
        const native = Native;
        if (!native) return { status: "unavailable", reason: "The native backend is unavailable." };
        const source = await inspectGif(blob);
        if (!source)
            return {
                status: "unchanged",
                reason: "GIF metadata could not be validated before compression.",
                profile,
            };
        if (source.frameCount === 1) {
            const result = await requestWorker("compress", blob, "gif", targetBytes);
            const workerProfile = await getCompressionProfile(false, "webp");
            return { ...result, profile: workerProfile };
        }
        const sourceBytes = new Uint8Array(await blob.arrayBuffer());
        if (signal.aborted) throw createAbortError();
        if (sourceBytes.byteLength !== blob.size)
            return {
                status: "unchanged",
                reason: "GIF media changed size while being read.",
                profile,
            };

        const operationId = crypto.randomUUID();
        const cancel = () => {
            void native.cancelFfmpegCompression(operationId).catch(error =>
                logger.error("Could not cancel GIF Vault FFmpeg compression.", error),
            );
        };
        signal.addEventListener("abort", cancel, { once: true });
        try {
            let result: Awaited<ReturnType<typeof native.compressGifWithFfmpeg>>;
            try {
                result = await native.compressGifWithFfmpeg(
                    operationId,
                    sourceBytes,
                    targetBytes,
                    allowFpsReduction,
                );
            } finally {
                sourceBytes.fill(0);
            }
            if (signal.aborted) throw createAbortError();
            if (result.status !== "compressed" || !result.bytes)
                return { status: "unchanged", reason: result.reason, profile };
            if (
                result.bytes.byteLength >= blob.size ||
                result.bytes.byteLength > targetBytes ||
                validateGifBytes(result.bytes) !== "gif"
            )
                return {
                    status: "unchanged",
                    reason: "The FFmpeg output failed size or format validation.",
                    profile,
                };

            const metadata = await inspectGif(
                new Blob([Uint8Array.from(result.bytes).buffer], { type: "image/gif" }),
            );
            if (
                !metadata ||
                metadata.repeatCount !== source.repeatCount ||
                metadata.frameCount > source.frameCount ||
                Math.abs(metadata.durationMs - source.durationMs) > Math.max(20, source.durationMs * 0.01) ||
                Math.abs(metadata.width / metadata.height - source.width / source.height) > 0.01 ||
                (source.hasTransparency && !metadata.hasTransparency) ||
                (!allowFpsReduction &&
                    (metadata.frameCount !== source.frameCount ||
                        metadata.frameDurationsMs.some(
                            (duration, index) =>
                                Math.abs(duration - source.frameDurationsMs[index]) > 10,
                        )))
            )
                return {
                    status: "unchanged",
                    reason: "The FFmpeg output did not preserve the source GIF's animation properties.",
                    profile,
                };
            return {
                status: "compressed",
                reason: result.reason,
                bytes: result.bytes,
                extension: "gif",
                width: metadata.width,
                height: metadata.height,
                frameCount: metadata.frameCount,
                metadata,
                profile,
            };
        } catch (error) {
            if (signal.aborted) throw createAbortError();
            logger.error("GIF Vault FFmpeg compression failed; retaining the original GIF.", error);
            return {
                status: "unchanged",
                reason: error instanceof Error ? error.message : "FFmpeg compression failed.",
                profile,
            };
        } finally {
            signal.removeEventListener("abort", cancel);
        }
    }

    return {
        async compress(
            blob: Blob,
            extension: string,
            targetBytes: number,
            options: { allowFpsReduction?: boolean } = {},
        ): Promise<MediaCompressionResult> {
            if (signal.aborted || disposed) throw createAbortError();
            if (!isSupportedExtension(extension))
                return { status: "unchanged", reason: "The media format is unsupported." };
            const allowFpsReduction = options.allowFpsReduction ?? false;
            const profile = await getCompressionProfile(allowFpsReduction, extension);
            if (signal.aborted) throw createAbortError();
            if (blob.size <= targetBytes)
                return {
                    status: "unchanged",
                    reason: "The input already meets the selected target.",
                    profile,
                };

            const status = await getFfmpegStatus();
            if (extension === "gif" && status?.state === "installed")
                return compressGifWithNative(blob, targetBytes, allowFpsReduction, profile);
            const result = await requestWorker("compress", blob, extension, targetBytes);
            return { ...result, profile };
        },
        getCompressionProfile,
        inspectGif,
        dispose,
    };
}
