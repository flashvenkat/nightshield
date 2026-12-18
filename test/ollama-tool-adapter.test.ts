import { expect, it } from 'vitest';
import { adaptOllamaToolResponse } from '../src/ollama-tool-adapter.js';

const sampleRequest = {
  model: 'qwen2.5-coder:7b-instruct-q4_K_M',
  tools: [
    {
      type: 'function',
      function: {
        name: 'read_file',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            line: { type: 'integer' },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
  ],
};

it('converts an unambiguous bare JSON tool call matching schema into structured tool_calls', () => {
  const res = adaptOllamaToolResponse(sampleRequest, {
    model: 'qwen2.5-coder:7b-instruct-q4_K_M',
    message: { role: 'assistant', content: '{"name": "read_file", "arguments": {"path": "src/status.ts"}}' },
    done: true,
  });

  expect(res.message).toEqual({
    role: 'assistant',
    content: '',
    tool_calls: [{ function: { name: 'read_file', arguments: { path: 'src/status.ts' } } }],
  });
});

it('converts a single <tool_call>...</tool_call> wrapped call and preserves plain text replies', () => {
  const wrapped = adaptOllamaToolResponse(sampleRequest, {
    message: {
      role: 'assistant',
      content: '<tool_call>\n{"name": "read_file", "arguments": {"path": "src/status.ts", "line": 3}}\n</tool_call>',
    },
  });
  expect((wrapped.message as any).tool_calls).toEqual([
    { function: { name: 'read_file', arguments: { path: 'src/status.ts', line: 3 } } },
  ]);

  const plain = adaptOllamaToolResponse(sampleRequest, {
    message: { role: 'assistant', content: 'All checks passed.' },
  });
  expect((plain.message as any).tool_calls).toBeUndefined();
  expect((plain.message as any).content).toBe('All checks passed.');
});

it('rejects malformed, ambiguous, extra-field, wrong-type, and unauthorized tool calls', () => {
  // Malformed JSON
  expect(() => adaptOllamaToolResponse(sampleRequest, {
    message: { role: 'assistant', content: '{"name": "read_file", "arguments": {bad}' },
  })).toThrow('Malformed JSON');

  // Ambiguous prose + <tool_call>
  expect(() => adaptOllamaToolResponse(sampleRequest, {
    message: { role: 'assistant', content: 'Sure! <tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_call>' },
  })).toThrow('Ambiguous or malformed <tool_call>');

  // Unauthorized tool name
  expect(() => adaptOllamaToolResponse(sampleRequest, {
    message: { role: 'assistant', content: '{"name": "exec_shell", "arguments": {"cmd": "rm -rf /"}}' },
  })).toThrow('Unauthorized tool call: exec_shell');

  // Missing required argument
  expect(() => adaptOllamaToolResponse(sampleRequest, {
    message: { role: 'assistant', content: '{"name": "read_file", "arguments": {"line": 1}}' },
  })).toThrow('Missing required tool argument: path');

  // Wrong argument type
  expect(() => adaptOllamaToolResponse(sampleRequest, {
    message: { role: 'assistant', content: '{"name": "read_file", "arguments": {"path": 123}}' },
  })).toThrow('Invalid type for tool argument: path');

  // Unexpected argument key
  expect(() => adaptOllamaToolResponse(sampleRequest, {
    message: { role: 'assistant', content: '{"name": "read_file", "arguments": {"path": "a.ts", "extra": true}}' },
  })).toThrow('Unauthorized tool argument: extra');
});
