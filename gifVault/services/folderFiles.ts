/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export async function readDirectoryManifest(directory: FileSystemDirectoryHandle) {
    try {
        const handle = await directory.getFileHandle("gif-vault-export.json");
        return JSON.parse(await (await handle.getFile()).text()) as unknown;
    } catch (error) {
        if (error instanceof DOMException && error.name === "NotFoundError") return;
        throw error;
    }
}

export interface GifExportFileReadAdapter {
        listFiles(): Promise<string[]>;
        readTextFile(filename: string): Promise<string | undefined>;
        fileSize(filename: string): Promise<number>;
        sha256(filename: string): Promise<string>;
}

export function createBrowserExportFileReadAdapter(
        directory: FileSystemDirectoryHandle,
    ): GifExportFileReadAdapter {
        return {
            async listFiles() {
                const names: string[] = [];
                for await (const entry of (directory as any).values()) {
                    if (entry.kind === "file") names.push(entry.name);
                }
                return names;
            },
            async readTextFile(filename) {
                try {
                    const handle = await directory.getFileHandle(filename);
                    return await (await handle.getFile()).text();
                } catch (error) {
                    if (error instanceof DOMException && error.name === "NotFoundError")
                        return undefined;
                    throw error;
                }
            },
            async fileSize(filename) {
                try {
                    return (await (await directory.getFileHandle(filename)).getFile()).size;
                } catch (error) {
                    if (error instanceof DOMException && error.name === "NotFoundError")
                        return 0;
                    throw error;
                }
            },
            async sha256(filename) {
                const file = await (await directory.getFileHandle(filename)).getFile();
                const bytes = new Uint8Array(await file.arrayBuffer());
                const digest = await crypto.subtle.digest("SHA-256", bytes);
                return [...new Uint8Array(digest)]
                    .map(byte => byte.toString(16).padStart(2, "0"))
                    .join("");
            },
        };
}

export function createNativeExportFileReadAdapter(
        native: {
            listFiles(folderToken: string): Promise<string[]>;
            readTextFile(folderToken: string, filename: string): Promise<string | undefined>;
            fileSize(folderToken: string, filename: string): Promise<number>;
            sha256File(folderToken: string, filename: string): Promise<string>;
        },
        folderToken: string,
    ): GifExportFileReadAdapter {
        return {
            listFiles: () => native.listFiles(folderToken),
            readTextFile: filename => native.readTextFile(folderToken, filename),
            fileSize: filename => native.fileSize(folderToken, filename),
            sha256: filename => native.sha256File(folderToken, filename),
        };
}
