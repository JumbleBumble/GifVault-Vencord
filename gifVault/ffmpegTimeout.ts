/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export const MAX_FFMPEG_INPUT_BYTES = 100 * 1024 * 1024;

const MIN_TIMEOUT_MS = 3 * 60_000;
const MAX_TIMEOUT_MS = 12 * 60_000;

export function getFfmpegTimeoutMs(inputBytes: number) {
    const sizeRatio = Math.min(1, Math.max(0, inputBytes / MAX_FFMPEG_INPUT_BYTES));
    return Math.round(MIN_TIMEOUT_MS + (MAX_TIMEOUT_MS - MIN_TIMEOUT_MS) * sizeRatio);
}
