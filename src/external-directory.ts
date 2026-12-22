import { chmod, lstat, mkdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { checksum } from "./encoding.ts";
import { isWithin, prospectiveCanonicalPath } from "./snapshot-store.ts";

const SYSTEM_ROOT = "pi-undo-external-v1";

export interface ExternalDirectoryOptions {
	/** 登记目录必须与 workspace 互不包含；私有 store 只要求不位于 workspace 内。 */
	readonly disjoint?: boolean;
}

function fold(path: string): string {
	return path.normalize("NFC").toUpperCase().normalize("NFC");
}

function forbidden(workspace: string, candidate: string, disjoint: boolean): boolean {
	const left = fold(workspace), right = fold(candidate);
	return disjoint
		? isWithin(left, right) || isWithin(right, left)
		: isWithin(left, right);
}

function ownedByCurrentUser(metadata: { readonly uid: number }): boolean {
	return typeof process.getuid !== "function" || metadata.uid === process.getuid();
}

function userSegment(): string {
	return typeof process.getuid === "function" ? `u${process.getuid()}` : "user";
}

async function verifiedPrivateDirectory(path: string): Promise<boolean> {
	try {
		const metadata = await lstat(path);
		if (!metadata.isDirectory() || metadata.isSymbolicLink() || !ownedByCurrentUser(metadata)) return false;
		if (await realpath(path) !== resolve(path)) return false;
		await chmod(path, 0o700);
		return true;
	} catch {
		return false;
	}
}

/** 创建并核验一个位于 workspace 外、仅当前用户可访问的目录。 */
export async function ensureExternalDirectory(path: string, workspace: string,
	options: ExternalDirectoryOptions = {}): Promise<boolean> {
	const disjoint = options.disjoint === true;
	const canonicalWorkspace = await realpath(workspace);
	const target = resolve(path);
	if (forbidden(canonicalWorkspace, target, disjoint)) return false;
	try {
		await mkdir(target, { recursive: true, mode: 0o700 });
	} catch {
		return false;
	}
	if (!await verifiedPrivateDirectory(target)) return false;
	return !forbidden(canonicalWorkspace, await realpath(target), disjoint);
}

async function ensureSystemDirectory(container: string, candidate: string, workspace: string,
	disjoint: boolean): Promise<boolean> {
	for (const path of [container, candidate]) {
		if (forbidden(workspace, path, disjoint)) return false;
		try {
			await mkdir(path, { mode: 0o700 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
		}
		if (!await verifiedPrivateDirectory(path)) return false;
	}
	return !forbidden(workspace, await realpath(candidate), disjoint);
}

async function systemBases(): Promise<string[]> {
	const roots = process.platform === "win32" ? [tmpdir()] : ["/var/tmp", tmpdir(), "/tmp"];
	const bases: string[] = [];
	for (const root of roots) {
		const canonical = await realpath(root).catch(() => undefined);
		if (canonical !== undefined && !bases.includes(canonical)) bases.push(canonical);
	}
	return bases;
}

async function systemLocations(preferred: string, workspace: string, namespace: string,
	disjoint: boolean): Promise<Array<{ readonly container: string; readonly candidate: string }>> {
	const canonicalWorkspace = await realpath(workspace);
	const key = checksum(await prospectiveCanonicalPath(preferred));
	const locations: Array<{ readonly container: string; readonly candidate: string }> = [];
	for (const base of await systemBases()) {
		if (forbidden(canonicalWorkspace, base, false)) continue;
		const container = join(base, `${SYSTEM_ROOT}-${userSegment()}`);
		const candidate = join(container, `${namespace}-${key}`);
		if (forbidden(canonicalWorkspace, container, disjoint) || forbidden(canonicalWorkspace, candidate, disjoint)) continue;
		locations.push({ container, candidate });
	}
	return locations;
}

/** 只计算确定性的系统外部目录候选，不创建目录，便于先检查已有历史。 */
export async function systemExternalCandidatePaths(preferred: string, workspace: string, namespace: string,
	options: ExternalDirectoryOptions = {}): Promise<string[]> {
	return (await systemLocations(preferred, workspace, namespace, options.disjoint === true)).map(({ candidate }) => candidate);
}

/** 创建并核验系统外部候选目录；容器只接受在系统外部根目录下的当前用户目录。 */
export async function ensureSystemExternalDirectory(candidate: string, workspace: string,
	options: ExternalDirectoryOptions = {}): Promise<boolean> {
	const canonicalWorkspace = await realpath(workspace);
	const target = resolve(candidate);
	const container = dirname(target);
	if (basename(container) !== `${SYSTEM_ROOT}-${userSegment()}`) return false;
	if (!(await systemBases()).some((base) => join(base, basename(container)) === container)) return false;
	if (forbidden(canonicalWorkspace, container, options.disjoint === true) ||
		forbidden(canonicalWorkspace, target, options.disjoint === true)) return false;
	return ensureSystemDirectory(container, target, canonicalWorkspace, options.disjoint === true);
}

/** 配置目录和 workspace 兄弟目录都不可用时，退回确定性的系统外部目录。 */
export async function systemExternalDirectory(preferred: string, workspace: string, namespace: string,
	options: ExternalDirectoryOptions = {}): Promise<string | undefined> {
	for (const candidate of await systemExternalCandidatePaths(preferred, workspace, namespace, options)) {
		if (await ensureSystemExternalDirectory(candidate, workspace, options)) return candidate;
	}
	return undefined;
}
