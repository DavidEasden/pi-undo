import { lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { unixVolumeName } from "../src/platform-fs.ts";
import { ext4Mount, volumeCapabilities, windowsVolume } from "../src/volume-capabilities.ts";

it("不跨平台猜测卷类型，按最深挂载点区分 ext 家族", () => {
	expect(unixVolumeName(0x1a, "darwin")).toBe("apfs");
	expect(unixVolumeName(0xef53, "darwin")).toBe("unknown");
	expect(unixVolumeName(0xef53, "linux")).toBe("ext");
	expect(unixVolumeName(0x9123683e | 0, "linux")).toBe("btrfs");
	expect(unixVolumeName(0x58465342, "linux")).toBe("xfs");
	const mounts = "11 10 8:1 / / rw - ext3 /dev/a rw\n12 10 8:2 / /a\\040b rw - ext4 /dev/b rw\n13 12 8:3 / /a\\040b/s rw - ext2 /dev/c rw";
	expect(ext4Mount("/a b/sessions", mounts)).toBe(true);
	expect(ext4Mount("/a b/s/sessions", mounts)).toBe(false);
	expect(ext4Mount("/a bc", mounts)).toBe(false);
	expect(ext4Mount("/a b", "")).toBe(false);
});

it("只信任本地卷报告的对应能力", async () => {
	expect(windowsVolume({ name: "NTFS", links: true })).toEqual({ name: "ntfs", sharing: "link" });
	expect(windowsVolume({ name: "ReFS", clone: true })).toEqual({ name: "refs", sharing: "clone" });
	for (const value of [null, { name: "NTFS", clone: true }, { name: "ReFS", clone: 1 }, { name: "FAT", links: true }]) {
		expect(windowsVolume(value).sharing).toBe("none");
	}
	const volume = await volumeCapabilities(tmpdir());
	expect(volume.device).toBe((await lstat(tmpdir(), { bigint: true })).dev);
});
