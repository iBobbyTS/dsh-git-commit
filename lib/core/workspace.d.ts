import type { GitRepositoryEntry } from '../protocol.js';
export declare function childPath(directory: string, target: string): string | null;
export interface WorkspaceScan {
    children: GitRepositoryEntry[];
    /** Include non-selectable worktree boundaries so they cannot be staged accidentally. */
    boundaries: string[];
    error?: string;
}
/** A directory walk anchored at the real cwd. Git confirms each .git candidate. */
export declare function scanWorkspace(directory: string): Promise<WorkspaceScan>;
export declare function nestedPathspecs(root: string, boundaries: string[]): string[];
//# sourceMappingURL=workspace.d.ts.map