import { join, relative, sep } from "node:path";

import { SkipRepack, type ObjectInfo, type Source } from "./git-object-analysis.ts";
import { PhysicalPacks } from "./physical-packs.ts";
import { SlimPool } from "./slim-pool.ts";

export class PhysicalHistory {
	readonly pool: SlimPool;
	private readonly packs: PhysicalPacks;
	private readonly keyword?: string;

	constructor(sessions: string, memory: number, exclude?: string) {
		this.keyword = exclude?.normalize().toLowerCase();
		this.pool = new SlimPool(sessions, memory, true);
		this.packs = new PhysicalPacks(memory, this.pool);
	}

	excluded(path: string) {
		return !!this.keyword && path.normalize().toLowerCase().includes(this.keyword);
	}

	/** 仅接收锁内已通过清单、根树和对象目录核验的独立根库。 */
	async track(workspace: string, stores: string, objects: string, sources: Source[], info: Map<string, ObjectInfo>, helper?: string) {
		if (!helper || helper !== await this.pool.helper(stores)) throw new SkipRepack("物理优化助手不可用");
		const [store, , root] = relative(stores, objects).split(sep);
		if (!store || !root || join(stores, store, "roots", root, "git", "objects") !== objects) throw new Error("物理优化目录无效");
		await this.packs.track({ workspace, stores, objects, helper, label: store.slice(0, 10) + "/" + root.slice(0, 10) }, sources, info);
		this.pool.track(workspace, stores, objects, sources, []);
	}

	async finish(execute: boolean, ready: (root: string) => Promise<boolean>, details?: string[]) {
		// 先独立发布新包，再与旧包一起做写时复制；任何时刻读取都无需打开对端。
		const packed = await this.packs.finish(execute, ready, details);
		const shared = await this.pool.share(execute, ready);
		return [packed, shared].filter(Boolean).join(" · ");
	}
}
