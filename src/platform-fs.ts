import { constants, realpathSync, type BigIntStats } from "node:fs";
import { copyFile, lstat, rename, statfs, unlink } from "node:fs/promises";
import { join, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export function isApfs(type: number, platform = process.platform): boolean {
	return platform === "darwin" && type === 0x1a;
}

/** Linux 的 ext2/3/4 共用魔数，只有结合挂载表才能断定为 ext4。 */
export function unixVolumeName(type: number, platform = process.platform) {
	if (isApfs(type, platform)) return "apfs";
	if (platform === "linux") {
		switch (type >>> 0) {
			case 0xef53: return "ext";
			case 0x58465342: return "xfs";
			case 0x9123683e: return "btrfs";
		}
	}
	return "unknown";
}

/** 按实际目录查询，不把一次探测的结果复用于别的挂载点。回收前不能把查询失败当成非 APFS。 */
export async function onApfs(directory: string): Promise<boolean> {
	return process.platform === "darwin" && isApfs((await statfs(directory)).type);
}

/** 仅限可选加速；共享块归属和回收决策必须使用严格的 onApfs。 */
export async function allowsApfsAcceleration(directory: string): Promise<boolean> {
	return process.env.PI_UNDO_DISABLE_NATIVE !== "1" && await onApfs(directory).catch(() => false);
}

/** 是否能克隆由本次复制决定。普通复制也必须独占创建目标，不能回退成跨库硬链接。 */
export async function copyPrivateFile(from: string, to: string): Promise<void> {
	await copyFile(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
}

/** Windows 的 stat 不提供可靠的 st_blocks，仅用文件长度估算重打包收益。 */
export function allocatedBytes(stat: BigIntStats) {
	return Number(process.platform === "win32" || stat.blocks < 0n ? stat.size : stat.blocks * 512n);
}

export const SWITCH_MARKER = ".history-switch-v1.json";

export async function assertStoreReady(root: string) {
	try { await lstat(join(root, SWITCH_MARKER)); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	throw new Error("历史库切换中断，请关闭目标窗口并按单库回执离线 rollback，禁止新写入");
}

/** 与 fs.promises.realpath 同用系统实现，避免 Windows 短名、大小写与盘符拼写不一致。 */
export function canonicalRoot(path: string): string {
	return realpathSync.native(path);
}

/** 只在工具输入和系统路径边界转换；清单、日志中的路径始终按 POSIX 严格校验。 */
export function logicalPath(path: string): string {
	return sep === "/" ? path : path.replaceAll(sep, "/");
}

export function windowsAlias(part: string): boolean {
	return /[\x00-\x1f<>:"|?*\\/]|[. ]$/.test(part) ||
		/^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part) || /^git~1$/i.test(part);
}

export function filePermissions(mode: number, exact = false): number {
	return exact ? mode & 0o7777 : (mode & 0o111) === 0 ? 0o644 : 0o755;
}

/** 只重试确定未成功的共享冲突。用户文件必须每次重新验明身份，不做先删后换。 */
export async function retrySharing<T>(operation: () => Promise<T>, platform = process.platform): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try { return await operation(); }
		catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (platform !== "win32" || attempt >= 4 || !["EBUSY", "EACCES", "EPERM"].includes(code ?? "")) throw error;
			await delay(10 * 2 ** attempt);
		}
	}
}

export const renamePrivate = (from: string, to: string) => retrySharing(() => rename(from, to));
export const unlinkPrivate = (file: string) => retrySharing(() => unlink(file));

/** NTFS 文件编号可能超过 Number 的精度；身份不明不能认领或清理隔离文件。 */
export async function sameFileIdentity(left: string, right: string): Promise<boolean> {
	const [a, b] = await Promise.all([lstat(left, { bigint: true }), lstat(right, { bigint: true })]);
	return a.isFile() && b.isFile() && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}
