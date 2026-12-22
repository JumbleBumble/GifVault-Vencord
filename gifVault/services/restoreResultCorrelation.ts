/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { normalizeGifFavoriteKey } from "../data/gifData";
import type { GifFolderRestoreUploadCheckpoint } from "../data/types";

type ImportOutcome = "added" | "existing" | "repaired";

type CorrelatedImportOutcome =
    | { outcome: "failed" }
    | { nativeKey: string; outcome: ImportOutcome };

interface ImportResultMaps {
    keyRemap: ReadonlyMap<string, string>;
    keyOutcomes: ReadonlyMap<string, ImportOutcome>;
}

export function correlateRestoreImportResults(
    importKeyBySource: ReadonlyMap<string, string>,
    importResult: ImportResultMaps,
) {
    const correlated = new Map<string, CorrelatedImportOutcome>();
    const entriesByNativeKey = new Map<
        string,
        Array<{
            sourceKey: string;
            outcome: ImportOutcome;
        }>
    >();

    for (const [sourceKey, importKey] of importKeyBySource) {
        const lookupKey = normalizeGifFavoriteKey(importKey) ?? importKey;
        const nativeKey =
            importResult.keyRemap.get(lookupKey) ?? importResult.keyRemap.get(importKey);
        const outcome =
            importResult.keyOutcomes.get(lookupKey) ?? importResult.keyOutcomes.get(importKey);
        if (!nativeKey || !outcome) {
            correlated.set(sourceKey, { outcome: "failed" });
            continue;
        }

        const group = entriesByNativeKey.get(nativeKey) ?? [];
        group.push({ sourceKey, outcome });
        entriesByNativeKey.set(nativeKey, group);
    }

    for (const [nativeKey, group] of entriesByNativeKey) {
        const primary =
            group.find((entry) => entry.outcome === "added") ??
            group.find((entry) => entry.outcome === "repaired") ??
            group[0];
        for (const entry of group)
            correlated.set(entry.sourceKey, {
                nativeKey,
                outcome: entry === primary ? primary.outcome : "existing",
            });
    }

    return correlated;
}

export function hasRestoreCheckpointForSource(
    uploads: readonly GifFolderRestoreUploadCheckpoint[],
    sourceIdentity: string,
) {
    const normalized = normalizeGifFavoriteKey(sourceIdentity) ?? sourceIdentity;
    return uploads.some(
        (upload) =>
            typeof upload.sourceIdentity === "string" &&
            (normalizeGifFavoriteKey(upload.sourceIdentity) ?? upload.sourceIdentity) ===
                normalized,
    );
}
