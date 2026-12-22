/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export const DATA_KEY = "GifVault_library";
export const RESTORE_CHANNEL_KEY = "GifVault_restoreChannelId";
export const PREVIEW_MIGRATION_KEY = "GifVault_previewMigrationComplete";
export const SORT_KEY = "GifVault_sortOrder";
export const UNFILED = "Unfiled";
export const ALL = "All";
export const BACKUP_VERSION = 2;
export const LEGACY_BACKUP_VERSION = 1;
export const DEFAULT_OPEN_KEYBIND = "Ctrl+Shift+G";

export const TILE_SIZES = {
    small: { label: "Small", minWidth: 202, rowHeight: 222 },
    medium: { label: "Medium", minWidth: 282, rowHeight: 262 },
    large: { label: "Large", minWidth: 380, rowHeight: 310 },
} as const;

export type GifTileSize = keyof typeof TILE_SIZES;
export type GifSortOrder = "added-oldest" | "added-newest" | "title-asc" | "title-desc";

export interface FavoriteGif {
    key: string;
    title: string;
    url: string;
    downloadUrl?: string;
    previewUrl: string;
    format: number;
    width?: number;
    height?: number;
    gifSrc?: () => unknown;
}

export interface GifLibraryData {
    folders: string[];
    assignments: Record<string, string[]>;
    titleOverrides: Record<string, string>;
    layoutSize: GifTileSize;
    folderIds?: Record<string, string>;
    folderNamesById?: Record<string, string>;
    folderAssignmentsById?: Record<string, string[]>;
}

export interface GifV2Folder {
    id: string;
    name: string;
}

export interface GifV2Library {
    folders: GifV2Folder[];
    assignments: Record<string, string[]>;
    titleOverrides: Record<string, string>;
    layoutSize: GifTileSize;
}

export interface GifFolderManifestFile {
    index: number;
    filename: string;
    key: string;
    title: string;
    folders?: string[];
    folderIds?: string[];
    size?: number;
    sha256?: string;
    mediaFormat?: string;
    width?: number;
    height?: number;
    compressionTargetBytes?: number;
    compressionProfile?: string;
    compressionApplied?: boolean;
    compressionOriginalSize?: number;
}

export interface GifFolderManifest {
    format: "gif-vault-folder-export";
    version: number;
    favoriteGifs?: Record<string, Record<string, unknown>>;
    library?: unknown;
    files?: GifFolderManifestFile[];
}

export interface GifJsonBackup {
    version: number;
    favoriteGifs: Record<string, Record<string, unknown>>;
    library: unknown;
}

export interface GifVaultFfmpegSetupProgress {
    phase:
        | "confirming"
        | "downloading"
        | "verifying"
        | "extracting"
        | "checking"
        | "installing"
        | "removing"
        | "complete"
        | "cancelled"
        | "error";
    receivedBytes?: number;
    totalBytes: number;
    message?: string;
}

export interface GifVaultFfmpegStatus {
    supported: boolean;
    state: "unsupported" | "missing" | "installed" | "invalid";
    version?: string;
    message?: string;
}

export interface GifFolderRestoreProgress {
    completed: number;
    total: number;
    phase:
        | "preparing"
        | "checking"
        | "uploading"
        | "importing"
        | "finalizing"
        | "complete"
        | "cancelled"
        | "error";
}

export interface GifFavoriteCompressionProgress {
    completed: number;
    total: number;
    phase:
        | "preflight"
        | "configuring"
        | "preparing"
        | "downloading"
        | "compressing"
        | "uploading"
        | "replacing"
        | "complete"
        | "cancelled"
        | "error";
    preflightStage?: "resolving" | "checking";
    candidateCount?: number;
    estimatedOriginalBytes?: number;
    unknownOriginalSizes?: number;
    compressed?: number;
    unchanged?: number;
    skipped?: number;
    failed?: number;
    bytesSaved?: number;
    currentTitle?: string;
}

export interface GifFavoritePreviewMigrationProgress {
    completed: number;
    total: number;
    phase:
        | "configuring"
        | "preparing"
        | "downloading"
        | "uploading"
        | "replacing"
        | "complete"
        | "cancelled"
        | "error";
    migrated: number;
    failed: number;
    skipped: number;
    currentTitle?: string;
}

export type GifFolderRestoreSource = "link" | "checkpoint" | "upload";
export type GifFolderRestoreDisposition =
    | "added"
    | "existing"
    | "repaired"
    | "skipped"
    | "missing"
    | "failed"
    | "unknown"
    | "unprocessed";

export interface GifFolderRestoreEntry {
    sourceKey: string;
    source?: GifFolderRestoreSource;
    outcome: GifFolderRestoreDisposition;
    nativeKey?: string;
}

export interface GifFolderRestoreLimitFailureCounts {
    localResourceLimit: number;
    verifiedDiscordLimit: number;
    serverFileSize: number;
}

export interface GifFolderRestoreResult {
    originalTotal: number;
    entries: GifFolderRestoreEntry[];
    sourceCounts: Record<GifFolderRestoreSource | "unclassified", number>;
    limitFailureCounts: GifFolderRestoreLimitFailureCounts;
    existing: number;
    merged: number;
    uploaded: number;
    skipped: number;
    missingMedia: number;
    errors: number;
    unknown: number;
    unprocessed: number;
    cancelled: boolean;
    interrupted: boolean;
    checkpointCleanupFailed: boolean;
    completedWithErrors: boolean;
    added: number;
}

export interface GifFolderRestoreUploadCheckpoint {
    sourceIdentity?: string;
    channelId?: string;
    url?: string;
    proxyUrl?: string;
    name?: string;
    width?: number;
    height?: number;
    messageId?: string;
    attachmentId?: string;
    allocatedAttachmentId?: string;
    publicationNonce?: string;
    sha256?: string;
    status?: "pending" | "uncertain" | "confirmed";
}

export interface GifFolderRestoreCheckpoint {
    channelId?: string;
    completedAt?: number;
    completed?: boolean;
    total?: number;
    uploads?: GifFolderRestoreUploadCheckpoint[];
}

export interface GifFolderFileDirectory {
    kind: "files";
    files: Record<string, File>;
}

export type GifFolderDirectory = FileSystemDirectoryHandle | GifFolderFileDirectory | string;

const MAX_BACKUP_ENTRIES = 50_000;
export const MAX_V2_EXPORT_BYTES = 5 * 1024 * 1024;

export function normalizeGifVaultFilename(filename: string) {
    return filename.normalize("NFKC").toLocaleLowerCase();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeManifestFilename(value: unknown): value is string {
    if (typeof value !== "string") return false;
    const normalized = normalizeGifVaultFilename(value);
    if (
        !value ||
        value === "." ||
        value === ".." ||
        value.length > 255 ||
        value.includes("\0") ||
        value.includes("/") ||
        value.includes("\\") ||
        /[<>:"|?*\u0000-\u001f]/.test(value) ||
        /[. ]$/.test(value)
    )
        return false;
    if (
        normalized === "gif-vault-export.json" ||
        normalized.startsWith(".gif-vault-staging-") ||
        normalized.startsWith(".gif-vault-")
    )
        return false;
    return !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(value);
}

function isHttpUrl(value: unknown) {
    if (typeof value !== "string" || value.length > 8192) return false;
    try {
        const url = new URL(value);
        return url.protocol === "http:" || url.protocol === "https:";
    } catch {
        return false;
    }
}

function validOptionalNumber(value: unknown) {
    return (
        value === undefined ||
        (typeof value === "number" &&
            Number.isFinite(value) &&
            Number.isInteger(value) &&
            value >= 0 &&
            value <= 0xffffffff)
    );
}

function isValidLibrary(value: unknown) {
    if (!isPlainRecord(value)) return false;
    if (!Array.isArray(value.folders) || value.folders.length > 1000) return false;
    if (value.folders.some((folder) => typeof folder !== "string" || folder.length > 100))
        return false;
    if (!isPlainRecord(value.assignments)) return false;
    if (
        Object.entries(value.assignments).some(
            ([key, folders]) =>
                key.length > 8192 ||
                (typeof folders === "string"
                    ? folders.length > 100
                    : !Array.isArray(folders) ||
                      folders.length > 1000 ||
                      folders.some((folder) => typeof folder !== "string" || folder.length > 100)),
        )
    )
        return false;
    if (!isPlainRecord(value.titleOverrides)) return false;
    if (
        Object.entries(value.titleOverrides).some(
            ([key, title]) => key.length > 8192 || typeof title !== "string" || title.length > 500,
        )
    )
        return false;
    if (value.folderIds !== undefined) {
        if (!isPlainRecord(value.folderIds)) return false;
        if (
            Object.entries(value.folderIds).some(
                ([name, id]) =>
                    name.length > 100 ||
                    typeof id !== "string" ||
                    id.length === 0 ||
                    id.length > 100,
            )
        )
            return false;
    }
    if (value.folderNamesById !== undefined) {
        if (!isPlainRecord(value.folderNamesById)) return false;
        if (
            Object.entries(value.folderNamesById).some(
                ([id, name]) =>
                    id.length > 100 ||
                    typeof name !== "string" ||
                    name.length === 0 ||
                    name.length > 100,
            )
        )
            return false;
    }
    if (value.folderAssignmentsById !== undefined) {
        if (!isPlainRecord(value.folderAssignmentsById)) return false;
        if (
            Object.entries(value.folderAssignmentsById).some(
                ([key, ids]) =>
                    key.length > 8192 ||
                    !Array.isArray(ids) ||
                    ids.length > 1000 ||
                    ids.some((id) => typeof id !== "string" || id.length > 100),
            )
        )
            return false;
    }
    if (
        value.layoutSize !== undefined &&
        value.layoutSize !== "small" &&
        value.layoutSize !== "medium" &&
        value.layoutSize !== "large"
    )
        return false;
    return true;
}

function utf8Length(value: string) {
    return new TextEncoder().encode(value).length;
}

function validFavoriteMap(value: unknown): value is Record<string, Record<string, unknown>> {
    if (!isPlainRecord(value) || Object.keys(value).length > MAX_BACKUP_ENTRIES) return false;
    for (const [key, favorite] of Object.entries(value)) {
        if (
            !key ||
            utf8Length(key) > 8192 ||
            !isPlainRecord(favorite) ||
            !validOptionalNumber(favorite.order) ||
            !validOptionalNumber(favorite.width) ||
            !validOptionalNumber(favorite.height)
        )
            return false;
        for (const field of ["src", "url", "downloadUrl", "previewUrl"]) {
            if (favorite[field] !== undefined && !isHttpUrl(favorite[field])) return false;
        }
        if (
            typeof favorite.format !== "undefined" &&
            (typeof favorite.format !== "number" ||
                !Number.isInteger(favorite.format) ||
                favorite.format < 1 ||
                favorite.format > 2)
        )
            return false;
    }
    return true;
}

function normalizeV2Library(value: unknown): GifLibraryData | undefined {
    if (!isPlainRecord(value)) return;
    if (!Array.isArray(value.folders) || value.folders.length > 1000) return;
    const folders: string[] = [];
    const folderIds: Record<string, string> = Object.create(null);
    const folderNamesById: Record<string, string> = Object.create(null);
    const usedNames = new Set<string>();
    const usedIds = new Set<string>();
    for (const folder of value.folders) {
        if (!isPlainRecord(folder)) return;
        if (
            typeof folder.id !== "string" ||
            !folder.id ||
            utf8Length(folder.id) > 100 ||
            typeof folder.name !== "string" ||
            !folder.name.trim() ||
            utf8Length(folder.name) > 100 ||
            /^(all|unfiled)$/i.test(folder.name.trim())
        )
            return;
        const name = folder.name.trim();
        const nameIdentity = name.toLocaleLowerCase();
        if (usedNames.has(nameIdentity) || usedIds.has(folder.id)) return;
        usedNames.add(nameIdentity);
        usedIds.add(folder.id);
        folders.push(name);
        folderIds[name] = folder.id;
        folderNamesById[folder.id] = name;
    }
    if (!isPlainRecord(value.assignments) || !isPlainRecord(value.titleOverrides)) return;
    if (
        value.layoutSize !== "small" &&
        value.layoutSize !== "medium" &&
        value.layoutSize !== "large"
    )
        return;

    const assignments: Record<string, string[]> = Object.create(null);
    const folderAssignmentsById: Record<string, string[]> = Object.create(null);
    for (const [key, ids] of Object.entries(value.assignments)) {
        if (!key || utf8Length(key) > 8192 || !Array.isArray(ids) || ids.length > 1000) return;
        const validIds = [...new Set(ids)];
        if (validIds.some((id) => typeof id !== "string" || !Object.hasOwn(folderNamesById, id)))
            return;
        folderAssignmentsById[key] = validIds as string[];
        assignments[key] = (validIds as string[])
            .map((id) => folderNamesById[id])
            .filter((name): name is string => typeof name === "string");
    }
    const titleOverrides: Record<string, string> = Object.create(null);
    for (const [key, title] of Object.entries(value.titleOverrides)) {
        if (
            !key ||
            utf8Length(key) > 8192 ||
            typeof title !== "string" ||
            !title.trim() ||
            utf8Length(title) > 500
        )
            return;
        titleOverrides[key] = title;
    }
    return {
        folders,
        assignments,
        titleOverrides,
        layoutSize: value.layoutSize,
        folderIds,
        folderNamesById,
        folderAssignmentsById,
    };
}

function decodeHybridLibrary(value: unknown): GifLibraryData | undefined {
    if (!isValidLibrary(value)) return;
    const legacy = value as GifLibraryData;
    if (!legacy.folders || legacy.folders.length === 0) {
        const titleOverrides: Record<string, string> = Object.create(null);
        for (const [key, title] of Object.entries(legacy.titleOverrides ?? {})) {
            if (typeof title === "string" && title.trim() && utf8Length(title) <= 500)
                titleOverrides[key] = title;
        }
        return {
            folders: [],
            assignments: {},
            titleOverrides,
            layoutSize: legacy.layoutSize ?? "small",
            folderIds: Object.create(null),
            folderNamesById: Object.create(null),
            folderAssignmentsById: Object.create(null),
        };
    }
    const folderAliases = new Map<string, string>();
    const folders: string[] = [];
    const folderIds: Record<string, string> = Object.create(null);
    const folderNamesById: Record<string, string> = Object.create(null);
    const usedIds = new Set<string>();
    for (const rawName of legacy.folders) {
        if (typeof rawName !== "string") return;
        const name = rawName.trim();
        const identity = name.toLocaleLowerCase();
        if (!name || /^(all|unfiled)$/i.test(name) || folderAliases.has(identity)) continue;
        folderAliases.set(identity, name);
        folders.push(name);
    }
    for (const name of folders) {
        const candidates: string[] = [];
        const suppliedId = legacy.folderIds?.[name];
        if (typeof suppliedId === "string") candidates.push(suppliedId);
        if (
            typeof suppliedId === "string" &&
            typeof legacy.folderNamesById?.[suppliedId] === "string" &&
            legacy.folderNamesById[suppliedId].trim().toLocaleLowerCase() !==
                name.toLocaleLowerCase()
        )
            return;
        for (const [id, named] of Object.entries(legacy.folderNamesById ?? {})) {
            if (
                typeof named === "string" &&
                named.trim().toLocaleLowerCase() === name.toLocaleLowerCase()
            )
                candidates.push(id);
        }
        const unique = [...new Set(candidates)];
        if (unique.length > 1) {
            const stable = unique.find((id) => !usedIds.has(id));
            if (!stable) return;
            for (const id of unique) {
                if (
                    id !== stable &&
                    legacy.folderNamesById?.[id] &&
                    legacy.folderNamesById[id].trim().toLocaleLowerCase() !==
                        name.toLocaleLowerCase()
                )
                    return;
            }
        }
        const baseId = unique[0] ?? `folder-${folders.indexOf(name) + 1}`;
        let id = baseId;
        if (!id || usedIds.has(id)) id = `folder-${folders.indexOf(name) + 1}`;
        while (usedIds.has(id)) id = `${id}-normalized`;
        usedIds.add(id);
        folderIds[name] = id;
        folderNamesById[id] = name;
    }

    const assignments: Record<string, string[]> = Object.create(null);
    const folderAssignmentsById: Record<string, string[]> = Object.create(null);
    for (const [key, names] of Object.entries(legacy.assignments ?? {})) {
        const values = typeof names === "string" ? [names] : Array.isArray(names) ? names : [];
        const valid = [
            ...new Set(
                values.flatMap((name) =>
                    typeof name === "string"
                        ? folderAliases.get(name.trim().toLocaleLowerCase())
                            ? [folderAliases.get(name.trim().toLocaleLowerCase())!]
                            : []
                        : [],
                ),
            ),
        ];
        if (valid.length) assignments[key] = valid;
    }
    for (const [key, ids] of Object.entries(legacy.folderAssignmentsById ?? {})) {
        if (!Array.isArray(ids)) continue;
        const valid: string[] = [];
        for (const id of ids) {
            if (typeof id !== "string") continue;
            const name = legacy.folderNamesById?.[id];
            const canonicalName =
                typeof name === "string"
                    ? folderAliases.get(name.trim().toLocaleLowerCase())
                    : undefined;
            const canonicalId = canonicalName ? folderIds[canonicalName] : undefined;
            if (canonicalId) valid.push(canonicalId);
        }
        if (valid.length) folderAssignmentsById[key] = [...new Set(valid)];
    }
    for (const [key, names] of Object.entries(assignments)) {
        const ids = names.map((name) => folderIds[name]).filter((id): id is string => !!id);
        folderAssignmentsById[key] = [...new Set([...(folderAssignmentsById[key] ?? []), ...ids])];
    }
    const titleOverrides: Record<string, string> = Object.create(null);
    for (const [key, title] of Object.entries(legacy.titleOverrides ?? {})) {
        if (typeof title === "string" && title.trim() && utf8Length(title) <= 500)
            titleOverrides[key] = title;
    }
    return {
        folders,
        assignments,
        titleOverrides,
        layoutSize: legacy.layoutSize ?? "small",
        folderIds,
        folderNamesById,
        folderAssignmentsById,
    };
}

export function encodeGifV2Library(library: GifLibraryData): GifV2Library {
    if (
        library.folders.length > 1000 ||
        library.folders.some((folder) => !folder.trim() || utf8Length(folder) > 100)
    )
        throw new Error("The GIF Vault folder metadata cannot be encoded.");
    const folders: GifV2Folder[] = [];
    const usedIds = new Set<string>();
    const usedNames = new Set<string>();
    for (const [index, name] of library.folders.entries()) {
        if (/^(all|unfiled)$/i.test(name.trim()))
            throw new Error("The GIF Vault folder metadata cannot be encoded.");
        const identity = name.trim().toLocaleLowerCase();
        if (usedNames.has(identity))
            throw new Error("The GIF Vault folder metadata contains duplicate names.");
        usedNames.add(identity);
        const id = library.folderIds?.[name] ?? `folder-${index + 1}`;
        if (!id || utf8Length(id) > 100 || usedIds.has(id))
            throw new Error("The GIF Vault folder metadata contains an invalid stable ID.");
        usedIds.add(id);
        folders.push({ id, name: name.trim() });
    }
    const assignments: Record<string, string[]> = Object.create(null);
    for (const [key, names] of Object.entries(library.folderAssignmentsById ?? {})) {
        if (!key || utf8Length(key) > 8192)
            throw new Error("The GIF Vault assignment key is invalid.");
        const ids = [...new Set(names)].filter((id) => usedIds.has(id));
        if (ids.length !== names.length)
            throw new Error("The GIF Vault assignment references an unknown folder.");
        const nameIds = [
            ...new Set(
                (library.assignments[key] ?? []).flatMap((name) =>
                    library.folderIds?.[name] ? [library.folderIds[name]] : [],
                ),
            ),
        ];
        if (nameIds.length && nameIds.some((id) => !ids.includes(id))) {
            throw new Error("The GIF Vault library contains conflicting folder assignments.");
        }
        if (ids.length) assignments[key] = ids;
    }
    for (const [key, names] of Object.entries(library.assignments)) {
        if (Object.hasOwn(assignments, key)) continue;
        const ids = [
            ...new Set(
                names.flatMap((name) => {
                    const id = library.folderIds?.[name];
                    return id && usedIds.has(id) ? [id] : [];
                }),
            ),
        ];
        if (ids.length) assignments[key] = ids;
    }
    const titleOverrides: Record<string, string> = Object.create(null);
    for (const [key, title] of Object.entries(library.titleOverrides)) {
        if (!key || utf8Length(key) > 8192 || !title.trim() || utf8Length(title) > 500)
            throw new Error("The GIF Vault title metadata cannot be encoded.");
        titleOverrides[key] = title;
    }
    return { folders, assignments, titleOverrides, layoutSize: library.layoutSize };
}

export function encodeGifV2Backup(
    favoriteGifs: Record<string, Record<string, unknown>>,
    library: GifLibraryData,
): GifJsonBackup {
    if (!validFavoriteMap(favoriteGifs)) throw new Error("The GIF favorite backup is invalid.");
    return {
        version: BACKUP_VERSION,
        favoriteGifs,
        library: encodeGifV2Library(library),
    };
}

export function encodeGifV2FolderManifest(
    favoriteGifs: Record<string, Record<string, unknown>>,
    library: GifLibraryData,
    files: Array<{
        index: number;
        filename: string;
        key: string;
        title: string;
        size?: number;
        sha256?: string;
        mediaFormat?: string;
        width?: number;
        height?: number;
        compressionTargetBytes?: number;
        compressionProfile?: string;
        compressionApplied?: boolean;
        compressionOriginalSize?: number;
    }> = [],
): Record<string, unknown> {
    if (!validFavoriteMap(favoriteGifs)) throw new Error("The GIF favorite backup is invalid.");
    const encodedLibrary = encodeGifV2Library(library);
    const encodedFiles = files.map((file) => {
        if (!isSafeManifestFilename(file.filename) || utf8Length(file.key) > 8192)
            throw new Error("The GIF folder manifest contains invalid file metadata.");
        const folderIds = [
            ...new Set(
                library.folderAssignmentsById?.[file.key] ??
                    (library.assignments[file.key] ?? [])
                        .map(
                            (name) =>
                                encodedLibrary.folders.find((folder) => folder.name === name)?.id,
                        )
                        .filter((id): id is string => !!id),
            ),
        ];
        return {
            index: file.index,
            filename: file.filename,
            key: file.key,
            title: file.title,
            folderIds,
            ...(file.size !== undefined ? { size: file.size } : {}),
            ...(file.sha256 !== undefined ? { sha256: file.sha256 } : {}),
            ...(file.mediaFormat !== undefined ? { mediaFormat: file.mediaFormat } : {}),
            ...(file.width !== undefined ? { width: file.width } : {}),
            ...(file.height !== undefined ? { height: file.height } : {}),
            ...(file.compressionTargetBytes !== undefined
                ? { compressionTargetBytes: file.compressionTargetBytes }
                : {}),
            ...(file.compressionProfile !== undefined
                ? { compressionProfile: file.compressionProfile }
                : {}),
            ...(file.compressionApplied !== undefined
                ? { compressionApplied: file.compressionApplied }
                : {}),
            ...(file.compressionOriginalSize !== undefined
                ? { compressionOriginalSize: file.compressionOriginalSize }
                : {}),
        };
    });
    return {
        format: "gif-vault-folder-export",
        version: BACKUP_VERSION,
        favoriteGifs,
        library: encodedLibrary,
        files: encodedFiles,
    };
}

export function serializeGifV2Backup(
    favoriteGifs: Record<string, Record<string, unknown>>,
    library: GifLibraryData,
): string {
    const backup = encodeGifV2Backup(favoriteGifs, library);
    const serialized = JSON.stringify(backup, null, 2);
    if (utf8Length(serialized) > MAX_V2_EXPORT_BYTES)
        throw new Error("The GIF Vault JSON backup exceeds the export byte limit.");
    const parsed = parseGifJsonBackup(JSON.parse(serialized));
    if (parsed?.version !== BACKUP_VERSION)
        throw new Error("The GIF Vault JSON backup failed strict canonical-v2 validation.");
    return serialized;
}

export function serializeGifV2FolderManifest(
    favoriteGifs: Record<string, Record<string, unknown>>,
    library: GifLibraryData,
    files: Array<{
        index: number;
        filename: string;
        key: string;
        title: string;
        size?: number;
        sha256?: string;
        mediaFormat?: string;
        width?: number;
        height?: number;
        compressionTargetBytes?: number;
        compressionProfile?: string;
        compressionApplied?: boolean;
        compressionOriginalSize?: number;
    }> = [],
    extra: Record<string, unknown> = {},
): string {
    const manifest = {
        ...encodeGifV2FolderManifest(favoriteGifs, library, files),
        ...extra,
    };
    if (
        !isPlainRecord(manifest.favoriteGifs) ||
        Object.keys(manifest.favoriteGifs).length > MAX_BACKUP_ENTRIES
    )
        throw new Error(
            "The GIF folder manifest favorite metadata exceeds the export entry limit.",
        );
    const serialized = JSON.stringify(manifest, null, 2);
    if (utf8Length(serialized) > MAX_V2_EXPORT_BYTES)
        throw new Error("The GIF folder manifest exceeds the export byte limit.");
    const parsed = parseGifFolderManifest(JSON.parse(serialized));
    if (
        parsed?.version !== BACKUP_VERSION ||
        parsed.format !== "gif-vault-folder-export" ||
        !Array.isArray(parsed.files)
    )
        throw new Error("The GIF folder manifest failed strict canonical-v2 validation.");
    for (const file of parsed.files) {
        if (!file.folderIds || file.folderIds.length > 100)
            throw new Error(
                "The GIF folder manifest contains invalid file-level folder recovery metadata.",
            );
    }
    return serialized;
}

export function isGifFolderManifest(value: unknown): value is GifFolderManifest {
    return parseGifFolderManifest(value) !== undefined;
}

export function decodeGifFolderManifestLibrary(
    value: unknown,
    version: number,
): GifLibraryData | undefined {
    if (version === BACKUP_VERSION) return normalizeV2Library(value);
    if (version === LEGACY_BACKUP_VERSION) return decodeHybridLibrary(value);
}

export function parseGifJsonBackup(value: unknown): GifJsonBackup | undefined {
    if (!isPlainRecord(value) || !validFavoriteMap(value.favoriteGifs)) return;
    if (value.version === BACKUP_VERSION) {
        const library = normalizeV2Library(value.library);
        if (!library) return;
        return {
            version: BACKUP_VERSION,
            favoriteGifs: value.favoriteGifs,
            library,
        };
    }
    if (value.version !== LEGACY_BACKUP_VERSION || !isValidLibrary(value.library)) return;
    const library = decodeHybridLibrary(value.library);
    if (!library) return;
    return {
        version: LEGACY_BACKUP_VERSION,
        favoriteGifs: value.favoriteGifs,
        library,
    };
}

export function parseGifFolderManifest(value: unknown): GifFolderManifest | undefined {
    if (!isPlainRecord(value) || value.format !== "gif-vault-folder-export") return;
    if (value.favoriteGifs !== undefined && !validFavoriteMap(value.favoriteGifs)) return;

    let library: GifLibraryData | undefined;
    if (value.library !== undefined) {
        if (value.version === BACKUP_VERSION) library = normalizeV2Library(value.library);
        else if (value.version === LEGACY_BACKUP_VERSION)
            library = decodeHybridLibrary(value.library);
        if (!library) return;
    }
    if (value.version !== BACKUP_VERSION && value.version !== LEGACY_BACKUP_VERSION) return;

    if (value.files !== undefined) {
        if (!Array.isArray(value.files) || value.files.length > MAX_BACKUP_ENTRIES) return;
        const filenames = new Set<string>();
        const keys = new Set<string>();
        for (const file of value.files) {
            if (!isPlainRecord(file)) return;
            if (
                !Number.isInteger(file.index) ||
                (file.index as number) < 1 ||
                (file.index as number) > MAX_BACKUP_ENTRIES ||
                !isSafeManifestFilename(file.filename) ||
                typeof file.key !== "string" ||
                !file.key ||
                utf8Length(file.key) > 8192 ||
                typeof file.title !== "string" ||
                utf8Length(file.title) > 500 ||
                (file.size !== undefined &&
                    (typeof file.size !== "number" ||
                        !Number.isInteger(file.size) ||
                        file.size < 0 ||
                        file.size > 1024 * 1024 * 1024)) ||
                (file.sha256 !== undefined &&
                    (typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(file.sha256))) ||
                (file.mediaFormat !== undefined &&
                    (typeof file.mediaFormat !== "string" ||
                        !/^[a-z0-9]{1,10}$/i.test(file.mediaFormat))) ||
                (file.width !== undefined &&
                    (typeof file.width !== "number" ||
                        !Number.isInteger(file.width) ||
                        file.width < 1 ||
                        file.width > 0xffffffff)) ||
                (file.height !== undefined &&
                    (typeof file.height !== "number" ||
                        !Number.isInteger(file.height) ||
                        file.height < 1 ||
                        file.height > 0xffffffff)) ||
                (file.compressionTargetBytes !== undefined &&
                    (typeof file.compressionTargetBytes !== "number" ||
                        !Number.isInteger(file.compressionTargetBytes) ||
                        file.compressionTargetBytes < 1024 * 1024 ||
                        file.compressionTargetBytes > 80 * 1024 * 1024)) ||
                (file.compressionApplied !== undefined &&
                    typeof file.compressionApplied !== "boolean") ||
                (file.compressionProfile !== undefined &&
                    (typeof file.compressionProfile !== "string" ||
                        file.compressionProfile.length > 256 ||
                        !/^[a-z0-9._+-]+$/i.test(file.compressionProfile))) ||
                (file.compressionOriginalSize !== undefined &&
                    (typeof file.compressionOriginalSize !== "number" ||
                        !Number.isInteger(file.compressionOriginalSize) ||
                        file.compressionOriginalSize < 0 ||
                        file.compressionOriginalSize > 1024 * 1024 * 1024)) ||
                (file.compressionApplied === true &&
                    (file.compressionTargetBytes === undefined ||
                        file.compressionOriginalSize === undefined ||
                        typeof file.mediaFormat !== "string" ||
                        (file.mediaFormat !== "gif" && file.mediaFormat !== "webp") ||
                        typeof file.width !== "number" ||
                        typeof file.height !== "number" ||
                        file.size === undefined ||
                        file.size > file.compressionTargetBytes ||
                        file.compressionOriginalSize <= file.size)) ||
                (file.compressionTargetBytes !== undefined &&
                    (file.compressionApplied === undefined ||
                        file.compressionOriginalSize === undefined ||
                        file.mediaFormat === undefined ||
                        (file.compressionApplied === false &&
                            file.compressionOriginalSize !== file.size))) ||
                (file.compressionProfile !== undefined &&
                    file.compressionTargetBytes === undefined) ||
                (file.compressionTargetBytes === undefined &&
                    (file.compressionApplied !== undefined ||
                        file.compressionOriginalSize !== undefined))
            )
                return;
            const normalizedFilename = normalizeGifVaultFilename(file.filename);
            if (filenames.has(normalizedFilename) || keys.has(file.key)) return;
            filenames.add(normalizedFilename);
            keys.add(file.key);
            if (value.version === BACKUP_VERSION) {
                if (file.folders !== undefined || file.folderIds === undefined) return;
                if (!Array.isArray(file.folderIds) || file.folderIds.length > 100) return;
                const uniqueFolderIds = [...new Set(file.folderIds)];
                if (
                    uniqueFolderIds.length !== file.folderIds.length ||
                    uniqueFolderIds.some(
                        (id) =>
                            typeof id !== "string" ||
                            !library?.folderIds ||
                            !Object.values(library.folderIds).includes(id),
                    )
                )
                    return;
                const canonicalFolderIds = [
                    ...new Set(
                        library?.folderAssignmentsById?.[file.key] ??
                            (library?.assignments[file.key] ?? [])
                                .map((name) => library?.folderIds?.[name])
                                .filter((id): id is string => typeof id === "string"),
                    ),
                ].sort();
                if (
                    canonicalFolderIds.length &&
                    (canonicalFolderIds.length !== uniqueFolderIds.length ||
                        canonicalFolderIds.some(
                            (id, index) => id !== [...uniqueFolderIds].sort()[index],
                        ))
                )
                    return;
            } else {
                if (
                    file.folders !== undefined &&
                    (!Array.isArray(file.folders) ||
                        file.folders.length > 100 ||
                        file.folders.some(
                            (folder) => typeof folder !== "string" || utf8Length(folder) > 100,
                        ))
                )
                    return;
            }
        }
    }
    return {
        format: "gif-vault-folder-export",
        version: value.version,
        favoriteGifs: value.favoriteGifs as Record<string, Record<string, unknown>> | undefined,
        library: value.library,
        files: value.files as GifFolderManifestFile[] | undefined,
    };
}

export const EMPTY_LIBRARY: GifLibraryData = {
    folders: [],
    assignments: {},
    titleOverrides: {},
    layoutSize: "small",
};

export interface GifFolderExportProgress {
    completed: number;
    total: number;
    phase:
        | "preparing"
        | "downloading"
        | "manifest"
        | "finalizing"
        | "complete"
        | "cancelled"
        | "error";
    failed?: number;
    compressed?: number;
    unchanged?: number;
    bytesSaved?: number;
}

export type WindowWithDirectoryPicker = Window & {
    showDirectoryPicker?: (options?: {
        mode?: "read" | "readwrite";
    }) => Promise<FileSystemDirectoryHandle>;
};

export type FileSystemDirectoryHandleWithPermission = FileSystemDirectoryHandle & {
    requestPermission?: (options?: { mode?: "read" | "readwrite" }) => Promise<PermissionState>;
};
