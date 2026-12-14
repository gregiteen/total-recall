/**
 * chatgpt.mjs — Parse ChatGPT Data Export (conversations.json)
 *
 * Reads a ChatGPT conversations.json export (or directory containing it),
 * walks each conversation's current_node/mapping tree, and converts each
 * conversation into an SSSS-compatible memory node.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { dedup } from '../utils/dedup.mjs';
import { writeNode } from '../../../core/vault.mjs';
import { getNodes } from '../../../core/vault-cache.mjs';
import { resolveBrainDir, parseLayerFlag, getBothBrains, defaultLayerForCategory } from '../../agent-dir.mjs';

/**
 * Generate a slug-safe string from a title.
 *
 * @param {string} title
 * @returns {string}
 */
function slugify(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 50);
}

/**
 * Convert a Unix epoch timestamp in seconds to ISO 8601.
 *
 * @param {number} seconds
 * @returns {string}
 */
function epochSecToIso(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    return new Date().toISOString();
  }
  return new Date(seconds * 1000).toISOString();
}

/**
 * Extract plain text from a ChatGPT message content object.
 *
 * @param {object} content
 * @returns {string}
 */
function extractMessageText(content) {
  if (!content || typeof content !== 'object') return '';
  if (Array.isArray(content.parts)) {
    return content.parts
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  if (typeof content.text === 'string') {
    return content.text.trim();
  }
  return '';
}

/**
 * Walk a conversation's mapping tree from current_node back to root,
 * returning chronological user/assistant messages.
 *
 * @param {object} conv — ChatGPT conversation object.
 * @returns {Array<{ role: string, text: string }>}
 */
export function walkConversationTree(conv) {
  if (!conv || typeof conv !== 'object') return [];
  const { current_node: currentNode, mapping } = conv;
  if (!currentNode || !mapping || typeof mapping !== 'object') return [];

  const chain = [];
  const visited = new Set();
  let nodeId = currentNode;

  while (nodeId && mapping[nodeId] && !visited.has(nodeId)) {
    visited.add(nodeId);
    const node = mapping[nodeId];
    chain.push(node);
    nodeId = node.parent;
  }

  chain.reverse();

  const messages = [];
  for (const node of chain) {
    const msg = node?.message;
    if (!msg || msg.metadata?.is_visually_hidden_from_conversation) continue;

    const role = msg.author?.role;
    if (role !== 'user' && role !== 'assistant') continue;

    const text = extractMessageText(msg.content);
    if (!text) continue;

    messages.push({ role, text });
  }

  return messages;
}

/**
 * Parse a ChatGPT conversations.json file (or directory containing it)
 * into SSSS-compatible memory nodes. Fails closed on missing or invalid JSON.
 *
 * @param {string} inputPath — Path to conversations.json or export directory.
 * @param {object} [options]
 * @param {Date} [options.maxAge] — Only include conversations newer than this date.
 * @returns {object[]} Array of SSSS-compatible memory node objects.
 */
export function parseChatGptExport(inputPath, options = {}) {
  const resolved = path.resolve(inputPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`ChatGPT export not found: ${resolved}`);
  }

  const stat = fs.statSync(resolved);
  const jsonPath = stat.isDirectory() ? path.join(resolved, 'conversations.json') : resolved;

  if (!fs.existsSync(jsonPath)) {
    throw new Error(`conversations.json not found: ${jsonPath}`);
  }

  const raw = fs.readFileSync(jsonPath, 'utf8');
  let conversations;
  try {
    conversations = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${jsonPath}: ${err.message}`);
  }

  if (!Array.isArray(conversations)) {
    throw new Error(`Invalid ChatGPT export in ${jsonPath}: expected an array of conversations`);
  }

  const nodes = [];
  for (const conv of conversations) {
    const messages = walkConversationTree(conv);
    if (messages.length === 0) continue;

    const createdTs = epochSecToIso(conv.create_time);
    const updatedTs = epochSecToIso(conv.update_time || conv.create_time);

    if (options.maxAge && new Date(createdTs) < options.maxAge) continue;

    const firstUserMsg = messages.find((m) => m.role === 'user')?.text || '';
    const title = (conv.title && conv.title.trim()) || firstUserMsg.slice(0, 80).replace(/\n/g, ' ') || 'ChatGPT Conversation';
    const suffix = crypto.randomBytes(3).toString('hex');
    const slugBase = slugify(title) || 'conversation';
    const slug = `chatgpt-${slugBase}-${suffix}`;

    const body = messages
      .map((m) => `**${m.role === 'user' ? 'User' : 'Assistant'}:**\n${m.text}`)
      .join('\n\n');

    nodes.push({
      type: 'memory',
      slug,
      title,
      category: 'lore',
      body,
      status: 'active',
      confidence: 0.9,
      importance: 3,
      created: createdTs,
      updated: updatedTs,
      last_accessed: updatedTs,
      source: {
        type: 'chatgpt-export',
        session_id: conv.id || conv.conversation_id || `chatgpt-${suffix}`,
        evidence_count: messages.length,
      },
      supersedes: [],
      superseded_by: null,
      contradicts: [],
      tags: ['chatgpt', 'chatgpt-export'],
      related: [],
      routes_to_skills: [],
      decay: { half_life_days: 120, access_count: 0 },
      schema_version: 2,
    });
  }

  return nodes;
}

function parseDuration(duration) {
  const match = duration.match(/^(\d+)\s*(d|m|y|w)$/i);
  if (!match) throw new Error(`Invalid duration format: "${duration}". Use e.g. 30d, 6m, 1y`);

  const value = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  const now = new Date();

  switch (unit) {
    case 'd': now.setDate(now.getDate() - value); break;
    case 'w': now.setDate(now.getDate() - (value * 7)); break;
    case 'm': now.setMonth(now.getMonth() - value); break;
    case 'y': now.setFullYear(now.getFullYear() - value); break;
  }

  return now;
}

function parseArgs(args) {
  const { layer, remainingArgs } = parseLayerFlag(args);
  const opts = { exportPath: null, dryRun: false, brain: null, maxAge: null, help: false, layer };

  for (let i = 0; i < remainingArgs.length; i++) {
    const arg = remainingArgs[i];
    const val = remainingArgs[i + 1];

    switch (arg) {
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '--brain':
        if (val) { opts.brain = val; i++; }
        break;
      case '--max-age':
        if (val) { opts.maxAge = parseDuration(val); i++; }
        break;
      case '--help': case '-h':
        opts.help = true;
        break;
      default:
        if (!arg.startsWith('-') && !opts.exportPath) {
          opts.exportPath = arg;
        }
        break;
    }
  }

  return opts;
}

function printHelp() {
  console.log(`
  total-recall ingest chatgpt — Ingest ChatGPT Data Export (conversations.json)

  Usage: total-recall ingest chatgpt <path> [options]

  Options:
    --dry-run              Preview what would be ingested without writing
    --brain <id>           Target brain ID
    --max-age <duration>   Only include conversations newer than duration (30d, 6m, 1y)
    --global               Write to global brain
    --project              Write to project brain
    --help, -h             Show this help
`);
}

/**
 * Main ingestion function for ChatGPT Data Export.
 *
 * @param {string} exportPath
 * @param {object} [options]
 * @returns {Promise<{ parsed: number, deduplicated: number, written: number }>}
 */
export async function ingestChatGpt(exportPath, options = {}) {
  const { dryRun = false, brain = null, maxAge = null, layer = 'auto' } = options;

  let effectiveLayer = brain || layer;
  if (effectiveLayer === 'auto') {
    effectiveLayer = defaultLayerForCategory('facts');
    const project = getBothBrains().project;
    if (effectiveLayer === 'project' && !project) {
      effectiveLayer = 'global';
    }
  }

  const brainDir = resolveBrainDir(effectiveLayer);
  const vaultDir = path.join(brainDir, 'memory-vault');

  const newNodes = parseChatGptExport(exportPath, maxAge ? { maxAge } : {});
  const existingNodes = fs.existsSync(vaultDir) ? getNodes(vaultDir) : [];
  const { unique, duplicateCount } = dedup(newNodes, existingNodes);

  let written = 0;
  if (!dryRun) {
    if (!fs.existsSync(vaultDir)) {
      fs.mkdirSync(vaultDir, { recursive: true });
    }
    for (const node of unique) {
      await writeNode(node, vaultDir);
      written++;
    }
  }

  console.error(`  Parsed: ${newNodes.length}, Duplicates: ${duplicateCount}, Written: ${dryRun ? `${unique.length} (dry run)` : written}`);

  return {
    parsed: newNodes.length,
    deduplicated: duplicateCount,
    written: dryRun ? 0 : written,
  };
}

/**
 * CLI handler for `total-recall ingest chatgpt <path>`.
 *
 * @param {string[]} args
 */
export async function runChatGptIngest(args) {
  const opts = parseArgs(args);

  if (opts.help) {
    printHelp();
    return;
  }

  if (!opts.exportPath) {
    console.error('  ❌ Error: No ChatGPT export path specified.\n');
    printHelp();
    process.exit(1);
  }

  try {
    await ingestChatGpt(opts.exportPath, {
      dryRun: opts.dryRun,
      brain: opts.brain,
      maxAge: opts.maxAge,
      layer: opts.layer,
    });
  } catch (err) {
    console.error(`  ❌ Error: ${err.message}\n`);
    process.exit(1);
  }
}
