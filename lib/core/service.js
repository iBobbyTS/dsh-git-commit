import { CommitNotifier } from "./notice.js";
import { git, headSha, plannedMode, preparedSnapshot, readCommitResult, repoRoot, repoRootOrNull, untrackedWorktreeExclusions, visibleStatus, writePreparedCommit } from "./git.js";
import { realpath } from "node:fs/promises";
import { DEFAULT_MODEL_CONCURRENCY, DEFAULT_RETRY_COUNT, modelConcurrencyKey } from "../protocol.js";
import { InstructionStore } from "./store.js";
import { RepoWatcher } from "./watcher.js";
import { cleanMessage, generateMessage, reasoningSelection } from "./message.js";
import { summarizeLlmCalls } from "./metrics.js";
import { mergeAndDeleteBranch, pushBranch } from "./actions.js";
import { nestedPathspecs, scanWorkspace } from "./workspace.js";
import { ModelConcurrency } from "./model-concurrency.js";
// src/core/service.ts
/** Shared, in-process Git commit service for browser actions and other DSH plugins. */
const failure = (error, scope = null) => ({
	success: false,
	status: "failure",
	scope,
	additions: 0,
	deletions: 0,
	message: "",
	hash: null,
	error: error instanceof Error ? error.message : String(error)
});
/** Requesting Session id for Session-keyed routes; absent when no Session asked for the commit. */
function sessionRoutingId(sessionId) {
	if (typeof sessionId !== "string") return void 0;
	const trimmed = sessionId.trim();
	return trimmed.length ? trimmed : void 0;
}
var GitCommitService = class {
	modelSlots = new ModelConcurrency();
	scans = /* @__PURE__ */ new Map();
	constructor(ctx, options = {}) {
		this.ctx = ctx;
		this.store = options.store ?? new InstructionStore();
		this.watcher = options.watcher ?? new RepoWatcher();
		this.callModel = options.callModel;
		this.generator = options.generator ?? generateMessage;
		this.notifier = options.notifier === void 0 ? new CommitNotifier(ctx) : options.notifier;
		this.inflight = /* @__PURE__ */ new Map();
		this.operationKinds = /* @__PURE__ */ new Map();
		this.commitStates = /* @__PURE__ */ new Map();
		this.commitSequence = 0;
	}
	/**
	* Effective working directory of one Session. DSH's workingDirectory service
	* carries committed changes, including a worktree entered through the chat UI
	* or the create_worktree tool; the Session header only records the original
	* project and stays the fallback for hosts without that service.
	*/
	sessionCwd(sessionId) {
		const session = this.ctx.get("sessions")?.get(sessionId);
		if (!session) return void 0;
		const effective = this.ctx.get("workingDirectory")?.get?.(session);
		if (typeof effective === "string" && effective.trim()) return effective;
		const header = session.header?.cwd;
		return typeof header === "string" && header.trim() ? header : void 0;
	}
	resolveCwd(request) {
		const cwd = request?.cwd ?? request?.repositoryPath ?? (typeof request?.sessionId === "string" ? this.sessionCwd(request.sessionId) : void 0);
		if (typeof cwd !== "string" || !cwd.trim()) throw new Error("Missing cwd, repositoryPath, or a session with a working directory");
		return cwd;
	}
	async settingsScope(request) {
		const cwd = request?.cwd ?? request?.repositoryPath ?? (typeof request?.sessionId === "string" ? this.sessionCwd(request.sessionId) : void 0);
		const directory = typeof cwd === "string" && cwd.trim() ? await realpath(cwd) : null;
		return {
			directory,
			root: await repoRootOrNull(directory)
		};
	}
	workspaceScan(directory, ignoredDirs, fresh = false) {
		const ruleKey = JSON.stringify(ignoredDirs);
		const existing = this.scans.get(directory);
		if (existing?.ruleKey === ruleKey && (existing.readyAt === null || !fresh && Date.now() - existing.readyAt < 4e3)) return existing.value;
		const entry = {
			ruleKey,
			value: scanWorkspace(directory, ignoredDirs),
			readyAt: null
		};
		this.scans.set(directory, entry);
		for (const [path, scan] of this.scans) if (path !== directory && scan.readyAt !== null && (this.scans.size > 16 || Date.now() - scan.readyAt >= 4e3)) this.scans.delete(path);
		entry.value.then(() => {
			entry.readyAt = Date.now();
		}, () => {
			if (this.scans.get(directory) === entry) this.scans.delete(directory);
		});
		return entry.value;
	}
	async workspaceRepositories(request) {
		const directory = await realpath(this.resolveCwd(request));
		const [root, settings] = await Promise.all([repoRootOrNull(directory), this.store.get(null, { directory })]);
		const { includeSubrepositories, ignoredSubrepositoryDirs } = settings;
		const scan = includeSubrepositories || request.discover === true ? await this.workspaceScan(directory, ignoredSubrepositoryDirs) : null;
		const discovered = scan?.children ?? [];
		const excluded = new Set(settings.excludedSubrepositoryPaths);
		return {
			directory,
			root,
			includeSubrepositories,
			ignoredSubrepositoryDirs,
			children: request.discover === true ? discovered : discovered.filter((child) => !excluded.has(child.relativePath)),
			...scan?.error ? { scanError: scan.error } : {}
		};
	}
	async operationScope(request, fresh = true) {
		const cwd = this.resolveCwd(request);
		if (request.workspaceCwd === void 0) return {
			root: await repoRoot(cwd),
			parentRoot: null,
			exclude: null
		};
		if (typeof request.workspaceCwd !== "string" || !request.workspaceCwd.trim()) throw new Error("Invalid including workspace directory");
		const [directory, target] = await Promise.all([realpath(request.workspaceCwd), realpath(cwd)]);
		const [primary, settings] = await Promise.all([repoRootOrNull(directory), this.store.get(null, { directory })]);
		if (!settings.includeSubrepositories) throw new Error("Subrepositories are not enabled for this workspace");
		const primaryDirectory = primary === null ? null : await realpath(primary);
		const scan = await this.workspaceScan(directory, settings.ignoredSubrepositoryDirs, fresh);
		if (target !== primaryDirectory) {
			const child = scan.children.find((entry) => entry.root === target);
			if (!child) throw new Error("Target is no longer a repository in this workspace");
			if (settings.excludedSubrepositoryPaths.includes(child.relativePath)) throw new Error("Subrepository is not selected for this workspace");
		}
		const root = await repoRoot(target);
		if (await realpath(root) !== target) throw new Error("Target is no longer an exact Git root");
		return {
			root,
			parentRoot: target === primaryDirectory ? null : primary,
			exclude: nestedPathspecs(target, scan.boundaries)
		};
	}
	async status(request = {}) {
		if (request.workspaceCwd !== void 0) {
			const { root, exclude } = await this.operationScope(request, false);
			return {
				isRepository: true,
				...await visibleStatus(root, exclude ?? [])
			};
		}
		const root = await repoRootOrNull(this.resolveCwd(request));
		if (root === null) return {
			isRepository: false,
			root: null
		};
		return {
			isRepository: true,
			...await visibleStatus(root)
		};
	}
	async changeToken(request) {
		const root = await repoRootOrNull(this.resolveCwd(request));
		return {
			token: root === null ? null : await this.watcher.token(root),
			commitState: root === null ? null : this.commitStates.get(root) ?? null
		};
	}
	async settings(request) {
		const { root, directory } = await this.settingsScope(request);
		return {
			...await this.store.get(root, { directory }),
			isRepository: root !== null,
			root
		};
	}
	async saveSettings(request) {
		const { root, directory } = await this.settingsScope(request);
		for (const key of ["model", "repositoryModel"]) if (request?.patch?.[key]) await this.ctx.llm.resolveModelInfo(request.patch[key].provider, request.patch[key].model);
		const settings = await this.store.save(root, request?.patch, directory);
		if (request?.patch?.modelConcurrency) for (const key of Object.keys(request.patch.modelConcurrency)) this.modelSlots.setLimit(key, settings.modelConcurrency[key]);
		return {
			...settings,
			isRepository: root !== null,
			root
		};
	}
	async models() {
		const providers = this.ctx.llm.listProviders();
		const models = [];
		for (const provider of providers) try {
			for (const model of await this.ctx.llm.listModels(provider.id)) models.push({
				provider: provider.id,
				providerName: provider.name,
				model: model.id,
				name: model.name
			});
		} catch {}
		let defaultModel = null;
		try {
			const selection = this.ctx.get("agentDefaultModel")?.currentSelection();
			if (selection?.provider && selection?.model) defaultModel = {
				provider: selection.provider,
				model: selection.model
			};
		} catch {}
		return {
			models,
			defaultModel
		};
	}
	async chosenModel(settings) {
		const selected = settings.repositoryModel ?? settings.model ?? (await this.models()).defaultModel ?? (await this.models()).models[0];
		if (!selected) throw new Error("No configured DSH model is available");
		const provider = selected.provider, model = selected.model;
		const info = await this.ctx.llm.resolveModelInfo(provider, model);
		return {
			provider,
			model,
			reasoningEffort: reasoningSelection(info, "generate"),
			decisionReasoningEffort: reasoningSelection(info, "decide"),
			contextWindow: info?.context?.contextWindow
		};
	}
	async ask({ system, prompt, maxTokens, reasoningEffort, purpose, sessionId }, selection, signal, callRecords) {
		const effectiveSelection = {
			...selection,
			reasoningEffort: reasoningEffort ?? selection.reasoningEffort
		};
		if (this.callModel) {
			const startedAt = performance.now();
			const response = await this.callModel({
				system,
				prompt,
				maxTokens,
				selection: effectiveSelection,
				signal,
				purpose,
				sessionId
			});
			const endedAt = performance.now();
			const annotation = response !== null && typeof response === "object" ? response : null;
			callRecords?.push({
				startedAt,
				endedAt,
				firstTokenAt: Number.isFinite(annotation?.firstTokenMs) ? startedAt + annotation.firstTokenMs : null,
				usage: annotation?.usage ?? null
			});
			return annotation?.text ?? response;
		}
		const { createUserMessage, BlockAssembler } = await import("@deepseek-ai/dsh-llm");
		const messages = [createUserMessage({
			content: [{
				type: "text",
				text: prompt
			}],
			source: {
				kind: "plugin",
				plugin: "dsh-git-commit"
			}
		})];
		const assembler = new BlockAssembler();
		const startedAt = performance.now();
		let firstTokenAt = null;
		try {
			for await (const chunk of this.ctx.llm.stream({
				provider: effectiveSelection.provider,
				model: effectiveSelection.model,
				...effectiveSelection.reasoningEffort === void 0 ? {} : { reasoningEffort: effectiveSelection.reasoningEffort },
				messages,
				system,
				maxTokens,
				...signal ? { signal } : {},
				...purpose ? { purpose: `git-commit.${purpose}` } : {},
				...sessionId ? { sessionId } : {}
			})) {
				if (firstTokenAt === null && (chunk.type === "text-delta" || chunk.type === "reasoning-delta") && chunk.text.length > 0) firstTokenAt = performance.now();
				assembler.push(chunk);
			}
		} finally {
			callRecords?.push({
				startedAt,
				endedAt: performance.now(),
				firstTokenAt,
				usage: assembler.usage ?? null
			});
		}
		if (assembler.finish?.kind === "error" || assembler.finish?.kind === "aborted") throw new Error(assembler.finish.failure?.message ?? `LLM ${assembler.finish.kind}`);
		return assembler.blocks().filter((block) => block.type === "text").map((block) => block.text).join("");
	}
	async commit(request = {}) {
		let target;
		try {
			target = await this.operationScope(request);
		} catch (error) {
			return failure(error);
		}
		const { root } = target;
		const current = this.inflight.get(root);
		if (current) return this.operationKinds.get(root) === "commit" ? current : failure("Another Git operation is in progress");
		this.operationKinds.set(root, "commit");
		const id = ++this.commitSequence;
		this.commitStates.set(root, {
			id,
			working: true,
			result: null
		});
		const execute = Promise.resolve().then(() => this.commitOnce(target, request)).catch((error) => failure(error)).then((result) => {
			this.commitStates.set(root, {
				id,
				working: false,
				result
			});
			return result;
		}).finally(() => {
			if (this.inflight.get(root) === execute) {
				this.inflight.delete(root);
				this.operationKinds.delete(root);
			}
		});
		this.inflight.set(root, execute);
		return execute;
	}
	async followUp(kind, request, operation) {
		let root;
		try {
			root = (await this.operationScope(request)).root;
		} catch (error) {
			return failure(error);
		}
		const current = this.inflight.get(root);
		if (current) return this.operationKinds.get(root) === kind ? current : failure("Another Git operation is in progress");
		this.operationKinds.set(root, kind);
		const execute = Promise.resolve().then(() => operation(root)).catch((error) => failure(error)).finally(() => {
			if (this.inflight.get(root) === execute) {
				this.inflight.delete(root);
				this.operationKinds.delete(root);
			}
		});
		this.inflight.set(root, execute);
		return execute;
	}
	push(request = {}) {
		return this.followUp("push", request, pushBranch);
	}
	mergeAndDelete(request = {}) {
		return this.followUp("mergeAndDelete", request, mergeAndDeleteBranch);
	}
	async generateCommitMessage(snapshot, parentRoot, request) {
		const calls = [];
		const sessionId = sessionRoutingId(request.sessionId);
		const settings = await this.store.get(snapshot.root, { parentRoot });
		const selection = await this.chosenModel(settings);
		const recent = await git(snapshot.root, [
			"log",
			"-5",
			"--pretty=format:%s"
		]).catch(() => "");
		const key = modelConcurrencyKey(selection);
		const limits = (await this.store.get(null)).modelConcurrency;
		return {
			message: await this.modelSlots.run(key, limits[key] ?? DEFAULT_MODEL_CONCURRENCY, request.signal, () => this.generator(snapshot, settings, (values) => this.ask({
				...values,
				sessionId
			}, selection, request.signal, calls), {
				history: recent.split("\n").filter(Boolean),
				decisionReasoningEffort: selection.decisionReasoningEffort,
				generationReasoningEffort: selection.reasoningEffort,
				contextWindow: selection.contextWindow
			})),
			calls
		};
	}
	async commitOnce({ root, parentRoot, exclude }, request) {
		const operationStartedAt = performance.now();
		const retries = (await this.store.get(null).catch(() => null))?.retryCount ?? DEFAULT_RETRY_COUNT;
		let scope = null;
		let originalHead;
		let originalTree;
		let stagingAttempted = false;
		let staged = false;
		let snapshot;
		let message;
		let calls = [];
		let committed = false;
		for (let attempt = 0;; attempt++) try {
			if (!committed) request.signal?.throwIfAborted();
			if ((attempt > 0 || exclude !== null) && await repoRoot(root) !== root) throw new Error("Target is no longer an exact Git root");
			originalHead ??= await headSha(root);
			scope ??= await plannedMode(root);
			if (scope === "all" && !staged) {
				if (stagingAttempted && (await headSha(root) !== originalHead || await plannedMode(root) !== "all")) throw new Error("HEAD or index changed after the staging attempt");
				const exclusions = exclude === null ? [] : Array.from(/* @__PURE__ */ new Set([...exclude, ...await untrackedWorktreeExclusions(root)]));
				request.signal?.throwIfAborted();
				stagingAttempted = true;
				await git(root, [
					"add",
					"-A",
					"--",
					".",
					...exclusions
				], { timeout: 18e4 });
				staged = true;
			}
			snapshot ??= await preparedSnapshot(root, "staged", ({ head, tree }) => {
				if (head !== originalHead) throw new Error("HEAD moved while the commit was being prepared");
				if (originalTree !== void 0 && tree !== originalTree) throw new Error("Git index changed while the commit was being prepared");
				originalTree = tree;
			});
			if (!snapshot.paths.length) {
				const empty = failure("Nothing to commit", scope);
				return request.batch === true ? {
					...empty,
					status: "skipped"
				} : empty;
			}
			if (message === void 0) {
				if (request.message !== void 0) message = cleanMessage(request.message);
				else ({message, calls} = await this.generateCommitMessage(snapshot, parentRoot, request));
			}
			if (!committed) {
				if (exclude !== null && await repoRoot(root) !== root) throw new Error("Target is no longer an exact Git root");
				await writePreparedCommit(snapshot, message, request.signal);
				committed = true;
			}
			const result = await readCommitResult(snapshot, message);
			await this.notifier?.announce(request.sessionId, {
				hash: result.hash,
				message: result.message,
				cwd: root
			}).catch(() => {});
			return {
				...result,
				scope,
				...calls.length ? { llm: summarizeLlmCalls(calls) } : {},
				totalDurationMs: Math.max(0, performance.now() - operationStartedAt)
			};
		} catch (error) {
			if (attempt >= retries || request.signal?.aborted) return failure(error, scope);
		}
	}
	close() {
		this.modelSlots.close();
		this.scans.clear();
		this.watcher.close();
	}
};
export { GitCommitService };

//# sourceMappingURL=service.js.map