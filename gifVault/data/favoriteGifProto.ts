/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { findLazy } from "@webpack";

export const FavoriteGIFProto = findLazy(m => m.typeName === "discord_protos.discord_users.v1.FavoriteGIF");
