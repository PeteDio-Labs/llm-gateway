import { describe, expect, test } from 'bun:test';
import { ollamaProvider } from './providers';

describe('ollamaProvider chat', () => {
  test('sends messages, tools, format and num_ctx, and returns the reply message', async () => {
    let sent: Record<string, unknown> = {};
    const f = (async (_u: unknown, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return Response.json({ message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 't', arguments: {} } }] }, done_reason: 'stop', prompt_eval_count: 4, eval_count: 2 });
    }) as unknown as typeof fetch;
    const r = await ollamaProvider('http://o:11434', 'qwen3:8b', f)(
      { caller: 'c', provider: 'ollama', prompt: '', maxTokens: 100, chat: { messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function' }], format: 'json', numCtx: 8192 } },
      new AbortController().signal,
    );
    expect(sent).toMatchObject({ model: 'qwen3:8b', think: false, format: 'json', tools: [{ type: 'function' }], options: { num_predict: 100, num_ctx: 8192, temperature: 0 } });
    expect(r.message?.tool_calls).toHaveLength(1);
    expect(r.tokensIn).toBe(4);
  });
  test('a plain prompt still sends system and user messages', async () => {
    let sent: { messages?: unknown[] } = {};
    const f = (async (_u: unknown, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return Response.json({ message: { content: 'ok' } });
    }) as unknown as typeof fetch;
    const r = await ollamaProvider('http://o', 'm', f)({ caller: 'c', provider: 'ollama', system: 's', prompt: 'p' }, new AbortController().signal);
    expect(sent.messages).toHaveLength(2);
    expect(r.message).toBeUndefined();
  });
  test('a chat reply with no message is an error, not an empty success', async () => {
    const f = (async () => Response.json({ done: true })) as unknown as typeof fetch;
    await expect(
      ollamaProvider('http://o', 'm', f)({ caller: 'c', provider: 'ollama', prompt: '', chat: { messages: [{ role: 'user', content: 'hi' }] } }, new AbortController().signal),
    ).rejects.toThrow('no message');
  });
});
