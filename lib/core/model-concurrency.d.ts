/** One FIFO per effective provider/model, spanning every Session and repository in the service. */
export declare class ModelConcurrency {
    private readonly groups;
    private closed;
    private pump;
    setLimit(key: string, limit: number): void;
    run<T>(key: string, limit: number, signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T>;
    close(): void;
}
//# sourceMappingURL=model-concurrency.d.ts.map