/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Jumble
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
	closeSync,
	createReadStream,
	createWriteStream,
	openSync,
	promises as fs,
	writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { finished } from 'node:stream/promises'

import { BrowserWindow, dialog, IpcMainInvokeEvent } from 'electron'
import { AsyncUnzipInflate, Unzip, UnzipPassThrough } from 'fflate'

import { DATA_DIR } from '../../main/utils/constants'
import { getFfmpegTimeoutMs, MAX_FFMPEG_INPUT_BYTES } from './ffmpegTimeout'
import { readGifRepeatCount } from './services/gifLoopMetadata'

const BUILD_ID = 'n8.1.4-43-gfc652537fd'
const ARTIFACT_ROOT = `ffmpeg-${BUILD_ID}-win64-lgpl-8.1`
const ARTIFACT_URL =
	'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-12-21-12-44/ffmpeg-n8.1.4-43-gfc652537fd-win64-lgpl-8.1.zip'
const ARTIFACT_SHA256 =
	'b98f12e741dfbf29efaa58d9501a1be39bb695d64000d52c7831ed79de238005'
const ARTIFACT_BYTES = 170_576_700
const MAX_TARGET_BYTES = 80 * 1024 * 1024
const MAX_FRAME_PIXELS = 8_000_000
const MAX_FRAME_COUNT = 200
const MAX_TOTAL_WORK_PIXELS = 250_000_000
const MAX_PROCESS_OUTPUT_BYTES = 1024 * 1024
const MAX_EXTRACTED_BYTES = 600 * 1024 * 1024
const MAX_CANDIDATE_BYTES_TOTAL = 400 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000
const SETUP_TIMEOUT_MS = 30_000
const INSTALL_PARENT = path.join(DATA_DIR, 'plugins', 'gifVault', 'ffmpeg')
const INSTALL_DIR = path.join(INSTALL_PARENT, BUILD_ID)
const MANIFEST_NAME = 'install.json'
const LICENSE_NAME = 'LICENSE.txt'
const ALLOWED_REDIRECT_HOSTS = new Set([
	'github.com',
	'release-assets.githubusercontent.com',
	'objects.githubusercontent.com',
])

export type FfmpegSetupPhase =
	| 'confirming'
	| 'downloading'
	| 'verifying'
	| 'extracting'
	| 'checking'
	| 'installing'
	| 'complete'
	| 'cancelled'
	| 'error'

export interface FfmpegSetupProgress {
	phase: FfmpegSetupPhase
	receivedBytes?: number
	totalBytes: number
	message?: string
}

export interface FfmpegStatus {
	supported: boolean
	state: 'unsupported' | 'missing' | 'installed' | 'invalid'
	version?: string
	message?: string
}

export interface GifProbeMetadata {
	width: number
	height: number
	frameCount: number
	durationMs: number
	frameDurationsMs: number[]
	repeatCount: number
}

export interface NativeGifCompressionResult {
	status: 'compressed' | 'unchanged'
	reason: string
	bytes?: Uint8Array
	width?: number
	height?: number
	frameCount?: number
}

interface InstallOperation {
	senderId: number
	controller: AbortController
	progress: FfmpegSetupProgress
}

interface CompressionOperation {
	senderId: number
	controller: AbortController
}

interface ProcessOptions {
	signal?: AbortSignal
	timeoutMs: number
	maxOutputBytes?: number
}

interface ProcessResult {
	stdout: string
	stderr: string
}

interface FfprobeFrame {
	pkt_duration_time?: string
	duration_time?: string
	best_effort_timestamp_time?: string
}

interface FfprobeStream {
	codec_name?: string
	width?: number
	height?: number
	nb_read_frames?: string
	duration?: string
}

interface FfprobeOutput {
	streams?: FfprobeStream[]
	frames?: FfprobeFrame[]
	format?: { duration?: string }
}

const installOperations = new Map<number, InstallOperation>()
const lastInstallProgress = new Map<number, FfmpegSetupProgress>()
const compressionOperations = new Map<string, CompressionOperation>()

function isSupportedPlatform() {
	return process.platform === 'win32' && process.arch === 'x64'
}

function operationKey(senderId: number, operationId: string) {
	return `${senderId}:${operationId}`
}

function isValidOperationId(value: unknown): value is string {
	return typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value)
}

function throwIfAborted(signal: AbortSignal) {
	if (signal.aborted)
		throw new DOMException(
			'The FFmpeg operation was cancelled.',
			'AbortError',
		)
}

function safeArchivePath(name: string) {
	if (
		!name ||
		name.includes('\0') ||
		name.includes('\\') ||
		name.startsWith('/')
	)
		return false
	const segments = name.split('/')
	return !segments.some(
		(segment) =>
			segment === '.' || segment === '..' || /^[a-z]:$/i.test(segment),
	)
}

function isGifHeader(bytes: Uint8Array) {
	return (
		bytes.byteLength >= 6 &&
		bytes[0] === 0x47 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x38 &&
		(bytes[4] === 0x37 || bytes[4] === 0x39) &&
		bytes[5] === 0x61
	)
}

function createInstallationPath(
	name: 'ffmpeg.exe' | 'ffprobe.exe' | 'LICENSE.txt' | 'install.json',
) {
	return path.join(INSTALL_DIR, name)
}

async function hashFile(
	filePath: string,
	maximumBytes?: number,
	signal?: AbortSignal,
) {
	if (signal) throwIfAborted(signal)
	const stat = await fs.lstat(filePath)
	if (!stat.isFile() || stat.isSymbolicLink())
		throw new Error(
			'The GIF Vault FFmpeg installation contains an unsafe file.',
		)
	if (maximumBytes !== undefined && stat.size > maximumBytes)
		throw new Error(
			'The GIF Vault FFmpeg installation file exceeds its limit.',
		)

	const hash = createHash('sha256')
	const stream = createReadStream(filePath)
	const abort = () =>
		stream.destroy(
			new DOMException(
				'FFmpeg verification was cancelled.',
				'AbortError',
			),
		)
	signal?.addEventListener('abort', abort, { once: true })
	try {
		stream.on('data', (chunk) => hash.update(chunk))
		await once(stream, 'end')
		if (signal) throwIfAborted(signal)
	} finally {
		signal?.removeEventListener('abort', abort)
	}
	return { sha256: hash.digest('hex'), size: stat.size }
}

async function readInstallManifest() {
	const parentStat = await fs.lstat(INSTALL_PARENT)
	if (!parentStat.isDirectory() || parentStat.isSymbolicLink())
		throw new Error('The GIF Vault FFmpeg installation parent is unsafe.')
	const installStat = await fs.lstat(INSTALL_DIR)
	if (!installStat.isDirectory() || installStat.isSymbolicLink())
		throw new Error(
			'The GIF Vault FFmpeg installation directory is unsafe.',
		)
	const manifestPath = createInstallationPath(MANIFEST_NAME)
	try {
		const stat = await fs.lstat(manifestPath)
		if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096)
			throw new Error(
				'The GIF Vault FFmpeg installation metadata is unsafe.',
			)
		const parsed: unknown = JSON.parse(
			await fs.readFile(manifestPath, 'utf8'),
		)
		if (
			!parsed ||
			typeof parsed !== 'object' ||
			(parsed as Record<string, unknown>).buildId !== BUILD_ID ||
			(parsed as Record<string, unknown>).artifactSha256 !==
				ARTIFACT_SHA256 ||
			typeof (parsed as Record<string, unknown>).ffmpegSha256 !==
				'string' ||
			!/^[a-f0-9]{64}$/i.test(
				(parsed as Record<string, unknown>).ffmpegSha256 as string,
			) ||
			typeof (parsed as Record<string, unknown>).ffprobeSha256 !==
				'string' ||
			!/^[a-f0-9]{64}$/i.test(
				(parsed as Record<string, unknown>).ffprobeSha256 as string,
			)
		)
			throw new Error(
				'The GIF Vault FFmpeg installation metadata is invalid.',
			)
		return parsed as {
			buildId: string
			artifactSha256: string
			ffmpegSha256: string
			ffprobeSha256: string
			version: string
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
		throw error
	}
}

async function verifyInstalledExecutables(signal?: AbortSignal) {
	const manifest = await readInstallManifest()
	if (!manifest) return
	const ffmpeg = await hashFile(
		createInstallationPath('ffmpeg.exe'),
		300 * 1024 * 1024,
		signal,
	)
	const ffprobe = await hashFile(
		createInstallationPath('ffprobe.exe'),
		300 * 1024 * 1024,
		signal,
	)
	if (
		ffmpeg.sha256 !== manifest.ffmpegSha256 ||
		ffprobe.sha256 !== manifest.ffprobeSha256
	)
		throw new Error(
			'The installed FFmpeg executable failed its integrity check.',
		)
	return manifest
}

function runProcess(
	executable: string,
	args: string[],
	options: ProcessOptions,
): Promise<ProcessResult> {
	return new Promise((resolve, reject) => {
		const maxOutputBytes =
			options.maxOutputBytes ?? MAX_PROCESS_OUTPUT_BYTES
		const child = spawn(executable, args, {
			shell: false,
			windowsHide: true,
			stdio: ['ignore', 'pipe', 'pipe'],
		})
		const stdout: Buffer[] = []
		const stderr: Buffer[] = []
		let outputBytes = 0
		let settled = false
		let timedOut = false
		let cancelled = false
		let outputLimitExceeded = false

		const finish = (error?: Error, result?: ProcessResult) => {
			if (settled) return
			settled = true
			clearTimeout(timeout)
			options.signal?.removeEventListener('abort', abort)
			if (error) reject(error)
			else resolve(result!)
		}
		const abort = () => {
			if (settled) return
			cancelled = true
			child.kill()
		}
		const addOutput = (target: Buffer[], chunk: Buffer) => {
			if (outputLimitExceeded) return
			outputBytes += chunk.byteLength
			if (outputBytes > maxOutputBytes) {
				outputLimitExceeded = true
				child.kill()
				return
			}
			target.push(chunk)
		}
		const timeout = setTimeout(() => {
			timedOut = true
			child.kill()
		}, options.timeoutMs)

		child.stdout.on('data', (chunk: Buffer) => addOutput(stdout, chunk))
		child.stderr.on('data', (chunk: Buffer) => addOutput(stderr, chunk))
		child.on('error', (error) => {
			if (!cancelled && !timedOut && !outputLimitExceeded) finish(error)
		})
		child.on('close', (code) => {
			if (settled) return
			if (timedOut) {
				finish(
					new Error('The FFmpeg process exceeded its time limit.'),
				)
				return
			}
			if (cancelled) {
				finish(
					new DOMException(
						'The FFmpeg process was cancelled.',
						'AbortError',
					),
				)
				return
			}
			if (outputLimitExceeded) {
				finish(
					new Error('The FFmpeg process exceeded its output limit.'),
				)
				return
			}
			const result = {
				stdout: Buffer.concat(stdout).toString('utf8'),
				stderr: Buffer.concat(stderr).toString('utf8'),
			}
			if (code !== 0)
				finish(
					new Error(
						result.stderr.trim().slice(-800) ||
							`The FFmpeg process exited with status ${code ?? 'unknown'}.`,
					),
				)
			else finish(undefined, result)
		})

		options.signal?.addEventListener('abort', abort, { once: true })
		if (options.signal?.aborted) abort()
	})
}

async function askInstallConsent(event: IpcMainInvokeEvent) {
	const options = {
		type: 'warning' as const,
		title: 'Install optional GIF Vault FFmpeg backend?',
		message: `Download and install BtbN FFmpeg build ${BUILD_ID} (static LGPL, Windows x64)?`,
		detail: `Pinned artifact: ${ARTIFACT_URL}\nSHA-256: ${ARTIFACT_SHA256}\nArchive size: about 163 MiB. GIF Vault verifies this checksum before extraction or execution, processes only local GIF files, and stores the tools under its data directory. The archive includes LGPLv3 licensing information.`,
		buttons: ['Download and install', 'Cancel'],
		defaultId: 1,
		cancelId: 1,
		noLink: true,
	}
	const owner = BrowserWindow.fromWebContents(event.sender)
	const result = owner
		? await dialog.showMessageBox(owner, options)
		: await dialog.showMessageBox(options)
	return result.response === 0
}

async function downloadArchive(filePath: string, operation: InstallOperation) {
	let url = new URL(ARTIFACT_URL)
	if (url.protocol !== 'https:' || !ALLOWED_REDIRECT_HOSTS.has(url.hostname))
		throw new Error('The configured FFmpeg artifact URL is not allowed.')

	const output = createWriteStream(filePath, { flags: 'wx' })
	const writeComplete = finished(output)
	void writeComplete.catch(() => undefined)
	const hash = createHash('sha256')
	let receivedBytes = 0
	const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
	const signal = AbortSignal.any([operation.controller.signal, timeout])
	try {
		let response: Response | undefined
		for (let redirect = 0; redirect <= 5; redirect++) {
			throwIfAborted(operation.controller.signal)
			response = await fetch(url, { signal, redirect: 'manual' })
			if (response.status < 300 || response.status >= 400) break
			const location = response.headers.get('location')
			await response.body?.cancel()
			if (!location || redirect === 5)
				throw new Error(
					'The FFmpeg artifact download has an invalid redirect chain.',
				)
			url = new URL(location, url)
			if (
				url.protocol !== 'https:' ||
				!ALLOWED_REDIRECT_HOSTS.has(url.hostname)
			)
				throw new Error(
					'The FFmpeg artifact redirected to an unapproved host.',
				)
		}

		if (!response?.ok || !response.body)
			throw new Error(
				`The FFmpeg artifact download failed with HTTP ${response?.status ?? 'unknown'}.`,
			)
		const contentLength = Number(response.headers.get('content-length'))
		if (Number.isFinite(contentLength) && contentLength !== ARTIFACT_BYTES)
			throw new Error(
				'The FFmpeg artifact size did not match the pinned release.',
			)

		const reader = response.body.getReader()
		let bodyComplete = false
		try {
			while (true) {
				throwIfAborted(operation.controller.signal)
				const { done, value } = await reader.read()
				if (done) break
				if (!value) continue
				receivedBytes += value.byteLength
				if (receivedBytes > ARTIFACT_BYTES)
					throw new Error(
						'The FFmpeg artifact exceeded its pinned download size.',
					)
				hash.update(value)
				if (!output.write(value)) await once(output, 'drain')
				operation.progress = {
					phase: 'downloading',
					receivedBytes,
					totalBytes: ARTIFACT_BYTES,
				}
			}
			bodyComplete = true
		} finally {
			try {
				if (!bodyComplete) await reader.cancel()
			} finally {
				reader.releaseLock()
			}
		}
		output.end()
		await writeComplete
		if (receivedBytes !== ARTIFACT_BYTES)
			throw new Error('The downloaded FFmpeg artifact was incomplete.')
		const digest = hash.digest('hex')
		if (digest !== ARTIFACT_SHA256)
			throw new Error(
				'The FFmpeg artifact SHA-256 did not match the pinned release.',
			)
		return digest
	} catch (error) {
		output.destroy()
		await writeComplete.catch(() => undefined)
		throw error
	}
}

async function extractVerifiedArchive(
	archivePath: string,
	destination: string,
	signal: AbortSignal,
) {
	await fs.mkdir(destination, { recursive: false })
	const archiveRoot = ARTIFACT_ROOT
	const expectedFiles = new Map([
		[`${archiveRoot}/bin/ffmpeg.exe`, 'ffmpeg.exe'],
		[`${archiveRoot}/bin/ffprobe.exe`, 'ffprobe.exe'],
		[`${archiveRoot}/LICENSE.txt`, LICENSE_NAME],
	])
	const found = new Set<string>()
	const tasks: Promise<void>[] = []
	let extractedBytes = 0
	let entryCount = 0
	let extractionError: Error | undefined
	const unzip = new Unzip((file) => {
		entryCount++
		if (entryCount > 10_000) {
			extractionError = new Error(
				'The FFmpeg archive contains too many entries.',
			)
			return
		}
		if (!safeArchivePath(file.name)) {
			extractionError = new Error(
				'The FFmpeg archive contains an unsafe path.',
			)
			return
		}
		const targetName = expectedFiles.get(file.name)
		if (!targetName) return
		if (found.has(targetName)) {
			extractionError = new Error(
				'The FFmpeg archive contains duplicate required files.',
			)
			return
		}
		const declaredSize = file.originalSize
		if (
			!Number.isSafeInteger(declaredSize) ||
			declaredSize === undefined ||
			declaredSize < 1 ||
			declaredSize >
				(targetName === LICENSE_NAME
					? 2 * 1024 * 1024
					: MAX_EXTRACTED_BYTES)
		) {
			extractionError = new Error(
				'A required FFmpeg archive entry exceeds its size limit.',
			)
			return
		}

		const outputPath = path.join(destination, targetName)
		let descriptor: number | undefined
		let entryBytes = 0
		const completion = new Promise<void>((resolve, reject) => {
			const rejectEntry = (error: Error) => {
				extractionError ??= error
				if (descriptor !== undefined) {
					try {
						const fd = descriptor
						descriptor = undefined
						closeSync(fd)
					} catch (closeError) {
						extractionError ??=
							closeError instanceof Error
								? closeError
								: new Error(
										'An FFmpeg archive file could not be closed.',
									)
					}
				}
				reject(error)
			}
			try {
				descriptor = openSync(outputPath, 'wx')
				file.ondata = (error, data, final) => {
					if (descriptor === undefined) return
					if (error) {
						rejectEntry(
							new Error('FFmpeg archive decompression failed.'),
						)
						return
					}
					try {
						if (data?.byteLength) {
							entryBytes += data.byteLength
							extractedBytes += data.byteLength
							if (
								entryBytes > declaredSize ||
								extractedBytes > MAX_EXTRACTED_BYTES
							)
								throw new Error(
									'The FFmpeg archive expanded beyond its limit.',
								)
							const fd = descriptor!
							let offset = 0
							while (offset < data.byteLength) {
								offset += writeSync(
									fd,
									data,
									offset,
									data.byteLength - offset,
								)
							}
						}
						if (final) {
							const fd = descriptor!
							descriptor = undefined
							closeSync(fd)
							if (entryBytes !== declaredSize)
								throw new Error(
									'A required FFmpeg archive entry was truncated.',
								)
							found.add(targetName)
							resolve()
						}
					} catch (caught) {
						rejectEntry(
							caught instanceof Error
								? caught
								: new Error(
										'FFmpeg archive extraction failed.',
									),
						)
					}
				}
				file.start()
			} catch (error) {
				rejectEntry(
					error instanceof Error
						? error
						: new Error('FFmpeg extraction failed.'),
				)
			}
		})
		void completion.catch(() => undefined)
		tasks.push(completion)
	})
	unzip.register(AsyncUnzipInflate)
	unzip.register(UnzipPassThrough)

	let extractionFailure: Error | undefined
	let finalized = false
	try {
		for await (const chunk of createReadStream(archivePath)) {
			throwIfAborted(signal)
			if (extractionError) throw extractionError
			unzip.push(chunk)
		}
		unzip.push(new Uint8Array(), true)
		finalized = true
		const results = await Promise.allSettled(tasks)
		const rejected = results.find(
			(result): result is PromiseRejectedResult =>
				result.status === 'rejected',
		)
		if (rejected) throw rejected.reason
		if (extractionError) throw extractionError
		if ([...expectedFiles.values()].some((name) => !found.has(name)))
			throw new Error(
				'The FFmpeg archive is missing a required executable or license file.',
			)
	} catch (error) {
		extractionFailure =
			error instanceof Error
				? error
				: new Error('The FFmpeg archive could not be extracted.')
	} finally {
		if (!finalized) {
			try {
				unzip.push(new Uint8Array(), true)
			} catch (error) {
				extractionFailure ??=
					error instanceof Error
						? error
						: new Error(
								'The FFmpeg archive could not be finalized.',
							)
			}
		}
		const results = await Promise.allSettled(tasks)
		const rejected = results.find(
			(result): result is PromiseRejectedResult =>
				result.status === 'rejected',
		)
		if (!extractionFailure && rejected)
			extractionFailure =
				rejected.reason instanceof Error
					? rejected.reason
					: new Error('FFmpeg archive extraction failed.')
	}
	if (extractionFailure) throw extractionFailure
}

async function verifyExecutables(
	ffmpegPath: string,
	ffprobePath: string,
	signal?: AbortSignal,
) {
	const version = await runProcess(
		ffmpegPath,
		['-hide_banner', '-version'],
		{ signal, timeoutMs: SETUP_TIMEOUT_MS },
	)
	const expectedVersion = `ffmpeg version ${BUILD_ID}`
	if (!version.stdout.startsWith(expectedVersion))
		throw new Error(
			'The FFmpeg executable version did not match the pinned build.',
		)
	const probeVersion = await runProcess(
		ffprobePath,
		['-hide_banner', '-version'],
		{ signal, timeoutMs: SETUP_TIMEOUT_MS },
	)
	if (!probeVersion.stdout.startsWith(`ffprobe version ${BUILD_ID}`))
		throw new Error(
			'The FFprobe executable version did not match the pinned build.',
		)

	const decoders = await runProcess(
		ffmpegPath,
		['-hide_banner', '-decoders'],
		{ signal, timeoutMs: SETUP_TIMEOUT_MS },
	)
	const encoders = await runProcess(
		ffmpegPath,
		['-hide_banner', '-encoders'],
		{ signal, timeoutMs: SETUP_TIMEOUT_MS },
	)
	const filters = await runProcess(
		ffmpegPath,
		['-hide_banner', '-filters'],
		{ signal, timeoutMs: SETUP_TIMEOUT_MS },
	)
	const hasNamedEntry = (output: string, name: string) =>
		output.split(/\r?\n/).some((line) => {
			const columns = line.trim().split(/\s+/)
			return columns.length >= 2 && columns[1] === name
		})
	if (
		!hasNamedEntry(decoders.stdout, 'gif') ||
		!hasNamedEntry(encoders.stdout, 'gif') ||
		!hasNamedEntry(filters.stdout, 'palettegen') ||
		!hasNamedEntry(filters.stdout, 'paletteuse')
	)
		throw new Error(
			'The FFmpeg build is missing required GIF compression capabilities.',
		)

	return expectedVersion.slice('ffmpeg version '.length)
}

export async function getFfmpegStatus(
	event: IpcMainInvokeEvent,
): Promise<FfmpegStatus> {
	if (event.sender.isDestroyed())
		throw new Error('The GIF Vault renderer is no longer available.')
	if (!isSupportedPlatform())
		return {
			supported: false,
			state: 'unsupported',
			message: 'FFmpeg is supported on Windows x64 only.',
		}
	try {
		const manifest = await verifyInstalledExecutables()
		if (!manifest) return { supported: true, state: 'missing' }
		if (manifest.version !== BUILD_ID)
			throw new Error(
				'The installed FFmpeg build metadata is inconsistent.',
			)
		return { supported: true, state: 'installed', version: BUILD_ID }
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT')
			return { supported: true, state: 'missing' }
		return {
			supported: true,
			state: 'invalid',
			message:
				error instanceof Error
					? error.message
					: 'The FFmpeg installation is invalid.',
		}
	}
}

export async function getFfmpegSetupProgress(event: IpcMainInvokeEvent) {
	if (event.sender.isDestroyed())
		throw new Error('The GIF Vault renderer is no longer available.')
	return (
		installOperations.get(event.sender.id)?.progress ??
		lastInstallProgress.get(event.sender.id)
	)
}

export async function cancelFfmpegSetup(event: IpcMainInvokeEvent) {
	const operation = installOperations.get(event.sender.id)
	if (!operation || operation.senderId !== event.sender.id) return false
	operation.controller.abort()
	return true
}

export async function installFfmpeg(event: IpcMainInvokeEvent) {
	if (event.sender.isDestroyed())
		throw new Error('The GIF Vault renderer is no longer available.')
	if (!isSupportedPlatform())
		throw new Error(
			'The optional FFmpeg backend is supported on Windows x64 only.',
		)
	if (installOperations.size)
		throw new Error('GIF Vault FFmpeg setup is already running.')
	if (compressionOperations.size)
		throw new Error(
			'GIF Vault cannot install FFmpeg while compression is running.',
		)

	const operation: InstallOperation = {
		senderId: event.sender.id,
		controller: new AbortController(),
		progress: { phase: 'confirming', totalBytes: ARTIFACT_BYTES },
	}
	const abortOnSenderDestroyed = () => operation.controller.abort()
	event.sender.once('destroyed', abortOnSenderDestroyed)
	installOperations.set(event.sender.id, operation)
	lastInstallProgress.set(event.sender.id, operation.progress)
	let stageDirectory: string | undefined
	try {
		if (!(await askInstallConsent(event))) {
			operation.progress = {
				phase: 'cancelled',
				totalBytes: ARTIFACT_BYTES,
			}
			return { cancelled: true }
		}
		throwIfAborted(operation.controller.signal)
		await fs.mkdir(INSTALL_PARENT, { recursive: true })
		const parentStat = await fs.lstat(INSTALL_PARENT)
		if (!parentStat.isDirectory() || parentStat.isSymbolicLink())
			throw new Error(
				'The GIF Vault FFmpeg installation parent is unsafe.',
			)
		stageDirectory = await fs.mkdtemp(
			path.join(INSTALL_PARENT, `.stage-${randomUUID()}-`),
		)
		const archivePath = path.join(stageDirectory, 'ffmpeg.zip')
		operation.progress = {
			phase: 'downloading',
			receivedBytes: 0,
			totalBytes: ARTIFACT_BYTES,
		}
		await downloadArchive(archivePath, operation)
		throwIfAborted(operation.controller.signal)
		operation.progress = { phase: 'verifying', totalBytes: ARTIFACT_BYTES }
		const verifiedDigest = await hashFile(
			archivePath,
			ARTIFACT_BYTES,
			operation.controller.signal,
		)
		if (
			verifiedDigest.sha256 !== ARTIFACT_SHA256 ||
			verifiedDigest.size !== ARTIFACT_BYTES
		)
			throw new Error(
				'The downloaded FFmpeg archive failed its integrity check.',
			)

		operation.progress = {
			phase: 'extracting',
			totalBytes: ARTIFACT_BYTES,
		}
		const extractedPath = path.join(stageDirectory, 'install')
		await extractVerifiedArchive(
			archivePath,
			extractedPath,
			operation.controller.signal,
		)
		throwIfAborted(operation.controller.signal)
		operation.progress = { phase: 'checking', totalBytes: ARTIFACT_BYTES }
		const version = await verifyExecutables(
			path.join(extractedPath, 'ffmpeg.exe'),
			path.join(extractedPath, 'ffprobe.exe'),
			operation.controller.signal,
		)
		const ffmpegHash = await hashFile(
			path.join(extractedPath, 'ffmpeg.exe'),
			undefined,
			operation.controller.signal,
		)
		const ffprobeHash = await hashFile(
			path.join(extractedPath, 'ffprobe.exe'),
			undefined,
			operation.controller.signal,
		)
		const manifest = {
			buildId: BUILD_ID,
			artifactSha256: ARTIFACT_SHA256,
			ffmpegSha256: ffmpegHash.sha256,
			ffprobeSha256: ffprobeHash.sha256,
			version,
		}
		await fs.writeFile(
			path.join(extractedPath, MANIFEST_NAME),
			JSON.stringify(manifest),
			{ flag: 'wx' },
		)
		await fs.chmod(path.join(extractedPath, 'ffmpeg.exe'), 0o500)
		await fs.chmod(path.join(extractedPath, 'ffprobe.exe'), 0o500)
		await fs.chmod(path.join(extractedPath, MANIFEST_NAME), 0o400)
		throwIfAborted(operation.controller.signal)

		operation.progress = {
			phase: 'installing',
			totalBytes: ARTIFACT_BYTES,
		}
		const publicationPath = path.join(
			INSTALL_PARENT,
			`.publish-${randomUUID()}-`,
		)
		const backupPath = `${INSTALL_DIR}.old-${randomUUID()}`
		let hadOldInstall = false
		try {
			await fs.rename(INSTALL_DIR, backupPath)
			hadOldInstall = true
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
		}
		try {
			await fs.cp(extractedPath, publicationPath, {
				recursive: true,
				force: false,
				errorOnExist: true,
			})
			await fs.rename(publicationPath, INSTALL_DIR)
		} catch (error) {
			await fs
				.rm(publicationPath, { recursive: true, force: true })
				.catch(() => undefined)
			if (hadOldInstall) await fs.rename(backupPath, INSTALL_DIR)
			throw error
		}
		let cleanupWarning: string | undefined
		if (hadOldInstall) {
			try {
				await fs.rm(backupPath, { recursive: true, force: false })
			} catch (error) {
				cleanupWarning =
					error instanceof Error
						? `The new FFmpeg installation is ready, but the prior install could not be removed: ${error.message}`
						: 'The new FFmpeg installation is ready, but the prior install could not be removed.'
			}
		}
		operation.progress = {
			phase: 'complete',
			totalBytes: ARTIFACT_BYTES,
			message: cleanupWarning,
		}
		lastInstallProgress.set(event.sender.id, operation.progress)
		return { cancelled: false, version, cleanupWarning }
	} catch (error) {
		const cancelled =
			operation.controller.signal.aborted ||
			(error instanceof DOMException && error.name === 'AbortError')
		operation.progress = {
			phase: cancelled ? 'cancelled' : 'error',
			totalBytes: ARTIFACT_BYTES,
			message: cancelled
				? undefined
				: error instanceof Error
					? error.message
					: 'FFmpeg setup failed.',
		}
		lastInstallProgress.set(event.sender.id, operation.progress)
		if (cancelled) return { cancelled: true }
		throw error
	} finally {
		event.sender.removeListener('destroyed', abortOnSenderDestroyed)
		try {
			if (stageDirectory)
				await fs.rm(stageDirectory, { recursive: true, force: true })
		} finally {
			const completed = operation.progress
			installOperations.delete(event.sender.id)
			if (event.sender.isDestroyed())
				lastInstallProgress.delete(event.sender.id)
			else lastInstallProgress.set(event.sender.id, completed)
		}
	}
}

export async function removeFfmpeg(event: IpcMainInvokeEvent) {
	if (event.sender.isDestroyed())
		throw new Error('The GIF Vault renderer is no longer available.')
	if (compressionOperations.size || installOperations.size)
		throw new Error(
			'GIF Vault cannot remove FFmpeg while another FFmpeg operation is running.',
		)
	try {
		const parentStat = await fs.lstat(INSTALL_PARENT)
		if (!parentStat.isDirectory() || parentStat.isSymbolicLink())
			throw new Error(
				'The GIF Vault FFmpeg installation parent is unsafe.',
			)
		const stat = await fs.lstat(INSTALL_DIR)
		if (!stat.isDirectory() || stat.isSymbolicLink())
			throw new Error(
				'The GIF Vault FFmpeg installation path is unsafe.',
			)
		await fs.rm(INSTALL_DIR, { recursive: true, force: false })
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
	}
}

function parseProbe(output: string, bytes: Uint8Array): GifProbeMetadata {
	let parsed: FfprobeOutput
	try {
		parsed = JSON.parse(output) as FfprobeOutput
	} catch {
		throw new Error('FFprobe returned invalid media metadata.')
	}
	const stream = parsed.streams?.[0]
	const width = stream?.width
	const height = stream?.height
	const frameCount = Number(stream?.nb_read_frames)
	const frameDurationsMs = (parsed.frames ?? []).map((frame) => {
		const duration =
			Number(frame.pkt_duration_time ?? frame.duration_time) * 1000
		if (!Number.isFinite(duration) || duration < 10 || duration > 655_350)
			throw new Error('The GIF contains an unsupported frame delay.')
		return Math.round(duration / 10) * 10
	})
	const durationMs = Math.round(
		Number(stream?.duration ?? parsed.format?.duration) * 1000,
	)
	const repeatCount = readGifRepeatCount(bytes)
	if (
		stream?.codec_name !== 'gif' ||
		!Number.isSafeInteger(width) ||
		!Number.isSafeInteger(height) ||
		!width ||
		!height ||
		width * height > MAX_FRAME_PIXELS ||
		!Number.isSafeInteger(frameCount) ||
		frameCount < 2 ||
		frameCount > MAX_FRAME_COUNT ||
		frameCount * width * height > MAX_TOTAL_WORK_PIXELS ||
		frameDurationsMs.length !== frameCount ||
		!Number.isSafeInteger(durationMs) ||
		durationMs <= 0 ||
		repeatCount === undefined
	)
		throw new Error(
			'The GIF media exceeds the supported processing limits.',
		)
	return {
		width,
		height,
		frameCount,
		durationMs,
		frameDurationsMs,
		repeatCount,
	}
}

async function probeGif(
	ffprobePath: string,
	inputPath: string,
	bytes: Uint8Array,
	signal: AbortSignal,
) {
	const result = await runProcess(
		ffprobePath,
		[
			'-v',
			'error',
			'-protocol_whitelist',
			'file',
			'-count_frames',
			'-select_streams',
			'v:0',
			'-show_entries',
			'stream=codec_name,width,height,nb_read_frames,duration:frame=pkt_duration_time',
			'-show_frames',
			'-of',
			'json',
			inputPath,
		],
		{ signal, timeoutMs: getFfmpegTimeoutMs(bytes.byteLength) },
	)
	return parseProbe(result.stdout, bytes)
}

function getCandidateScales(targetBytes: number, currentBytes: number) {
	const estimatedScale = Math.max(
		0.75,
		Math.min(0.95, Math.sqrt(targetBytes / currentBytes) * 0.97),
	)
	const scales = [estimatedScale]
	for (let percent = 90; percent >= 75; percent -= 5) {
		const scale = percent / 100
		if (scale < estimatedScale - Number.EPSILON) scales.push(scale)
	}

	return [...new Set(scales)]
}

async function encodeGifCandidate(
	ffmpegPath: string,
	inputPath: string,
	outputPath: string,
	metadata: GifProbeMetadata,
	repeatCount: number,
	colors: number,
	scale: number,
	fps: number | undefined,
	inputBytes: number,
	signal: AbortSignal,
) {
	const width = Math.max(1, Math.round(metadata.width * scale))
	const height = Math.max(1, Math.round(metadata.height * scale))
	const vf = [
		...(fps === undefined ? [] : [`fps=${fps.toFixed(3)}`]),
		`scale=${width}:${height}:flags=lanczos`,
	].join(',')
	const graph =
		`[0:v]${vf},split[base][palette];` +
		`[palette]palettegen=max_colors=${colors}:stats_mode=diff[generated];` +
		'[base][generated]paletteuse=dither=sierra2_4a:diff_mode=rectangle[out]'
	const args = [
		'-hide_banner',
		'-nostdin',
		'-y',
		'-v',
		'error',
		'-protocol_whitelist',
		'file',
		'-i',
		inputPath,
		'-filter_complex',
		graph,
		'-map',
		'[out]',
		'-an',
		'-fps_mode',
		'passthrough',
		'-gifflags',
		'+offsetting+transdiff',
		'-loop',
		String(repeatCount),
		'-f',
		'gif',
		outputPath,
	]
	await runProcess(ffmpegPath, args, {
		signal,
		timeoutMs: getFfmpegTimeoutMs(inputBytes),
	})
	const stat = await fs.lstat(outputPath)
	if (
		!stat.isFile() ||
		stat.isSymbolicLink() ||
		stat.size <= 0 ||
		stat.size > MAX_FFMPEG_INPUT_BYTES
	)
		throw new Error('FFmpeg produced an invalid or oversized GIF.')
	return { width, height, size: stat.size }
}

function validateProbeResult(
	source: GifProbeMetadata,
	candidate: GifProbeMetadata,
	allowFpsReduction: boolean,
	expectedFps?: number,
) {
	const durationDifference = Math.abs(
		source.durationMs - candidate.durationMs,
	)
	const durationTolerance =
		expectedFps && expectedFps > 0
			? Math.max(10, Math.ceil(1000 / expectedFps) + 10)
			: 10
	const expectedAspectRatio = source.width / source.height
	const candidateAspectRatio = candidate.width / candidate.height
	if (
		candidate.repeatCount !== source.repeatCount ||
		durationDifference > durationTolerance ||
		Math.abs(expectedAspectRatio - candidateAspectRatio) > 0.005 ||
		candidate.width > source.width ||
		candidate.height > source.height ||
		candidate.width < Math.round(source.width * 0.75) ||
		candidate.height < Math.round(source.height * 0.75) ||
		candidate.frameDurationsMs.length !== candidate.frameCount ||
		(!allowFpsReduction && candidate.frameCount !== source.frameCount)
	)
		return false

	if (!allowFpsReduction) {
		return (
			candidate.frameDurationsMs.length ===
				source.frameDurationsMs.length &&
			candidate.frameDurationsMs.every(
				(duration, index) =>
					Math.abs(duration - source.frameDurationsMs[index]) <= 10,
			)
		)
	}

	if (candidate.frameCount >= source.frameCount) return false
	const longestSourceDelay = Math.max(...source.frameDurationsMs)
	const expectedFrameDelay =
		expectedFps && expectedFps > 0 ? 1000 / expectedFps : 0
	const maximumAllowedDelay = Math.min(
		655_350,
		Math.max(longestSourceDelay + 20, expectedFrameDelay * 2 + 20),
	)
	return candidate.frameDurationsMs.every(
		(duration) => duration <= maximumAllowedDelay,
	)
}

export async function compressGifWithFfmpeg(
	event: IpcMainInvokeEvent,
	operationId: string,
	bytes: Uint8Array,
	targetBytes: number,
	allowFpsReduction: boolean,
): Promise<NativeGifCompressionResult> {
	if (event.sender.isDestroyed())
		throw new Error('The GIF Vault renderer is no longer available.')
	if (!isValidOperationId(operationId))
		throw new Error(
			'The GIF Vault FFmpeg operation identifier is invalid.',
		)
	if (
		!(bytes instanceof Uint8Array) ||
		bytes.byteLength < 1 ||
		bytes.byteLength > MAX_FFMPEG_INPUT_BYTES
	)
		throw new Error('The GIF media exceeds the native input limit.')
	if (
		!Number.isSafeInteger(targetBytes) ||
		targetBytes < 1024 * 1024 ||
		targetBytes > MAX_TARGET_BYTES ||
		typeof allowFpsReduction !== 'boolean'
	)
		throw new Error('The GIF Vault compression options are invalid.')
	if (!isGifHeader(bytes) || readGifRepeatCount(bytes) === undefined)
		return {
			status: 'unchanged',
			reason: 'The GIF input is malformed or has invalid loop metadata.',
		}
	if (bytes.byteLength <= targetBytes)
		return {
			status: 'unchanged',
			reason: 'The GIF already meets the selected target.',
		}
	if (installOperations.size)
		throw new Error(
			'GIF Vault cannot compress while FFmpeg setup is running.',
		)
	if (compressionOperations.size)
		throw new Error(
			'GIF Vault processes one native FFmpeg compression at a time.',
		)

	const key = operationKey(event.sender.id, operationId)
	if (compressionOperations.has(key))
		throw new Error(
			'This GIF Vault FFmpeg compression operation is already running.',
		)
	const operation: CompressionOperation = {
		senderId: event.sender.id,
		controller: new AbortController(),
	}
	const abortOnSenderDestroyed = () => operation.controller.abort()
	event.sender.once('destroyed', abortOnSenderDestroyed)
	compressionOperations.set(key, operation)
	let temporaryDirectory: string | undefined
	try {
		const manifest = await verifyInstalledExecutables(
			operation.controller.signal,
		)
		if (!manifest || manifest.version !== BUILD_ID)
			throw new Error(
				'The installed FFmpeg backend is missing or failed integrity verification.',
			)
		throwIfAborted(operation.controller.signal)
		temporaryDirectory = await fs.mkdtemp(
			path.join(tmpdir(), 'gif-vault-ffmpeg-'),
		)
		const inputPath = path.join(temporaryDirectory, 'input.gif')
		await fs.writeFile(inputPath, bytes, { flag: 'wx' })
		const ffmpegPath = createInstallationPath('ffmpeg.exe')
		const ffprobePath = createInstallationPath('ffprobe.exe')
		const source = await probeGif(
			ffprobePath,
			inputPath,
			bytes,
			operation.controller.signal,
		)
		const candidates: Array<{
			colors: number
			scale: number
			fps?: number
			size: number
			width: number
			height: number
			path: string
		}> = []
		let attempt = 0
		let candidateOutputBytes = 0
		let candidateBudgetExhausted = false

		const tryCandidate = async (
			colors: number,
			scale: number,
			fps?: number,
		) => {
			throwIfAborted(operation.controller.signal)
			const outputPath = path.join(
				temporaryDirectory!,
				`candidate-${attempt++}.gif`,
			)
			const output = await encodeGifCandidate(
				ffmpegPath,
				inputPath,
				outputPath,
				source,
				source.repeatCount,
				colors,
				scale,
				fps,
				bytes.byteLength,
				operation.controller.signal,
			)
			candidateOutputBytes += output.size
			if (candidateOutputBytes > MAX_CANDIDATE_BYTES_TOTAL)
				candidateBudgetExhausted = true
			const candidate = {
				...output,
				colors,
				scale,
				fps,
				path: outputPath,
			}
			candidates.push(candidate)
			return candidate
		}

		let accepted: (typeof candidates)[number] | undefined
		let acceptedBytes: Uint8Array | undefined
		let acceptedMetadata: GifProbeMetadata | undefined
		const considerCandidate = async (
			candidate: (typeof candidates)[number],
		) => {
			if (
				candidate.size >= bytes.byteLength ||
				candidate.size > targetBytes
			) {
				await fs.rm(candidate.path, { force: true })
				return false
			}

			const candidateBytes = new Uint8Array(
				await fs.readFile(candidate.path),
			)
			if (candidateBytes.byteLength !== candidate.size)
				throw new Error('The FFmpeg output changed during validation.')
			const candidateMetadata = await probeGif(
				ffprobePath,
				candidate.path,
				candidateBytes,
				operation.controller.signal,
			)
			if (
				!validateProbeResult(
					source,
					candidateMetadata,
					candidate.fps !== undefined,
					candidate.fps,
				)
			) {
				await fs.rm(candidate.path, { force: true })
				return false
			}

			accepted = candidate
			acceptedBytes = candidateBytes
			acceptedMetadata = candidateMetadata
			return true
		}

		for (const colors of [256, 192, 128, 64]) {
			const candidate = await tryCandidate(colors, 1)
			if (await considerCandidate(candidate)) break
			if (candidateBudgetExhausted) break
		}
		if (!accepted && !candidateBudgetExhausted) {
			const previous = candidates[candidates.length - 1]
			for (const scale of getCandidateScales(
				targetBytes,
				previous.size,
			)) {
				if (scale >= 0.999) continue
				const candidate = await tryCandidate(128, scale)
				if (await considerCandidate(candidate)) break
				if (candidateBudgetExhausted) break
			}
		}
		if (!accepted && !candidateBudgetExhausted && allowFpsReduction) {
			const sourceFps = source.frameCount / (source.durationMs / 1000)
			const rates = [
				...new Set(
					[0.9, 0.8, 0.7, 0.6]
						.map((reduction) => Math.max(5, sourceFps * reduction))
						.filter((rate) => rate < sourceFps),
				),
			]
			for (const fps of rates) {
				const candidate = await tryCandidate(128, 0.75, fps)
				if (await considerCandidate(candidate)) break
				if (candidateBudgetExhausted) break
			}
		}
		if (!accepted || !acceptedBytes || !acceptedMetadata)
			return {
				status: 'unchanged',
				reason: candidateBudgetExhausted
					? 'The GIF could not meet the target within the bounded compression-attempt budget.'
					: 'The GIF cannot meet the target within the compression quality limits.',
			}

		const outputBytes = acceptedBytes
		const outputMetadata = acceptedMetadata
		if (outputBytes.byteLength > targetBytes)
			throw new Error('The FFmpeg output changed during validation.')

		return {
			status: 'compressed',
			reason:
				accepted.fps !== undefined
					? 'FFmpeg reduced GIF frame rate with duration, frame-delay, and loop checks.'
					: accepted.scale < 0.999
						? 'FFmpeg palette-optimized and proportionally resized the GIF.'
						: 'FFmpeg optimized the GIF palette without changing its animation timing.',
			bytes: outputBytes,
			width: outputMetadata.width,
			height: outputMetadata.height,
			frameCount: outputMetadata.frameCount,
		}
	} catch (error) {
		if (
			operation.controller.signal.aborted ||
			(error instanceof DOMException && error.name === 'AbortError')
		)
			throw new DOMException(
				'GIF Vault FFmpeg compression was cancelled.',
				'AbortError',
			)
		throw error
	} finally {
		event.sender.removeListener('destroyed', abortOnSenderDestroyed)
		bytes.fill(0)
		try {
			if (temporaryDirectory)
				await fs.rm(temporaryDirectory, {
					recursive: true,
					force: true,
				})
		} finally {
			compressionOperations.delete(key)
		}
	}
}

export async function cancelFfmpegCompression(
	event: IpcMainInvokeEvent,
	operationId: string,
) {
	if (!isValidOperationId(operationId))
		throw new Error(
			'The GIF Vault FFmpeg operation identifier is invalid.',
		)
	const operation = compressionOperations.get(
		operationKey(event.sender.id, operationId),
	)
	if (!operation || operation.senderId !== event.sender.id) return false
	operation.controller.abort()
	return true
}
