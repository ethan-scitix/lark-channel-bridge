import { describe, expect, it, vi } from 'vitest';
import { Session } from '../../src/shared/session';
import type { Binding } from '../../src/shared/session';
import type { Event } from '../../src/shared/rpc';

function fixture(threadId = 't') {
  const state: Binding = { chat: 'c', thread: threadId, seen: [] };
  const say = vi.fn();
  const session = new Session({ cwd: '/repo', owner: 'me' }, state, next => Object.assign(state, next), say);
  const thread = { id: 't', cwd: '/repo', turns: [{ id: 'turn', status: 'inProgress', items: [] }],
    status: { type: 'active' }, preview: 'hi' };
  const client = {
    call: vi.fn(async (_method: string, _params: object) => ({ thread, turn: { id: 'next' }, data: [thread] })),
    respond: vi.fn(),
  };
  let seq = 0;
  const send = (content: string, overrides = {}) => session.receive({
    chatId: 'c', messageId: String(++seq), senderId: 'me', senderType: 'user',
    chatType: 'p2p', rawContentType: 'text', content, ...overrides,
  });
  const request: Event = { method: 'item/commandExecution/requestApproval', id: 0,
    params: { threadId: 't', turnId: 'turn', command: 'pwd' } };
  const code = () => say.mock.calls.at(-1)?.[1].match(/\/(?:approve|answer) (\w+)/)[1];
  return { session, client, thread, say, send, state, request, code };
}
describe('shared Codex server', () => {
  it('rejects other users, other chats, bots, groups, media and duplicate deliveries', async () => {
    const { session, client, send } = fixture('');
    await session.connect(client);
    for (const fields of [{ senderId: 'other' }, { chatType: 'group' }, { chatId: 'other' },
      { senderType: 'bot' }, { rawContentType: 'file' }, { senderType: undefined }]) await send('/new', fields);
    await send('/new-full');
    expect(client.call).not.toHaveBeenCalled();
    await Promise.all([send('/new', { messageId: 'dup' }), send('/new', { messageId: 'dup' })]);
    expect(client.call).toHaveBeenCalledTimes(1);
    expect(client.call).toHaveBeenCalledWith('thread/start', { cwd: '/repo' });
  });

  it('accepts copied post commands without enabling arbitrary rich text', async () => {
    const { session, client, send, thread, state } = fixture('');
    const id = '00000000-1234-4321-abcd-000000000000';
    thread.id = id;
    await session.connect(client);
    const post = { rawContentType: 'post' };
    for (const text of ['/new-full', '/stop', 'run commands', '/attach ' + id + ' extra'])
      await send(text, post);
    await send('/attach ' + id, { ...post, resources: [{}] });
    await send('/attach ' + id, { ...post, senderId: 'other' });
    expect(client.call).not.toHaveBeenCalled();
    await send('`/attach ' + id + '`', post);
    expect(state.thread).toBe(id);
    await send('/status', post);
    expect(client.call).toHaveBeenLastCalledWith('thread/read', { threadId: id, includeTurns: true });
  });

  it('attaches to the existing turn and never starts a replacement on steer failure', async () => {
    const { session, client, send } = fixture();
    await session.connect(client);
    expect(client.call).toHaveBeenCalledWith('thread/resume', expect.objectContaining({ threadId: 't' }));
    const rpc = client.call.getMockImplementation()!;
    client.call.mockImplementation(async (method, params) => {
      if (method === 'turn/steer') throw new Error('stale turn');
      return rpc(method, params);
    });
    await send('change');
    expect(client.call).toHaveBeenLastCalledWith('turn/steer', {
      threadId: 't', expectedTurnId: 'turn', input: [{ type: 'text', text: 'change' }],
    });
    await send('/stop');
    expect(client.call).toHaveBeenLastCalledWith('turn/interrupt', { threadId: 't', turnId: 'turn' });
  });

  it('starts a turn on the same thread when idle and never steers while detached', async () => {
    const { session, client, send, thread, state, say } = fixture();
    thread.turns = [];
    thread.status.type = 'idle';
    await session.connect(client);
    await send('hello');
    expect(client.call).toHaveBeenLastCalledWith('turn/start', { threadId: 't', input: [{ type: 'text', text: 'hello' }] });
    await send('/detach');
    expect(state.thread).toBe('');
    expect(client.call).toHaveBeenLastCalledWith('thread/unsubscribe', { threadId: 't' });
    say.mockClear();
    session.event({ method: 'item/completed', params: { threadId: 't', item: { type: 'agentMessage', text: 'old' } } });
    expect(say).not.toHaveBeenCalled();
  });

  it('does not resume a different workspace', async () => {
    const { session, client, thread, send } = fixture('');
    thread.cwd = '/elsewhere';
    await session.connect(client);
    await send('/attach t');
    expect(client.call).toHaveBeenCalledTimes(1);
    expect(client.call.mock.calls[0]?.[0]).toBe('thread/read');
  });

  it('handles replay before resume, id zero, one-shot approvals and resolution elsewhere', async () => {
    const { session, client, send, request, code } = fixture();
    const rpc = client.call.getMockImplementation()!;
    client.call.mockImplementation(async (method, params) => {
      if (method === 'thread/resume') session.event(request);
      return rpc(method, params);
    });
    await session.connect(client);
    const first = code();
    await send('/approve ' + first);
    await send('/approve ' + first);
    expect(client.respond).toHaveBeenCalledWith(0, { decision: 'accept' });
    session.event(request);
    const second = code();
    session.event({ method: 'serverRequest/resolved', params: { threadId: 't', requestId: 0 } });
    await send('/deny ' + second);
    expect(client.respond).toHaveBeenCalledTimes(1);
  });

  it('maps question IDs and discards stale prompts across reconnects', async () => {
    const { session, client, send, request, code } = fixture();
    await session.connect(client);
    session.event(request);
    const old = code();
    session.disconnect();
    await session.connect(client);
    await send('/approve ' + old);
    expect(client.respond).not.toHaveBeenCalled();
    session.event({ method: 'item/tool/requestUserInput', id: 'q', params: {
      threadId: 't', questions: [{ id: 'name', question: 'Which?' }] } });
    await send('/answer ' + code() + ' first choice');
    expect(client.respond).toHaveBeenCalledWith('q', { answers: { name: { answers: ['first choice'] } } });
  });
});
