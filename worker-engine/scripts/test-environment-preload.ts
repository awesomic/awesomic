import { assertSanitizedTestEnvironment, createSanitizedFetch } from "./test-environment.ts";

assertSanitizedTestEnvironment(process.env);
globalThis.fetch = createSanitizedFetch(globalThis.fetch);
