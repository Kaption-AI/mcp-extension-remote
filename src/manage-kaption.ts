/**
 * mcp-manage-kaption — the "manage Kaption" tools on the cloud relay: who sees them (LIST.2), the guides and prompts as MCP
 * resources and prompts (HELP.3, PROMPTS.2) and the plans UI resource (UI.1-3). The extension answers every call;
 * the relay only lists and forwards. Spec: kext/features/mcp/mcp-manage-kaption.feature.yaml in the kaptionai repo.
 *
 * Kept in step with the local hub's src/manageKaption.ts (kaption-mcp).
 */
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { PLANS_UI_URI } from './tools';
import { CARDS_UI_URI } from './cards';
import { CARDS_UI_HTML, CARDS_UI_MIME_TYPE } from './cards-ui';
import { PLANS_UI_HTML, PLANS_UI_MIME_TYPE } from './plans-ui';

/** The families an account's extension said it may use (handshake / auth `features`). */
export interface ManageFeatures {
  manage_kaption?: boolean;
  business_agent?: boolean;
  plans?: boolean;
  /** scheduled-status.MCP — SCHEDULED_STATUS_POSTS on for this account (manage_status, list_status_posts). */
  scheduled_status?: boolean;
  /** whatsapp-channels-communities.HUB.1 — MCP_CHANNELS_COMMUNITIES on for this account (manage_channels, manage_communities
   * and their read tools). */
  channels_communities?: boolean;
  /** chat-export.MCP.6 — MCP_EXPORT_CHAT on for this account (export_chat). */
  export_chat?: boolean;
  /** mcp-reply-to.LIST.1 — MCP_REPLY_TO_MESSAGE on for this account (send_message's reply_to; no tool of its own). */
  reply_to?: boolean;
  /** mcp-query-incremental.LIST.1 — MCP_QUERY_INCREMENTAL on for this account (query's ids and next_after; no tool of its own). */
  query_incremental?: boolean;
  /** kaption-links.MCP.10 — MCP_KAPTION_LINKS on for this account (create_tracked_links, list_tracked_links,
   * get_link_clicks). */
  kaption_links?: boolean;
  /** mcp-manage-send-limits.FLAG.2 — MCP_MANAGE_SEND_LIMITS on for this account (the settings tools' descriptions
   * mention the Confirm step; no tool of its own, send-limits.ts). */
  manage_send_limits?: boolean;
  /** mcp-connection-permissions.FLAG.1, RELAY.5 — MCP_CONNECTION_PERMISSIONS on for this account (the consent page's
   * permissions and the relay's double-check; no tool of its own). */
  connection_permissions?: boolean;
  /** mcp-connection-permissions.V2.4 — MCP_PERMISSIONS_V2 on for this account (masking off by default on the consent
   * page, a missing masking reads as off; no tool of its own). Only counts with connection_permissions on. */
  permissions_v2?: boolean;
  /** mcp-group-admin.FLAG.3 — MCP_GROUP_ADMIN on for this account (manage_groups and extended manage_communities). */
  group_admin?: boolean;
}

/** mcp-manage-kaption.LIST.2 — which `features` key shows each tool. */
export const MANAGE_TOOL_FEATURE: Readonly<Record<string, keyof ManageFeatures>> = Object.freeze({
  get_kaption_settings: 'manage_kaption',
  update_kaption_settings: 'manage_kaption',
  reconnect_kaption_connection: 'manage_kaption',
  kaption_help: 'manage_kaption',
  report_bug: 'manage_kaption',
  get_business_agent: 'business_agent',
  manage_business_agent: 'business_agent',
  kaption_plans: 'plans',
  create_kaption_checkout_link: 'plans',
  manage_status: 'scheduled_status',
  list_status_posts: 'scheduled_status',
  manage_channels: 'channels_communities',
  manage_communities: 'channels_communities',
  list_channels: 'channels_communities',
  get_channel: 'channels_communities',
  list_scheduled_channel_posts: 'channels_communities',
  list_communities: 'channels_communities',
  get_community: 'channels_communities',
  get_community_digest: 'channels_communities',
  // mcp-group-admin.FLAG.3 — group administration tool (manage_communities is also shown when group_admin is true).
  manage_groups: 'group_admin',
  export_chat: 'export_chat',
  // kaption-links.MCP.10 — the Kaption Links tools, answered by the extension's account core.
  create_tracked_links: 'kaption_links',
  list_tracked_links: 'kaption_links',
  get_link_clicks: 'kaption_links',
});

export const MANAGE_KAPTION_TOOLS: readonly string[] = Object.freeze(Object.keys(MANAGE_TOOL_FEATURE));

const FEATURE_KEYS: Array<keyof ManageFeatures> = ['manage_kaption', 'business_agent', 'plans', 'scheduled_status', 'channels_communities', 'export_chat', 'reply_to', 'query_incremental', 'kaption_links', 'manage_send_limits', 'connection_permissions', 'permissions_v2', 'group_admin'];

/** Only booleans are kept; anything else (missing, "yes", 1) is unknown, which counts as no. */
export function readManageFeatures(features: unknown): ManageFeatures {
  const out: ManageFeatures = {};
  if (!features || typeof features !== 'object') return out;
  for (const key of FEATURE_KEYS) {
    const value = (features as Record<string, unknown>)[key];
    if (typeof value === 'boolean') out[key] = value;
  }
  return out;
}

/**
 * mcp-manage-kaption.LIST.2 — a tool is listed while SOME connected account said its key is true. No account, an
 * account that sent no features (older extensions) or one that left the key out hides it (unlike local_send).
 */
export function visibleManageTools(accounts: Array<ManageFeatures | null | undefined>): Set<string> {
  const visible = new Set<string>();
  for (const name of MANAGE_KAPTION_TOOLS) {
    const key = MANAGE_TOOL_FEATURE[name];
    if (accounts.some(a => a?.[key] === true)) visible.add(name);
  }
  // mcp-group-admin.FLAG.3 — manage_communities is visible when either channels_communities or group_admin is true.
  if (accounts.some(a => a?.group_admin === true)) visible.add('manage_communities');
  return visible;
}

/** The extension's answer as JSON: an object as is, a JSON string parsed, an MCP text result's JSON parsed. */
export function parseAnswer(data: unknown): unknown {
  if (typeof data === 'string') {
    try { return JSON.parse(data); } catch { return data; }
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const content = (data as { content?: unknown }).content;
    if (Array.isArray(content) && Object.keys(data).every(k => k === 'content' || k === 'isError')) {
      const text = content.find((c: any) => c?.type === 'text')?.text;
      if (typeof text === 'string') return parseAnswer(text);
    }
  }
  return data;
}

/** mcp-manage-kaption.UI.2 — kaption_plans results carry the parsed answer as structuredContent. */
export function plansStructuredContent(data: unknown): Record<string, unknown> | undefined {
  const answer = parseAnswer(data);
  return answer && typeof answer === 'object' && !Array.isArray(answer) ? answer as Record<string, unknown> : undefined;
}

/**
 * Adds and removes the gated tools so the listed set is `visible`. A hidden tool is not registered at all, so a call
 * to it answers the server's usual unknown-tool error. Registering or removing a tool sends tools/list_changed.
 * Returns whether anything changed.
 */
export function syncGatedTools<T extends { remove(): void }>(
  visible: Set<string>,
  registered: Map<string, T>,
  register: (name: string) => T,
): boolean {
  let changed = false;
  for (const name of MANAGE_KAPTION_TOOLS) {
    const has = registered.has(name);
    if (visible.has(name) && !has) {
      registered.set(name, register(name));
      changed = true;
    } else if (!visible.has(name) && has) {
      registered.get(name)!.remove();
      registered.delete(name);
      changed = true;
    }
  }
  return changed;
}

export const GUIDE_URI_PREFIX = 'kaption://guide/';
const LIST_TIMEOUT_MS = 8_000;

export interface ManageResourcesHost {
  /** claude-directory.HELP.1 — false: no suggested prompts (some of them send). */
  prompts?: boolean;
  /** The gated tools listed now. */
  visible(): Set<string> | Promise<Set<string>>;
  /** Calls the extension's kaption_help with these arguments and answers its result. */
  callHelp(args: Record<string, unknown>): Promise<unknown>;
  /** mcp-apps-cards.FLAG.2-3 — whether MCP_APPS_CARDS is on (the cards page is listed and readable only then). */
  cards?(): boolean | Promise<boolean>;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    p.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
  });
}

async function helpAnswer(host: ManageResourcesHost, args: Record<string, unknown>, timeoutMs?: number): Promise<any> {
  const call = host.callHelp(args);
  const answer = parseAnswer(timeoutMs ? await withTimeout(call, timeoutMs) : await call);
  return answer && typeof answer === 'object' ? answer : {};
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

async function cardsOn(host: ManageResourcesHost): Promise<boolean> {
  try {
    return (await host.cards?.()) === true;
  } catch {
    return false;
  }
}

/**
 * mcp-manage-kaption.HELP.3, PROMPTS.2, UI.1 — resources (one per guide, plus the plans UI) and prompts, answered
 * through the extension's kaption_help. Must run before the server connects (it declares the capabilities). Lists
 * answer empty when the extension can't be reached; they never fail the client.
 */
export function installManageResources(server: Server, host: ManageResourcesHost): void {
  server.registerCapabilities({ resources: { listChanged: true }, prompts: { listChanged: true } });

  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    const visible = await host.visible();
    const resources: Array<Record<string, unknown>> = [];
    if (visible.has('kaption_help')) {
      try {
        const answer = await helpAnswer(host, { action: 'list' }, LIST_TIMEOUT_MS);
        for (const topic of Array.isArray(answer.topics) ? answer.topics : []) {
          const id = str(topic?.id);
          if (!id) continue;
          resources.push({
            uri: `${GUIDE_URI_PREFIX}${id}`,
            name: id,
            ...(str(topic.title) ? { title: topic.title } : {}),
            ...(str(topic.summary) ? { description: topic.summary } : {}),
            mimeType: 'text/markdown',
          });
        }
      } catch {
        // unreachable extension: no guides listed
      }
    }
    if (visible.has('kaption_plans')) {
      resources.push({
        uri: PLANS_UI_URI,
        name: 'plans.html',
        title: 'Kaption plans',
        description: 'Shows the answer of kaption_plans as the plans window: a period switch and one card per plan.',
        mimeType: PLANS_UI_MIME_TYPE,
      });
    }
    // mcp-apps-cards.FLAG.2-3 — the cards page, only while MCP_APPS_CARDS is on.
    if (await cardsOn(host)) {
      resources.push({
        uri: CARDS_UI_URI,
        name: 'cards.html',
        title: 'Kaption cards',
        description: 'Shows chat search results, sent messages and scheduled messages as small cards with buttons.',
        mimeType: CARDS_UI_MIME_TYPE,
      });
    }
    return { resources };
  });

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
    const visible = await host.visible();
    return {
      resourceTemplates: visible.has('kaption_help')
        ? [{ uriTemplate: `${GUIDE_URI_PREFIX}{id}`, name: 'guide', title: 'Kaption guide', mimeType: 'text/markdown' }]
        : [],
    };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri;
    if (uri === PLANS_UI_URI) {
      return {
        contents: [{ uri, mimeType: PLANS_UI_MIME_TYPE, text: PLANS_UI_HTML, _meta: { ui: { prefersBorder: true } } }],
      };
    }
    if (uri === CARDS_UI_URI && (await cardsOn(host))) {
      return {
        contents: [{ uri, mimeType: CARDS_UI_MIME_TYPE, text: CARDS_UI_HTML, _meta: { ui: { prefersBorder: false } } }],
      };
    }
    if (uri.startsWith(GUIDE_URI_PREFIX) && (await host.visible()).has('kaption_help')) {
      const id = decodeURIComponent(uri.slice(GUIDE_URI_PREFIX.length));
      const answer = await helpAnswer(host, { action: 'read', topic: id });
      if (typeof answer.text !== 'string') throw new McpError(ErrorCode.InvalidParams, `Resource ${uri} not found`);
      return { contents: [{ uri, mimeType: 'text/markdown', text: answer.text }] };
    }
    throw new McpError(ErrorCode.InvalidParams, `Resource ${uri} not found`);
  });

  const prompts = async (timeoutMs?: number): Promise<Array<{ id: string; title?: string; text: string }>> => {
    const answer = await helpAnswer(host, { action: 'prompts' }, timeoutMs);
    return (Array.isArray(answer.prompts) ? answer.prompts : [])
      .filter((p: any) => str(p?.id) && typeof p.text === 'string')
      .map((p: any) => ({ id: p.id, title: str(p.title), text: p.text }));
  };

  server.setRequestHandler(ListPromptsRequestSchema, async () => {
    if (host.prompts === false || !(await host.visible()).has('kaption_help')) return { prompts: [] };
    try {
      return {
        prompts: (await prompts(LIST_TIMEOUT_MS)).map(p => ({
          name: p.id,
          ...(p.title ? { title: p.title, description: p.title } : {}),
        })),
      };
    } catch {
      return { prompts: [] };
    }
  });

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const name = request.params.name;
    const found = host.prompts !== false && (await host.visible()).has('kaption_help')
      ? (await prompts()).find(p => p.id === name)
      : undefined;
    if (!found) throw new McpError(ErrorCode.InvalidParams, `Prompt ${name} not found`);
    return {
      ...(found.title ? { description: found.title } : {}),
      messages: [{ role: 'user' as const, content: { type: 'text' as const, text: found.text } }],
    };
  });
}

/** Tells a connected client that the resources and prompts lists changed (never throws). */
export function notifyResourcesAndPromptsChanged(server: Server): void {
  for (const send of [() => server.sendResourceListChanged(), () => server.sendPromptListChanged()]) {
    try {
      Promise.resolve(send()).catch(() => {});
    } catch {
      // not connected
    }
  }
}

/** Whether the change between two visible sets touches the resources or prompts lists. */
export function resourcesChanged(before: Set<string>, after: Set<string>): boolean {
  return ['kaption_help', 'kaption_plans'].some(name => before.has(name) !== after.has(name));
}
