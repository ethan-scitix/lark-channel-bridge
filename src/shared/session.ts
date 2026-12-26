import { randomBytes } from 'node:crypto';
import type { Client, Event } from './rpc';

export type Binding = { chat: string; thread: string; seen: string[] };
type Message = {
  senderId: string; senderType?: string; chatId: string; chatType: string;
  messageId: string; content: string; rawContentType: string;
  resources?: readonly unknown[]; mentions?: readonly unknown[]; mentionAll?: boolean;
};

// Copying a single command can produce a Feishu post with inline-code styling.
// Restrict that intake to a complete command, never arbitrary rich-text prompts.
function commandText(m: Message) {
  const text = m.content.trim();
  if (m.rawContentType === 'text') return text;
  if (m.rawContentType !== 'post' || m.resources?.length || m.mentions?.length || m.mentionAll) return;
  const plain = text.replace(/^`([^`\r\n]+)`$/, '$1').trim();
  if (/^\/(?:status|sessions|last|help)$/.test(plain)) return plain;
  const match = /^\/attach[ \t\u00a0]+(`?)([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\1$/i.exec(plain);
  if (match) return '/attach ' + match[2];
}
type Thread = {
  id: string; cwd: string; preview: string; status: { type: string };
  turns: { id: string; status: string; items: { type: string; text?: string }[] }[];
};
const help = [
  '/sessions 查看会话，/attach 完整ID 接管',
  '/new 新建，/status 查看进度，/last 查看最近回复',
  '直接发文字可继续会话，运行中会追加到当前任务。',
  '/stop 中断当前轮，/detach 取消订阅并保留任务',
].join('\n');
const approval = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval']);
const question = 'item/tool/requestUserInput';
const active = (t: Thread) => t.turns.slice().reverse().find(turn => turn.status === 'inProgress');

export class Session {
  private pending = new Map<string, Event>();
  private subscribed = '';
  private attaching = '';
  private staged: Event[] = [];
  private client?: Client;
  private queue = Promise.resolve();

  constructor(
    private config: { owner: string; cwd: string; allowFullAccess?: boolean },
    private state: Binding,
    private save: (state: Binding) => void,
    private send: (chat: string, text: string) => void,
  ) {}

  private enqueue(run: () => Promise<void>) {
    this.queue = this.queue.then(run).catch(() => {
      this.say('操作未确认，未自动重试。请查 /status 或 /sessions 再决定是否重发。');
    });
    return this.queue;
  }
  private say(text: string) {
    if (this.state.chat && text) this.send(this.state.chat, text);
  }
  private commit(update: Partial<Binding>) {
    const next = { ...this.state, ...update };
    this.save(next);
    this.state = next;
  }

  connect(client: Client) {
    return this.enqueue(async () => {
      this.client = client;
      if (this.state.thread) await this.attach(this.state.thread);
    });
  }
  disconnect() {
    this.client = undefined;
    this.subscribed = '';
    this.pending.clear();
    this.staged = [];
  }

  event(event: Event) {
    const { method, params: p, id } = event;
    if (!p?.threadId) return;
    if (p.threadId === this.attaching) {
      if (id != null || ['serverRequest/resolved', 'turn/completed', 'item/completed'].includes(method))
        this.staged.push(event);
      return;
    }
    if (p.threadId !== this.subscribed) return;
    if (method === 'serverRequest/resolved' || method === 'turn/completed') {
      for (const [code, request] of this.pending) {
        if (method === 'serverRequest/resolved' ? request.id === p.requestId : request.params.turnId === p.turn.id)
          this.pending.delete(code);
      }
    }
    if (id != null && (approval.has(method) || method === question)) {
      if ([...this.pending.values()].some(request => request.id === id)) return;
      const code = randomBytes(5).toString('hex');
      this.pending.set(code, event);
      this.say(this.describe(code, event));
    } else if (id != null) {
      this.say('有一项请求需要在 Desktop 处理。');
    } else if (method === 'item/completed' && p.item.type === 'agentMessage') {
      this.say(p.item.text);
    } else if (method === 'turn/completed') {
      this.say('当前轮结束 · ' + p.turn.status);
    }
  }

  private describe(code: string, { method, params: p }: Event) {
    if (method === question) {
      if (p.questions.some((q: any) => q.isSecret)) return '敏感问题请在 Desktop 回答。';
      const lines = p.questions.map((q: any) => q.question + ' ' +
        (q.options ?? []).map((o: any) => o.label).join(' / '));
      return lines.join('\n') + '\n/answer ' + code + ' 每行一个回答，请勿输入密钥';
    }
    const action = method === 'item/commandExecution/requestApproval' ? p.command : p.grantRoot;
    if (!action || action.length > 2400) return '请求细节需在 Desktop 核对。可拒绝 /deny ' + code;
    return [method, action, p.cwd, p.reason, '/approve ' + code + ' 或 /deny ' + code].filter(Boolean).join('\n');
  }

  private async read(id: string, includeTurns = true): Promise<Thread> {
    const { thread } = await this.client!.call('thread/read', { threadId: id, includeTurns });
    if (thread.cwd !== this.config.cwd || thread.id !== id) throw new Error('workspace');
    return thread;
  }

  private async attach(id: string) {
    const client = this.client!;
    await this.read(id, false);
    this.attaching = id;
    try {
      const { thread } = await client.call('thread/resume', { threadId: id, excludeTurns: true });
      if (this.client !== client || thread.cwd !== this.config.cwd || thread.id !== id) throw new Error('workspace');
      this.select(id);
      this.say('已连接 ' + id + ' · ' + thread.status.type);
    } finally {
      this.attaching = '';
      for (const message of this.staged.splice(0)) this.event(message);
    }
  }
  private select(id: string) {
    const previous = this.subscribed;
    this.commit({ thread: id });
    this.subscribed = id;
    if (previous !== id) this.pending.clear();
    if (previous && previous !== id) {
      void this.client!.call('thread/unsubscribe', { threadId: previous }).catch(() => {});
    }
  }

  receive(m: Message) {
    return this.enqueue(async () => {
      if (!this.config.owner || m.senderId !== this.config.owner || m.chatType !== 'p2p' ||
          m.senderType !== 'user' || !m.messageId || !m.chatId ||
          (this.state.chat && m.chatId !== this.state.chat) || this.state.seen.includes(m.messageId)) return;
      const text = commandText(m);
      if (text === undefined) return;
      this.commit({ chat: m.chatId, seen: [...this.state.seen.slice(-511), m.messageId] });
      await this.handle(text);
    });
  }

  private async handle(text: string) {
    const client = this.client;
    const [cmd, arg = ''] = text.split(/\s+/, 2);
    const usage = this.config.allowFullAccess ? help + '\n/new-full 新建完全访问的会话，无需审批，仅用于可信任务。' : help;
    if (!text || cmd === '/help') return this.say(usage);
    if (!client) return this.say('Codex 未连接，消息没有执行。');
    if (cmd === '/sessions') {
      const { data } = await client.call('thread/list', {
        cwd: this.config.cwd, limit: 20, archived: false, sortKey: 'updated_at',
        sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'unknown'],
      });
      const rows = data.filter((t: Thread) => t.cwd === this.config.cwd).map((t: Thread) =>
        [t.id, t.status.type, t.preview?.slice(0, 50)].join(' '));
      return this.say(rows.join('\n') || '没有会话，发送 /new 创建。');
    }
    if (cmd === '/detach') {
      this.select('');
      return this.say('已取消订阅。原任务继续运行。');
    }
    if (cmd === '/attach' && arg) return this.attach(arg);
    if (text === '/new' || (text === '/new-full' && this.config.allowFullAccess)) {
      const options = cmd === '/new-full' ? { approvalPolicy: 'never', sandbox: 'danger-full-access' } : {};
      const { thread } = await client.call('thread/start', { cwd: this.config.cwd, ...options });
      if (thread.cwd !== this.config.cwd || client !== this.client) throw new Error('workspace');
      this.select(thread.id);
      return this.say('已新建 ' + thread.id + (cmd === '/new-full' ? ' · 完全访问，无审批' : ''));
    }
    const threadId = this.subscribed;
    if (!threadId) return this.say(usage);
    if (cmd === '/approve' || cmd === '/deny' || cmd === '/answer') {
      const request = this.pending.get(arg);
      if (!request || (cmd === '/answer') !== (request.method === question))
        return this.say('请求已过期或类型不匹配。请用 /status 核对。');
      const { id, params: p } = request;
      let result: object;
      if (cmd === '/answer') {
        if (p.questions.some((q: any) => q.isSecret)) return this.say('敏感问题请在 Desktop 回答。');
        const lines = text.replace(/^\/answer\s+\S+\s*/, '').split('\n');
        if (lines.length !== p.questions.length || lines.some(x => !x.trim())) return this.say(this.describe(arg, request));
        result = { answers: Object.fromEntries(p.questions.map((q: any, i: number) => [q.id, { answers: [lines[i]] }])) };
      } else {
        if (cmd === '/approve' && !this.describe(arg, request).includes('/approve ' + arg))
          return this.say('请在 Desktop 核对。');
        result = { decision: cmd === '/approve' ? 'accept' : 'decline' };
      }
      this.pending.delete(arg);
      client.respond(id!, result);
      return this.say('已发送，请用 /status 查看进度。');
    }
    const thread = await this.read(threadId);
    if (client !== this.client) throw new Error('disconnected');
    const running = active(thread);
    if (cmd === '/status') {
      const last = thread.turns.at(-1);
      return this.say([threadId, thread.status.type, last?.id, last?.status, last?.items.at(-1)?.type,
        ...Array.from(this.pending, ([code, event]) => this.describe(code, event))].filter(Boolean).join('\n'));
    }
    if (cmd === '/last') {
      const reply = thread.turns.flatMap(turn => turn.items).reverse().find(item => item.type === 'agentMessage');
      return this.say(reply?.text || '暂无回复。');
    }
    if (cmd === '/stop') {
      if (!running) return this.say('没有正在运行的任务。');
      await client.call('turn/interrupt', { threadId, turnId: running.id });
      return this.say('已请求中断 ' + running.id);
    }
    if (text.startsWith('/')) return this.say(usage);
    if (this.pending.size) return this.say('有请求待处理，请用 /status 查看。');
    const input = [{ type: 'text', text }];
    if (!running && thread.status.type === 'active') return this.say('当前轮次还在同步，请稍后用 /status 核对。');
    if (running) {
      await client.call('turn/steer', { threadId, expectedTurnId: running.id, input });
      this.say('已追加到 ' + running.id);
    } else {
      const { turn } = await client.call('turn/start', { threadId, input });
      this.say('已启动 ' + turn.id);
    }
  }
}
