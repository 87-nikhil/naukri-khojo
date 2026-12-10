const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const staging = path.join(root, '.vercel-automation');
const worker = path.join(staging, 'worker');
const config = path.join(root, 'deployment', 'vercel-automation');

for (const directory of [staging, worker]) {
  fs.mkdirSync(directory, { recursive: true });
  if (fs.lstatSync(directory).isSymbolicLink()) throw new Error(`Refusing to stage into a symbolic link: ${directory}`);
}

const requiredSources = ['package.json', 'package-lock.json', 'src'];
for (const target of [staging, worker]) {
  for (const source of requiredSources) fs.cpSync(path.join(root, source), path.join(target, source), { recursive: true });
}
for (const source of ['automation.html', 'remote-browser.html']) {
  fs.mkdirSync(path.join(worker, 'public'), { recursive: true });
  fs.copyFileSync(path.join(root, 'public', source), path.join(worker, 'public', source));
}
fs.mkdirSync(path.join(worker, 'scripts'), { recursive: true });
for (const script of ['automation-worker.cjs', 'vercel-automation-daemon.cjs']) {
  fs.copyFileSync(path.join(root, 'scripts', script), path.join(worker, 'scripts', script));
}
const startup = 'start-automation-hosted.sh';
fs.writeFileSync(path.join(worker, 'scripts', startup), fs.readFileSync(path.join(root, 'scripts', startup), 'utf8').replace(/\r\n/g, '\n'));
fs.mkdirSync(path.join(staging, 'scripts'), { recursive: true });
fs.copyFileSync(path.join(root, 'scripts', 'vercel-automation-http.cjs'), path.join(staging, 'scripts', 'vercel-automation-http.cjs'));
fs.copyFileSync(path.join(config, 'Dockerfile.worker'), path.join(worker, 'Dockerfile'));
for (const file of ['Dockerfile.vercel', 'vercel.json']) fs.copyFileSync(path.join(config, file), path.join(staging, file));
fs.writeFileSync(path.join(staging, '.vercelignore'), '.env*\nnode_modules\n**/node_modules\n**/.automation\n**/.git\n');
// The deployment package is a standalone upload. Keep any existing CLI link for repeat deployments.
console.log('Automation project staged in .vercel-automation');
