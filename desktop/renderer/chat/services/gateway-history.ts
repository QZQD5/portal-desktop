import {
  HistoryCache,
  historyCacheDatabaseName,
  type HistoryMessage,
} from '../history/history-cache';
import type { SceneSummary } from './client-commands';
import type { ChatConnectorRecord } from '../../../shared/chat/connectors';

import { t } from '../../locales/chat-runtime';

const migrations = new Map<string, Promise<void>>();

/** Desktop's history is owned by Gateway; IndexedDB is read only for legacy import. */
export class GatewayHistory extends HistoryCache {
  constructor(
    private endpoint: string,
    private request: typeof fetch = globalThis.fetch.bind(globalThis),
    private cacheScope = endpoint,
    epoch?: string | null,
  ) {
    super(cacheScope, epoch);
  }

  private async query(path: string, init: RequestInit = {}) {
    const response = await this.request('beings://chat/api/local-history' + path, {
      ...init,
      headers: { 'Content-Type': 'application/json', 'X-Portal-Being-Endpoint': this.endpoint },
      signal: init.signal || AbortSignal.timeout(60000),
      cache: 'no-store',
    });
    if (!response.ok) throw new Error(t('gatewayHistoryFailed'));
    return response.json();
  }

  private migrate() {
    if (this.cacheScope !== this.endpoint) return Promise.resolve();
    if (!migrations.has(this.endpoint)) {
      const migration = (async () => {
        if (typeof indexedDB === 'undefined') return;
        if (typeof indexedDB.databases === 'function') {
          const name = historyCacheDatabaseName(this.endpoint, true);
          if (!(await indexedDB.databases()).some((database) => database.name === name)) return;
        }
        const upload = (messages: HistoryMessage[], complete = false) =>
          this.query('/import', {
            method: 'POST',
            body: JSON.stringify({ source: 'heart-indexeddb', messages, complete }),
          });
        const status = await upload([]);
        if (status.complete === true) return;
        const legacy = new HistoryCache(this.endpoint, null, true);
        try {
          const saved = await legacy.read();
          if (!saved) throw new Error(t('legacyHistoryReadFailed'));
          // Keep original IndexedDB intact; server import is idempotent by upstream seq.
          let batch: HistoryMessage[] = [],
            size = 0;
          for (const row of saved.messages) {
            const bytes = new TextEncoder().encode(JSON.stringify(row)).length;
            if (batch.length && (batch.length >= 200 || size + bytes > 700_000)) {
              await upload(batch);
              batch = [];
              size = 0;
            }
            batch.push(row);
            size += bytes;
          }
          await upload(batch, true);
        } finally {
          legacy.close();
        }
      })().catch((error) => {
        migrations.delete(this.endpoint);
        throw error;
      });
      migrations.set(this.endpoint, migration);
    }
    return migrations.get(this.endpoint)!;
  }

  private async page(params: Record<string, string | number>) {
    await this.migrate();
    const value = await this.query(
      '?' + new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)])),
    );
    if (
      !value ||
      !Array.isArray(value.messages) ||
      !Number.isSafeInteger(value.lastSeq) ||
      value.messages.some(
        (row: HistoryMessage) =>
          !Number.isSafeInteger(row.seq) || row.seq <= 0 || typeof row.content !== 'string',
      )
    )
      throw new Error(t('invalidHistoryResponse'));
    value.messages = await this.merge(value.messages);
    return value;
  }

  async read(limit = Infinity): Promise<{ messages: HistoryMessage[]; lastSeq: number }> {
    if (Number.isFinite(limit)) return this.page({ limit: Math.min(500, limit) });
    let after = 0,
      lastSeq = 0;
    const messages: HistoryMessage[] = [];
    while (true) {
      const page = await this.page({ after, limit: 500 });
      lastSeq = page.lastSeq;
      messages.push(...page.messages);
      if (page.messages.length < 500) break;
      const next = page.messages[page.messages.length - 1].seq;
      if (next <= after) throw new Error(t('historyCursorStalled'));
      after = next;
    }
    return { messages, lastSeq };
  }

  async readBefore(
    before: number,
    limit: number,
    include: (message: HistoryMessage) => boolean = () => true,
    scene?: string,
  ) {
    const messages: HistoryMessage[] = [];
    while (messages.length < limit) {
      const page = await this.page({
        ...(Number.isFinite(before) ? { before } : {}),
        ...(scene ? { scene } : {}),
        limit: 500,
      });
      if (!page.messages.length) break;
      messages.unshift(
        ...(page.messages as HistoryMessage[]).filter(include).slice(-(limit - messages.length)),
      );
      const next = page.messages[0].seq;
      if (next >= before) throw new Error(t('historyCursorStalled'));
      before = next;
      if (page.messages.length < 500) break;
    }
    return messages;
  }

  async readAround(seq: number, sceneId: string, radius = 10): Promise<HistoryMessage[]> {
    const [before, after] = await Promise.all([
      this.page({ before: seq, scene: sceneId, limit: radius }),
      this.page({ after: seq - 1, scene: sceneId, limit: radius + 1 }),
    ]);
    return [...before.messages, ...after.messages];
  }

  async readScene(
    sceneId: string,
    limit = Infinity,
    include?: (message: HistoryMessage) => boolean,
  ): Promise<HistoryMessage[]> {
    if (include) return this.readBefore(Infinity, limit, include, sceneId);
    if (Number.isFinite(limit))
      return (await this.page({ scene: sceneId, limit: Math.min(500, limit) })).messages;
    const messages: HistoryMessage[] = [];
    let after = 0;
    while (true) {
      const page = await this.page({ scene: sceneId, after, limit: 500 });
      messages.push(...page.messages);
      if (page.messages.length < 500) return messages;
      const next = page.messages[page.messages.length - 1].seq;
      if (next <= after) throw new Error(t('historyCursorStalled'));
      after = next;
    }
  }

  async context(sceneId: string, limit = 50) {
    const messages = await this.readScene(sceneId, Math.min(50, limit));
    return messages.filter((message) => !message.voiceCall);
  }
  async scenes(): Promise<SceneSummary[]> {
    await this.migrate();
    return (await this.query('/scenes')).scenes;
  }
  async merge(messages: HistoryMessage[]) {
    const annotations = await super.merge(messages);
    return messages.map((message, index) =>
      annotations[index].connectorRecords
        ? { ...message, connectorRecords: annotations[index].connectorRecords }
        : message,
    );
  }
  rememberConnectorRecord(message: HistoryMessage, record: ChatConnectorRecord) {
    // The Gateway owns the transcript. Only the local card annotation uses IndexedDB.
    return super.rememberConnectorRecord(
      { seq: message.seq, role: message.role, content: '' },
      record,
    );
  }
  async write(_messages: HistoryMessage[], _cursor: number) {
    /* Gateway archives before emitting events. */
  }
}

export function createHistory(endpoint: string, cacheScope = endpoint, epoch?: string | null) {
  return typeof location !== 'undefined' &&
    location.protocol === 'beings:' &&
    /^https?:\/\//.test(endpoint)
    ? new GatewayHistory(endpoint, undefined, cacheScope, epoch)
    : new HistoryCache(cacheScope, epoch);
}
