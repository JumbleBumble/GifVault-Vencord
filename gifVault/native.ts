/*
 * Vencord, a modification for Discord's web app
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { dialog, IpcMainInvokeEvent } from "electron";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

interface AuthorizedFolder {
    rootPath: string;
    senderId: number;
    operation: "export" | "restore";
    expiresAt: number;
}

const authorizedFolders = new Map<string, AuthorizedFolder>();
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

async function getAuthorizedRoot(event: IpcMainInvokeEvent, token: string) {
    const authorization = authorizedFolders.get(token);
    if (
        !authorization ||
        authorization.senderId !== event.sender.id ||
        authorization.expiresAt <= Date.now()
    ) {
        authorizedFolders.delete(token);
        throw new Error("GIF Vault folder authorization is missing or expired.");
    }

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

export async function readTextFile(event: IpcMainInvokeEvent, folderToken: string, filename: string) {
    try {
        return await fs.readFile(await resolveSafeFile(event, folderToken, filename), "utf8");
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
    const buffer = await fs.readFile(await resolveSafeFile(event, folderToken, filename));
    return createHash("sha256").update(buffer).digest("hex");
}

export async function writeTextFile(event: IpcMainInvokeEvent, folderToken: string, filename: string, content: string) {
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

async function getStagingDirectory(
    event: IpcMainInvokeEvent,
    folderToken: string,
    stagingId: string,
) {
    if (!isSafeStagingId(stagingId))
        throw new Error("GIF Vault staging identifier is invalid.");

    const rootPath = await getAuthorizedRoot(event, folderToken);
    return path.join(rootPath, `.gif-vault-staging-${stagingId}`);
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

    const stagingDirectory = await getStagingDirectory(event, folderToken, stagingId);
    await fs.mkdir(stagingDirectory, { recursive: true });
    const stagedPath = path.join(stagingDirectory, filename);
    await fs.writeFile(stagedPath, bytes, { flag: "wx" });
}

export async function commitStagedExport(
    event: IpcMainInvokeEvent,
    folderToken: string,
    stagingId: string,
    manifest: string,
    filenames: string[],
) {
    if (!isSafeStagingId(stagingId))
        throw new Error("GIF Vault staging identifier is invalid.");
    if (filenames.some(filename => !isSafeBasename(filename)))
        throw new Error("GIF Vault filename is invalid or unsafe.");

    const rootPath = await getAuthorizedRoot(event, folderToken);
    const stagingDirectory = path.join(rootPath, `.gif-vault-staging-${stagingId}`);
    const backupDirectory = path.join(stagingDirectory, `.previous-${randomUUID()}`);

    const backedUp = new Map<string, string>();
    const attempted = new Set<string>();
    try {
        await fs.mkdir(backupDirectory, { recursive: true });

        for (const filename of filenames) {
            attempted.add(filename);
            const stagedPath = path.join(stagingDirectory, filename);
            const targetPath = path.join(rootPath, filename);

            try {
                const stat = await fs.lstat(targetPath);
                if (!stat.isFile())
                    throw new Error("GIF Vault export target is not a regular file.");
                const backupPath = path.join(backupDirectory, filename);
                await fs.rename(targetPath, backupPath);
                backedUp.set(filename, backupPath);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                    throw error;
            }

            await fs.rename(stagedPath, targetPath);
        }

        const manifestPath = path.join(rootPath, "gif-vault-export.json");
        const temporaryManifestPath = path.join(
            rootPath,
            `.gif-vault-${randomUUID()}.tmp`,
        );
        try {
            await fs.writeFile(temporaryManifestPath, manifest, "utf8");
            await fs.rename(temporaryManifestPath, manifestPath);
        } catch (error) {
            await fs.rm(temporaryManifestPath, { force: true }).catch(() => undefined);
            throw error;
        }
    } catch (error) {
        for (const filename of [...attempted].reverse()) {
            await fs.rm(path.join(rootPath, filename), { force: true }).catch(() => undefined);
            const backupPath = backedUp.get(filename);
            if (backupPath) {
                await fs.rename(backupPath, path.join(rootPath, filename)).catch(() => undefined);
            }
        }
        throw error;
    } finally {
        await fs.rm(stagingDirectory, { recursive: true, force: true }).catch(() => undefined);
    }
}

export async function cleanupStagedExport(
    event: IpcMainInvokeEvent,
    folderToken: string,
    stagingId: string,
) {
    if (!isSafeStagingId(stagingId)) return;
    const stagingDirectory = await getStagingDirectory(event, folderToken, stagingId);
    await fs.rm(stagingDirectory, { recursive: true, force: true });
}

export async function readFileBytes(event: IpcMainInvokeEvent, folderToken: string, filename: string) {
    const buffer = await fs.readFile(await resolveSafeFile(event, folderToken, filename));
    return Uint8Array.from(buffer);
}

export async function listFiles(event: IpcMainInvokeEvent, folderToken: string) {
    const rootPath = await getAuthorizedRoot(event, folderToken);
    return (await fs.readdir(rootPath, { withFileTypes: true }))
        .filter(entry => entry.isFile())
        .map(entry => entry.name);
}
