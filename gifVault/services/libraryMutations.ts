/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { UNFILED, type GifLibraryData, type GifTileSize } from "../data/types";
import { normalizeGifFavoriteKey } from "../data/gifData";

function copyAssignments(assignments: Record<string, string[]>) {
    return Object.fromEntries(
        Object.entries(assignments).map(([key, folders]) => [key, [...folders]]),
    );
}

function copyStableAssignments(assignments: Record<string, string[]>) {
    return Object.fromEntries(
        Object.entries(assignments).map(([key, ids]) => [key, [...ids]]),
    );
}

function ensureStableFolderData(library: GifLibraryData): {
    folderIds: Record<string, string>;
    folderNamesById: Record<string, string>;
} {
    const folderIds = { ...(library.folderIds ?? {}) };
    const folderNamesById = { ...(library.folderNamesById ?? {}) };
    for (const [index, folder] of library.folders.entries()) {
        const existingId = folderIds[folder];
        const id = existingId &&
            typeof existingId === "string" &&
            folderNamesById[existingId] === folder
            ? existingId
            : `folder-${index + 1}`;
        folderIds[folder] = id;
        folderNamesById[id] = folder;
    }
    return { folderIds, folderNamesById };
}

function newFolderId(library: GifLibraryData) {
    const used = new Set(Object.keys(library.folderNamesById ?? {}));
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function")
        return `folder-${crypto.randomUUID()}`;
    let id = `folder-${library.folders.length + 1}`;
    while (used.has(id)) id = `${id}-new`;
    return id;
}

export function normalizeFolderName(value: string): string | undefined {
    const name = value.trim();
    if (!name || name.toLocaleLowerCase() === UNFILED.toLocaleLowerCase()) return;
    if (name.length > 100) return;
    return name;
}

export function normalizeFolders(folders: unknown): string[] {
    if (!Array.isArray(folders)) return [];

    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const folder of folders) {
        if (typeof folder !== "string") continue;
        const name = normalizeFolderName(folder);
        if (!name) continue;
        const key = name.toLocaleLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        normalized.push(name);
    }
    return normalized;
}

export function normalizeImportedLibrary(
    library: GifLibraryData,
): GifLibraryData {
    const folderAliases = new Map<string, string>();
    const folders = normalizeFolders(library.folders);
    for (const folder of folders)
        folderAliases.set(folder.toLocaleLowerCase(), folder);

    const assignments: Record<string, string[]> = {};
    for (const [gifKey, assignedFolders] of Object.entries(library.assignments)) {
        const normalizedAssignments = [...new Set(assignedFolders.flatMap(folder => {
            const canonical = folderAliases.get(folder.trim().toLocaleLowerCase());
            return canonical ? [canonical] : [];
        }))];
        if (normalizedAssignments.length)
            assignments[gifKey] = normalizedAssignments;
    }

    const titleOverrides: Record<string, string> = {};
    for (const [gifKey, title] of Object.entries(library.titleOverrides)) {
        const normalizedTitle = title.trim();
        if (normalizedTitle) titleOverrides[gifKey] = normalizedTitle.slice(0, 500);
    }

    const stable = ensureStableFolderData({ ...library, folders });
    const folderAssignmentsById: Record<string, string[]> = {};
    for (const [gifKey, assignedFolders] of Object.entries(assignments)) {
        const ids = assignedFolders
            .map(folder => stable.folderIds[folder])
            .filter((id): id is string => typeof id === "string");
        if (ids.length) folderAssignmentsById[gifKey] = [...new Set(ids)];
    }
    return {
        folders,
        assignments,
        titleOverrides,
        layoutSize: library.layoutSize,
        folderIds: stable.folderIds,
        folderNamesById: stable.folderNamesById,
        folderAssignmentsById,
    };
}

export function createLibraryFolder(library: GifLibraryData, value: string): GifLibraryData {
    const name = normalizeFolderName(value);
    if (!name) return library;
    if (library.folders.some(folder => folder.toLocaleLowerCase() === name.toLocaleLowerCase()))
        return library;
    const { folderIds, folderNamesById } = ensureStableFolderData(library);
    const id = newFolderId(library);
    folderIds[name] = id;
    folderNamesById[id] = name;
    return {
        ...library,
        folders: [...library.folders, name],
        folderIds,
        folderNamesById,
    };
}

export function deleteLibraryFolder(library: GifLibraryData, name: string): GifLibraryData {
    const assignments = copyAssignments(library.assignments);
    for (const [gifKey, folders] of Object.entries(assignments)) {
        const remaining = folders.filter(folder => folder !== name);
        if (remaining.length) assignments[gifKey] = remaining;
        else delete assignments[gifKey];
    }
    const { folderIds, folderNamesById } = ensureStableFolderData(library);
    const id = folderIds[name];
    if (id) delete folderNamesById[id];
    delete folderIds[name];
    const folderAssignmentsById = copyStableAssignments(library.folderAssignmentsById ?? {});
    for (const [gifKey, ids] of Object.entries(folderAssignmentsById)) {
        const remaining = ids.filter(folderId => folderId !== id);
        if (remaining.length) folderAssignmentsById[gifKey] = remaining;
        else delete folderAssignmentsById[gifKey];
    }
    return {
        ...library,
        folders: library.folders.filter(folder => folder !== name),
        assignments,
        folderIds,
        folderNamesById,
        folderAssignmentsById,
    };
}

export function renameLibraryFolder(
    library: GifLibraryData,
    oldName: string,
    value: string,
): GifLibraryData {
    const newName = normalizeFolderName(value);
    if (!newName) return library;
    if (library.folders.some(folder =>
        folder !== oldName &&
        folder.toLocaleLowerCase() === newName.toLocaleLowerCase()
    )) return library;

    const assignments = copyAssignments(library.assignments);
    for (const [gifKey, folders] of Object.entries(assignments))
        assignments[gifKey] = [...new Set(folders.map(folder =>
            folder === oldName ? newName : folder
        ))];

    const { folderIds, folderNamesById } = ensureStableFolderData(library);
    const id = folderIds[oldName];
    if (id) {
        folderNamesById[id] = newName;
        delete folderIds[oldName];
        folderIds[newName] = id;
    }
    return {
        ...library,
        folders: library.folders.map(folder => folder === oldName ? newName : folder),
        assignments,
        folderIds,
        folderNamesById,
        folderAssignmentsById: copyStableAssignments(library.folderAssignmentsById ?? {}),
    };
}

export function reorderLibraryFolder(
    library: GifLibraryData,
    source: string,
    target: string,
): GifLibraryData {
    const sourceIndex = library.folders.indexOf(source);
    const targetIndex = library.folders.indexOf(target);
    if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return library;

    const folders = [...library.folders];
    folders.splice(sourceIndex, 1);
    folders.splice(targetIndex, 0, source);
    return { ...library, folders };
}

export function setLibraryGifFolders(
    library: GifLibraryData,
    gifKey: string,
    folders: string[],
): GifLibraryData {
    const assignments = copyAssignments(library.assignments);
    const validFolders = [...new Set(folders.filter(folder => library.folders.includes(folder)))];
    const { folderIds } = ensureStableFolderData(library);
    const folderAssignmentsById = copyStableAssignments(library.folderAssignmentsById ?? {});
    const validIds = validFolders
        .map(folder => folderIds[folder])
        .filter((id): id is string => typeof id === "string");
    if (validFolders.length) assignments[gifKey] = validFolders;
    else delete assignments[gifKey];
    if (validIds.length) folderAssignmentsById[gifKey] = [...new Set(validIds)];
    else delete folderAssignmentsById[gifKey];
    return {
        ...library,
        assignments,
        folderAssignmentsById,
        ...ensureStableFolderData(library),
    };
}

export function setLibraryGifTitle(
    library: GifLibraryData,
    gifKey: string,
    title: string,
    originalTitle: string,
): GifLibraryData {
    const titleOverrides = { ...library.titleOverrides };
    const normalizedTitle = title.trim();
    if (!normalizedTitle) return library;
    if (normalizedTitle === originalTitle) delete titleOverrides[gifKey];
    else titleOverrides[gifKey] = normalizedTitle.slice(0, 500);
    return { ...library, titleOverrides };
}

export function removeLibraryGifMetadata(
    library: GifLibraryData,
    gifKey: string,
): GifLibraryData {
    const assignments = copyAssignments(library.assignments);
    const titleOverrides = { ...library.titleOverrides };
    const folderAssignmentsById = copyStableAssignments(library.folderAssignmentsById ?? {});
    delete assignments[gifKey];
    delete titleOverrides[gifKey];
    delete folderAssignmentsById[gifKey];
    return { ...library, assignments, titleOverrides, folderAssignmentsById };
}

export function reconcileLibraryFavoriteMetadata(
    library: GifLibraryData,
    favoriteKeys: string[],
): GifLibraryData {
    const liveKeys = new Set(favoriteKeys);
    const liveByIdentity = new Map<string, string[]>();
    for (const key of favoriteKeys) {
        const identity = normalizeGifFavoriteKey(key) ?? key;
        const matches = liveByIdentity.get(identity) ?? [];
        matches.push(key);
        liveByIdentity.set(identity, matches);
    }

    const remap = new Map<string, string>();
    for (const key of [
        ...Object.keys(library.assignments),
        ...Object.keys(library.titleOverrides),
    ]) {
        if (liveKeys.has(key)) continue;
        const identity = normalizeGifFavoriteKey(key) ?? key;
        const matches = liveByIdentity.get(identity);
        if (matches?.length === 1) remap.set(key, matches[0]);
    }
    if (!remap.size) return library;

    const assignments = copyAssignments(library.assignments);
    const titleOverrides = { ...library.titleOverrides };
    const folderAssignmentsById = copyStableAssignments(library.folderAssignmentsById ?? {});
    for (const [oldKey, newKey] of remap) {
        if (assignments[oldKey]?.length) {
            assignments[newKey] = [
                ...new Set([...(assignments[newKey] ?? []), ...assignments[oldKey]]),
            ];
        }
        if (titleOverrides[oldKey] && !titleOverrides[newKey])
            titleOverrides[newKey] = titleOverrides[oldKey];
        if (folderAssignmentsById[oldKey]?.length)
            folderAssignmentsById[newKey] = [
                ...new Set([
                    ...(folderAssignmentsById[newKey] ?? []),
                    ...folderAssignmentsById[oldKey],
                ]),
            ];
        delete assignments[oldKey];
        delete titleOverrides[oldKey];
        delete folderAssignmentsById[oldKey];
    }

    return { ...library, assignments, titleOverrides, folderAssignmentsById };
}

export function setLibraryLayoutSize(
    library: GifLibraryData,
    layoutSize: GifTileSize,
): GifLibraryData {
    return { ...library, layoutSize };
}

export function mergeImportedLibrary(
    current: GifLibraryData,
    importedValue: GifLibraryData,
    keyRemap: Map<string, string>,
): GifLibraryData {
    const imported = normalizeImportedLibrary(importedValue);
    const folders = [...new Set([...current.folders, ...imported.folders])];
    const assignments = copyAssignments(current.assignments);
    const titleOverrides = { ...current.titleOverrides };
    const { folderIds, folderNamesById } = ensureStableFolderData({
        ...current,
        folders,
    });
    const folderAssignmentsById = copyStableAssignments(
        current.folderAssignmentsById ?? {},
    );

    const remapImportedKey = (key: string) => {
        const exactMatch = keyRemap.get(key);
        if (exactMatch) return exactMatch;
        const normalizedKey = normalizeGifFavoriteKey(key);
        return normalizedKey ? keyRemap.get(normalizedKey) : undefined;
    };

    for (const [importedKey, assignedFolders] of Object.entries(imported.assignments)) {
        const actualKey = remapImportedKey(importedKey);
        if (!actualKey) continue;
        const validFolders = assignedFolders.filter(folder => folders.includes(folder));
        assignments[actualKey] = [
            ...new Set([...(assignments[actualKey] ?? []), ...validFolders]),
        ];
        const validIds = validFolders
            .map(folder => folderIds[folder])
            .filter((id): id is string => typeof id === "string");
        if (validIds.length)
            folderAssignmentsById[actualKey] = [
                ...new Set([...(folderAssignmentsById[actualKey] ?? []), ...validIds]),
            ];
    }

    for (const [importedKey, title] of Object.entries(imported.titleOverrides)) {
        const actualKey = remapImportedKey(importedKey);
        if (actualKey && !Object.hasOwn(titleOverrides, actualKey))
            titleOverrides[actualKey] = title;
    }

    return {
        folders,
        assignments,
        titleOverrides,
        layoutSize: current.layoutSize,
        folderIds,
        folderNamesById,
        folderAssignmentsById,
    };
}
