import { sanitizeDeclaration } from './plugin-capabilities.mjs';

export const EVENT_TOPIC_SCOPES = Object.freeze({
  jobs: 'jobs:read',
  alerts: 'config:read',
  presence: 'health:read',
  plugins: 'config:read',
});

const subscribers = new Set();
const MAX_PAYLOAD_BYTES = 64 * 1024;
const MAX_SUBSCRIBERS = 128;

export function subscribeToHostEvents(topics, receive, close) {
  if (subscribers.size >= MAX_SUBSCRIBERS) return null;
  const subscriber = { topics: new Set(topics), receive, close };
  subscribers.add(subscriber);
  return () => subscribers.delete(subscriber);
}

export function closeHostEventStreams() {
  for (const subscriber of subscribers) {
    subscribers.delete(subscriber);
    subscriber.close();
  }
}

export const events = Object.freeze({
  publish(topic, payload) {
    if (typeof topic !== 'string' || !Object.hasOwn(EVENT_TOPIC_SCOPES, topic)) throw new Error('Unknown host event topic');
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('Host event payload must be a JSON object');
    }
    const encoded = JSON.stringify(payload, (key, value) => {
      if (/^credentials$/i.test(key) && value != null && typeof value !== 'boolean') {
        throw new Error('Host event payload must be a secret-free JSON object');
      }
      return value;
    });
    if (typeof encoded !== 'string' || Buffer.byteLength(encoded) > MAX_PAYLOAD_BYTES) {
      throw new Error('Invalid or oversized host event payload');
    }
    const data = JSON.parse(encoded);
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
        JSON.stringify(sanitizeDeclaration(data)) !== encoded) {
      throw new Error('Host event payload must be a secret-free JSON object');
    }
    const frame = `event: ${topic}\ndata: ${encoded}\n\n`;
    for (const subscriber of subscribers) {
      if (subscriber.topics.has(topic)) subscriber.receive(frame);
    }
  },
});
