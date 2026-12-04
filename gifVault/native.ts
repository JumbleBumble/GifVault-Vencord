/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { createHash, randomUUID } from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";

import { dialog, IpcMainInvokeEvent } from "electron";

import { MAX_NATIVE_RESTORE_FILE_BYTES } from "./data/restoreLimits";
import { normalizeGifVaultFilename } from "./data/types";

interface AuthorizedFolder {
    rootPath: string;
    senderId: number;
    operation: "export" | "restore";
    expiresAt: number;
}

interface OwnedStagingDirectory {
    rootPath: string;
    senderId: number;
    folderToken: string;
    stagingPath: string;
}

const authorizedFolders = new Map<string, AuthorizedFolder>();
const ownedStagingDirectories = new Map<string, OwnedStagingDirectory>();
const AUTHORIZATION_TTL_MS = 30 * 60 * 1000;

function isSafeBasename(filename: string) {
    if (
        !filename ||
        filename === "." ||
        filename === ".." ||
        filename.includes("\0") ||
        filename.includes("/") ||
        filename.includes("\\") ||
        filename.length > 255 ||
        /[<>:"|?*\u0000-\u001f]/.test(filename) ||
        /[. ]$/.test(filename)
    ) return false;

    return !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(filename);
}

function isFolderOperation(operation: unknown): operation is AuthorizedFolder["operation"] {
    return operation === "export" || operation === "restore";
}

async function getAuthorizedRoot(
    event: IpcMainInvokeEvent,
    token: string,
    operation?: "export" | "restore",
) {
    const authorization = authorizedFolders.get(token);
    if (
        !authorization ||
        authorization.senderId !== event.sender.id ||
        (operation !== undefined && authorization.operation !== operation) ||
        authorization.expiresAt <= Date.now()
    ) {
        if (
            authorization?.senderId === event.sender.id &&
            authorization.expiresAt <= Date.now()
        )
            authorizedFolders.delete(token);
        throw new Error("GIF Vault folder authorization is missing or expired.");
    }

    authorization.expiresAt = Date.now() + AUTHORIZATION_TTL_MS;
    return authorization.rootPath;
}

async function resolveSafeFile(event: IpcMainInvokeEvent, token: string, filename: string) {
    if (!isSafeBasename(filename))
        throw new Error("GIF Vault filename is invalid or unsafe.");

    const rootPath = await getAuthorizedRoot(event, token);
    const resolvedPath = path.resolve(rootPath, filename);
    if (path.dirname(resolvedPath) !== rootPath)
        throw new Error("GIF Vault filename escapes the authorized directory.");

    try {
        const stat = await fs.lstat(resolvedPath);
        if (!stat.isFile() && !stat.isSymbolicLink())
            throw new Error("GIF Vault file path is not a regular file.");
        if (stat.isSymbolicLink())
            throw new Error("GIF Vault cannot use symbolic links.");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    return resolvedPath;
}

export async function selectFolder(
    event: IpcMainInvokeEvent,
    operation: "export" | "restore",
) {
    if (!isFolderOperation(operation))
        throw new Error("GIF Vault folder operation is invalid.");

    const result = await dialog.showOpenDialog({
        title: operation === "export"
            ? "Select GIF Vault export folder"
            : "Select GIF Vault restore folder",
        properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || !result.filePaths[0]) return undefined;

    const rootPath = await fs.realpath(result.filePaths[0]);
    const token = randomUUID();
    authorizedFolders.set(token, {
        rootPath,
        senderId: event.sender.id,
        operation,
        expiresAt: Date.now() + AUTHORIZATION_TTL_MS,
    });
    return token;
}

export function revokeFolder(
    event: IpcMainInvokeEvent,
    token: string,
) {
    const authorization = authorizedFolders.get(token);
    if (authorization?.senderId === event.sender.id)
        authorizedFolders.delete(token);
}

export async function readTextFile(
    event: IpcMainInvokeEvent,
    folderToken: string,
    filename: string,
    maxBytes?: number,
) {
    try {
        const filePath = await resolveSafeFile(event, folderToken, filename);
        if (maxBytes === undefined)
            return await fs.readFile(filePath, "utf8");
        if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > 5 * 1024 * 1024)
            throw new Error("GIF Vault manifest byte limit is invalid.");

        const file = await fs.open(filePath, "r");
        try {
            const stat = await file.stat();
            if (!stat.isFile())
                throw new Error("The GIF Vault manifest target is not a regular file.");
            if (stat.size > maxBytes)
                throw new Error("The GIF Vault manifest exceeds its byte limit.");

            const buffer = Buffer.allocUnsafe(stat.size + 1);
            let bytesRead = 0;
            while (bytesRead < buffer.length) {
                const result = await file.read(
                    buffer,
                    bytesRead,
                    buffer.length - bytesRead,
                    bytesRead,
                );
                if (!result.bytesRead) break;
                bytesRead += result.bytesRead;
            }
            if (bytesRead !== stat.size)
                throw new Error("The GIF Vault manifest changed while it was being read.");
            return buffer.toString("utf8", 0, bytesRead);
        } finally {
            await file.close();
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
    }
}

export async function fileSize(event: IpcMainInvokeEvent, folderToken: string, filename: string) {
    try {
        return (await fs.stat(await resolveSafeFile(event, folderToken, filename))).size;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
        throw error;
    }
}

export async function sha256File(event: IpcMainInvokeEvent, folderToken: string, filename: string) {
    const filePath = await resolveSafeFile(event, folderToken, filename);
    return await new Promise<string>((resolve, reject) => {
        const hash = createHash("sha256");
        const stream = createReadStream(filePath);
        stream.on("data", chunk => hash.update(chunk));
        stream.on("end", () => resolve(hash.digest("hex")));
        stream.on("error", reject);
    });
}

export async function writeTextFile(event: IpcMainInvokeEvent, folderToken: string, filename: string, content: string) {
    if (filename !== "gif-vault-export.json")
        throw new Error("GIF Vault can only write the canonical export manifest.");
    await getAuthorizedRoot(event, folderToken, "export");
    const resolvedPath = await resolveSafeFile(event, folderToken, filename);
    const temporaryPath = path.join(
        path.dirname(resolvedPath),
        `.gif-vault-${randomUUID()}.tmp`,
    );
    try {
        await fs.writeFile(temporaryPath, content, "utf8");
        await fs.rename(temporaryPath, resolvedPath);
    } catch (error) {
        await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
        throw error;
    }
}

function isSafeStagingId(stagingId: string) {
    return /^[a-zA-Z0-9_-]{1,80}$/.test(stagingId);
}

export async function beginStagedExport(
    event: IpcMainInvokeEvent,
    folderToken: string,
) {
    const rootPath = await getAuthorizedRoot(event, folderToken, "export");

    for (let attempt = 0; attempt < 10; attempt++) {
        const stagingId = randomUUID();
        const stagingDirectory = path.join(rootPath, `.gif-vault-staging-${stagingId}`);
        try {
            await fs.lstat(stagingDirectory);
            continue;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                throw error;
        }

        try {
            await fs.mkdir(stagingDirectory, { recursive: false });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST")
                continue;
            throw error;
        }
        ownedStagingDirectories.set(stagingId, {
            rootPath,
            senderId: event.sender.id,
            folderToken,
            stagingPath: stagingDirectory,
        });
        return stagingId;
    }

    throw new Error("GIF Vault could not create an owned staging directory.");
}

async function getStagingDirectory(
    event: IpcMainInvokeEvent,
    folderToken: string,
    stagingId: string,
) {
    if (!isSafeStagingId(stagingId))
        throw new Error("GIF Vault staging identifier is invalid.");

    const rootPath = await getAuthorizedRoot(event, folderToken, "export");
    const owned = ownedStagingDirectories.get(stagingId);
    if (
        !owned ||
        owned.senderId !== event.sender.id ||
        owned.folderToken !== folderToken ||
        owned.rootPath !== rootPath
    )
        throw new Error("GIF Vault staging directory is not owned by this export.");

    const expectedPath = path.join(rootPath, `.gif-vault-staging-${stagingId}`);
    if (owned.stagingPath !== expectedPath)
        throw new Error("GIF Vault staging directory is unsafe.");

    const stat = await fs.lstat(expectedPath);
    if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error("GIF Vault staging directory is missing or unsafe.");

    return expectedPath;
}

export async function stageBytes(
    event: IpcMainInvokeEvent,
    folderToken: string,
    stagingId: string,
    filename: string,
    bytes: Uint8Array,
) {
    if (!isSafeBasename(filename))
        throw new Error("GIF Vault filename is invalid or unsafe.");
    const normalizedFilename = normalizeGifVaultFilename(filename);
    if (normalizedFilename === "gif-vault-export.json" ||
        normalizedFilename.startsWith(".gif-vault-"))
        throw new Error("GIF Vault filename is reserved.");

    const stagingDirectory = await getStagingDirectory(event, folderToken, stagingId);
    const stagedPath = path.join(stagingDirectory, filename);
    try {
        await fs.lstat(stagedPath);
        throw new Error("GIF Vault staged target already exists.");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
            throw error;
    }
    await fs.writeFile(stagedPath, bytes, { flag: "wx" });
}

export async function commitStagedExport(
    event: IpcMainInvokeEvent,
    folderToken: string,
    stagingId: string,
    manifest: string,
    filenames: string[],
): Promise<{ committed: true; cleanupWarning?: string }> {
    if (!isSafeStagingId(stagingId))
        throw new Error("GIF Vault staging identifier is invalid.");
    if (filenames.some(filename =>
        !isSafeBasename(filename) ||
        normalizeGifVaultFilename(filename) === "gif-vault-export.json" ||
        normalizeGifVaultFilename(filename).startsWith(".gif-vault-")
    ))
        throw new Error("GIF Vault filename is invalid or unsafe.");
    const normalizedFilenames = filenames.map(normalizeGifVaultFilename);
    if (new Set(normalizedFilenames).size !== filenames.length)
        throw new Error("GIF Vault staged filenames contain duplicates.");

    const rootPath = await getAuthorizedRoot(event, folderToken, "export");
    const stagingDirectory = path.join(rootPath, `.gif-vault-staging-${stagingId}`);
    await getStagingDirectory(event, folderToken, stagingId);

    let manifestValue: unknown;
    try {
        manifestValue = JSON.parse(manifest);
    } catch {
        throw new Error("GIF Vault export manifest is invalid JSON.");
    }
    if (Buffer.byteLength(manifest, "utf8") > 5 * 1024 * 1024)
        throw new Error("The GIF folder manifest exceeds the export byte limit.");
    if (!manifestValue || typeof manifestValue !== "object" ||
        (manifestValue as any).format !== "gif-vault-folder-export" ||
        (manifestValue as any).version !== 2 ||
        !Array.isArray((manifestValue as any).files) ||
        (manifestValue as any).files.length > 50_000 ||
        !Object.hasOwn(manifestValue, "favoriteGifs") ||
        typeof (manifestValue as any).favoriteGifs !== "object")
        throw new Error("GIF Vault export manifest is missing its file list.");

    const manifestFilenames = new Set<string>();
    for (const file of (manifestValue as any).files) {
        if (!file || typeof file !== "object" || typeof file.filename !== "string")
            throw new Error("GIF Vault export manifest contains an invalid file entry.");
        const { filename } = file;
        if (!isSafeBasename(filename) ||
            normalizeGifVaultFilename(filename) === "gif-vault-export.json" ||
            normalizeGifVaultFilename(filename).startsWith(".gif-vault-") ||
            typeof file.key !== "string" ||
            !file.key ||
            file.key.length > 8192 ||
            typeof file.title !== "string" ||
            file.title.length > 500 ||
            Object.hasOwn(file, "folders") ||
            !Array.isArray(file.folderIds) ||
            file.folderIds.length > 100 ||
            file.folderIds.some((id: unknown) => typeof id !== "string" || !id || id.length > 100) ||
            manifestFilenames.has(normalizeGifVaultFilename(filename)))
            throw new Error("GIF Vault export manifest contains a reserved or duplicate filename.");
        manifestFilenames.add(normalizeGifVaultFilename(filename));
    }
    for (const filename of filenames) {
        if (!manifestFilenames.has(normalizeGifVaultFilename(filename)))
            throw new Error("GIF Vault staged media is missing from the export manifest.");
    }

    const stagedEntries = await fs.readdir(stagingDirectory, { withFileTypes: true });
    const stagedNames = stagedEntries.map(entry => entry.name);
    if (stagedEntries.length !== filenames.length ||
        stagedEntries.some(entry => !entry.isFile()) ||
        filenames.some(filename => !stagedNames.includes(filename)))
        throw new Error("GIF Vault staging contents do not match the export.");

    for (const filename of filenames) {
        const stagedPath = path.join(stagingDirectory, filename);
        const targetPath = path.join(rootPath, filename);
        const stagedStat = await fs.lstat(stagedPath);
        if (!stagedStat.isFile() || stagedStat.isSymbolicLink())
            throw new Error("GIF Vault staged media is not a regular file.");
        try {
            const targetStat = await fs.lstat(targetPath);
            if (!targetStat.isFile() || targetStat.isSymbolicLink())
                throw new Error("GIF Vault export target is not a regular file.");
            throw new Error("GIF Vault export target already exists.");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                throw error;
        }

        try {
            await fs.link(stagedPath, targetPath);
        } catch (error) {
            throw new Error(
                `Native hard-link publication is unsupported or failed for ${filename}: ${error instanceof Error ? error.message : "unknown filesystem error"}`,
            );
        }
        await fs.unlink(stagedPath);
    }

    const manifestPath = path.join(rootPath, "gif-vault-export.json");
    try {
        const manifestStat = await fs.lstat(manifestPath);
        if (!manifestStat.isFile() || manifestStat.isSymbolicLink())
            throw new Error("GIF Vault existing manifest target is unsafe.");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
            throw error;
    }

    const temporaryManifestPath = path.join(
        rootPath,
        `.gif-vault-${randomUUID()}.tmp`,
    );
    try {
        await fs.writeFile(temporaryManifestPath, manifest, { encoding: "utf8", flag: "wx" });
        try {
            const manifestStat = await fs.lstat(manifestPath);
            if (!manifestStat.isFile() || manifestStat.isSymbolicLink())
                throw new Error("GIF Vault existing manifest target became unsafe.");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                throw error;
        }
        await fs.rename(temporaryManifestPath, manifestPath);
    } catch (error) {
        await fs.rm(temporaryManifestPath, { force: true }).catch(() => undefined);
        throw error;
    }

    let cleanupWarning: string | undefined;
    try {
        await fs.rm(stagingDirectory, { recursive: true, force: false });
        ownedStagingDirectories.delete(stagingId);
    } catch {
        cleanupWarning = "The export was committed, but the temporary staging directory could not be cleaned up.";
    }
    return { committed: true, cleanupWarning };
}

export async function cleanupStagedExport(
    event: IpcMainInvokeEvent,
    folderToken: string,
    stagingId: string,
) {
    if (!isSafeStagingId(stagingId)) return;
    const owned = ownedStagingDirectories.get(stagingId);
    if (
        !owned ||
        owned.senderId !== event.sender.id ||
        owned.folderToken !== folderToken
    )
        throw new Error("GIF Vault staging directory is not owned by this sender.");

    const rootAuthorization = authorizedFolders.get(folderToken);
    if (
        rootAuthorization &&
        rootAuthorization.senderId !== event.sender.id
    )
        throw new Error("GIF Vault staging directory is not owned by this sender.");

    const expectedPath = path.join(owned.rootPath, `.gif-vault-staging-${stagingId}`);
    if (owned.stagingPath !== expectedPath)
        throw new Error("GIF Vault staging directory is unsafe.");

    try {
        const stat = await fs.lstat(expectedPath);
        if (!stat.isDirectory() || stat.isSymbolicLink())
            throw new Error("GIF Vault staging directory is missing or unsafe.");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            ownedStagingDirectories.delete(stagingId);
            return;
        }
        throw error;
    }

    await fs.rm(expectedPath, { recursive: true, force: false });
    ownedStagingDirectories.delete(stagingId);
}

export async function readFileBytes(
    event: IpcMainInvokeEvent,
    folderToken: string,
    filename: string,
    maxBytes?: number,
) {
    const filePath = await resolveSafeFile(event, folderToken, filename);
    if (maxBytes === undefined) {
        const buffer = await fs.readFile(filePath);
        return Uint8Array.from(buffer);
    }
    if (
        !Number.isSafeInteger(maxBytes) ||
        maxBytes <= 0 ||
        maxBytes > MAX_NATIVE_RESTORE_FILE_BYTES
    )
        throw new Error("GIF Vault restore byte limit is invalid.");

    const file = await fs.open(filePath, "r");
    try {
        const stat = await file.stat();
        if (!stat.isFile())
            throw new Error("The GIF Vault restore target is not a regular file.");
        if (!Number.isSafeInteger(stat.size) || stat.size <= 0 || stat.size > maxBytes)
            throw new Error("The GIF Vault restore file exceeds its byte limit.");

        const buffer = Buffer.allocUnsafe(stat.size + 1);
        let bytesRead = 0;
        while (bytesRead < buffer.length) {
            const result = await file.read(
                buffer,
                bytesRead,
                buffer.length - bytesRead,
                bytesRead,
            );
            if (!result.bytesRead) break;
            bytesRead += result.bytesRead;
        }
        if (bytesRead !== stat.size)
            throw new Error("The GIF Vault restore file changed while it was being read.");
        return Uint8Array.from(buffer.subarray(0, bytesRead));
    } finally {
        await file.close();
    }
}

export async function listFiles(event: IpcMainInvokeEvent, folderToken: string) {
    const rootPath = await getAuthorizedRoot(event, folderToken);
    return (await fs.readdir(rootPath, { withFileTypes: true })).map(entry => entry.name);
}
