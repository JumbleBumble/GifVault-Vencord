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
    getGifFavoriteCompressionCandidates,
    type GifFavoriteCompressionPreflight,
    type GifFavoriteCompressionCandidate,
    resolveGifRestoreUploadLimit,
} from "../services/restore";

export interface GifDownloadConfiguration {
    compressDownloadedMedia: boolean;
    targetMb: number;
    allowFpsReduction: boolean;
    recompressExistingBackups: boolean;
    removeUnavailableFavorites: boolean;
}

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
    return new Promise<boolean>((resolve) => {
        let settled = false;
        const settle = (value: boolean) => {
            if (settled) return;
            settled = true;
            ownedGifVaultDialogs.delete(modalKey);
            resolve(value);
        };
        const modalKey = `GifVault-restore-expired-links-${accountId ?? "unknown"}`;
        registerGifVaultDialog(modalKey, accountId);
        openModal(
            (modalProps) => (
                <ConfirmModal
                    {...modalProps}
                    title="Restore GIFs with expired links?"
                    subtitle="GIF Vault found an organization manifest. It can upload locally saved GIFs with expired or unavailable links to Discord, then add them back with their original folders."
                    confirmText="Yes, upload and restore"
                    cancelText="No, use valid URLs only"
                    onConfirm={() => settle(true)}
                    onCloseCallback={() => settle(false)}
                />
            ),
            { modalKey, onCloseCallback: () => settle(false) },
        );
    });
}

export function askAboutIndeterminateGifUpload(filename: string, accountId?: string) {
    return new Promise<boolean>((resolve) => {
        let settled = false;
        const settle = (value: boolean) => {
            if (settled) return;
            settled = true;
            ownedGifVaultDialogs.delete(modalKey);
            resolve(value);
        };
        const modalKey = `GifVault-restore-indeterminate-upload-${accountId ?? "unknown"}-${Date.now()}`;
        registerGifVaultDialog(modalKey, accountId);
        openModal(
            (modalProps) => (
                <ConfirmModal
                    {...modalProps}
                    title="Could not verify GIF source"
                    subtitle={`GIF Vault couldn't verify "${filename}" because of CORS or a network issue. Uploading creates a real Discord message visible to people in the destination, and the attachment must remain accessible. If the original is still available, this could create a duplicate favorite.`}
                    confirmText="Upload local file"
                    cancelText="Skip this GIF"
                    onConfirm={() => settle(true)}
                    onCloseCallback={() => settle(false)}
                />
            ),
            { modalKey, onCloseCallback: () => settle(false) },
        );
    });
}

export function askAboutUnresolvedGifUpload(filename: string, accountId?: string) {
    return new Promise<boolean>((resolve) => {
        let settled = false;
        const settle = (value: boolean) => {
            if (settled) return;
            settled = true;
            ownedGifVaultDialogs.delete(modalKey);
            resolve(value);
        };
        const modalKey = `GifVault-restore-unresolved-upload-${accountId ?? "unknown"}-${Date.now()}`;
        registerGifVaultDialog(modalKey, accountId);
        openModal(
            (modalProps) => (
                <ConfirmModal
                    {...modalProps}
                    title="A previous upload may already exist"
                    subtitle={`GIF Vault could not confirm whether the previous upload for "${filename}" created a Discord message. Retrying may create a duplicate message and favorite. Continue only if you accept that risk.`}
                    confirmText="Retry upload"
                    cancelText="Leave unresolved"
                    onConfirm={() => settle(true)}
                    onCloseCallback={() => settle(false)}
                />
            ),
            { modalKey, onCloseCallback: () => settle(false) },
        );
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
                        You can use <code>/uploadgifshere</code> in a channel first instead of
                        entering an ID here. Run it before opening Restore GIFs from Folder again.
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
                            Upload attempts are capped at the local ceiling. Discord may still
                            reject an upload.
                        </Paragraph>
                    )}
                    {validChannelId && !channel && (
                        <Paragraph>
                            This channel was not found. Check the channel ID and make sure Discord
                            can access it.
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
    return new Promise<string | undefined>((resolve) => {
        let settled = false;
        const modalKey = `GifVault-restore-channel-${accountId ?? "unknown"}-${Date.now()}`;
        const settle = (channelId: string | undefined) => {
            if (settled) return;
            settled = true;
            ownedGifVaultDialogs.delete(modalKey);
            resolve(channelId);
        };
        registerGifVaultDialog(modalKey, accountId);
        openModal(
            (modalProps) => (
                <GifRestoreChannelModal
                    modalProps={modalProps}
                    initialChannelId={initialChannelId}
                    accountId={accountId}
                    onProceed={(channelId) => {
                        settle(channelId);
                        modalProps.onClose();
                    }}
                    onCancel={() => {
                        modalProps.onClose();
                        settle(undefined);
                    }}
                />
            ),
            {
                modalKey,
                onCloseCallback: () => settle(undefined),
            },
        );
    });
}

export interface GifFavoriteCompressionConfiguration {
    targetBytes: number;
    allowFpsReduction: boolean;
    channelId: string;
    candidates: GifFavoriteCompressionCandidate[];
    skippedByEstimateCount: number;
}

const GifFavoriteCompressionModal = ErrorBoundary.wrap(
    ({
        modalProps,
        preflight,
        initialTargetMb,
        initialChannelId,
        accountId,
        onProceed,
        onCancel,
    }: {
        modalProps: RenderModalProps;
        preflight: GifFavoriteCompressionPreflight;
        initialTargetMb: number;
        initialChannelId: string;
        accountId?: string;
        onProceed: (configuration: GifFavoriteCompressionConfiguration) => void;
        onCancel: () => void;
    }) => {
        const [targetMb, setTargetMb] = useState(initialTargetMb);
        const [channelId, setChannelId] = useState(initialChannelId);
        const [allowFpsReduction, setAllowFpsReduction] = useState(false);
        const targetBytes = targetMb * 1024 * 1024;
        const candidates = getGifFavoriteCompressionCandidates(preflight, targetBytes);
        const estimatedOriginalBytes = candidates.reduce(
            (total, candidate) => total + (candidate.estimatedOriginalSize ?? 0),
            0,
        );
        const estimatedUnderTargetCount = preflight.candidates.filter(
            (candidate) =>
                candidate.estimatedOriginalSize !== undefined &&
                candidate.estimatedOriginalSize <= targetBytes,
        ).length;
        const unknownOriginalSizes = preflight.candidates.filter(
            (candidate) => candidate.estimatedOriginalSize === undefined,
        ).length;
        const skippedByEstimateCount = preflight.candidates.length - candidates.length;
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
        const canProceed =
            candidates.length > 0 &&
            !!channel &&
            !destinationError &&
            (uploadPolicy.effectiveBytes === undefined ||
                targetBytes <= uploadPolicy.effectiveBytes);

        return (
            <Modal
                {...modalProps}
                title="Compress Favorites"
                actions={[
                    {
                        text: "Cancel",
                        variant: "secondary",
                        onClick: onCancel,
                    },
                    {
                        text: "Confirm and compress",
                        variant: "primary",
                        onClick: () =>
                            onProceed({
                                targetBytes,
                                allowFpsReduction,
                                channelId: trimmedChannelId,
                                candidates,
                                skippedByEstimateCount,
                            }),
                        disabled: !canProceed,
                    },
                ]}
            >
                <div className="vc-gif-vault-backupSettings">
                    <Paragraph>
                        This is a lossy replacement operation. GIF Vault will upload each validated
                        compressed file to Discord, then replace the matching favorite. Uploaded
                        files are visible to people who can access the selected channel.
                    </Paragraph>
                    <Paragraph>
                        Keep an uncompressed Download all GIFs backup if you may want to recover the
                        original media quality later. Actual savings depend on each file's
                        compression result; only outputs smaller than the original and within the
                        selected target will be uploaded.
                    </Paragraph>
                    <label>
                        Maximum file size: <output>{targetMb} MiB</output>
                        <input
                            type="range"
                            min={1}
                            max={80}
                            step={1}
                            value={targetMb}
                            onChange={(event) => setTargetMb(Number(event.currentTarget.value))}
                            aria-label="Maximum compressed favorite size in MiB"
                        />
                    </label>
                    <label>
                        <input
                            type="checkbox"
                            checked={allowFpsReduction}
                            onChange={event =>
                                setAllowFpsReduction(event.currentTarget.checked)
                            }
                        />
                        Allow reduced frame rate for animated GIFs
                    </label>
                    <Paragraph>
                        This is off by default and applies only when the verified native FFmpeg
                        backend is available. It may reduce frame rate only if palette optimization
                        and proportional resizing are insufficient; duration and looping are still
                        validated.
                    </Paragraph>
                    <Paragraph>
                        <strong>Will download based on size estimates:</strong> {candidates.length}.{" "}
                        <strong>Estimated original total for these candidates:</strong>{" "}
                        {formatGifRestoreBytes(estimatedOriginalBytes)}.
                    </Paragraph>
                    <Paragraph>
                        Only favorites whose first media URL reports a Content-Length above this
                        target will be downloaded. {estimatedUnderTargetCount} estimate at or below
                        the target and will be left unchanged; {unknownOriginalSizes} have no usable
                        size estimate and will also be left unchanged. HEAD sizes are only a
                        screening estimate, so inaccurate or missing sizes can cause eligible media
                        to be missed. Downloaded bytes still determine actual format, animation, and
                        compression eligibility; Content-Type is advisory.
                    </Paragraph>
                    <Paragraph>
                        {preflight.unsupportedCount} favorite
                        {preflight.unsupportedCount === 1 ? "" : "s"} did not have a unique source
                        identity or candidate URL and will be left unchanged.
                    </Paragraph>
                    <Paragraph>
                        Select an upload channel in an empty private server or a DM (including a
                        bot's DMs). You can use <code>/uploadgifshere</code> before opening this
                        dialog. Do not delete the channel, server, or uploaded messages.
                    </Paragraph>
                    <TextInput
                        value={channelId}
                        onChange={setChannelId}
                        placeholder="Discord upload channel ID"
                        aria-label="Discord upload channel ID for compressed favorites"
                    />
                    {uploadPolicy.discord.status === "unknown" && channel && (
                        <Paragraph>
                            Discord's per-file limit is not verified. GIF Vault will still enforce
                            its local ceiling of{" "}
                            {formatGifRestoreBytes(uploadPolicy.localSafetyBytes)}; Discord may
                            reject larger files.
                        </Paragraph>
                    )}
                    {channel && destinationError && <Paragraph>{destinationError}</Paragraph>}
                    {channel &&
                        !destinationError &&
                        uploadPolicy.effectiveBytes !== undefined &&
                        targetBytes > uploadPolicy.effectiveBytes && (
                            <Paragraph>
                                The selected target exceeds this channel's effective per-file upload
                                limit of {formatGifRestoreBytes(uploadPolicy.effectiveBytes)}.
                            </Paragraph>
                        )}
                    {validChannelId && !channel && (
                        <Paragraph>
                            This channel was not found. Check the ID and make sure Discord can
                            access it.
                        </Paragraph>
                    )}
                    {candidates.length === 0 && (
                        <Paragraph>
                            No known size estimate exceeds this target. Lower the target to include
                            more estimated candidates; unknown sizes remain unchanged.
                        </Paragraph>
                    )}
                </div>
            </Modal>
        );
    },
    { noop: false },
);

const GifDownloadConfigurationModal = ErrorBoundary.wrap(
    ({
        modalProps,
        initialConfiguration,
        onProceed,
        onCancel,
    }: {
        modalProps: RenderModalProps;
        initialConfiguration: GifDownloadConfiguration;
        onProceed: (configuration: GifDownloadConfiguration) => void;
        onCancel: () => void;
    }) => {
        const [compressDownloadedMedia, setCompressDownloadedMedia] = useState(
            initialConfiguration.compressDownloadedMedia,
        );
        const [targetMb, setTargetMb] = useState(initialConfiguration.targetMb);
        const [allowFpsReduction, setAllowFpsReduction] = useState(
            initialConfiguration.allowFpsReduction,
        );
        const [recompressExistingBackups, setRecompressExistingBackups] = useState(
            initialConfiguration.recompressExistingBackups,
        );
        const [removeUnavailableFavorites, setRemoveUnavailableFavorites] = useState(
            initialConfiguration.removeUnavailableFavorites,
        );

        return (
            <Modal
                {...modalProps}
                title="Download all GIFs"
                actions={[
                    {
                        text: "Cancel",
                        variant: "secondary",
                        onClick: onCancel,
                    },
                    {
                        text: "Choose folder",
                        variant: "primary",
                        onClick: () =>
                            onProceed({
                                compressDownloadedMedia,
                                targetMb,
                                allowFpsReduction,
                                recompressExistingBackups,
                                removeUnavailableFavorites,
                            }),
                    },
                ]}
            >
                <div className="vc-gif-vault-backupSettings vc-gif-vault-downloadOptions">
                    <Paragraph>
                        Download favorite GIF media and save a reimport-ready organization manifest
                        in a selected folder. These options only affect this download.
                    </Paragraph>
                    <label>
                        <input
                            type="checkbox"
                            checked={compressDownloadedMedia}
                            onChange={event =>
                                setCompressDownloadedMedia(event.currentTarget.checked)
                            }
                        />
                        Compress downloaded media
                    </label>
                    {compressDownloadedMedia && (
                        <>
                            <label>
                                Maximum file size: <output>{targetMb} MiB</output>
                                <input
                                    type="range"
                                    min={1}
                                    max={80}
                                    step={1}
                                    value={targetMb}
                                    onChange={event =>
                                        setTargetMb(Number(event.currentTarget.value))
                                    }
                                    aria-label="Maximum downloaded media size in MiB"
                                />
                            </label>
                            <label>
                                <input
                                    type="checkbox"
                                    checked={allowFpsReduction}
                                    onChange={event =>
                                        setAllowFpsReduction(event.currentTarget.checked)
                                    }
                                />
                                Allow reduced frame rate for animated GIFs
                            </label>
                            <Paragraph>
                                Frame-rate reduction is off by default and uses the verified native
                                FFmpeg backend only when other compression steps cannot meet the
                                target.
                            </Paragraph>
                            <label>
                                <input
                                    type="checkbox"
                                    checked={recompressExistingBackups}
                                    onChange={event =>
                                        setRecompressExistingBackups(event.currentTarget.checked)
                                    }
                                />
                                Compress existing GIFs in the backup folder
                            </label>
                            <Paragraph>
                                Existing valid GIF files are recompressed locally and replace their
                                current backup files. Unsupported files remain unchanged.
                            </Paragraph>
                        </>
                    )}
                    <label>
                        <input
                            type="checkbox"
                            checked={removeUnavailableFavorites}
                            onChange={event =>
                                setRemoveUnavailableFavorites(event.currentTarget.checked)
                            }
                        />
                        Remove unavailable favorites after Download All
                    </label>
                    <Paragraph>
                        GIF Vault asks for confirmation one favorite at a time before removing it
                        from Discord and GIF Vault data.
                    </Paragraph>
                </div>
            </Modal>
        );
    },
    { noop: false },
);

export function askForGifDownloadConfiguration(
    initialConfiguration: GifDownloadConfiguration,
    accountId?: string,
) {
    return new Promise<GifDownloadConfiguration | undefined>((resolve) => {
        let settled = false;
        const modalKey = `GifVault-download-all-${accountId ?? "unknown"}-${Date.now()}`;
        const settle = (configuration: GifDownloadConfiguration | undefined) => {
            if (settled) return;
            settled = true;
            ownedGifVaultDialogs.delete(modalKey);
            resolve(configuration);
        };
        registerGifVaultDialog(modalKey, accountId);
        openModal(
            (modalProps) => (
                <GifDownloadConfigurationModal
                    modalProps={modalProps}
                    initialConfiguration={initialConfiguration}
                    onProceed={configuration => {
                        settle(configuration);
                        modalProps.onClose();
                    }}
                    onCancel={() => {
                        modalProps.onClose();
                        settle(undefined);
                    }}
                />
            ),
            {
                modalKey,
                onCloseCallback: () => settle(undefined),
            },
        );
    });
}

const GifFavoritePreviewMigrationModal = ErrorBoundary.wrap(
    ({
        modalProps,
        initialChannelId,
        candidateCount,
        onProceed,
        onCancel,
    }: {
        modalProps: RenderModalProps;
        initialChannelId: string;
        candidateCount: number;
        onProceed: (channelId: string) => void;
        onCancel: () => void;
    }) => {
        const [channelId, setChannelId] = useState(initialChannelId);
        const trimmedChannelId = channelId.trim();
        const validChannelId = /^\d{17,20}$/.test(trimmedChannelId);
        const channel = validChannelId ? ChannelStore.getChannel(trimmedChannelId) : undefined;
        const destinationError = validChannelId
            ? getGifRestoreDestinationError(trimmedChannelId)
            : undefined;

        return (
            <Modal
                {...modalProps}
                title="Migrate external GIF Vault previews"
                actions={[
                    {
                        text: "Cancel",
                        variant: "secondary",
                        onClick: onCancel,
                    },
                    {
                        text: `Confirm and upload ${candidateCount}`,
                        variant: "primary",
                        onClick: () => onProceed(trimmedChannelId),
                        disabled: candidateCount === 0 || !channel || !!destinationError,
                    },
                ]}
            >
                <div className="vc-gif-vault-backupSettings">
                    <Paragraph>
                        GIF Vault will download and upload {candidateCount} favorite
                        {candidateCount === 1 ? "" : "s"} whose current preview URL is not hosted by
                        Discord, then replace each favorite with its uploaded Discord attachment.
                    </Paragraph>
                    <Paragraph>
                        This creates real Discord messages visible to people with access to the
                        destination. Back up your favorites first if you need to preserve original
                        URLs, and only migrate media you are allowed to re-upload. Failed items can
                        be retried; the one-time button disappears only when all eligible previews
                        have migrated.
                    </Paragraph>
                    <Paragraph>
                        Use an empty private channel or DM. <code>/uploadgifshere</code> sets the
                        default destination.
                    </Paragraph>
                    <TextInput
                        value={channelId}
                        onChange={setChannelId}
                        placeholder="Discord upload channel ID"
                        aria-label="Discord upload channel ID for preview migration"
                    />
                    {channel && destinationError && <Paragraph>{destinationError}</Paragraph>}
                    {validChannelId && !channel && (
                        <Paragraph>
                            This channel was not found. Check the ID and make sure Discord can
                            access it.
                        </Paragraph>
                    )}
                </div>
            </Modal>
        );
    },
    { noop: false },
);

export function askForGifFavoritePreviewMigration(
    initialChannelId: string,
    candidateCount: number,
    accountId?: string,
) {
    return new Promise<string | undefined>((resolve) => {
        let settled = false;
        const modalKey = `GifVault-preview-migration-${accountId ?? "unknown"}-${Date.now()}`;
        const settle = (channelId: string | undefined) => {
            if (settled) return;
            settled = true;
            ownedGifVaultDialogs.delete(modalKey);
            resolve(channelId);
        };
        registerGifVaultDialog(modalKey, accountId);
        openModal(
            modalProps => (
                <GifFavoritePreviewMigrationModal
                    modalProps={modalProps}
                    initialChannelId={initialChannelId}
                    candidateCount={candidateCount}
                    onProceed={channelId => {
                        settle(channelId);
                        modalProps.onClose();
                    }}
                    onCancel={() => {
                        modalProps.onClose();
                        settle(undefined);
                    }}
                />
            ),
            {
                modalKey,
                onCloseCallback: () => settle(undefined),
            },
        );
    });
}

export function askForGifFavoriteCompression(
    preflight: GifFavoriteCompressionPreflight,
    initialTargetMb: number,
    initialChannelId: string,
    accountId?: string,
) {
    return new Promise<GifFavoriteCompressionConfiguration | undefined>((resolve) => {
        let settled = false;
        const modalKey = `GifVault-compress-favorites-${accountId ?? "unknown"}-${Date.now()}`;
        const settle = (configuration: GifFavoriteCompressionConfiguration | undefined) => {
            if (settled) return;
            settled = true;
            ownedGifVaultDialogs.delete(modalKey);
            resolve(configuration);
        };
        registerGifVaultDialog(modalKey, accountId);
        openModal(
            (modalProps) => (
                <GifFavoriteCompressionModal
                    modalProps={modalProps}
                    preflight={preflight}
                    initialTargetMb={initialTargetMb}
                    initialChannelId={initialChannelId}
                    accountId={accountId}
                    onProceed={(configuration) => {
                        settle(configuration);
                        modalProps.onClose();
                    }}
                    onCancel={() => {
                        modalProps.onClose();
                        settle(undefined);
                    }}
                />
            ),
            {
                modalKey,
                onCloseCallback: () => settle(undefined),
            },
        );
    });
}
