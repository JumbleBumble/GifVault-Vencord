/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export const DATA_KEY = "GifVault_library";
export const RESTORE_CHANNEL_KEY = "GifVault_restoreChannelId";
export const SORT_KEY = "GifVault_sortOrder";
export const UNFILED = "Unfiled";
export const BACKUP_VERSION = 1;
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

export interface GifFolderManifestFile {
    index: number;
    filename: string;
    key: string;
    title: string;
    folders: string[];
    size?: number;
    sha256?: string;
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

export interface GifFolderRestoreProgress {
    completed: number;
    total: number;
    phase: "preparing" | "checking" | "uploading" | "importing" | "complete" | "cancelled";
}

export interface GifFolderRestoreResult {
    originalTotal: number;
    reusedLinks: number;
    existing: number;
    merged: number;
    recoveredUploads: number;
    skipped: number;
    missingMedia: number;
    errors: number;
    cancelled: boolean;
    completedWithErrors: boolean;
    added: number;
}

export interface GifFolderRestoreUploadCheckpoint {
    sourceIdentity?: string;
    url?: string;
    proxyUrl?: string;
    name?: string;
    width?: number;
    height?: number;
    messageId?: string;
    attachmentId?: string;
    sha256?: string;
    status: "confirmed";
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

export type GifFolderDirectory =
    | FileSystemDirectoryHandle
    | GifFolderFileDirectory
    | string;

const MAX_BACKUP_ENTRIES = 50_000;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeManifestFilename(value: unknown): value is string {
    if (typeof value !== "string") return false;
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
    ) return false;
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
    return typeof value === "number"
        ? Number.isFinite(value) && value >= 0 && value <= 0xffffffff
        : true;
}

function isValidLibrary(value: unknown) {
    if (!isPlainRecord(value)) return false;
    if (!Array.isArray(value.folders) || value.folders.length > 1000)
        return false;
    if (value.folders.some(folder => typeof folder !== "string" || folder.length > 100))
        return false;
    if (!isPlainRecord(value.assignments))
        return false;
    if (Object.entries(value.assignments).some(([key, folders]) =>
        key.length > 8192 ||
        !Array.isArray(folders) ||
        folders.length > 1000 ||
        folders.some(folder => typeof folder !== "string" || folder.length > 100)
    )) return false;
    if (!isPlainRecord(value.titleOverrides))
        return false;
    if (Object.entries(value.titleOverrides).some(([key, title]) =>
        key.length > 8192 ||
        typeof title !== "string" ||
        title.length > 500
    )) return false;
    if (value.folderIds !== undefined) {
        if (!isPlainRecord(value.folderIds)) return false;
        if (Object.entries(value.folderIds).some(([name, id]) =>
            name.length > 100 ||
            typeof id !== "string" ||
            id.length === 0 ||
            id.length > 100
        )) return false;
    }
    if (value.folderNamesById !== undefined) {
        if (!isPlainRecord(value.folderNamesById)) return false;
        if (Object.entries(value.folderNamesById).some(([id, name]) =>
            id.length > 100 ||
            typeof name !== "string" ||
            name.length === 0 ||
            name.length > 100
        )) return false;
    }
    if (value.folderAssignmentsById !== undefined) {
        if (!isPlainRecord(value.folderAssignmentsById)) return false;
        if (Object.entries(value.folderAssignmentsById).some(([key, ids]) =>
            key.length > 8192 ||
            !Array.isArray(ids) ||
            ids.length > 1000 ||
            ids.some(id => typeof id !== "string" || id.length > 100)
        )) return false;
    }
    if (
        value.layoutSize !== undefined &&
        value.layoutSize !== "small" &&
        value.layoutSize !== "medium" &&
        value.layoutSize !== "large"
    ) return false;
    return true;
}

export function parseGifFolderManifest(value: unknown): GifFolderManifest | undefined {
    if (
        !isPlainRecord(value) ||
        value.format !== "gif-vault-folder-export" ||
        value.version !== BACKUP_VERSION
    ) return;

    if (value.favoriteGifs !== undefined && !isPlainRecord(value.favoriteGifs))
        return;

    const favoriteGifs = value.favoriteGifs as Record<string, unknown> | undefined;
    if (favoriteGifs) {
        const favoriteKeys = Object.keys(favoriteGifs);
        if (favoriteKeys.length > MAX_BACKUP_ENTRIES) return;
        for (const [key, favorite] of Object.entries(favoriteGifs)) {
            if (
                key.length === 0 ||
                key.length > 8192 ||
                !isPlainRecord(favorite) ||
                !validOptionalNumber(favorite.order) ||
                !validOptionalNumber(favorite.width) ||
                !validOptionalNumber(favorite.height)
            ) return;

            for (const field of ["src", "url", "downloadUrl", "previewUrl"]) {
                if (favorite[field] !== undefined && !isHttpUrl(favorite[field]))
                    return;
            }
        }
    }

    if (value.files !== undefined && !Array.isArray(value.files))
        return;
    if (value.library !== undefined && !isValidLibrary(value.library))
        return;

    const files = value.files as unknown[] | undefined;
    if (files) {
        if (files.length > MAX_BACKUP_ENTRIES) return;
        const filenames = new Set<string>();
        const keys = new Set<string>();
        for (const file of files) {
            if (!isPlainRecord(file)) return;
            if (
                !Number.isInteger(file.index) ||
                (file.index as number) < 1 ||
                (file.index as number) > MAX_BACKUP_ENTRIES ||
                !isSafeManifestFilename(file.filename) ||
                typeof file.key !== "string" ||
                file.key.length === 0 ||
                file.key.length > 8192 ||
                typeof file.title !== "string" ||
                file.title.length > 500 ||
                !Array.isArray(file.folders) ||
                file.folders.length > 100 ||
                file.folders.some(folder => typeof folder !== "string" || folder.length > 100) ||
                (file.size !== undefined &&
                    (!Number.isInteger(file.size) ||
                        (file.size as number) < 0 ||
                        (file.size as number) > 1024 * 1024 * 1024)) ||
                (file.sha256 !== undefined &&
                    (typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(file.sha256)))
            ) return;
            if (filenames.has(file.filename as string) || keys.has(file.key))
                return;
            filenames.add(file.filename as string);
            keys.add(file.key);
        }
    }

    return value as unknown as GifFolderManifest;
}

export function isGifFolderManifest(value: unknown): value is GifFolderManifest {
    return parseGifFolderManifest(value) !== undefined;
}

export function parseGifJsonBackup(value: unknown): GifJsonBackup | undefined {
    if (
        !isPlainRecord(value) ||
        value.version !== BACKUP_VERSION ||
        !isPlainRecord(value.favoriteGifs) ||
        Object.keys(value.favoriteGifs).length > MAX_BACKUP_ENTRIES
    ) return;
    if (!isValidLibrary(value.library))
        return;

    for (const [key, favorite] of Object.entries(value.favoriteGifs)) {
        if (
            key.length === 0 ||
            key.length > 8192 ||
            !isPlainRecord(favorite) ||
            !validOptionalNumber(favorite.order) ||
            !validOptionalNumber(favorite.width) ||
            !validOptionalNumber(favorite.height)
        ) return;

        for (const field of ["src", "url", "downloadUrl", "previewUrl"]) {
            if (favorite[field] !== undefined && !isHttpUrl(favorite[field]))
                return;
        }
    }

    return value as unknown as GifJsonBackup;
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
    phase: "preparing" | "downloading" | "manifest" | "complete" | "cancelled" | "error";
    failed?: number;
}

export type WindowWithDirectoryPicker = Window & {
    showDirectoryPicker?: (options?: {
        mode?: "read" | "readwrite";
    }) => Promise<FileSystemDirectoryHandle>;
};

export type FileSystemDirectoryHandleWithPermission = FileSystemDirectoryHandle & {
    requestPermission?: (options?: { mode?: "read" | "readwrite" }) => Promise<PermissionState>;
};
