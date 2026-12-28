'use strict';
const { ContentRedactor, publicContent, AUTH_PATH } = require('./public-content');
const crypto = require('node:crypto');
const lf = text => String(text).replace(/\r\n|\r/g, '\n');
const digest = text => ({ sha256: crypto.createHash('sha256').update(text).digest('hex'), bytes: Buffer.byteLength(text) });

// Each record is flushed before its preview. The file is content-addressed only after the turn ends.
class PublicEventJournal {
  constructor(archive, metadata, { onMismatch = () => {} } = {}) {
    this.stream = archive.beginStream({ ...metadata, kind: 'public_events_stream' });
    this.sourceId = this.stream.sourceId; this.count = 0; this.channels = new Map(); this.blocked = new Set();
    this.onMismatch = onMismatch;
  }
  record(event) {
    const eventId = `${this.sourceId}:${String(++this.count).padStart(8, '0')}`;
    const clean = publicContent({ eventId, ...event });
    if (clean.kind === 'output_delta' && this.channels.has(String(clean.itemId))) this.channels.get(String(clean.itemId)).output += clean.text || '';
    this.stream.write(JSON.stringify(clean) + '\n'); this.lastEventId = eventId;
    return eventId;
  }
  append(event) {
    const itemId = String(event.itemId || event.toolId || 'message');
    if (/^(?:reasoning|thinking|analysis|authentication_input|login_input)$/.test(event.kind || '')) return this.lastEventId;
    if (event.kind === 'tool_call' && AUTH_PATH.test(JSON.stringify(event))) this.blocked.add(itemId);
    if (this.blocked.has(itemId)) return this.record({ kind: event.kind, itemId, omitted: 'authentication material' });
    if (event.kind === 'output_delta' || event.kind === 'message_delta') {
      let channel = this.channels.get(itemId);
      if (!channel) { channel = { redactor: new ContentRedactor(), kind: event.kind, output: '' }; this.channels.set(itemId, channel); }
      const text = channel.redactor.write(event.text || '');
      return text ? this.record({ kind: event.kind, itemId, text }) : this.lastEventId;
    }
    const data = { ...event };
    if (event.phase === 'completed') {
      const channel = this.channels.get(itemId);
      if (channel) { this.flush(itemId); data.outputStreamed = true; }
      if (data.item?.aggregatedOutput !== undefined) {
        const streamed = lf(channel?.output || ''), aggregated = lf(publicContent(String(data.item.aggregatedOutput)));
        data.outputComparison = { normalization: 'newlines only; redacted archived bytes', equal: streamed === aggregated, streamed: digest(streamed), aggregated: digest(aggregated) };
        if (streamed === aggregated) data.item = { ...data.item, aggregatedOutput: '[stored in preceding output_delta records]' };
        else {
          const observation = { kind: 'native_output_mismatch', itemId, sourceId: this.sourceId, ...data.outputComparison };
          const publicEventId = this.record(observation);
          this.onMismatch({ ...observation, publicEventId });
        }
      }
    }
    return this.record(data);
  }
  flush(id) {
    const channel = this.channels.get(id); if (!channel) return;
    const text = channel.redactor.end(); if (text) this.record({ kind: channel.kind, itemId: id, text });
    this.channels.delete(id);
  }
  end() { for (const id of [...this.channels.keys()]) this.flush(id); return this.stream.end(); }
  abort() { this.stream.abort(); }
}
module.exports = { PublicEventJournal };
