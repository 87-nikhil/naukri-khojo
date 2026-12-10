const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const express = require('express');

test('a cold queue database connection returns the Mongoose connection', async () => {
  const mongoose = require('mongoose');
  const { connectQueueDb } = require('../src/automationQueue');
  const originalConnect = mongoose.connect;
  const originalUri = process.env.MONGODB_URI;
  process.env.MONGODB_URI = 'mongodb://unused.example';
  mongoose.connect = async () => mongoose;
  try {
    assert.equal(await connectQueueDb(), mongoose.connection);
  } finally {
    mongoose.connect = originalConnect;
    if (originalUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = originalUri;
  }
});

test('Vercel relay carries an authenticated POST and its response through encrypted records', async () => {
  process.env.MONGODB_URI = 'mongodb://unused.example';
  process.env.AUTOMATION_CREDENTIAL_KEY = 'a-test-credential-key-32-bytes-long';
  const records = new Map();
  const requests = {
    createIndex: async () => {},
    insertOne: async doc => records.set(doc._id, doc),
    findOne: async ({ _id, state }) => records.get(_id)?.state === state ? records.get(_id) : null,
    findOneAndUpdate: async ({ state }, { $set }) => {
      const doc = [...records.values()].find(item => item.state === state);
      if (doc) Object.assign(doc, $set);
      return doc;
    },
    updateOne: async ({ _id }, { $set }) => {
      const doc = records.get(_id);
      if (doc) Object.assign(doc, $set);
    },
    deleteOne: async ({ _id }) => records.delete(_id),
  };
  const lease = {};
  const leases = {
    findOne: async () => lease.ready ? lease : null,
    updateOne: async (filter, { $set }) => {
      if (filter.owner) assert.equal(filter.owner, lease.owner);
      Object.assign(lease, $set);
      return { matchedCount: 1 };
    },
  };
  const queue = require('../src/automationQueue');
  queue.connectQueueDb = async () => ({ db: { collection: name => name.endsWith('requests') ? requests : leases } });
  const relay = require('../src/automation/vercelRelay');
  const origin = 'https://automation.example';
  const receiver = express();
  receiver.use(express.json());
  receiver.post('/api/session/accept', (req, res) => {
    assert.equal(req.get('host'), 'automation.example');
    assert.equal(req.get('x-forwarded-proto'), 'https');
    assert.equal(req.get('x-naukri-khojo-token'), 'test-csrf');
    assert.equal(req.query.mode, 'test');
    assert.equal(req.body.ticket, 'test-ticket');
    assert.ok([...records.values()][0].payload.tag);
    assert.doesNotMatch(JSON.stringify([...records.values()]), /test-ticket|test-csrf/);
    res.set('Set-Cookie', 'automation_session=example; Secure; HttpOnly').json({ ok: true });
  });
  const internal = receiver.listen(0, '127.0.0.1');
  await once(internal, 'listening');
  const gateway = express();
  gateway.use((req, res, next) => relay.relayRequest(req, res, origin).catch(next));
  const external = gateway.listen(0, '127.0.0.1');
  await once(external, 'listening');
  const base = `http://127.0.0.1:${external.address().port}`;
  const worker = await relay.acquireWorkerLease();
  const loop = new AbortController();
  let running;
  try {
    assert.equal((await fetch(`${base}/healthz`)).status, 503);
    running = relay.runRelay(worker, internal.address().port, origin, loop.signal);
    await worker.renew(true);
    assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { ok: true });
    const response = await fetch(`${base}/api/session/accept?mode=test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-naukri-khojo-token': 'test-csrf' },
      body: JSON.stringify({ ticket: 'test-ticket' }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('set-cookie'), /automation_session=example/);
    assert.deepEqual(await response.json(), { ok: true });
  } finally {
    loop.abort();
    if (running) await running;
    clearInterval(worker.watchdog);
    internal.close();
    external.close();
  }
});

test('automation staging produces a separate deployable tree without local config', () => {
  require('../scripts/stage-vercel-automation.cjs');
  const fs = require('node:fs');
  const config = JSON.parse(fs.readFileSync('.vercel-automation/vercel.json', 'utf8'));
  assert.equal(config.framework, 'container');
  assert.equal(config.daemons.automation.instances.iad1, 1);
  assert.ok(fs.existsSync('.vercel-automation/worker/Dockerfile'));
  assert.ok(fs.existsSync('.vercel-automation/Dockerfile.vercel'));
  assert.ok(!fs.existsSync('.vercel-automation/.env'));
  assert.doesNotMatch(fs.readFileSync('.vercel-automation/worker/scripts/start-automation-hosted.sh', 'utf8'), /\r/);
});
