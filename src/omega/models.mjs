// Model providers for the Omega agents. Each agent role gets its own provider id that wraps one
// shared provider, so every model call's token usage is recorded against the role that made it.
import { AnthropicMessagesProvider } from "@future-agi/omega-core";

export const ROLES = Object.freeze(["scout", "fixer", "verifier", "reporter"]);

// Wraps a provider: same behaviour, a new id, and a usage callback after each call. `stream` is hidden
// so the runtime uses generate(), where usage is read.
export function withUsage(base, { id, agent, onUsage }) {
  const wrapped = Object.create(base);
  Object.defineProperty(wrapped, "id", { value: id, enumerable: true });
  wrapped.stream = undefined;
  wrapped.generate = async (request) => {
    const response = await base.generate(request);
    onUsage({
      agent,
      model: base.requestModel ?? base.id,
      inputTokens: response.usage?.inputTokens ?? 0,
      outputTokens: response.usage?.outputTokens ?? 0,
    });
    return response;
  };
  return wrapped;
}

export function anthropicProvider({ apiKey, model, fetch }) {
  if (!apiKey) throw new Error("omega: ANTHROPIC_API_KEY is required for the agents");
  // No temperature/top_p/top_k anywhere: Haiku 5.5 rejects non-default sampling.
  return new AnthropicMessagesProvider({
    id: `anthropic-${model}`,
    model,
    authMode: "apiKey",
    token: () => apiKey,
    totalTimeoutMs: 120_000,
    ...(fetch ? { fetch } : {}),
  });
}

// One usage-recording provider per role over `base`. Returns { providers, modelIds }.
export function roleModels(base, onUsage) {
  const providers = [];
  const modelIds = {};
  for (const role of ROLES) {
    const id = `${base.id}--${role}`;
    providers.push(withUsage(base, { id, agent: role, onUsage }));
    modelIds[role] = id;
  }
  return { providers, modelIds };
}
