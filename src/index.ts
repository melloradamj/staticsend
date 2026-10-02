import { AwsClient } from 'aws4fetch';

interface SiteConfig {
  id: string;
  origin: string | string[];
  to: string;
  from: string;
  fromName?: string;
  subject?: string;
  replyToField?: string;
}

interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

interface Env {
  SITES: string;
  AWS_REGION: string;
  TURNSTILE_SECRET: string;
  AWS_ACCESS_KEY_ID: string;
  AWS_SECRET_ACCESS_KEY: string;
  RATE_LIMITER: RateLimitBinding;
}

const TURNSTILE_FIELDS = ['cf-turnstile-response', 'turnstileToken'];
const MAX_BODY_BYTES = 64 * 1024;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get('Origin') ?? '';
    const site = findSite(env, origin);
    const corsHeaders = site ? buildCorsHeaders(origin) : {};

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }
    if (request.method !== 'POST') {
      return text(405, 'Method not allowed', corsHeaders);
    }
    if (!site) {
      return text(403, 'Origin not allowed');
    }

    const contentLength = Number(request.headers.get('content-length') ?? '0');
    if (contentLength > MAX_BODY_BYTES) {
      return text(413, 'Payload too large', corsHeaders);
    }

    const body = await parseBody(request);
    if (!body) {
      return text(400, 'Invalid request body', corsHeaders);
    }

    const token = TURNSTILE_FIELDS.map((f) => body[f]).find(Boolean);
    if (!token) {
      return text(400, 'Missing captcha token', corsHeaders);
    }

    const ip = request.headers.get('CF-Connecting-IP') ?? '';
    const turnstileOk = await verifyTurnstile(token, ip, env.TURNSTILE_SECRET);
    if (!turnstileOk) {
      return text(403, 'Captcha verification failed', corsHeaders);
    }

    const { success: rlOk } = await env.RATE_LIMITER.limit({ key: `${site.id}:${ip}` });
    if (!rlOk) {
      return text(429, 'Rate limit exceeded', corsHeaders);
    }

    try {
      await sendEmail(env, site, body);
    } catch (err) {
      console.error('SES send failed', err);
      return text(502, 'Failed to send email', corsHeaders);
    }

    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  },
};

function findSite(env: Env, origin: string): SiteConfig | undefined {
  if (!origin) return undefined;
  let sites: SiteConfig[];
  try {
    sites = JSON.parse(env.SITES);
  } catch {
    console.error('SITES env var is not valid JSON');
    return undefined;
  }
  return sites.find((s) => [s.origin].flat().includes(origin));
}

function buildCorsHeaders(origin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

async function parseBody(request: Request): Promise<Record<string, string> | null> {
  const contentType = request.headers.get('content-type') ?? '';
  try {
    if (contentType.includes('application/json')) {
      const json = (await request.json()) as Record<string, unknown>;
      return Object.fromEntries(Object.entries(json).map(([k, v]) => [k, String(v ?? '')]));
    }
    if (
      contentType.includes('application/x-www-form-urlencoded') ||
      contentType.includes('multipart/form-data')
    ) {
      const form = await request.formData();
      return Object.fromEntries([...form.entries()].map(([k, v]) => [k, String(v)]));
    }
  } catch {
    return null;
  }
  return null;
}

async function verifyTurnstile(token: string, ip: string, secret: string): Promise<boolean> {
  const form = new FormData();
  form.append('secret', secret);
  form.append('response', token);
  if (ip) form.append('remoteip', ip);
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: form,
  });
  if (!res.ok) return false;
  const data = (await res.json()) as { success?: boolean };
  return data.success === true;
}

async function sendEmail(
  env: Env,
  site: SiteConfig,
  body: Record<string, string>,
): Promise<void> {
  const aws = new AwsClient({
    accessKeyId: env.AWS_ACCESS_KEY_ID,
    secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    region: env.AWS_REGION,
    service: 'ses',
  });

  const replyTo = site.replyToField ? body[site.replyToField] : undefined;
  const fromAddress = site.fromName
    ? `"${site.fromName.replace(/"/g, '')}" <${site.from}>`
    : site.from;
  const payload = {
    FromEmailAddress: fromAddress,
    Destination: { ToAddresses: [site.to] },
    ...(replyTo && isEmail(replyTo) ? { ReplyToAddresses: [replyTo] } : {}),
    Content: {
      Simple: {
        Subject: { Data: site.subject ?? `New submission for ${site.id}`, Charset: 'UTF-8' },
        Body: { Text: { Data: formatBody(body), Charset: 'UTF-8' } },
      },
    },
  };

  const url = `https://email.${env.AWS_REGION}.amazonaws.com/v2/email/outbound-emails`;
  const res = await aws.fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`SES ${res.status}: ${await res.text()}`);
  }
}

function formatBody(body: Record<string, string>): string {
  const skip = new Set(TURNSTILE_FIELDS);
  return Object.entries(body)
    .filter(([k]) => !skip.has(k))
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
}

function isEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function text(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(message, { status, headers: { 'Content-Type': 'text/plain', ...headers } });
}
