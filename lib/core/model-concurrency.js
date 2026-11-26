// src/core/model-concurrency.ts
/** One FIFO per effective provider/model, spanning every Session and repository in the service. */
var ModelConcurrency = class {
	groups = /* @__PURE__ */ new Map();
	closed = false;
	pump(key, slots) {
		while (!this.closed && slots.active < slots.limit && slots.waiting.length) slots.waiting.shift().enter();
		if (!slots.active && !slots.waiting.length) this.groups.delete(key);
	}
	setLimit(key, limit) {
		const slots = this.groups.get(key);
		if (!slots) return;
		slots.limit = limit;
		this.pump(key, slots);
	}
	async run(key, limit, signal, task) {
		if (this.closed) throw new Error("Git commit service is closed");
		signal?.throwIfAborted();
		let slots = this.groups.get(key);
		if (!slots) {
			slots = {
				active: 0,
				limit,
				waiting: []
			};
			this.groups.set(key, slots);
		}
		const group = slots;
		await new Promise((resolve, reject) => {
			const waiter = {
				signal,
				reject,
				abort: () => {
					const index = group.waiting.indexOf(waiter);
					if (index !== -1) group.waiting.splice(index, 1);
					reject(signal?.reason);
					this.pump(key, group);
				},
				enter: () => {
					signal?.removeEventListener("abort", waiter.abort);
					group.active++;
					resolve();
				}
			};
			group.waiting.push(waiter);
			signal?.addEventListener("abort", waiter.abort, { once: true });
			this.pump(key, group);
		});
		try {
			if (this.closed) throw new Error("Git commit service is closed");
			signal?.throwIfAborted();
			return await task();
		} finally {
			group.active--;
			this.pump(key, group);
		}
	}
	close() {
		this.closed = true;
		for (const group of this.groups.values()) for (const waiter of group.waiting.splice(0)) {
			waiter.signal?.removeEventListener("abort", waiter.abort);
			waiter.reject(/* @__PURE__ */ new Error("Git commit service is closed"));
		}
		this.groups.clear();
	}
};
export { ModelConcurrency };

//# sourceMappingURL=model-concurrency.js.map