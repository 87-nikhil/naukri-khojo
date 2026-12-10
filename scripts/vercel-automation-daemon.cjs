const { acquireWorkerLease, runRelay } = require('../src/automation/vercelRelay');
const { AutomationProfile } = require('../src/models');
const store = require('../src/automation/store');
const userData = require('../src/automation/userData');

async function main() {
  const origin = new URL(process.env.AUTOMATION_PUBLIC_URL).origin;
  if (process.env.AUTOMATION_QUEUE_ENABLED !== 'true') throw new Error('Enable the durable automation queue for the daemon.');
  const worker = await acquireWorkerLease();
  const heartbeat = setInterval(() => worker.renew(false).catch(fail), 5000);
  try {
    const profiles = AutomationProfile.find({ 'data.portalUserId': { $exists: true } }).select('userId data.accountEmail data.email').lean().cursor();
    for await (const profile of profiles) {
      const userId = String(profile.userId);
      await store.runAsUser(userId, async () => {
        store.write('portal-owner', { userId, email: profile.data.accountEmail || profile.data.email });
        await userData.loadProfile(userId);
        await userData.loadCredentials(userId);
        await userData.loadAutomationState(userId);
      });
    }
    const { start } = require('../src/automation/server');
    const server = start({ listen: true });
    if (!server.listening) await require('node:events').once(server, 'listening');
    clearInterval(heartbeat);
    await runRelay(worker, server.address().port, origin);
  } finally {
    clearInterval(heartbeat);
  }
}

function fail(error) {
  console.error('Automation daemon stopped:', error.message);
  process.exit(1);
}

main().catch(fail);
