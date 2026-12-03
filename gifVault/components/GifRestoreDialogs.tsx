/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Paragraph } from "@components/Paragraph";
import { RenderModalProps } from "@vencord/discord-types";
import {
    ChannelStore,
    closeModal,
    ConfirmModal,
    Modal,
    openModal,
    TextInput,
    useState,
} from "@webpack/common";

import { getGifRestoreDestinationError } from "../services/restore";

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

function GifRestoreChannelModal({
    modalProps,
    initialChannelId,
    onProceed,
    onCancel,
}: {
    modalProps: RenderModalProps;
    initialChannelId: string;
    onProceed: (channelId: string) => void;
    onCancel: () => void;
}) {
    const [channelId, setChannelId] = useState(initialChannelId);

    const validChannelId = /^\d{17,20}$/.test(channelId.trim());
    const channel = validChannelId ? ChannelStore.getChannel(channelId.trim()) : undefined;
    const destinationError =
        channel && validChannelId
            ? getGifRestoreDestinationError(channelId.trim())
            : undefined;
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
                    onClick: () => onProceed(channelId.trim()),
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
}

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
