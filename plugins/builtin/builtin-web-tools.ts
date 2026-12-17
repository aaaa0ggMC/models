/**
 * plugins/builtin/builtin-web-tools.ts —— 网关内置联网搜索与网页读取工具插件。
 *
 * 职责：
 *   1. `onRequest`：
 *      - 当请求携带 `BuiltinTool`（`web_search` / `url_context`）且未由上游原生执行时，
 *        或插件开启 `auto_inject: true` 时，自动向 `payload.tools` 注入 `ag_web_search` /
 *        `ag_read_url` 函数工具，并打开 `req.gateway.agentic_loop = true`；
 *   2. `onToolCall`：
 *      - 执行 `ag_web_search`：支持 DeepSeek Search（优先，依赖注入）/ SearXNG / Tavily /
 *        DuckDuckGo HTML 兜底；
 *      - 执行 `ag_read_url`：内置 SSRF 防护（禁止内网/环回/非 HTTP(S) 协议），支持 DeepSeek
 *        Fetch（优先，依赖注入）或直接 HTTP 抓取 + HTML 转纯文本。
 */

import type {
  BuiltinTool,
  CanonicalRequestEnvelope,
  CanonicalTool,
  FunctionTool,
  Plugin,
  PluginToolSpec,
  RequestContext,
  SearchResultPart,
  ToolResultPart,
  ToolUsePart,
} from '../../ir/index.js';
import { asChatPayload } from '../../ir/index.js';
import { COMMON_SCOPE_SCHEMA_PROPERTIES, readBool, readNum, readStr } from './shared.js';

export type SearchBackendMode = 'auto' | 'deepseek' | 'searxng' | 'tavily' | 'duckduckgo';
export type FetchBackendMode = 'auto' | 'deepseek' | 'direct';

export interface BuiltinWebToolsConfig {
  auto_inject: boolean;
  enable_web_search: boolean;
  enable_read_url: boolean;
  search_backend: SearchBackendMode;
  fetch_backend: FetchBackendMode;
  searxng_url: string;
  tavily_api_key: string;
  max_search_results: number;
  max_url_chars: number;
  fetch_timeout_ms: number;
}

export interface BuiltinWebToolsDeps {
  /** 可选注入的 DeepSeek Search 客户端回调（避免 plugins/ 直接耦合 providers/）。 */
  deepseekSearch?: (query: string, count: number) => Promise<SearchResultPart[]>;
  /** 可选注入的 DeepSeek Fetch 客户端回调。 */
  deepseekFetch?: (url: string) => Promise<{ title: string; content: string }>;
  /** 可选注入自定义 fetch（便于单测 mock）。 */
  fetchImpl?: typeof globalThis.fetch;
}

const DEFAULT_CONFIG: BuiltinWebToolsConfig = {
  auto_inject: true,
  enable_web_search: true,
  enable_read_url: true,
  search_backend: 'auto',
  fetch_backend: 'auto',
  searxng_url: '',
  tavily_api_key: '',
  max_search_results: 5,
  max_url_chars: 12000,
  fetch_timeout_ms: 10000,
};

const TOOL_WEB_SEARCH = 'ag_web_search';
const TOOL_READ_URL = 'ag_read_url';

const WEB_SEARCH_TOOL_SPEC: PluginToolSpec = {
  name: TOOL_WEB_SEARCH,
  label: '网关联网搜索',
  category: 'web',
  description: '在互联网上实时搜索最新信息，返回标题、链接与摘要列表。',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '搜索关键词' },
      count: { type: 'integer', description: '返回结果数量（1-10）' },
    },
    required: ['query'],
  },
};

const READ_URL_TOOL_SPEC: PluginToolSpec = {
  name: TOOL_READ_URL,
  label: '网关网页读取',
  category: 'web',
  description: '抓取并提取指定公开 HTTP/HTTPS 网页的正文内容。',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: '要读取的公开网页 URL（http:// 或 https://）' },
    },
    required: ['url'],
  },
};

function parseConfig(raw: Record<string, unknown>): BuiltinWebToolsConfig {
  const sb = readStr(raw, 'search_backend', DEFAULT_CONFIG.search_backend);
  const search_backend: SearchBackendMode =
    sb === 'deepseek' || sb === 'searxng' || sb === 'tavily' || sb === 'duckduckgo' ? sb : 'auto';
  const fb = readStr(raw, 'fetch_backend', DEFAULT_CONFIG.fetch_backend);
  const fetch_backend: FetchBackendMode = fb === 'deepseek' || fb === 'direct' ? fb : 'auto';
  return {
    auto_inject: readBool(raw, 'auto_inject', DEFAULT_CONFIG.auto_inject),
    enable_web_search: readBool(raw, 'enable_web_search', DEFAULT_CONFIG.enable_web_search),
    enable_read_url: readBool(raw, 'enable_read_url', DEFAULT_CONFIG.enable_read_url),
    search_backend,
    fetch_backend,
    searxng_url: readStr(raw, 'searxng_url', DEFAULT_CONFIG.searxng_url).trim(),
    tavily_api_key: readStr(raw, 'tavily_api_key', DEFAULT_CONFIG.tavily_api_key).trim(),
    max_search_results: Math.floor(
      readNum(raw, 'max_search_results', DEFAULT_CONFIG.max_search_results, 1, 20),
    ),
    max_url_chars: Math.floor(
      readNum(raw, 'max_url_chars', DEFAULT_CONFIG.max_url_chars, 500, 100_000),
    ),
    fetch_timeout_ms: Math.floor(
      readNum(raw, 'fetch_timeout_ms', DEFAULT_CONFIG.fetch_timeout_ms, 1000, 30000),
    ),
  };
}

/** SSRF 防护：拦截非 http(s)、带 userinfo、环回、内网与链路本地地址。 */
export function validatePublicHttpUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'URL 格式无效' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `不支持的协议: ${parsed.protocol}` };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, reason: '禁止在 URL 中携带认证信息' };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === '' ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80:')
  ) {
    return { ok: false, reason: `禁止访问本地或内网主机: ${host}` };
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4 !== null) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return { ok: false, reason: `禁止访问私网 IP: ${host}` };
    }
  }
  return { ok: true, url: parsed };
}

/** 轻量 HTML → 纯文本清洗（去 script/style/tag + 常见实体解码）。 */
export function htmlToReadableText(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = decodeHtmlEntities((titleMatch?.[1] ?? '').replace(/\s+/g, ' ').trim());
  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|br|tr|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const text = decodeHtmlEntities(stripped)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  return { title, text };
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

/** 解析 DuckDuckGo HTML 精简页结果作为免 Key 兜底。 */
export function parseDuckDuckGoHtml(html: string, limit: number): SearchResultPart[] {
  const results: SearchResultPart[] = [];
  const linkRe =
    /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippets: string[] = [];
  let sm: RegExpExecArray | null;
  while ((sm = snippetRe.exec(html)) !== null) {
    snippets.push(decodeHtmlEntities(sm[1]!.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()));
  }

  let m: RegExpExecArray | null;
  let idx = 0;
  while ((m = linkRe.exec(html)) !== null && results.length < limit) {
    let url = decodeHtmlEntities(m[1]!);
    // DDG 重定向链接提取 uddg 参数
    const uddg = /[?&]uddg=([^&]+)/.exec(url);
    if (uddg !== null) {
      try {
        url = decodeURIComponent(uddg[1]!);
      } catch {
        // keep raw
      }
    }
    const title = decodeHtmlEntities(m[2]!.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    results.push({
      type: 'search_result',
      source: 'duckduckgo',
      title: title || url,
      url,
      snippet: snippets[idx] ?? '',
      citation_index: results.length + 1,
    });
    idx += 1;
  }
  return results;
}

export function createBuiltinWebToolsPlugin(deps: BuiltinWebToolsDeps = {}): Plugin {
  let cfg: BuiltinWebToolsConfig = { ...DEFAULT_CONFIG };
  const doFetch = deps.fetchImpl ?? globalThis.fetch;
  let searchCalls = 0;
  let fetchCalls = 0;
  let errors = 0;

  async function runSearch(query: string, count: number): Promise<SearchResultPart[]> {
    const limit = Math.max(1, Math.min(20, count));

    const tryDeepSeek = async (): Promise<SearchResultPart[] | undefined> => {
      if (deps.deepseekSearch === undefined) return undefined;
      return deps.deepseekSearch(query, limit);
    };

    const trySearxng = async (): Promise<SearchResultPart[] | undefined> => {
      if (cfg.searxng_url === '') return undefined;
      const u = new URL('/search', cfg.searxng_url);
      u.searchParams.set('q', query);
      u.searchParams.set('format', 'json');
      const r = await doFetch(u.toString(), {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(cfg.fetch_timeout_ms),
      });
      if (!r.ok) throw new Error(`SearXNG HTTP ${r.status}`);
      const data = (await r.json()) as { results?: Array<Record<string, unknown>> };
      return (data.results ?? []).slice(0, limit).map((item, i) => ({
        type: 'search_result' as const,
        source: 'searxng',
        title: String(item['title'] ?? ''),
        url: String(item['url'] ?? ''),
        snippet: String(item['content'] ?? ''),
        citation_index: i + 1,
      }));
    };

    const tryTavily = async (): Promise<SearchResultPart[] | undefined> => {
      if (cfg.tavily_api_key === '') return undefined;
      const r = await doFetch('https://api.tavily.com/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_key: cfg.tavily_api_key,
          query,
          max_results: limit,
        }),
        signal: AbortSignal.timeout(cfg.fetch_timeout_ms),
      });
      if (!r.ok) throw new Error(`Tavily HTTP ${r.status}`);
      const data = (await r.json()) as { results?: Array<Record<string, unknown>> };
      return (data.results ?? []).slice(0, limit).map((item, i) => ({
        type: 'search_result' as const,
        source: 'tavily',
        title: String(item['title'] ?? ''),
        url: String(item['url'] ?? ''),
        snippet: String(item['content'] ?? ''),
        citation_index: i + 1,
      }));
    };

    const tryDdg = async (): Promise<SearchResultPart[]> => {
      const u = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
      const r = await doFetch(u, {
        headers: { 'User-Agent': 'AgentGateway/1.0' },
        signal: AbortSignal.timeout(cfg.fetch_timeout_ms),
      });
      if (!r.ok) throw new Error(`DuckDuckGo HTTP ${r.status}`);
      const html = await r.text();
      return parseDuckDuckGoHtml(html, limit);
    };

    if (cfg.search_backend === 'deepseek') {
      const res = await tryDeepSeek();
      if (res === undefined) throw new Error('DeepSeek Search 后端未装配');
      return res;
    }
    if (cfg.search_backend === 'searxng') {
      const res = await trySearxng();
      if (res === undefined) throw new Error('未配置 searxng_url');
      return res;
    }
    if (cfg.search_backend === 'tavily') {
      const res = await tryTavily();
      if (res === undefined) throw new Error('未配置 tavily_api_key');
      return res;
    }
    if (cfg.search_backend === 'duckduckgo') {
      return tryDdg();
    }

    // auto 模式：DeepSeek → SearXNG → Tavily → DuckDuckGo
    const attempts = [tryDeepSeek, trySearxng, tryTavily, tryDdg];
    let lastErr: unknown;
    for (const fn of attempts) {
      try {
        const res = await fn();
        if (res !== undefined && res.length > 0) return res;
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastErr !== undefined) throw lastErr;
    return [];
  }

  async function runReadUrl(rawUrl: string): Promise<{ title: string; content: string; url: string }> {
    const check = validatePublicHttpUrl(rawUrl);
    if (!check.ok) {
      throw new Error(check.reason);
    }

    const tryDeepSeek = async (): Promise<{ title: string; content: string } | undefined> => {
      if (deps.deepseekFetch === undefined) return undefined;
      return deps.deepseekFetch(check.url.toString());
    };

    const tryDirect = async (): Promise<{ title: string; content: string }> => {
      const r = await doFetch(check.url.toString(), {
        headers: {
          'User-Agent': 'AgentGateway/1.0 (+https://github.com/aaaa0ggmc/models)',
          Accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.5',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(cfg.fetch_timeout_ms),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const ctype = (r.headers.get('content-type') ?? '').toLowerCase();
      const body = await r.text();
      if (ctype.includes('html')) {
        const parsed = htmlToReadableText(body);
        return { title: parsed.title, content: parsed.text };
      }
      return { title: check.url.hostname, content: body };
    };

    let result: { title: string; content: string } | undefined;
    if (cfg.fetch_backend === 'deepseek') {
      result = await tryDeepSeek();
      if (result === undefined) throw new Error('DeepSeek Fetch 后端未装配');
    } else if (cfg.fetch_backend === 'direct') {
      result = await tryDirect();
    } else {
      try {
        result = await tryDeepSeek();
      } catch {
        // fallback to direct
      }
      if (result === undefined || result.content.trim() === '') {
        result = await tryDirect();
      }
    }

    const truncated =
      result.content.length > cfg.max_url_chars
        ? `${result.content.slice(0, cfg.max_url_chars)}\n...[truncated]`
        : result.content;

    return {
      url: check.url.toString(),
      title: result.title,
      content: truncated,
    };
  }

  return {
    manifest: {
      name: 'builtin-web-tools',
      title: '网关内置联网与读网页工具',
      description: '为下游任意客户端/模型补齐 ag_web_search 与 ag_read_url 服务端工具循环。',
      version: '1.0.0',
      hooks: ['onRequest', 'onToolCall'],
      capabilities: ['tool_provider'],
      mount_targets: ['data_plane'],
      tools: [WEB_SEARCH_TOOL_SPEC, READ_URL_TOOL_SPEC],
      order: 30,
      timeout_ms: 15_000,
      config_schema: {
        type: 'object',
        properties: {
          auto_inject: {
            type: 'boolean',
            title: '自动向对话请求注入联网工具',
            default: true,
          },
          enable_web_search: { type: 'boolean', title: '启用 ag_web_search', default: true },
          enable_read_url: { type: 'boolean', title: '启用 ag_read_url', default: true },
          search_backend: {
            type: 'string',
            enum: ['auto', 'deepseek', 'searxng', 'tavily', 'duckduckgo'],
            title: '搜索后端',
            default: 'auto',
          },
          fetch_backend: {
            type: 'string',
            enum: ['auto', 'deepseek', 'direct'],
            title: '网页抓取后端',
            default: 'auto',
          },
          searxng_url: { type: 'string', title: 'SearXNG 地址（可选）', default: '' },
          tavily_api_key: { type: 'string', title: 'Tavily API Key（可选）', default: '' },
          max_search_results: { type: 'integer', minimum: 1, maximum: 20, title: '最大搜索条数', default: 5 },
          max_url_chars: { type: 'integer', minimum: 500, title: '网页正文最大字符数', default: 12000 },
          fetch_timeout_ms: { type: 'integer', minimum: 1000, title: '单次抓取超时（ms）', default: 10000 },
          ...COMMON_SCOPE_SCHEMA_PROPERTIES,
        },
      },
    },

    init(initialCfg) {
      if (initialCfg !== null && typeof initialCfg === 'object') {
        cfg = parseConfig(initialCfg as Record<string, unknown>);
      }
    },

    onConfigChange(next) {
      cfg = parseConfig(next);
    },

    status() {
      return {
        search_calls: searchCalls,
        fetch_calls: fetchCalls,
        errors,
        search_backend: cfg.search_backend,
      };
    },

    onRequest(req: CanonicalRequestEnvelope) {
      const payload = asChatPayload(req);
      if (payload === undefined) return undefined;

      const existingTools: CanonicalTool[] = payload.tools ?? [];
      const existingFnNames = new Set(
        existingTools.filter((t): t is FunctionTool => t.type === 'function').map((t) => t.name),
      );
      const hasGatewayBuiltinSearch = existingTools.some(
        (t): t is BuiltinTool =>
          t.type === 'builtin' && t.name === 'web_search' && t.executor === 'gateway',
      );
      const hasGatewayBuiltinUrl = existingTools.some(
        (t): t is BuiltinTool =>
          t.type === 'builtin' && t.name === 'url_context' && t.executor === 'gateway',
      );

      const needSearch =
        cfg.enable_web_search &&
        !existingFnNames.has(TOOL_WEB_SEARCH) &&
        (cfg.auto_inject || hasGatewayBuiltinSearch);
      const needUrl =
        cfg.enable_read_url &&
        !existingFnNames.has(TOOL_READ_URL) &&
        (cfg.auto_inject || hasGatewayBuiltinUrl);

      if (!needSearch && !needUrl) return undefined;

      // 移除已接管的内置搜索/读链接占位（避免与网关侧 ag_web_search / ag_read_url 冲突）
      const nextTools: CanonicalTool[] = existingTools.filter((t) => {
        if (t.type !== 'builtin') return true;
        if (needSearch && t.name === 'web_search') return false;
        if (needUrl && t.name === 'url_context') return false;
        return true;
      });

      if (needSearch) {
        nextTools.push({
          type: 'function',
          name: TOOL_WEB_SEARCH,
          description: WEB_SEARCH_TOOL_SPEC.description,
          parameters: WEB_SEARCH_TOOL_SPEC.parameters!,
        });
      }
      if (needUrl) {
        nextTools.push({
          type: 'function',
          name: TOOL_READ_URL,
          description: READ_URL_TOOL_SPEC.description,
          parameters: READ_URL_TOOL_SPEC.parameters!,
        });
      }

      return {
        ...req,
        gateway: {
          ...(req.gateway ?? {}),
          agentic_loop: true,
        },
        payload: {
          ...payload,
          tools: nextTools,
        },
      };
    },

    async onToolCall(call: ToolUsePart, _ctx: RequestContext): Promise<ToolResultPart> {
      if (call.name === TOOL_WEB_SEARCH) {
        searchCalls += 1;
        const query = typeof call.input['query'] === 'string' ? call.input['query'].trim() : '';
        const count =
          typeof call.input['count'] === 'number'
            ? call.input['count']
            : cfg.max_search_results;
        if (query === '') {
          return {
            type: 'tool_result',
            tool_use_id: call.id,
            content: '错误：query 参数不能为空',
            is_error: true,
          };
        }
        try {
          const results = await runSearch(query, count);
          const summary =
            results.length === 0
              ? `未找到与 "${query}" 相关的搜索结果。`
              : results
                  .map(
                    (r, i) =>
                      `[${i + 1}] ${r.title}\nURL: ${r.url}\n${r.snippet || '(无摘要)'}`,
                  )
                  .join('\n\n');
          return {
            type: 'tool_result',
            tool_use_id: call.id,
            content: summary,
            search_results: results,
          };
        } catch (err) {
          errors += 1;
          return {
            type: 'tool_result',
            tool_use_id: call.id,
            content: `搜索失败: ${err instanceof Error ? err.message : String(err)}`,
            is_error: true,
          };
        }
      }

      if (call.name === TOOL_READ_URL) {
        fetchCalls += 1;
        const url = typeof call.input['url'] === 'string' ? call.input['url'].trim() : '';
        if (url === '') {
          return {
            type: 'tool_result',
            tool_use_id: call.id,
            content: '错误：url 参数不能为空',
            is_error: true,
          };
        }
        try {
          const page = await runReadUrl(url);
          return {
            type: 'tool_result',
            tool_use_id: call.id,
            content: `标题: ${page.title}\nURL: ${page.url}\n\n${page.content}`,
          };
        } catch (err) {
          errors += 1;
          return {
            type: 'tool_result',
            tool_use_id: call.id,
            content: `网页读取失败: ${err instanceof Error ? err.message : String(err)}`,
            is_error: true,
          };
        }
      }

      throw new Error(`builtin-web-tools 不处理工具: ${call.name}`);
    },
  };
}
