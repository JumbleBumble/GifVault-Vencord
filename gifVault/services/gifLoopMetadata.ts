/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export function readGifRepeatCount(bytes: Uint8Array): number | undefined {
    if (
        bytes.length < 13 ||
        !(bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) ||
        !(bytes[3] === 0x38 && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61)
    )
        return;

    function skipSubBlocks(start: number) {
        while (start < bytes.length) {
            const size = bytes[start++];
            if (size === 0) return start;
            if (start + size > bytes.length) return;
            start += size;
        }
    }

    let offset = 13;
    const screenFlags = bytes[10];
    if (screenFlags & 0x80) {
        offset += 3 * (1 << ((screenFlags & 0x07) + 1));
        if (offset > bytes.length) return;
    }

    let repeatCount: number | undefined;
    while (offset < bytes.length) {
        const marker = bytes[offset++];
        if (marker === 0x3b) return repeatCount ?? -1;

        if (marker === 0x21) {
            if (offset >= bytes.length) return;
            const label = bytes[offset++];
            if (label === 0xff) {
                if (offset >= bytes.length) return;
                const identifierLength = bytes[offset++];
                if (offset + identifierLength > bytes.length) return;
                const identifier = String.fromCharCode(
                    ...bytes.subarray(offset, offset + identifierLength),
                );
                offset += identifierLength;
                const application = identifier === "NETSCAPE2.0" || identifier === "ANIMEXTS1.0";
                let extensionRepeat: number | undefined;
                let terminated = false;
                while (offset < bytes.length) {
                    const size = bytes[offset++];
                    if (size === 0) {
                        terminated = true;
                        break;
                    }
                    if (offset + size > bytes.length) return;
                    if (application && size === 3 && bytes[offset] === 1) {
                        const nextRepeat = bytes[offset + 1] | (bytes[offset + 2] << 8);
                        if (extensionRepeat !== undefined && extensionRepeat !== nextRepeat) return;
                        extensionRepeat = nextRepeat;
                    }
                    offset += size;
                }
                if (!terminated) return;
                if (application && extensionRepeat === undefined) return;
                if (extensionRepeat !== undefined) {
                    if (repeatCount !== undefined && repeatCount !== extensionRepeat) return;
                    repeatCount = extensionRepeat;
                }
            } else {
                const nextOffset = skipSubBlocks(offset);
                if (nextOffset === undefined) return;
                offset = nextOffset;
            }
            continue;
        }

        if (marker === 0x2c) {
            if (offset + 9 > bytes.length) return;
            const imageFlags = bytes[offset + 8];
            offset += 9;
            if (imageFlags & 0x80) offset += 3 * (1 << ((imageFlags & 0x07) + 1));
            if (offset >= bytes.length) return;
            offset++;
            const nextOffset = skipSubBlocks(offset);
            if (nextOffset === undefined) return;
            offset = nextOffset;
            continue;
        }

        return;
    }
}
