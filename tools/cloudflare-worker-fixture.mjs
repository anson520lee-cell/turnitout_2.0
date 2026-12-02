import worker from "../cloudflare-worker.mjs";

const openAiUrl = "https://api.openai.com/v1/chat/completions";
const fixtureUrl = "http://127.0.0.1:8796/chat/completions";
const outgoingFetch = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  const request = input instanceof Request ? input : undefined;
  const url = request?.url ?? String(input);
  if (url !== openAiUrl) return outgoingFetch(input, init);

  const headers = new Headers(init?.headers ?? request?.headers);
  if (headers.get("authorization") !== "Bearer turnitout-local-worker-fixture") {
    throw new Error("The test Worker only accepts the local model fixture key.");
  }
  const body = init?.body ?? (request?.body ? await request.arrayBuffer() : undefined);
  try {
    return await outgoingFetch(fixtureUrl, {
      method: init?.method ?? request?.method ?? "POST",
      headers,
      body,
      signal: init?.signal ?? request?.signal,
      redirect: init?.redirect ?? request?.redirect,
    });
  } catch (error) {
    console.error("Local model fixture transport failed", error.name, error.message);
    throw error;
  }
};

export default worker;

