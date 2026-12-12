import { Type } from '@sinclair/typebox';
import { TaskContext } from './task.interface';

export const ConnectionParam = Type.Optional(
  Type.String({
    pattern: '^[A-Za-z0-9_.-]+$',
    description: 'Named connection: adds its credentials, and makes url relative to its baseUrl',
  })
);

export interface Target {
  url: string;
  headers?: Record<string, string>;
  query?: Record<string, unknown>;
}

/**
 * Applies a named connection to a request. The connection's credentials win
 * over the step's, and are only sent under its baseUrl, so a definition cannot
 * point them at another host.
 */
export async function resolveTarget(
  ctx: TaskContext,
  connectionName: string | undefined,
  { url, headers, query }: Partial<Target>
): Promise<Target> {
  if (!connectionName) {
    if (!url) throw new Error('params.url is required without a connection');
    return { url, headers, query };
  }

  const connection = await ctx.connections.get(connectionName);
  const base = connection.baseUrl.replace(/\/+$/, '');
  let target = base;
  if (url && /^[a-z][a-z0-9+.-]*:/i.test(url)) {
    const inside = url === base || url.startsWith(`${base}/`) || url.startsWith(`${base}?`);
    if (!inside) {
      throw new Error(`params.url is outside connection "${connectionName}" (${base}); its credentials are only sent there`);
    }
    target = url;
  } else if (url) {
    target = `${base}/${url.replace(/^\/+/, '')}`;
  }

  return {
    url: target,
    headers: { ...headers, ...connection.headers },
    query: { ...query, ...connection.query },
  };
}

/**
 * Whether a response status means trying again cannot help: a client error,
 * apart from the ones that ask the caller to come back later
 */
export const isTerminalStatus = (status: number): boolean =>
  status >= 400 && status < 500 && ![408, 425, 429].includes(status);

/** Submit-time check shared by tasks that take url or connection */
export function requireUrlOrConnection(params: Record<string, unknown>): string[] {
  return params.url === undefined && params.connection === undefined
    ? ['params needs url, connection, or both']
    : [];
}

/** Network errors that mean the request never left, so it cannot have taken effect */
const NOT_SENT = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ERR_INVALID_URL', 'ERR_BAD_OPTION', 'ERR_BAD_OPTION_VALUE'];

/**
 * Whether a request that got no response may still have been acted on: it was
 * sent, or may have been, and then the connection dropped or the wait ran out
 */
export const mayHaveLanded = (error: unknown): boolean => !NOT_SENT.includes((error as { code?: string })?.code);
