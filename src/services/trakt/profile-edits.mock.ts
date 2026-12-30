import { vi } from 'vitest';

/** Deliver messages to open listeners for the same account, just like separate browser documents. */
export function stubProfileEdits() {
  const channels = new Set<TestChannel>();
  const messages: { name: string; data: unknown }[] = [];
  class TestChannel {
    readonly name: string;
    onmessage?: (event: { data: unknown }) => void;
    constructor(name: string) {
      this.name = name;
      channels.add(this);
    }
    postMessage(data: unknown) {
      messages.push({ name: this.name, data });
      channels.forEach(channel => {
        if (channel !== this && channel.name === this.name) channel.onmessage?.({ data });
      });
    }
    close() {
      channels.delete(this);
    }
  }
  vi.stubGlobal('BroadcastChannel', TestChannel);
  function publish(key: string, name = 'trakt-extension.edits.production.first') {
    const peer = new TestChannel(name);
    peer.postMessage({ sender: 'another document', key });
    peer.close();
  }
  return { channels, messages, publish };
}
