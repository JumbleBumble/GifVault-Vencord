/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { normalizeGifFavoriteKey } from "../data/gifData";
import { ALL, type GifLibraryData, type GifTileSize,UNFILED } from "../data/types";

function copyAssignments(assignments: Record<string, string[]>) {
    return Object.assign(Object.create(null), Object.fromEntries(
        Object.entries(assignments).map(([key, folders]) => [key, [...folders]]),
    )) as Record<string, string[]>;
}

function copyStableAssignments(assignments: Record<string, string[]>) {
    return Object.assign(Object.create(null), Object.fromEntries(
        Object.entries(assignments).map(([key, ids]) => [key, [...ids]]),
    )) as Record<string, string[]>;
}

function ensureStableFolderData(library: GifLibraryData): {
    folderIds: Record<string, string>;
    folderNamesById: Record<string, string>;
} {
    const folderIds = Object.create(null) as Record<string, string>;
    const folderNamesById = Object.create(null) as Record<string, string>;
    const usedIds = new Set<string>();
    const canonicalFolders: string[] = [];
    const seen = new Set<string>();
    for (const folder of library.folders) {
        const name = folder.trim();
        const identity = name.toLocaleLowerCase();
        if (!name || seen.has(identity)) continue;
        seen.add(identity);
        canonicalFolders.push(name);
    }
    for (const [index, folder] of canonicalFolders.entries()) {
        const identity = folder.toLocaleLowerCase();
        const existingId =
            library.folderIds?.[folder] ??
            Object.entries(library.folderIds ?? {}).find(([name]) =>
                name.trim().toLocaleLowerCase() === identity
            )?.[1] ??
            Object.entries(library.folderNamesById ?? {}).find(([, name]) =>
                typeof name === "string" &&
                name.trim().toLocaleLowerCase() === identity
            )?.[0];
        let id = existingId &&
            typeof existingId === "string" &&
            existingId.length > 0 &&
            existingId.length <= 100 &&
            !usedIds.has(existingId)
            ? existingId
            : `folder-${index + 1}`;
        while (usedIds.has(id)) id = `${id}-normalized`;
        usedIds.add(id);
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
    if (
        !name ||
        name.toLocaleLowerCase() === UNFILED.toLocaleLowerCase() ||
        name.toLocaleLowerCase() === ALL.toLocaleLowerCase()
    ) return;
    if (name.length > 32) return;
    return name;
}

export function normalizeFolders(folders: unknown): string[] {
    if (!Array.isArray(folders)) return [];

    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const folder of folders) {
        if (typeof folder !== "string") continue;
        const name = folder.trim();
        if (
            !name ||
            name.length > 100 ||
            name.toLocaleLowerCase() === UNFILED.toLocaleLowerCase() ||
            name.toLocaleLowerCase() === ALL.toLocaleLowerCase()
        ) continue;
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

    const assignments: Record<string, string[]> = Object.create(null);
    for (const [gifKey, assignedFolders] of Object.entries(library.assignments)) {
        const normalizedAssignments = [...new Set(assignedFolders.flatMap(folder => {
            const canonical = folderAliases.get(folder.trim().toLocaleLowerCase());
            return canonical ? [canonical] : [];
        }))];
        if (normalizedAssignments.length)
            assignments[gifKey] = normalizedAssignments;
    }

    const titleOverrides: Record<string, string> = Object.create(null);
    for (const [gifKey, title] of Object.entries(library.titleOverrides)) {
        const normalizedTitle = title.trim();
        if (normalizedTitle) titleOverrides[gifKey] = normalizedTitle;
    }

    const stable = ensureStableFolderData({ ...library, folders });
    const folderAssignmentsById: Record<string, string[]> = Object.create(null);
    if (library.folderAssignmentsById) {
        for (const [gifKey, ids] of Object.entries(library.folderAssignmentsById)) {
            const remapped = ids.flatMap(id => {
                const name = library.folderNamesById?.[id];
                if (typeof name !== "string") return [];
                const canonical = folderAliases.get(name.trim().toLocaleLowerCase());
                const currentId = canonical ? stable.folderIds[canonical] : undefined;
                return currentId ? [currentId] : [];
            });
            if (remapped.length)
                folderAssignmentsById[gifKey] = [...new Set(remapped)];
        }
    }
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
    const titleOverrides: Record<string, string> = Object.assign(
        Object.create(null),
        library.titleOverrides,
    );
    const normalizedTitle = title.trim();
    if (!normalizedTitle) return library;
    if (normalizedTitle.length > 100) return library;
    if (normalizedTitle === originalTitle) delete titleOverrides[gifKey];
    else titleOverrides[gifKey] = normalizedTitle;
    return { ...library, titleOverrides };
}

export function removeLibraryGifMetadata(
    library: GifLibraryData,
    gifKey: string,
): GifLibraryData {
    const assignments = copyAssignments(library.assignments);
    const titleOverrides: Record<string, string> = Object.assign(
        Object.create(null),
        library.titleOverrides,
    );
    const folderAssignmentsById = copyStableAssignments(library.folderAssignmentsById ?? {});
    delete assignments[gifKey];
    delete titleOverrides[gifKey];
    delete folderAssignmentsById[gifKey];
    return { ...library, assignments, titleOverrides, folderAssignmentsById };
}

export function recoverLibraryGifMetadata(
    library: GifLibraryData,
    gifKey: string,
    removed: GifLibraryData,
    baseline?: GifLibraryData,
): GifLibraryData {
    const stable: GifLibraryData = {
        ...library,
        ...ensureStableFolderData(library),
    };
    const baselineLibrary = baseline ?? removed;
    const baselineWasRemoved = removeLibraryGifMetadata(baselineLibrary, gifKey);
    const latestAssignments = stable.assignments[gifKey] ?? [];
    const baselineAssignments = baselineWasRemoved.assignments[gifKey] ?? [];
    const latestAssignmentsPresent = Object.hasOwn(stable.assignments, gifKey) && latestAssignments.length > 0;
    const baselineAssignmentsPresent = Object.hasOwn(baselineWasRemoved.assignments, gifKey) && baselineAssignments.length > 0;
    const latestAssignmentsExplicitEmpty =
        Object.hasOwn(stable.assignments, gifKey) && latestAssignments.length === 0;
    const assignmentChanged =
        latestAssignmentsExplicitEmpty ||
        latestAssignmentsPresent !== baselineAssignmentsPresent ||
        latestAssignments.length !== baselineAssignments.length ||
        latestAssignments.some((folder, index) => folder !== baselineAssignments[index]);
    const latestFolderIds = stable.folderAssignmentsById?.[gifKey] ?? [];
    const baselineFolderIds = baselineWasRemoved.folderAssignmentsById?.[gifKey] ?? [];
    const latestFolderIdsExplicitEmpty =
        Object.hasOwn(stable.folderAssignmentsById ?? {}, gifKey) && latestFolderIds.length === 0;
    const folderIdsChanged =
        latestFolderIdsExplicitEmpty ||
        latestFolderIds.length !== baselineFolderIds.length ||
        latestFolderIds.some((id, index) => id !== baselineFolderIds[index]);
    const latestTitle = stable.titleOverrides[gifKey];
    const baselineTitle = baselineWasRemoved.titleOverrides[gifKey];
    const titleChanged =
        (latestTitle === undefined) !== (baselineTitle === undefined) ||
        (latestTitle !== undefined && latestTitle !== baselineTitle);

    const folders = [...stable.folders];
    if (!assignmentChanged)
        for (const folder of removed.assignments[gifKey] ?? []) {
            if (!folders.includes(folder)) folders.push(folder);
        }
    const folderIds: Record<string, string> = Object.assign(
        Object.create(null),
        stable.folderIds,
    );
    const folderNamesById: Record<string, string> = Object.assign(
        Object.create(null),
        stable.folderNamesById,
    );
    for (const [folder, id] of Object.entries(removed.folderIds ?? {})) {
        if (!folderIds[folder] && !Object.values(folderIds).includes(id)) {
            folderIds[folder] = id;
            folderNamesById[id] = folder;
        }
    }

    const assignments = copyAssignments(stable.assignments);
    if (Object.hasOwn(assignments, gifKey) && !assignments[gifKey]?.length)
        delete assignments[gifKey];
    if (!assignmentChanged) {
        if (removed.assignments[gifKey]?.length)
            assignments[gifKey] = [...removed.assignments[gifKey]];
    } else if (Object.hasOwn(stable.assignments, gifKey) && !stable.assignments[gifKey]?.length) {
        delete assignments[gifKey];
    }

    const titleOverrides: Record<string, string> = Object.assign(
        Object.create(null),
        stable.titleOverrides,
    );
    if (!titleChanged && removed.titleOverrides[gifKey])
        titleOverrides[gifKey] = removed.titleOverrides[gifKey];
    if (titleChanged && latestTitle !== undefined)
        titleOverrides[gifKey] = latestTitle;
    else if (titleChanged && latestTitle === undefined)
        delete titleOverrides[gifKey];

    const folderAssignmentsById = copyStableAssignments(stable.folderAssignmentsById ?? {});
    if (!folderIdsChanged) {
        if (removed.folderAssignmentsById?.[gifKey]?.length)
            folderAssignmentsById[gifKey] = [...removed.folderAssignmentsById[gifKey]];
    } else if (!latestFolderIds.length) {
        delete folderAssignmentsById[gifKey];
    }

    return {
        ...stable,
        folders,
        folderIds,
        folderNamesById,
        assignments,
        titleOverrides,
        folderAssignmentsById,
    };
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
    const titleOverrides: Record<string, string> = Object.assign(
        Object.create(null),
        library.titleOverrides,
    );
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
    sourceKeyRemap: ReadonlyMap<string, string> = new Map(),
): GifLibraryData {
    const normalizedCurrent = normalizeImportedLibrary(current);
    const imported = normalizeImportedLibrary(importedValue);
    const folders: string[] = [];
    const folderAliases = new Map<string, string>();
    for (const folder of normalizedCurrent.folders) {
        const identity = folder.toLocaleLowerCase();
        if (folderAliases.has(identity)) continue;
        folderAliases.set(identity, folder);
        folders.push(folder);
    }
    for (const folder of imported.folders) {
        const identity = folder.toLocaleLowerCase();
        if (folderAliases.has(identity)) continue;
        folderAliases.set(identity, folder);
        folders.push(folder);
    }

    const assignments = copyAssignments(normalizedCurrent.assignments);
    const titleOverrides: Record<string, string> = Object.assign(
        Object.create(null),
        normalizedCurrent.titleOverrides,
    );
    for (const [sourceKey, destinationKey] of sourceKeyRemap) {
        if (sourceKey === destinationKey) continue;
        const sourceFolders = normalizedCurrent.assignments[sourceKey] ?? [];
        if (sourceFolders.length)
            assignments[destinationKey] = [
                ...new Set([...(assignments[destinationKey] ?? []), ...sourceFolders]),
            ];
        delete assignments[sourceKey];

        const sourceTitle = normalizedCurrent.titleOverrides[sourceKey];
        if (
            sourceTitle &&
            !Object.hasOwn(titleOverrides, destinationKey)
        ) titleOverrides[destinationKey] = sourceTitle;
        delete titleOverrides[sourceKey];
    }
    const { folderIds, folderNamesById } = ensureStableFolderData({
        ...normalizedCurrent,
        folders,
        folderIds: {
            ...normalizedCurrent.folderIds,
            ...Object.fromEntries(imported.folders.flatMap(folder => {
                const canonical = folderAliases.get(folder.toLocaleLowerCase());
                if (!canonical) return [];
                const importedId = imported.folderIds?.[folder];
                if (!canonical || !importedId) return [];
                return [[canonical, normalizedCurrent.folderIds?.[canonical] ?? importedId]];
            })),
        },
    });
    const folderAssignmentsById = copyStableAssignments(
        normalizedCurrent.folderAssignmentsById ?? {},
    );
    for (const [sourceKey, destinationKey] of sourceKeyRemap) {
        if (sourceKey === destinationKey) continue;
        const sourceIds = normalizedCurrent.folderAssignmentsById?.[sourceKey] ?? [];
        if (sourceIds.length)
            folderAssignmentsById[destinationKey] = [
                ...new Set([...(folderAssignmentsById[destinationKey] ?? []), ...sourceIds]),
            ];
        delete folderAssignmentsById[sourceKey];
    }

    const remapImportedKey = (key: string) => {
        const exactMatch = keyRemap.get(key);
        if (exactMatch) return exactMatch;
        const normalizedKey = normalizeGifFavoriteKey(key);
        return normalizedKey ? keyRemap.get(normalizedKey) : undefined;
    };

    for (const [importedKey, assignedFolders] of Object.entries(imported.assignments)) {
        const actualKey = remapImportedKey(importedKey);
        if (!actualKey) continue;
        const validFolders = [...new Set(assignedFolders.flatMap(folder => {
            const canonical = folderAliases.get(folder.toLocaleLowerCase());
            return canonical && folders.includes(canonical) ? [canonical] : [];
        }))];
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

    const hasDestinationLibraryState =
        normalizedCurrent.folders.length > 0 ||
        Object.keys(normalizedCurrent.assignments).length > 0 ||
        Object.keys(normalizedCurrent.titleOverrides).length > 0 ||
        Object.keys(normalizedCurrent.folderAssignmentsById ?? {}).length > 0;

    return {
        folders,
        assignments,
        titleOverrides,
        layoutSize: hasDestinationLibraryState
            ? normalizedCurrent.layoutSize
            : imported.layoutSize,
        folderIds,
        folderNamesById,
        folderAssignmentsById,
    };
}
