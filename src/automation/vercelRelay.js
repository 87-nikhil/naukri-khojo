const { setTimeout: delay } = require('node:timers/promises');
const { randomUUID } = require('node:crypto');
const http = require('node:http');
const { connectQueueDb } = require('../automationQueue');
const { encrypt, decrypt, isConfigured } = require('./secrets');

const MAX_BODY = 4 * 1024 * 1024;
const REQUEST_MS = 90_000;
const LEASE_MS = 45_000;
const LEASE_ID = 'vercel-automation';

async function collections() {
  if (!process.env.MONGODB_URI || !isConfigured()) throw new Error('Configure MongoDB and AUTOMATION_CREDENTIAL_KEY.');
  const { db } = await connectQueueDb();
  return {
    requests: db.collection('automation_http_requests'),
    leases: db.collection('automation_http_leases'),
  };
}

async function readBody(stream) {
  let length = 0;
  const chunks = [];
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > MAX_BODY) throw Object.assign(new Error('Body exceeds 4 MiB.'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function relayRequest(req, res, origin) {
  const { requests, leases } = await collections();
  const lease = await leases.findOne({ _id: LEASE_ID, ready: true, expiresAt: { $gt: new Date() } });
  if (!lease) return res.status(503).json({ error: 'The automation worker is starting or unavailable. Try again shortly.' });
  if (req.path === '/healthz') return res.json({ ok: true });

  const headers = {};
  for (const key of ['content-type', 'cookie', 'authorization', 'x-naukri-khojo-token']) {
    if (req.headers[key]) headers[key] = req.headers[key];
  }
  const body = ['GET', 'HEAD'].includes(req.method) ? undefined : (await readBody(req.iterator({ destroyOnReturn: false }))).toString('base64');
  const _id = randomUUID();
  const deadline = new Date(Date.now() + REQUEST_MS);
  await requests.insertOne({
    _id, deadline, createdAt: new Date(), expiresAt: new Date(+deadline + 60_000),
    state: 'pending', payload: encrypt({ method: req.method, url: req.originalUrl, headers, body, origin }),
  });
  try {
    while (Date.now() < +deadline && !res.destroyed) {
      const result = await requests.findOne({ _id, state: 'complete' }, { projection: { response: 1 } });
      if (result) {
        const reply = decrypt(result.response);
        res.set(reply.headers).status(reply.status).end(Buffer.from(reply.body, 'base64'));
        return;
      }
      await delay(200);
    }
    if (!res.destroyed) res.status(504).json({ error: 'Automation did not respond in time. Check its state before retrying an action.' });
  } finally {
    await requests.deleteOne({ _id }).catch(() => {});
  }
}

async function forward(payload, port, origin, deadline) {
  if (payload.origin !== origin || !/^\/(?![\\/])/.test(payload.url)) {
    return { status: 400, headers: {}, body: '' };
  }
  const body = Buffer.from(payload.body || '', 'base64');
  const response = await new Promise((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1', port, path: payload.url, method: payload.method,
      headers: {
        ...payload.headers, host: new URL(origin).host, 'x-forwarded-proto': 'https',
        ...(body.length ? { 'content-length': body.length } : {}),
      },
      signal: AbortSignal.timeout(Math.max(1, +deadline - Date.now())),
    }, resolve);
    request.once('error', reject);
    request.end(body.length ? body : undefined);
  });
  const headers = {};
  for (const key of ['content-type', 'content-disposition', 'x-content-type-options', 'x-frame-options', 'referrer-policy', 'location']) {
    const value = response.headers[key];
    if (value) headers[key] = value;
  }
  if (response.headers['set-cookie']) headers['set-cookie'] = response.headers['set-cookie'];
  return { status: response.statusCode, headers, body: (await readBody(response)).toString('base64') };
}

async function acquireWorkerLease() {
  const { requests, leases } = await collections();
  await requests.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await requests.createIndex({ state: 1, createdAt: 1 });
  const owner = randomUUID();
  let activeAt = 0;
  while (!activeAt) {
    const now = Date.now();
    try {
      await leases.updateOne({ _id: LEASE_ID, expiresAt: { $lte: new Date(now) } }, {
        $set: { owner, ready: false, expiresAt: new Date(now + LEASE_MS) },
      }, { upsert: true });
      activeAt = now;
    } catch (error) {
      if (error.code !== 11000) throw error;
      await delay(1000);
    }
  }
  // Exit before another deployment can claim the lease if Atlas stops responding.
  const watchdog = setInterval(() => {
    if (Date.now() - activeAt > LEASE_MS - 5000) process.exit(1);
  }, 1000);
  return { requests, watchdog, renew: async ready => {
    const now = Date.now();
    const result = await leases.updateOne({ _id: LEASE_ID, owner, expiresAt: { $gt: new Date(now) } }, {
      $set: { expiresAt: new Date(now + LEASE_MS), ready },
    });
    if (!result.matchedCount) throw new Error('Automation daemon lease lost.');
    activeAt = now;
  } };
}

async function runRelay(worker, port, origin, signal) {
  let nextRenewal = 0;
  const inFlight = new Set();
  while (!signal?.aborted) {
    if (Date.now() >= nextRenewal) {
      await worker.renew(true);
      nextRenewal = Date.now() + 5000;
    }
    if (inFlight.size >= 8) {
      await delay(100);
      continue;
    }
    const request = await worker.requests.findOneAndUpdate({ state: 'pending', deadline: { $gt: new Date() } }, {
      $set: { state: 'processing' },
    }, { sort: { createdAt: 1 } });
    if (!request) {
      await delay(inFlight.size ? 100 : 400);
      continue;
    }
    const task = (async () => {
      let reply;
      try { reply = await forward(decrypt(request.payload), port, origin, request.deadline); }
      catch (error) {
        const status = error.status === 413 ? 413 : 502;
        reply = { status, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({
          error: status === 413 ? 'This automation response exceeds 4 MiB.' : 'The automation worker could not complete this request.',
        })).toString('base64') };
      }
      await worker.requests.updateOne({ _id: request._id, deadline: { $gt: new Date() } }, {
        $set: { state: 'complete', response: encrypt(reply) }, $unset: { payload: '' },
      });
    })().catch(() => console.error('Could not write the automation response.')).finally(() => inFlight.delete(task));
    inFlight.add(task);
  }
}

module.exports = { relayRequest, acquireWorkerLease, runRelay };
