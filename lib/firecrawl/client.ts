/**
 * Firecrawl API クライアント
 *
 * セルフホスト / クラウド Firecrawl インスタンスへの HTTP リクエストを管理
 * - 自動リトライ（エクスポネンシャルバックオフ）
 * - タイムアウト制御
 *
 * 上流 Firecrawl は v1 API を廃止したため（2026-12 時点の main は /v2 のみ）、
 * ここで v1 形の引数・戻り値（ツール側の型）と v2 API の形を相互に変換する。
 * ツール側（lib/mcp/tools）は今まで通りの型のまま使える。
 */

import type {
  ScrapeFormat,
  ScrapeRequest,
  ScrapeResponse,
  CrawlRequest,
  CrawlStartResponse,
  CrawlStatusResponse,
  CrawlErrorsResponse,
  ActiveCrawlsResponse,
  MapRequest,
  MapResponse,
  BatchScrapeRequest,
  BatchScrapeStartResponse,
  SearchRequest,
  SearchResponse,
  SearchResult,
  ExtractRequest,
  ExtractResponse,
} from "./types";

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000;
const REQUEST_TIMEOUT_MS = 30000;

export class FirecrawlError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "FirecrawlError";
  }
}

function getBaseUrl(): string {
  const url = process.env.FIRECRAWL_API_URL;
  if (!url) {
    throw new FirecrawlError(
      500,
      "FIRECRAWL_API_URL が設定されていません。環境変数を確認してください。"
    );
  }
  return url.replace(/\/+$/, "");
}

function getHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const apiKey = process.env.FIRECRAWL_API_KEY;
  if (apiKey) {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }
  return headers;
}

async function handleResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let message = response.statusText;
    try {
      const errorBody = await response.json();
      message = errorBody.error || errorBody.message || message;
    } catch {
      // JSON パースに失敗した場合はデフォルトメッセージを使用
    }
    throw new FirecrawlError(response.status, message);
  }

  if (response.status === 204) {
    return {} as T;
  }

  return response.json() as Promise<T>;
}

async function fetchWithRetry<T>(
  url: string,
  options: RequestInit,
  retries = MAX_RETRIES
): Promise<T> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

      const response = await fetch(url, {
        ...options,
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      if (response.status === 429 && attempt < retries) {
        const delay = BASE_DELAY_MS * Math.pow(2, attempt);
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }

      return handleResponse<T>(response);
    } catch (error) {
      if (error instanceof FirecrawlError) throw error;

      if (attempt < retries) {
        const delay = BASE_DELAY_MS * Math.pow(2, attempt);
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }

      const msg =
        error instanceof Error ? error.message : "Unknown error";
      throw new FirecrawlError(
        503,
        `Firecrawl サーバーに接続できません: ${msg}`
      );
    }
  }

  throw new FirecrawlError(503, "リトライ回数の上限に達しました");
}

/**
 * /errors エンドポイント用の fetch
 * self-hosted Firecrawl はエラーが0件の場合に 404 や非標準レスポンスを返すことがあるため、
 * その場合は空のエラーリストとして正常応答を返す。
 */
async function fetchErrorsEndpoint(
  url: string
): Promise<CrawlErrorsResponse> {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    const response = await fetch(url, {
      method: "GET",
      headers: getHeaders(),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    // 404 / 422 / 400 → エラーなしとして扱う
    if (response.status === 404 || response.status === 422 || response.status === 400) {
      return { success: true, errors: [] };
    }

    if (!response.ok) {
      let message = response.statusText;
      try {
        const errorBody = await response.json();
        message = errorBody.error || errorBody.message || message;
      } catch {
        // ignore
      }
      return { success: false, error: `HTTP ${response.status}: ${message}` };
    }

    if (response.status === 204) {
      return { success: true, errors: [] };
    }

    const body = await response.json();

    // API が配列を直接返す場合に対応
    if (Array.isArray(body)) {
      return { success: true, errors: body };
    }

    // success フィールドがない場合のフォールバック
    if (body.success === undefined) {
      return {
        success: true,
        errors: body.errors ?? body.data ?? [],
      };
    }

    return body as CrawlErrorsResponse;
  } catch (error) {
    // ネットワークエラー等
    const msg = error instanceof Error ? error.message : String(error);
    return { success: false, error: `接続エラー: ${msg}` };
  }
}

/**
 * DELETE エンドポイント用の fetch（キャンセル）
 * 完了済みジョブに対する DELETE は 404/409 を返すことがあるため、
 * ステータスコード別に判別したメッセージを返す。
 */
async function fetchCancelEndpoint(
  url: string
): Promise<{ success: boolean; reason?: string }> {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    const response = await fetch(url, {
      method: "DELETE",
      headers: getHeaders(),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (response.status === 404) {
      return { success: false, reason: "ジョブが見つかりません。IDを確認するか、既に完了・期限切れの可能性があります。" };
    }

    if (response.status === 409) {
      return { success: false, reason: "ジョブは既に完了またはキャンセル済みです。" };
    }

    if (!response.ok) {
      let message = response.statusText;
      try {
        const errorBody = await response.json();
        message = errorBody.error || errorBody.message || message;
      } catch {
        // ignore
      }
      return { success: false, reason: `HTTP ${response.status}: ${message}` };
    }

    if (response.status === 204) {
      return { success: true };
    }

    const body = await response.json();
    return { success: body.success ?? true };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { success: false, reason: `接続エラー: ${msg}` };
  }
}

// ── v1 形 → v2 形の変換 ──

type V2Format = string | { type: string; [key: string]: unknown };

/** v1 の formats（"screenshot@fullPage" など）を v2 の formats に変換 */
function toV2Formats(formats?: ScrapeFormat[]): V2Format[] | undefined {
  if (!formats) return undefined;
  return formats.map((f): V2Format => {
    if (f === "screenshot") return { type: "screenshot" };
    if (f === "screenshot@fullPage") return { type: "screenshot", fullPage: true };
    return f;
  });
}

/** URL のパスの深さ（"/a/b" → 2） */
function urlPathDepth(url: string): number {
  try {
    return new URL(url).pathname.split("/").filter((x) => x.length > 0).length;
  } catch {
    return 0;
  }
}

/**
 * v1 の maxDepth を v2 の includePaths / excludePaths に置き換える
 * （上流の移行ガイドのやり方。v1 の深さは開始 URL のパスの深さからの相対）
 */
function maxDepthToPathFilters(
  url: string,
  maxDepth: number,
  includePaths?: string[],
  excludePaths?: string[]
): { includePaths?: string[]; excludePaths?: string[] } {
  const n = maxDepth + urlPathDepth(url);
  if (!includePaths || includePaths.length === 0) {
    return {
      includePaths: [
        `^(/+[^/]+){0,${n}}/*$`,
        `^(/+[^/]+){0,${n}}/+index\\.(html|php)/*$`,
      ],
      excludePaths,
    };
  }
  return {
    includePaths,
    excludePaths: [...(excludePaths ?? []), `^(/+[^/]+){${n + 1}}`],
  };
}

// ── Scrape ──

export async function scrape(params: ScrapeRequest): Promise<ScrapeResponse> {
  const { formats, ...rest } = params;
  return fetchWithRetry<ScrapeResponse>(
    `${getBaseUrl()}/v2/scrape`,
    {
      method: "POST",
      headers: getHeaders(),
      body: JSON.stringify({ ...rest, formats: toV2Formats(formats) }),
    }
  );
}

// ── Crawl ──

export async function startCrawl(params: CrawlRequest): Promise<CrawlStartResponse> {
  const {
    allowBackwardLinks,
    ignoreSitemap,
    maxDepth,
    ignoreRobotsTxt,
    includePaths,
    excludePaths,
    scrapeOptions,
    ...rest
  } = params;
  const paths =
    maxDepth !== undefined
      ? maxDepthToPathFilters(params.url, maxDepth, includePaths, excludePaths)
      : { includePaths, excludePaths };
  const body: Record<string, unknown> = {
    ...rest,
    ...paths,
    ...(allowBackwardLinks !== undefined ? { crawlEntireDomain: allowBackwardLinks } : {}),
    ...(ignoreSitemap ? { sitemap: "skip" } : {}),
    // ignoreRobotsTxt は v2 ではチームのフラグが要る場合があるので、true の時だけ送る
    ...(ignoreRobotsTxt ? { ignoreRobotsTxt: true } : {}),
    ...(scrapeOptions
      ? {
          scrapeOptions: {
            ...scrapeOptions,
            formats: toV2Formats(scrapeOptions.formats),
          },
        }
      : {}),
  };
  return fetchWithRetry<CrawlStartResponse>(
    `${getBaseUrl()}/v2/crawl`,
    {
      method: "POST",
      headers: getHeaders(),
      body: JSON.stringify(body),
    }
  );
}

export async function getCrawlStatus(crawlId: string): Promise<CrawlStatusResponse> {
  return fetchWithRetry<CrawlStatusResponse>(
    `${getBaseUrl()}/v2/crawl/${encodeURIComponent(crawlId)}`,
    {
      method: "GET",
      headers: getHeaders(),
    }
  );
}

export async function cancelCrawl(crawlId: string): Promise<{ success: boolean; reason?: string }> {
  return fetchCancelEndpoint(
    `${getBaseUrl()}/v2/crawl/${encodeURIComponent(crawlId)}`
  );
}

export async function getCrawlErrors(crawlId: string): Promise<CrawlErrorsResponse> {
  return fetchErrorsEndpoint(
    `${getBaseUrl()}/v2/crawl/${encodeURIComponent(crawlId)}/errors`
  );
}

interface V2ActiveCrawlItem {
  id: string;
  url: string;
  status?: string;
  createdAt?: string;
  created_at?: string;
}

export async function getActiveCrawls(): Promise<ActiveCrawlsResponse> {
  const result = await fetchWithRetry<{
    success: boolean;
    crawls?: V2ActiveCrawlItem[];
    error?: string;
  }>(`${getBaseUrl()}/v2/crawl/active`, {
    method: "GET",
    headers: getHeaders(),
  });
  return {
    success: result.success,
    error: result.error,
    crawls: result.crawls?.map((c) => ({
      id: c.id,
      url: c.url,
      // v2 の一覧は実行中のものだけを返し、status を持たないことがある
      status: c.status ?? "scraping",
      createdAt: c.createdAt ?? c.created_at,
    })),
  };
}

// ── Map ──

type V2MapLink = string | { url: string; title?: string; description?: string };

export async function mapSite(params: MapRequest): Promise<MapResponse> {
  const { ignoreSitemap, ...rest } = params;
  const result = await fetchWithRetry<{
    success: boolean;
    links?: V2MapLink[];
    error?: string;
  }>(`${getBaseUrl()}/v2/map`, {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify({
      ...rest,
      ...(ignoreSitemap ? { sitemap: "skip" } : {}),
    }),
  });
  return {
    success: result.success,
    error: result.error,
    // v2 の links は {url, title, description} の配列なので URL 文字列に戻す
    links: result.links?.map((l) => (typeof l === "string" ? l : l.url)),
  };
}

// ── Batch Scrape ──

export async function startBatchScrape(
  params: BatchScrapeRequest
): Promise<BatchScrapeStartResponse> {
  const { formats, ...rest } = params;
  return fetchWithRetry<BatchScrapeStartResponse>(
    `${getBaseUrl()}/v2/batch/scrape`,
    {
      method: "POST",
      headers: getHeaders(),
      body: JSON.stringify({ ...rest, formats: toV2Formats(formats) }),
    }
  );
}

export async function getBatchScrapeStatus(
  batchId: string
): Promise<CrawlStatusResponse> {
  return fetchWithRetry<CrawlStatusResponse>(
    `${getBaseUrl()}/v2/batch/scrape/${encodeURIComponent(batchId)}`,
    {
      method: "GET",
      headers: getHeaders(),
    }
  );
}

export async function cancelBatchScrape(
  batchId: string
): Promise<{ success: boolean; reason?: string }> {
  return fetchCancelEndpoint(
    `${getBaseUrl()}/v2/batch/scrape/${encodeURIComponent(batchId)}`
  );
}

export async function getBatchScrapeErrors(
  batchId: string
): Promise<CrawlErrorsResponse> {
  return fetchErrorsEndpoint(
    `${getBaseUrl()}/v2/batch/scrape/${encodeURIComponent(batchId)}/errors`
  );
}

// ── Search ──

interface V2SearchItem extends SearchResult {
  metadata?: { title?: string; description?: string; sourceURL?: string; url?: string };
}

export async function search(params: SearchRequest): Promise<SearchResponse> {
  const { scrapeOptions, ...rest } = params;
  const result = await fetchWithRetry<{
    success: boolean;
    data?: V2SearchItem[] | { web?: V2SearchItem[] };
    error?: string;
  }>(`${getBaseUrl()}/v2/search`, {
    method: "POST",
    headers: getHeaders(),
    body: JSON.stringify({
      ...rest,
      ...(scrapeOptions
        ? {
            scrapeOptions: {
              ...scrapeOptions,
              formats: toV2Formats(scrapeOptions.formats),
            },
          }
        : {}),
    }),
  });
  // v2 は data.web に結果が入る（v1 は data が配列）
  const items = Array.isArray(result.data) ? result.data : result.data?.web ?? [];
  return {
    success: result.success,
    error: result.error,
    data: items.map((item) => ({
      url: item.url ?? item.metadata?.sourceURL ?? item.metadata?.url ?? "",
      title: item.title ?? item.metadata?.title,
      description: item.description ?? item.metadata?.description,
      markdown: item.markdown,
    })),
  };
}

// ── Extract ──

/**
 * 上流の新しい版には /extract が無いため、v2 の scrape の json フォーマット
 * （{ type: "json", prompt, schema }）を URL ごとに呼んで結果をまとめる。
 * enableWebSearch は v2 の scrape には無いので使えない（無視する）。
 */
export async function extract(params: ExtractRequest): Promise<ExtractResponse> {
  const jsonFormat: Record<string, unknown> = { type: "json" };
  if (params.prompt) jsonFormat.prompt = params.prompt;
  if (params.schema) jsonFormat.schema = params.schema;

  const results = await Promise.all(
    params.urls.map(async (url) => {
      try {
        const res = await fetchWithRetry<{
          success: boolean;
          data?: { json?: unknown };
          error?: string;
        }>(`${getBaseUrl()}/v2/scrape`, {
          method: "POST",
          headers: getHeaders(),
          body: JSON.stringify({ url, formats: [jsonFormat], onlyMainContent: true }),
        });
        return { url, ok: res.success, json: res.data?.json, error: res.error };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return { url, ok: false, json: undefined, error: msg };
      }
    })
  );

  const succeeded = results.filter((r) => r.ok && r.json !== undefined);
  if (succeeded.length === 0) {
    return {
      success: false,
      error: results.map((r) => `${r.url}: ${r.error ?? "no data"}`).join(" / "),
    };
  }

  // 1 件ならそのまま。複数ならキーごとにまとめる（配列はつなぐ、それ以外は最初の値）
  const data: Record<string, unknown> = {};
  const sources: Record<string, string[]> = {};
  for (const r of succeeded) {
    const obj =
      r.json !== null && typeof r.json === "object" && !Array.isArray(r.json)
        ? (r.json as Record<string, unknown>)
        : { result: r.json };
    for (const [key, value] of Object.entries(obj)) {
      if (value === null || value === undefined) continue;
      const prev = data[key];
      if (prev === undefined) {
        data[key] = value;
      } else if (Array.isArray(prev) && Array.isArray(value)) {
        data[key] = [...prev, ...value];
      }
      (sources[key] ??= []).push(r.url);
    }
  }

  return {
    success: true,
    data,
    ...(params.showSources ? { sources } : {}),
  };
}
