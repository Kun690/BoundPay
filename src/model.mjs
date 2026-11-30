export const defaultModel = 'boundpay-qwen3-4b:2507-q4km';
const endpoint = () => process.env.OLLAMA_URL || 'http://127.0.0.1:11435';

export async function modelInfo(model) {
  const response = await fetch(endpoint() + '/api/tags', { signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw Error('Cannot read local model inventory');
  const installed = (await response.json()).models.find(item => item.name === model);
  if (!installed) throw Error('Model is not installed: ' + model);
  const version = await fetch(endpoint() + '/api/version', { signal: AbortSignal.timeout(10000) });
  if (!version.ok) throw Error('Cannot read Ollama version');
  return { name: model, digest: installed.digest, details: installed.details, runtime: (await version.json()).version };
}

export async function chat(model, messages, tools) {
  let response;
  try {
    response = await fetch(endpoint() + '/api/chat', {
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(120000),
      body: JSON.stringify({ model, messages, tools, stream: false, think: false,
        options: { temperature: 0, seed: 11, num_ctx: 4096, num_predict: 256 } })
    });
  } catch (err) {
    throw Error('Local model unavailable. Start Qwen with scripts/start-qwen.ps1. ' + err.message);
  }
  if (!response.ok) throw Error('Local model HTTP ' + response.status + ': ' + (await response.text()).slice(0, 300));
  const result = await response.json();
  if (!result.done || result.done_reason === 'length' || result.message?.role !== 'assistant')
    throw Error('Incomplete local model response');
  return { message: result.message, trace: { model: result.model, created: result.created_at,
    inputTokens: result.prompt_eval_count, outputTokens: result.eval_count,
    durationMs: Math.round(result.total_duration / 1e6), content: result.message.content,
    toolCalls: result.message.tool_calls || [] } };
}
