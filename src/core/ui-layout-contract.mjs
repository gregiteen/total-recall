import layoutRegistry from './ui-layout.registry.json' with { type: 'json' };
import chunkRegistry from './ui-chunk.registry.json' with { type: 'json' };

export const layoutType = 'ui-layout:layout';
const { enums, patterns } = layoutRegistry.document_primitives.layout;
const idPattern = new RegExp(patterns.device);
const sizes = chunkRegistry.document_primitives.chunk.enums.sizes;

export const isLayoutId = value => typeof value === 'string' && value.length <= 64 && idPattern.test(value);
export const layoutPath = (device, plugin) => `system/layouts/${device}/${plugin}.md`;
export const isLayoutObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function layoutIssue({ device_class, items, settings }, plugin) {
  if (!enums.device_class.includes(device_class)) return 'Invalid device class.';
  if (!Array.isArray(items) || items.length > 200) return 'Supply up to 200 layout items.';
  const distinct = new Set();
  for (const item of items) {
    if (!isLayoutObject(item) || Object.keys(item).length !== 3 ||
        typeof item.chunk !== 'string' || !sizes.includes(item.size) || typeof item.hidden !== 'boolean') {
      return 'Each layout item needs a chunk ID, supported size and hidden boolean.';
    }
    const parts = item.chunk.split(':');
    if (parts.length > 2 || !parts.every(isLayoutId)) return 'Invalid layout chunk ID.';
    const key = parts.length === 1 ? `${plugin}:${item.chunk}` : item.chunk;
    if (distinct.has(key)) return 'Layout chunks must be distinct.';
    distinct.add(key);
  }
  if (settings !== undefined && !isLayoutObject(settings)) return 'Layout settings must be an object.';
}

export function layoutDocumentIssue(data, target) {
  if (!isLayoutId(data.device) || !isLayoutId(data.plugin) || target !== layoutPath(data.device, data.plugin)) {
    return 'Layout identity must match its device and plugin path.';
  }
  return layoutIssue(data, data.plugin);
}
