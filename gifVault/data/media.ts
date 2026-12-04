/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export function validateGifBytes(bytes: Uint8Array, _url?: string, _format?: number) {
    if (!bytes.length)
        throw new Error("The downloaded media is empty.");
    if (bytes.length < 6)
        throw new Error("The downloaded media is too short to be recognized.");

    const ascii = String.fromCharCode(...bytes.subarray(0, 12));
    const isGif = ascii.startsWith("GIF87a") || ascii.startsWith("GIF89a");
    const isPng = bytes[0] === 0x89 && ascii.slice(1, 4) === "PNG";
    const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    const isWebp = ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP";
    const isWebm = bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
    const ftyp = String.fromCharCode(...bytes.subarray(4, Math.min(bytes.length, 32))).includes("ftyp");
    const brandText = String.fromCharCode(...bytes.subarray(8, Math.min(bytes.length, 32)));
    const isAvif = ftyp && (brandText.includes("avif") || brandText.includes("avis"));
    const isMp4 = ftyp && !isAvif &&
        /isom|iso2|mp41|mp42|M4A |M4V |avc1|dash/i.test(brandText);

    if (isGif) return "gif";
    if (isPng) return "png";
    if (isJpeg) return "jpg";
    if (isWebp) return "webp";
    if (isAvif) return "avif";
    if (isMp4) return "mp4";
    if (isWebm) return "webm";
    throw new Error("The downloaded response is not recognizable media.");
}

export async function computeGifSha256(bytes: Uint8Array) {
    const digest = await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes).buffer);
    return [...new Uint8Array(digest)]
        .map(byte => byte.toString(16).padStart(2, "0"))
        .join("");
}

export async function validateRestoreMediaBytes(
    bytes: Uint8Array,
    expectedSize?: number,
    expectedSha256?: string,
) {
    if (expectedSize !== undefined && bytes.byteLength !== expectedSize)
        throw new Error("The restored media size does not match its manifest.");
    const extension = validateGifBytes(bytes);
    if (expectedSha256) {
        const actualSha256 = await computeGifSha256(bytes);
        if (actualSha256.toLocaleLowerCase() !== expectedSha256.toLocaleLowerCase())
            throw new Error("The restored media failed its manifest SHA-256 integrity check.");
    }
    return extension;
}

export async function validateAndHashRestoreMediaBytes(
    bytes: Uint8Array,
    expectedSize?: number,
    expectedSha256?: string,
) {
    if (expectedSize !== undefined && bytes.byteLength !== expectedSize)
        throw new Error("The restored media size does not match its manifest.");
    const extension = validateGifBytes(bytes);
    const sha256 = await computeGifSha256(bytes);
    if (
        expectedSha256 &&
        sha256.toLocaleLowerCase() !== expectedSha256.toLocaleLowerCase()
    ) throw new Error("The restored media failed its manifest SHA-256 integrity check.");
    return { extension, sha256 };
}
