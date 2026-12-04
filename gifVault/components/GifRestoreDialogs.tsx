/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import ErrorBoundary from "@components/ErrorBoundary";
import { Paragraph } from "@components/Paragraph";
import { RenderModalProps } from "@vencord/discord-types";
import {
    ChannelStore,
    closeModal,
    ConfirmModal,
    GuildStore,
    Modal,
    openModal,
    PermissionStore,
    TextInput,
    UserStore,
    useState,
    useStateFromStores,
} from "@webpack/common";

import {
    getGifRestoreDestinationError,
    resolveGifRestoreUploadLimit,
} from "../services/restore";

const ownedGifVaultDialogs = new Map<string, { key: string; accountId?: string }>();

function registerGifVaultDialog(key: string, accountId?: string) {
    ownedGifVaultDialogs.set(key, { key, accountId });
}

export function closeGifVaultRestoreDialogs(accountId?: string) {
    for (const [key, owned] of ownedGifVaultDialogs) {
        if (accountId && owned.accountId !== accountId) continue;
        closeModal(owned.key);
        ownedGifVaultDialogs.delete(key);
    }
}

export function askAboutExpiredGifUploads(accountId?: string) {
    return new Promise<boolean>(resolve => {
        let settled = false;
        const settle = (value: boolean) => {
            if (settled) return;
            settled = true;
            ownedGifVaultDialogs.delete(modalKey);
            resolve(value);
        };
        const modalKey = `GifVault-restore-expired-links-${accountId ?? "unknown"}`;
        registerGifVaultDialog(modalKey, accountId);
        openModal(modalProps => (
            <ConfirmModal
                {...modalProps}
                title="Restore GIFs with expired links?"
                subtitle="GIF Vault found an organization manifest. It can upload locally saved GIFs with expired or unavailable links to Discord, then add them back with their original folders."
                confirmText="Yes, upload and restore"
                cancelText="No, use valid URLs only"
                onConfirm={() => settle(true)}
                onCloseCallback={() => settle(false)}
            />
        ), { modalKey, onCloseCallback: () => settle(false) });
    });
}

export function askAboutIndeterminateGifUpload(filename: string, accountId?: string) {
    return new Promise<boolean>(resolve => {
        let settled = false;
        const settle = (value: boolean) => {
            if (settled) return;
            settled = true;
            ownedGifVaultDialogs.delete(modalKey);
            resolve(value);
        };
        const modalKey = `GifVault-restore-indeterminate-upload-${accountId ?? "unknown"}-${Date.now()}`;
        registerGifVaultDialog(modalKey, accountId);
        openModal(modalProps => (
            <ConfirmModal
                {...modalProps}
                title="Could not verify GIF source"
                subtitle={`GIF Vault couldn't verify "${filename}" because of CORS or a network issue. Uploading creates a real Discord message visible to people in the destination, and the attachment must remain accessible. If the original is still available, this could create a duplicate favorite.`}
                confirmText="Upload local file"
                cancelText="Skip this GIF"
                onConfirm={() => settle(true)}
                onCloseCallback={() => settle(false)}
            />
        ), { modalKey, onCloseCallback: () => settle(false) });
    });
}

export function askAboutUnresolvedGifUpload(filename: string, accountId?: string) {
    return new Promise<boolean>(resolve => {
        let settled = false;
        const settle = (value: boolean) => {
            if (settled) return;
            settled = true;
            ownedGifVaultDialogs.delete(modalKey);
            resolve(value);
        };
        const modalKey = `GifVault-restore-unresolved-upload-${accountId ?? "unknown"}-${Date.now()}`;
        registerGifVaultDialog(modalKey, accountId);
        openModal(modalProps => (
            <ConfirmModal
                {...modalProps}
                title="A previous upload may already exist"
                subtitle={`GIF Vault could not confirm whether the previous upload for "${filename}" created a Discord message. Retrying may create a duplicate message and favorite. Continue only if you accept that risk.`}
                confirmText="Retry upload"
                cancelText="Leave unresolved"
                onConfirm={() => settle(true)}
                onCloseCallback={() => settle(false)}
            />
        ), { modalKey, onCloseCallback: () => settle(false) });
    });
}

function formatGifRestoreBytes(bytes: number) {
    const units = ["B", "KiB", "MiB", "GiB"];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value)} ${units[unit]}`;
}

const GifRestoreChannelModal = ErrorBoundary.wrap(
    ({
        modalProps,
        initialChannelId,
        accountId,
        onProceed,
        onCancel,
    }: {
        modalProps: RenderModalProps;
        initialChannelId: string;
        accountId?: string;
        onProceed: (channelId: string) => void;
        onCancel: () => void;
    }) => {
        const [channelId, setChannelId] = useState(initialChannelId);

        const trimmedChannelId = channelId.trim();
        const validChannelId = /^\d{17,20}$/.test(trimmedChannelId);
        const channel = validChannelId ? ChannelStore.getChannel(trimmedChannelId) : undefined;
        const { destinationError, uploadPolicy } = useStateFromStores(
            [ChannelStore, GuildStore, PermissionStore, UserStore],
            () => ({
                destinationError: validChannelId
                    ? getGifRestoreDestinationError(trimmedChannelId)
                    : undefined,
                uploadPolicy: resolveGifRestoreUploadLimit(trimmedChannelId, accountId),
            }),
            [trimmedChannelId, accountId],
            (previous, current) =>
                previous.destinationError === current.destinationError &&
                previous.uploadPolicy.localSafetyBytes === current.uploadPolicy.localSafetyBytes &&
                previous.uploadPolicy.effectiveBytes === current.uploadPolicy.effectiveBytes &&
                previous.uploadPolicy.discord.status === current.uploadPolicy.discord.status &&
                (previous.uploadPolicy.discord.status === "verified"
                    ? current.uploadPolicy.discord.status === "verified" &&
                        previous.uploadPolicy.discord.bytes === current.uploadPolicy.discord.bytes
                    : current.uploadPolicy.discord.status === "unknown" &&
                        previous.uploadPolicy.discord.reason === current.uploadPolicy.discord.reason),
        );
        const effectiveLimit =
            uploadPolicy.discord.status === "verified"
                ? uploadPolicy.effectiveBytes === undefined
                    ? "Unavailable"
                    : formatGifRestoreBytes(uploadPolicy.effectiveBytes)
                : "Unknown (Discord limit not verified)";
        const canRestore = !!channel && !destinationError;

        return (
            <Modal
                {...modalProps}
                title="Choose an upload channel"
                actions={[
                    {
                        text: "Cancel",
                        variant: "secondary",
                        onClick: onCancel,
                    },
                    {
                        text: "Proceed with restore",
                        variant: "primary",
                        onClick: () => onProceed(trimmedChannelId),
                        disabled: !canRestore,
                    },
                ]}
            >
                <div className="vc-gif-vault-backupSettings">
                    <Paragraph>
                        Enter the ID of a channel in an empty private server or a DM channel ID
                        (including a bot's DMs, which I'd recommend).
                    </Paragraph>
                    <Paragraph>
                        GIF Vault creates real Discord messages containing uploaded files. They are
                        visible to destination participants, and attachments must remain accessible.
                        Never delete the server, channel, or restore messages.
                    </Paragraph>
                    <Paragraph>
                        You can use <code>/uploadgifshere</code> in a channel first instead of entering
                        an ID here. Run it before opening Restore GIFs from Folder again.
                    </Paragraph>
                    <Paragraph>
                        Uploading many GIFs may take time and may temporarily trigger Discord rate
                        limits. Try not to send other messages until the restore finishes.
                    </Paragraph>
                    <TextInput
                        value={channelId}
                        onChange={setChannelId}
                        placeholder="Discord channel ID"
                        aria-label="Discord upload channel ID"
                    />
                    <Paragraph>
                        <strong>Discord-reported per-file allowance:</strong>{" "}
                        {uploadPolicy.discord.status === "verified"
                            ? formatGifRestoreBytes(uploadPolicy.discord.bytes)
                            : "Unavailable (not verified)"}
                    </Paragraph>
                    <Paragraph>
                        <strong>GIF Vault local per-file ceiling:</strong>{" "}
                        {formatGifRestoreBytes(uploadPolicy.localSafetyBytes)}
                    </Paragraph>
                    <Paragraph>
                        <strong>Effective permitted file size:</strong> {effectiveLimit}
                    </Paragraph>
                    {uploadPolicy.discord.status === "unknown" && (
                        <Paragraph>
                            Upload attempts are capped at the local ceiling. Discord may still reject
                            an upload.
                        </Paragraph>
                    )}
                    {validChannelId && !channel && (
                        <Paragraph>
                            This channel was not found. Check the channel ID and make sure Discord can
                            access it.
                        </Paragraph>
                    )}
                    {channel && destinationError && <Paragraph>{destinationError}</Paragraph>}
                </div>
            </Modal>
        );
    },
    { noop: false },
);

export function askForGifRestoreChannel(initialChannelId: string, accountId?: string) {
    return new Promise<string | undefined>(resolve => {
        let settled = false;
        const modalKey = `GifVault-restore-channel-${accountId ?? "unknown"}-${Date.now()}`;
        const settle = (channelId: string | undefined) => {
            if (settled) return;
            settled = true;
            ownedGifVaultDialogs.delete(modalKey);
            resolve(channelId);
        };
        registerGifVaultDialog(modalKey, accountId);
        openModal(modalProps => (
            <GifRestoreChannelModal
                modalProps={modalProps}
                initialChannelId={initialChannelId}
                accountId={accountId}
                onProceed={channelId => {
                    settle(channelId);
                    modalProps.onClose();
                }}
                onCancel={() => {
                    modalProps.onClose();
                    settle(undefined);
                }}
            />
        ), {
            modalKey,
            onCloseCallback: () => settle(undefined),
        });
    });
}
