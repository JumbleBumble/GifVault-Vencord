/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./styles.css";

import { ApplicationCommandInputType, sendBotMessage } from "@api/Commands";
import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import definePlugin, { OptionType } from "@utils/types";
import {
    Menu,
    openModal,
    SelectedChannelStore,
    showToast,
    UserSettingsActionCreators,
} from "@webpack/common";

import { closeGifVaultRestoreDialogs } from "./components/GifRestoreDialogs";
import { GifVaultBackupSettings } from "./components/GifVaultBackupSettings";
import { SafeGifVaultModal } from "./components/GifVaultModal";
import {
    type GifVaultContextMenuMediaProps,
    resolveGifVaultContextMedia,
} from "./data/contextMenuMedia";
import { FavoriteGIFProto } from "./data/favoriteGifProto";
import {
    cacheGifVaultFolders,
    clearGifVaultFolderCache,
    getCachedGifVaultFolders,
    getFavoriteIdentityUrl,
    getNativeFavoriteMap,
    isRecord,
    normalizeGifFavoriteKey,
    positiveDimensionOr32,
    readLibraryData,
} from "./data/gifData";
import { DATA_KEY, DEFAULT_OPEN_KEYBIND, RESTORE_CHANNEL_KEY } from "./data/types";
import { logger } from "./logger";
import {
    getAccountScopedData,
    getCurrentGifVaultAccountId,
    isGifVaultAccountCurrent,
    setAccountScopedData,
    updateAccountScopedData,
} from "./services/accountStorage";
import {
    setLibraryGifFolders,
} from "./services/libraryMutations";
import {
    cancelGifVaultOperation,
    getGifVaultOperation,
} from "./services/operationManager";

const author = { name: "Jumble", id: 1135976262234542233n };

const settings = definePluginSettings({
    openMenuKeybind: {
        type: OptionType.STRING,
        displayName: "Open menu keybind",
        description: "Keyboard shortcut to open GIF Vault, for example Ctrl+Shift+G.",
        default: DEFAULT_OPEN_KEYBIND,
        isValid: value => typeof value === "string" && !!getKeybindModifiers(value),
    },
});

function getKeybindModifiers(value: string) {
    const parts = value.split("+").map(part => part.trim().toLocaleLowerCase());
    if (!parts.length || parts.some(part => !part)) return;

    const modifiers = {
        ctrl: false,
        alt: false,
        shift: false,
        meta: false,
    };
    let key: string | undefined;
    for (const part of parts) {
        switch (part) {
            case "ctrl":
            case "control":
                if (modifiers.ctrl) return;
                modifiers.ctrl = true;
                break;
            case "alt":
                if (modifiers.alt) return;
                modifiers.alt = true;
                break;
            case "shift":
                if (modifiers.shift) return;
                modifiers.shift = true;
                break;
            case "meta":
            case "cmd":
            case "command":
                if (modifiers.meta) return;
                modifiers.meta = true;
                break;
            default:
                if (key) return;
                key = part;
        }
    }

    if (!key || ["ctrl", "control", "alt", "shift", "meta", "cmd", "command"].includes(key)) return;
    const isNamedKey =
        /^(?:f(?:[1-9]|1\d|2[0-4]))$/.test(key) ||
        ["enter", "tab", "home", "end", "pageup", "pagedown", "insert", "delete", "backspace"].includes(key);
    if (!key.match(/^[a-z0-9]$/i) && !isNamedKey) return;
    if (!modifiers.ctrl && !modifiers.alt && !modifiers.shift && !modifiers.meta) return;
    return { ...modifiers, key };
}

function onKeydown(event: KeyboardEvent) {
    if (event.repeat || document.querySelector(".vc-gif-vault")) return;
    const { key: pressedKey, ctrlKey, altKey, shiftKey, metaKey, target } = event;
    const keybind = getKeybindModifiers(settings.store.openMenuKeybind);
    if (!keybind) return;
    const { key: configuredKey, ctrl, alt, shift, meta } = keybind;
    if (pressedKey.toLocaleLowerCase() !== configuredKey) return;
    if (ctrlKey !== ctrl || altKey !== alt || shiftKey !== shift || metaKey !== meta) return;

    if (
        target instanceof HTMLElement &&
        (target.isContentEditable || target.closest("input, textarea, select, [role='textbox']"))
    )
        return;

    event.preventDefault();
    openGifVault();
}

let gifVaultModalOpen = false;

function openGifVault() {
    const channelId = SelectedChannelStore.getChannelId();
    if (!channelId) return;
    if (gifVaultModalOpen) return;

    gifVaultModalOpen = true;
    try {
        openModal(
            modalProps => (
                <SafeGifVaultModal channelId={channelId} modalProps={modalProps} />
            ),
            {
                modalKey: "GifVault",
                onCloseCallback: () => {
                    gifVaultModalOpen = false;
                },
            },
        );
    } catch (error) {
        gifVaultModalOpen = false;
        throw error;
    }
}

function getGifFavoriteFormat(contentType: string | undefined, gifUrl: string) {
    if (/^video\//i.test(contentType ?? "")) return 2;
    if (!contentType && /\.(?:gifv|mp4|webm)$/i.test(new URL(gifUrl).pathname))
        return 2;
    return 1;
}

function getNextFavoriteOrder(favorites: Record<string, unknown>) {
    let nextOrder = -1;
    for (const value of Object.values(favorites)) {
        if (isRecord(value) && typeof value.order === "number" && Number.isFinite(value.order))
            nextOrder = Math.max(nextOrder, value.order);
    }
    return nextOrder + 1;
}

async function addGifToFolder({
    gifUrl,
    folder,
    expectedAccountId,
    contentType,
    width,
    height,
    previewUrl,
}: {
    gifUrl: string;
    folder: string;
    expectedAccountId: string;
    contentType?: string;
    width?: number;
    height?: number;
    previewUrl?: string;
}) {
    let favoritedForThisAction = false;
    try {
        const accountId = getCurrentGifVaultAccountId();
        if (!accountId)
            throw new Error("GIF Vault is unavailable until Discord identifies the current account.");
        if (accountId !== expectedAccountId)
            throw new Error("The Discord account changed. Try again.");

        const favoriteUrl = normalizeGifFavoriteKey(gifUrl);
        if (!favoriteUrl) throw new Error("The selected GIF URL is invalid.");

        const existingFavorite = Object.entries(getNativeFavoriteMap()).find(
            ([key, value]) => isRecord(value) && getFavoriteIdentityUrl(key, value) === favoriteUrl,
        );
        const updateExistingPreview = !!previewUrl &&
            !!existingFavorite &&
            isRecord(existingFavorite[1]) &&
            existingFavorite[1].src === gifUrl;
        let nativeFavoriteCreated = false;
        if (!existingFavorite || updateExistingPreview) {
            if (!isGifVaultAccountCurrent(accountId))
                throw new Error("The Discord account changed. Try again.");
            await UserSettingsActionCreators.FrecencyUserSettingsActionCreators.updateAsync(
                "favoriteGifs",
                current => {
                    if (!isGifVaultAccountCurrent(accountId))
                        throw new DOMException("The Discord account changed.", "AbortError");
                    if (!isRecord(current))
                        throw new Error("Discord's favorite GIF settings are unavailable.");

                    const gifs = isRecord(current.gifs) ? current.gifs : {};
                    current.gifs = gifs;
                    const existing = Object.entries(gifs).find(
                        ([key, value]) =>
                            isRecord(value) &&
                            getFavoriteIdentityUrl(key, value) === favoriteUrl,
                    );
                    if (existing) {
                        if (
                            previewUrl &&
                            isRecord(existing[1]) &&
                            existing[1].src === gifUrl
                        ) {
                            gifs[existing[0]] = FavoriteGIFProto.create({
                                ...existing[1],
                                src: previewUrl,
                            });
                        }
                        return;
                    }

                    gifs[favoriteUrl] = FavoriteGIFProto.create({
                        format: getGifFavoriteFormat(contentType, gifUrl),
                        src: previewUrl ?? gifUrl,
                        width: positiveDimensionOr32(width),
                        height: positiveDimensionOr32(height),
                        order: getNextFavoriteOrder(gifs),
                    });
                    nativeFavoriteCreated = true;
                },
                0,
                (error: unknown) => {
                    logger.error("Discord failed to save a GIF Vault favorite", error);
                    showToast({
                        text: "The GIF was added locally, but Discord could not save the favorite. Its folder assignment may already be saved.",
                        variant: "critical",
                    });
                },
            );
        }

        const nativeFavorite = Object.entries(getNativeFavoriteMap()).find(
            ([key, value]) => isRecord(value) && getFavoriteIdentityUrl(key, value) === favoriteUrl,
        );
        if (!nativeFavorite)
            throw new Error("Discord did not add the GIF to its favorite list.");
        favoritedForThisAction = nativeFavoriteCreated;
        if (!isGifVaultAccountCurrent(accountId))
            throw new Error("The Discord account changed. Try again.");
        const library = readLibraryData(
            (await getAccountScopedData<unknown>(DATA_KEY, DATA_KEY, accountId)).value,
        );
        if (!library.folders.includes(folder))
            throw new Error("The selected GIF Vault folder no longer exists.");

        await updateAccountScopedData(
            DATA_KEY,
            old => {
                const latest = readLibraryData(old);
                if (!latest.folders.includes(folder))
                    throw new Error("The selected GIF Vault folder no longer exists.");
                const currentFavorite = Object.entries(getNativeFavoriteMap()).find(
                    ([key, value]) =>
                        isRecord(value) && getFavoriteIdentityUrl(key, value) === favoriteUrl,
                );
                if (!currentFavorite)
                    throw new Error("The GIF is no longer in Discord's favorite list.");
                const currentGifKey = currentFavorite[0];
                const folders = [...new Set([
                    ...(latest.assignments[currentGifKey] ?? []),
                    folder,
                ])];
                const updated = setLibraryGifFolders(latest, currentGifKey, folders);
                if (!updated.assignments[currentGifKey]?.includes(folder))
                    throw new Error("The GIF could not be assigned to that folder.");
                return updated;
            },
            accountId,
        );
        if (!isGifVaultAccountCurrent(accountId))
            throw new Error("The Discord account changed. Try again.");
        showToast({
            text: `Added GIF to ${folder}.`,
            variant: "success",
        });
    } catch (error) {
        logger.error("Failed to add a GIF to a GIF Vault folder", error);
        showToast({
            text: favoritedForThisAction
                ? "The GIF was favorited, but could not be added to that folder. Check the Vencord console for details."
                : "Failed to add the GIF to that folder. Check the Vencord console for details.",
            variant: "critical",
        });
    }
}

const patchGifContextMenu: NavContextMenuPatchCallback = (
    children,
    props: GifVaultContextMenuMediaProps & { target?: HTMLElement; } = {},
) => {
    const { target } = props;
    const favoriteableType = props.favoriteableType ?? target?.dataset.type;
    const embeddedVideos = target instanceof HTMLVideoElement
        ? undefined
        : target?.closest('[class*="embedVideo_"]')?.querySelectorAll("video");
    const targetVideo = target instanceof HTMLVideoElement
        ? target
        : embeddedVideos?.length === 1
            ? embeddedVideos[0]
            : undefined;
    const targetMediaType =
        targetVideo
            ? "VIDEO"
            : target instanceof HTMLImageElement
                ? "IMAGE"
                : undefined;
    const targetMediaUrl = targetVideo
        ? targetVideo.currentSrc || targetVideo.src
        : target instanceof HTMLImageElement
            ? target.currentSrc || target.src
            : undefined;
    const media = resolveGifVaultContextMedia({
        ...props,
        favoriteableType,
        targetMediaType,
        targetMediaUrl,
    });
    if (!media || !normalizeGifFavoriteKey(media.url)) return;

    const accountId = getCurrentGifVaultAccountId();
    if (!accountId || !isGifVaultAccountCurrent(accountId)) return;
    const folders = getCachedGifVaultFolders(accountId);
    if (!folders.length) return;

    children.push(
        <Menu.MenuItem
            id="vc-gif-vault-context-menu"
            key="vc-gif-vault-context-menu"
            label="Add to GIF Vault"
        >
            {folders.map(folder => (
                <Menu.MenuItem
                    id={`vc-gif-vault-folder-${folder}`}
                    key={folder}
                    label={folder}
                    action={() => void addGifToFolder({
                        gifUrl: media.url,
                        folder,
                        expectedAccountId: accountId,
                        contentType: media.contentType,
                        width: media.width,
                        height: media.height,
                        previewUrl: media.previewUrl,
                    })}
                />
            ))}
        </Menu.MenuItem>,
    );
};

export default definePlugin({
    name: "GifVault",
    description:
        "Organize favorite GIFs into folders, search them, and preview random favorites before posting.",
    authors: [author],
    settings,
    settingsAboutComponent: GifVaultBackupSettings,
    commands: [
        {
            name: "uploadgifshere",
            description: "Set this channel as the GIF Vault folder restore upload channel.",
            inputType: ApplicationCommandInputType.BUILT_IN,
            options: [],
            async execute(_args, ctx) {
                const accountId = getCurrentGifVaultAccountId();
                if (!accountId) {
                    sendBotMessage(ctx.channel.id, {
                        content: "GIF Vault could not identify the current Discord account.",
                    });
                    return;
                }
                try {
                    await setAccountScopedData(RESTORE_CHANNEL_KEY, ctx.channel.id, accountId);
                    if (!isGifVaultAccountCurrent(accountId)) {
                        sendBotMessage(ctx.channel.id, {
                            content: "The Discord account changed before GIF Vault could confirm this channel.",
                        });
                        return;
                    }
                    sendBotMessage(ctx.channel.id, {
                        content:
                            "GIF Vault will upload restored GIF files to this channel. Do not delete this channel or server while folder restore is running.",
                    });
                } catch (error) {
                    logger.error("Failed to persist GIF Vault restore channel", error);
                    sendBotMessage(ctx.channel.id, {
                        content: "GIF Vault could not save this restore channel. Try the command again.",
                    });
                }
            },
        },
    ],

    start() {
        document.addEventListener("keydown", onKeydown);
        const accountId = getCurrentGifVaultAccountId();
        if (!accountId) {
            clearGifVaultFolderCache();
            return;
        }
        getAccountScopedData<unknown>(DATA_KEY, DATA_KEY, accountId)
            .then(({ value }) => {
                if (!isGifVaultAccountCurrent(accountId)) return;
                cacheGifVaultFolders(readLibraryData(value).folders, accountId);
            })
            .catch(error => logger.error("Failed to load GIF Vault folders", error));
    },

    stop() {
        document.removeEventListener("keydown", onKeydown);
        const operation = getGifVaultOperation();
        if (operation) cancelGifVaultOperation(operation.id);
        clearGifVaultFolderCache();
        closeGifVaultRestoreDialogs();
    },

    contextMenus: {
        "expression-picker": patchGifContextMenu,
        "image-context": patchGifContextMenu,
        "gif-picker": patchGifContextMenu,
        message: patchGifContextMenu,
    },

    patches: [
        {
            find: "renderHeaderContent(){",
            replacement: {
                match: /children:\[(\i),this\.renderHeaderContent\(\)\]/,
                replace:
                    'children:[$1,this.renderHeaderContent(),this.state&&this.state.resultType==="Favorites"?$self.GifVaultButton():null]',
            },
        },
    ],

    GifVaultButton: ErrorBoundary.wrap(
        () => (
            <Button
                className="vc-gif-vault-pickerButton"
                variant="secondary"
                size="small"
                onClick={openGifVault}
            >
                Organize favorites
            </Button>
        ),
        { noop: true },
    ),
});
