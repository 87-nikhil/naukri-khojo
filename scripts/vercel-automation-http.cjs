const express = require('express');
const { relayRequest } = require('../src/automation/vercelRelay');

const publicUrl = new URL(process.env.AUTOMATION_PUBLIC_URL);
if (publicUrl.protocol !== 'https:' || publicUrl.href !== `${publicUrl.origin}/`) {
  throw new Error('AUTOMATION_PUBLIC_URL must be an HTTPS origin.');
}

const app = express();
app.disable('x-powered-by');
app.use((req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'no-referrer');
  if (req.get('host')?.toLowerCase() !== publicUrl.host) return res.sendStatus(404);
  if (!['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) return res.sendStatus(405);
  const origin = req.get('origin');
  if (origin && origin !== publicUrl.origin) return res.sendStatus(403);
  if (req.path !== '/' && req.path !== '/healthz' && req.path !== '/remote-browser' && !/^\/(api|reports|evidence)\//.test(req.path)) {
    return res.sendStatus(404);
  }
  if (req.path.startsWith('/api/') && req.path !== '/api/session/accept' && !req.get('authorization') && !req.get('cookie')) {
    return res.status(401).json({ error: 'Sign in through the main Naukri Khojo portal to access automation.' });
  }
  relayRequest(req, res, publicUrl.origin).catch(error => {
    if (res.headersSent || res.destroyed) return;
    const status = error.status === 413 ? 413 : 503;
    if (status === 503) console.error('The automation relay is unavailable. Check runtime configuration and MongoDB access.');
    res.status(status).json({ error: status === 413 ? 'The request exceeds 4 MiB.' : 'The automation relay is unavailable.' });
  });
});

app.listen(Number(process.env.PORT || 80), '0.0.0.0');
