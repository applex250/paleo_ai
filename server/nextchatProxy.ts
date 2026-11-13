import http from 'node:http';
import https from 'node:https';
import type { OutgoingHttpHeaders } from 'node:http';
import type { Request, Response } from 'express';

const PROXY_PREFIX = '/didi/chat';
const UPSTREAM_URL = new URL(
  process.env.NEXTCHAT_UPSTREAM_URL ?? 'http://nextchat:3000/didi/chat',
);
const TIMEOUT_MS = Math.max(
  1_000,
  Number(process.env.NEXTCHAT_PROXY_TIMEOUT_MS ?? 600_000),
);

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const isHopByHop = (name: string): boolean =>
  HOP_BY_HOP_HEADERS.has(name.toLowerCase());

const targetFor = (req: Request): URL => {
  const originalUrl = req.originalUrl || req.url || '/';
  const hasPrefix =
    originalUrl === PROXY_PREFIX || originalUrl.startsWith(`${PROXY_PREFIX}/`);
  const relative = hasPrefix
    ? originalUrl.slice(PROXY_PREFIX.length)
    : req.url || '/';
  const queryIndex = relative.indexOf('?');
  const relativePath = queryIndex >= 0 ? relative.slice(0, queryIndex) : relative;
  const query = queryIndex >= 0 ? relative.slice(queryIndex) : '';
  const basePath = UPSTREAM_URL.pathname.replace(/\/+$/, '');
  const target = new URL(UPSTREAM_URL.toString());
  target.pathname = `${basePath}${relativePath}` || '/';
  target.search = query;
  return target;
};

const proxyError = (req: Request, res: Response, error: unknown): void => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[nextchat-proxy] ${req.method} ${req.originalUrl}: ${message}`);
  if (!res.headersSent) {
    res.status(502).json({ error: 'NextChat 暂时不可用' });
  } else {
    res.destroy();
  }
};

/** Stream the NextChat application below the public /didi/chat prefix. */
export const nextchatProxy = (req: Request, res: Response): void => {
  let target: URL;
  try {
    target = targetFor(req);
  } catch (error) {
    proxyError(req, res, error);
    return;
  }

  const headers: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value == null || isHopByHop(name) || name === 'host') continue;
    headers[name] = value;
  }
  headers.host = target.host;
  headers['x-forwarded-for'] = [
    req.headers['x-forwarded-for'],
    req.socket.remoteAddress,
  ]
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
    .filter(Boolean)
    .join(', ');
  headers['x-forwarded-host'] = req.headers.host ?? '';
  headers['x-forwarded-prefix'] = PROXY_PREFIX;
  headers['x-forwarded-proto'] = req.protocol;

  const transport = target.protocol === 'https:' ? https : http;
  const upstreamReq = transport.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || undefined,
      path: `${target.pathname}${target.search}`,
      method: req.method,
      headers,
    },
    (upstreamRes) => {
      res.status(upstreamRes.statusCode ?? 502);
      for (const [name, value] of Object.entries(upstreamRes.headers)) {
        if (value !== undefined && !isHopByHop(name)) {
          res.setHeader(name, value);
        }
      }
      upstreamRes.pipe(res);
    },
  );

  upstreamReq.setTimeout(TIMEOUT_MS, () => {
    upstreamReq.destroy(new Error(`upstream timeout after ${TIMEOUT_MS}ms`));
  });
  upstreamReq.on('error', (error) => proxyError(req, res, error));
  req.on('aborted', () => upstreamReq.destroy(new Error('client aborted request')));
  req.pipe(upstreamReq);
};
