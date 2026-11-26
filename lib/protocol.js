// src/protocol.ts
const DEFAULT_MODEL_CONCURRENCY = 4;
const DEFAULT_RETRY_COUNT = 1;
const modelConcurrencyKey = ({ provider, model }) => JSON.stringify([provider, model]);
export { DEFAULT_MODEL_CONCURRENCY, DEFAULT_RETRY_COUNT, modelConcurrencyKey };

//# sourceMappingURL=protocol.js.map