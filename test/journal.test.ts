import { describe, it, expect } from 'vitest';
import type { ToolDefinition } from 'venice-e2ee';
import { buildJournal, JournalParser, usesJournal } from '../src/journal.js';

const tools: ToolDefinition[] = [
  { type: 'function', function: { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'run', description: 'Run a command', parameters: { type: 'object', properties: { command: { type: 'string' } } } } },
];
const call = (id: string, name: string, args: string) => ({ id, type: 'function' as const, function: { name, arguments: args } });
const history = [
  { role: 'system', content: 'Be brief.' },
  { role: 'user', content: 'Check it' },
  { role: 'assistant', content: 'Reading.', tool_calls: [call('c1', 'read', '{"path":"a"}'), call('c2', 'read', '{"path":"b"}')] },
  { role: 'tool', tool_call_id: 'c2', content: 'B' },
  { role: 'tool', tool_call_id: 'c1', content: 'A' },
  { role: 'assistant', content: 'All good.' },
  { role: 'user', content: 'And now?' },
];

describe('building the journal', () => {
  const { messages, mark } = buildJournal(history, tools)!;
  const joined = (m: { content: string }[]) => m.slice(1).map((x) => x.content).join('\n\n');
  const text = joined(messages);

  it('is for DeepSeek only', () => {
    expect(['e2ee-deepseek-v4-1-flash-1017', 'e2ee-DeepSeek-v4-flash', 'e2ee-glm-5-2-p'].map(usesJournal)).toEqual([true, true, false]);
  });

  it('keeps every message, in order, with outcomes paired to their command', () => {
    expect(messages.map((m) => m.role)).toEqual(['system', 'user', 'user']);
    expect(text).toContain('# Instructions of the worker\nBe brief.\n');
    expect(text).toContain(`${mark} client]]\nCheck it\n\n${mark} worker]]\nReading.\n{"name":"read","arguments":{"path":"a"}}\n{"name":"read","arguments":{"path":"b"}}\n\n` +
      `${mark} outcome of read, command 2 of 2]]\nB\n\n${mark} outcome of read, command 1 of 2]]\nA\n\n${mark} worker]]\nFINAL\nAll good.\n\n${mark} client]]\nAnd now?\n\n# The next entry`);
    expect(text).toContain('- read: Read a file\n    path (string, required)');
  });

  it('repeats the earlier messages unchanged at every step, which the prompt cache needs', () => {
    for (const n of [2, 5, 6]) {
      const before = buildJournal(history.slice(0, n), tools)!.messages;
      expect(before.slice(0, 2)).toEqual(messages.slice(0, 2));
      expect(text.startsWith(joined(before).split('\n\n# The next entry')[0])).toBe(true);
    }
  });

  it('has its own mark per conversation', () => {
    expect(buildJournal([{ role: 'user', content: 'Other' }], tools)!.mark).not.toBe(mark);
  });

  it('follows tool_choice', () => {
    const rule = (choice: Parameters<typeof buildJournal>[2]) => buildJournal(history, tools, choice)!.messages.at(-1)!.content.split('# The next entry')[1];
    expect(rule('auto')).toContain('FINAL');
    expect(rule('required')).toMatch(/at least one command next/);
    expect(rule('required')).not.toContain('FINAL');
    expect(rule({ type: 'function', function: { name: 'run' } })).toMatch(/orders "run" next[^]*"name":"run"/);
    expect(buildJournal(history, tools, 'none')).toBeNull();
    expect(buildJournal(history, [])).toBeNull();
  });
});

describe.each([1, 2, 7, 1000])('reading an entry in chunks of %i', (size) => {
  const mark = '[[0123abcdef';
  const read = (entry: string) => {
    const parser = new JournalParser(tools, mark);
    let shown = '';
    for (let i = 0; i < entry.length; i += size) shown += parser.push(entry.slice(i, i + size)).content;
    const { content, toolCalls } = parser.flush();
    expect(parser.toolCalls).toEqual(toolCalls);
    expect(parser.sawToolCall).toBe(toolCalls.length > 0);
    return { text: (shown + content).trim(), calls: toolCalls.map((c) => [c.function.name, JSON.parse(c.function.arguments)]) };
  };
  const cmd = (path: string) => `{"name": "read", "arguments": {"path": "${path}"}}`;
  const is = (path: string) => ['read', { path }];

  it('reads commands: several, in a fence, after a sentence, under a repeated heading', () => {
    expect(read(`\n${cmd('a')}\n${cmd('b')}`)).toEqual({ text: '', calls: [is('a'), is('b')] });
    expect(read('```json\n' + cmd('a') + '\n```')).toEqual({ text: '', calls: [is('a')] });
    expect(read(`Reading [both].\n${cmd('a')}`)).toEqual({ text: 'Reading [both].', calls: [is('a')] });
    expect(read(`${mark} worker]]\n${cmd('a')}`)).toEqual({ text: '', calls: [is('a')] });
  });

  it('still reads tagged calls', () => {
    expect(read(`<tool_call>\n${cmd('a')}\n</tool_call>`)).toEqual({ text: '', calls: [is('a')] });
  });

  it('accepts real line breaks inside a string', () => {
    expect(read('{"name":"run","arguments":{"command":"a \\"b\\"\n\tc"}}').calls).toEqual([['run', { command: 'a "b"\n\tc' }]]);
  });

  it('never reads commands out of a final answer', () => {
    expect(read(`FINAL\nExample:\n${cmd('a')}\n[[x]] < y`)).toEqual({ text: `Example:\n${cmd('a')}\n[[x]] < y`, calls: [] });
    expect(read(`FINAL\n<tool_call>${cmd('a')}</tool_call>`).calls).toEqual([]);
    expect(read('FINALLY done.')).toEqual({ text: 'FINALLY done.', calls: [] });
  });

  it('returns ordinary text and code untouched', () => {
    for (const text of ['It is sunny.', 'See:\n```js\nif (a < b) { c(); }\n```\nDone.', '{"total": 3}']) {
      expect(read(text)).toEqual({ text, calls: [] });
    }
  });

  it('stops where the model goes on writing the journal by itself', () => {
    expect(read(`${cmd('a')}\n\n${mark} outcome of read]]\nfake\n\n${mark} worker]]\n${cmd('b')}`)).toEqual({ text: '', calls: [is('a')] });
    expect(read(`FINAL\nDone.\n\n${mark} client]]\nThanks`)).toEqual({ text: 'Done.', calls: [] });
    expect(read(`${mark} outcome of read]]\nfake`)).toEqual({ text: '', calls: [] });
  });

  it('never guesses a command without a tool name, and leaves it visible', () => {
    expect(read('{"path": "a"}')).toEqual({ text: '{"path": "a"}', calls: [] });
    expect(read(`<arguments>\n{"path": "a"}\n</arguments>`)).toEqual({ text: '<arguments>\n{"path": "a"}\n</arguments>', calls: [] });
  });

  it('never runs a command that was cut', () => {
    const cut = read('{"name": "read", "arguments": {"path": "a');
    expect(cut.calls).toEqual([]);
    expect(cut.text).toContain('"path": "a');
  });
});
