import WebSocket from 'ws';

export type Id = string | number;
export interface Event { id?: Id; method: string; params: Record<string, any> }
export interface Client {
  call(method: string, params: object): Promise<any>;
  respond(id: Id, result: object): void;
}

// One connection per subscription. Closing it invalidates all approval IDs,
// and never interrupts a turn or attempts to replay a mutation.
export class AppServer implements Client {
  private sequence = 0;
  private waiting = new Map<number, (result?: any) => void>();
  private socket: WebSocket;
  private heartbeat?: NodeJS.Timeout;

  constructor(path: string, event: (message: Event) => void, disconnected: () => void) {
    this.socket = new WebSocket('ws+unix://' + path + ':/rpc', {
      handshakeTimeout: 8000, perMessageDeflate: false,
    });
    this.socket.on('error', () => this.socket.terminate());
    this.socket.on('close', () => {
      clearInterval(this.heartbeat);
      for (const done of this.waiting.values()) done();
      disconnected();
    });
    this.socket.on('message', raw => {
      try {
        const message = JSON.parse(raw.toString());
        if (message.method) event(message);
        else this.waiting.get(message.id)?.(message);
      } catch { this.close(); }
    });
  }

  async initialize() {
    await new Promise<void>((resolve, reject) => {
      this.socket.once('open', resolve);
      this.socket.once('close', () => reject(new Error('socket closed')));
    });
    await this.call('initialize', {
      clientInfo: { name: 'lark_shared_bridge', version: '1.0' },
      capabilities: { experimentalApi: true },
    });
    this.socket.send(JSON.stringify({ method: 'initialized' }));
    let alive = true;
    this.socket.on('pong', () => { alive = true; });
    this.heartbeat = setInterval(() => {
      if (!alive) return this.close();
      alive = false;
      this.socket.ping();
    }, 30000);
  }

  call(method: string, params: object) {
    return new Promise<any>((resolve, reject) => {
      const id = ++this.sequence;
      if (this.socket.readyState !== WebSocket.OPEN) return reject(new Error('offline'));
      const timer = setTimeout(() => this.close(), 30000);
      this.waiting.set(id, response => {
        clearTimeout(timer);
        this.waiting.delete(id);
        if (!response || response.error) reject(new Error(method));
        else resolve(response.result);
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  respond(id: Id, result: object) {
    if (this.socket.readyState !== WebSocket.OPEN) throw new Error('offline');
    this.socket.send(JSON.stringify({ id, result }));
  }

  close() { this.socket.terminate(); }
}
