'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');

const sporeCode = require('../../plugins/spore-code');

const {
  compareSemver,
  scanDesktopReleases,
  handleDesktopUpdate,
  handleDesktopDownload,
  mintDeviceToken,
} = sporeCode._test;

function makeApi(dataDir, downloadsDir, host = {}) {
  const webSessions = new Map();
  const pluginConfig = host.plugins?.['spore-code'] || {};
  return {
    webSessions,
    api: {
      _appContext: {
        config: {
          dataDir,
          desktopDownloadsDir: downloadsDir,
        },
        tools: { gateway: { _webSessions: webSessions } },
      },
      getHostConfig: () => ({ dataDir, ...host }),
      getConfig: () => ({ ...pluginConfig }),
      getLogger: () => ({ info() {}, warn() {}, debug() {}, error() {} }),
    },
  };
}

function makeReq(urlPath, headers = {}, socket = null) {
  const req = Readable.from([]);
  req.method = 'GET';
  req.url = urlPath;
  req.headers = headers;
  if (socket) req.socket = socket;
  return req;
}

function makeParsed(urlPath) {
  const u = new URL(urlPath, 'http://localhost');
  return { pathname: u.pathname, query: u.searchParams };
}

function makeStreamRes() {
  const chunks = [];
  const res = new Writable({
    write(chunk, _encoding, cb) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      cb();
    },
  });
  res.statusCode = 0;
  res.headers = null;
  res.headersSent = false;
  res.writeHead = function writeHead(code, headers) {
    res.statusCode = code;
    res.headers = headers;
    res.headersSent = true;
  };
  const origEnd = res.end.bind(res);
  res.end = function end(chunk, encoding, cb) {
    if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') {
      return origEnd(chunk, encoding, cb);
    }
    return origEnd(chunk);
  };
  res.getBuffer = () => Buffer.concat(chunks);
  res.getText = () => Buffer.concat(chunks).toString('utf8');
  return res;
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

test('compareSemver orders numeric major/minor/patch and rejects invalid values', () => {
  assert.equal(compareSemver('0.5.10', '0.5.4'), 1);
  assert.equal(compareSemver('0.5.4', '0.5.3'), 1);
  assert.equal(compareSemver('1.0.0', '0.99.99'), 1);
  assert.equal(compareSemver('0.5.3', '0.5.10'), -1);
  assert.equal(compareSemver('0.5.4', '0.5.4'), 0);
  assert.equal(compareSemver('v0.5.4', '0.5.4'), 0);
  assert.equal(compareSemver('invalid', '0.5.4'), null);
  assert.equal(compareSemver('0.5.4', '0.5'), null);
  assert.equal(compareSemver(null, '0.5.4'), null);
});

test('desktop update and download reject missing or invalid device token with 401', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-desktop-auth-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const downloadsDir = path.join(tmp, 'downloads');
    fs.mkdirSync(dataDir);
    fs.mkdirSync(downloadsDir);
    fs.writeFileSync(path.join(downloadsDir, 'Persona-Desktop-0.5.4-arm64-mac.zip'), 'zip-bytes');

    const { api } = makeApi(dataDir, downloadsDir);

    const updateUrl = '/api/spore-code/desktop/update?platform=darwin&arch=arm64&current=0.5.3';
    const res1 = makeStreamRes();
    await handleDesktopUpdate(api, makeReq(updateUrl), res1, makeParsed(updateUrl));
    assert.equal(res1.statusCode, 401);

    const res2 = makeStreamRes();
    await handleDesktopUpdate(api, makeReq(updateUrl, { authorization: 'Bearer bogus-token' }), res2, makeParsed(updateUrl));
    assert.equal(res2.statusCode, 401);

    const dlUrl = '/api/spore-code/desktop/download?file=Persona-Desktop-0.5.4-arm64-mac.zip';
    const res3 = makeStreamRes();
    await handleDesktopDownload(api, makeReq(dlUrl), res3, makeParsed(dlUrl));
    assert.equal(res3.statusCode, 401);

    const res4 = makeStreamRes();
    await handleDesktopDownload(api, makeReq(dlUrl, { authorization: 'Bearer bogus-token' }), res4, makeParsed(dlUrl));
    assert.equal(res4.statusCode, 401);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('desktop update selects highest semver per platform/arch/flavor and computes available + notes', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-desktop-feed-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const downloadsDir = path.join(tmp, 'downloads');
    fs.mkdirSync(dataDir);
    fs.mkdirSync(downloadsDir);

    const artifacts = {
      'Persona-Desktop-0.5.3-arm64-mac.zip': Buffer.from('mac-arm64-053'),
      'Persona-Desktop-0.5.4-arm64-mac.zip': Buffer.from('mac-arm64-054'),
      'Persona-Desktop-0.5.10-arm64-mac.zip': Buffer.from('mac-arm64-0510'),
      'Persona-Desktop-0.5.4-x64-mac.zip': Buffer.from('mac-x64-054'),
      'Persona-Desktop-Setup-0.5.3.exe': Buffer.from('win-nsis-053'),
      'Persona-Desktop-Setup-0.5.4.exe': Buffer.from('win-nsis-054'),
      'Persona-Desktop-0.5.4-portable.exe': Buffer.from('win-portable-054'),
      'Persona-Desktop-0.5.4.AppImage': Buffer.from('linux-appimage-054'),
      'index.html': Buffer.from('<html>ignored</html>'),
    };
    for (const [name, buf] of Object.entries(artifacts)) {
      fs.writeFileSync(path.join(downloadsDir, name), buf);
    }
    fs.writeFileSync(path.join(downloadsDir, 'release-notes.json'), JSON.stringify({
      '0.5.10': 'Big macOS arm64 update',
      '0.5.4': 'Self-update support',
    }));

    const { api } = makeApi(dataDir, downloadsDir);
    const { deviceToken } = mintDeviceToken(api, 'devuser', 'invite');
    const authHeader = { authorization: `Bearer ${deviceToken}` };

    // darwin / arm64 -> picks 0.5.10 over 0.5.4 (numeric semver!)
    const armUrl = '/api/spore-code/desktop/update?platform=darwin&arch=arm64&current=0.5.4';
    const armRes = makeStreamRes();
    await handleDesktopUpdate(api, makeReq(armUrl, authHeader), armRes, makeParsed(armUrl));
    assert.equal(armRes.statusCode, 200);
    const armBody = JSON.parse(armRes.getText());
    assert.equal(armBody.ok, true);
    assert.equal(armBody.available, true);
    assert.equal(armBody.currentVersion, '0.5.4');
    assert.equal(armBody.latestVersion, '0.5.10');
    assert.equal(armBody.filename, 'Persona-Desktop-0.5.10-arm64-mac.zip');
    assert.equal(armBody.size, artifacts['Persona-Desktop-0.5.10-arm64-mac.zip'].length);
    assert.equal(armBody.sha256, sha256Hex(artifacts['Persona-Desktop-0.5.10-arm64-mac.zip']));
    assert.equal(armBody.downloadPath, '/api/spore-code/desktop/download?file=Persona-Desktop-0.5.10-arm64-mac.zip');
    assert.equal(armBody.notes, 'Big macOS arm64 update');
    assert.ok(!Number.isNaN(Date.parse(armBody.publishedAt)));

    // darwin / x64 up-to-date -> available: false
    const x64Url = '/api/spore-code/desktop/update?platform=darwin&arch=x64&current=0.5.4';
    const x64Res = makeStreamRes();
    await handleDesktopUpdate(api, makeReq(x64Url, authHeader), x64Res, makeParsed(x64Url));
    assert.equal(x64Res.statusCode, 200);
    const x64Body = JSON.parse(x64Res.getText());
    assert.equal(x64Body.ok, true);
    assert.equal(x64Body.available, false);
    assert.equal(x64Body.latestVersion, '0.5.4');
    assert.equal(x64Body.filename, 'Persona-Desktop-0.5.4-x64-mac.zip');
    assert.equal(x64Body.notes, 'Self-update support');

    // win32 / x64 default flavor -> nsis
    const winDefaultUrl = '/api/spore-code/desktop/update?platform=win32&arch=x64&current=0.5.3';
    const winDefaultRes = makeStreamRes();
    await handleDesktopUpdate(api, makeReq(winDefaultUrl, authHeader), winDefaultRes, makeParsed(winDefaultUrl));
    const winDefaultBody = JSON.parse(winDefaultRes.getText());
    assert.equal(winDefaultBody.available, true);
    assert.equal(winDefaultBody.filename, 'Persona-Desktop-Setup-0.5.4.exe');
    assert.equal(winDefaultBody.sha256, sha256Hex(artifacts['Persona-Desktop-Setup-0.5.4.exe']));

    // win32 / x64 portable flavor
    const winPortUrl = '/api/spore-code/desktop/update?platform=win32&arch=x64&flavor=portable&current=0.5.3';
    const winPortRes = makeStreamRes();
    await handleDesktopUpdate(api, makeReq(winPortUrl, authHeader), winPortRes, makeParsed(winPortUrl));
    const winPortBody = JSON.parse(winPortRes.getText());
    assert.equal(winPortBody.available, true);
    assert.equal(winPortBody.filename, 'Persona-Desktop-0.5.4-portable.exe');
    assert.equal(winPortBody.sha256, sha256Hex(artifacts['Persona-Desktop-0.5.4-portable.exe']));

    // current omitted -> available: true
    const noCurrUrl = '/api/spore-code/desktop/update?platform=linux&arch=x64';
    const noCurrRes = makeStreamRes();
    await handleDesktopUpdate(api, makeReq(noCurrUrl, authHeader), noCurrRes, makeParsed(noCurrUrl));
    const noCurrBody = JSON.parse(noCurrRes.getText());
    assert.equal(noCurrBody.available, true);
    assert.equal(noCurrBody.currentVersion, null);
    assert.equal(noCurrBody.filename, 'Persona-Desktop-0.5.4.AppImage');

    // unsupported platform -> 200 available: false with reason
    const missingUrl = '/api/spore-code/desktop/update?platform=freebsd&arch=x64&current=0.5.3';
    const missingRes = makeStreamRes();
    await handleDesktopUpdate(api, makeReq(missingUrl, authHeader), missingRes, makeParsed(missingUrl));
    assert.equal(missingRes.statusCode, 200);
    const missingBody = JSON.parse(missingRes.getText());
    assert.equal(missingBody.ok, true);
    assert.equal(missingBody.available, false);
    assert.equal(missingBody.latestVersion, null);
    assert.equal(missingBody.currentVersion, '0.5.3');
    assert.equal(missingBody.reason, 'No release available for this platform');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('scanDesktopReleases caches SHA-256 across unchanged calls and recomputes when file changes', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-desktop-sha-'));
  try {
    const filename = 'Persona-Desktop-0.5.4-arm64-mac.zip';
    const filePath = path.join(tmp, filename);
    const content1 = Buffer.from('first-build-payload-0123456789');
    fs.writeFileSync(filePath, content1);

    let readStreamCalls = 0;
    const origCreateReadStream = fs.createReadStream;
    fs.createReadStream = function patchedCreateReadStream(target, ...rest) {
      if (path.resolve(String(target)) === path.resolve(filePath)) {
        readStreamCalls += 1;
      }
      return origCreateReadStream.call(this, target, ...rest);
    };

    try {
      const first = await scanDesktopReleases(tmp);
      assert.equal(first.targets['darwin-arm64'].sha256, sha256Hex(content1));
      assert.equal(readStreamCalls, 1);

      const second = await scanDesktopReleases(tmp);
      assert.equal(second.targets['darwin-arm64'].sha256, sha256Hex(content1));
      assert.equal(readStreamCalls, 1);

      // Modify file size + mtime -> must re-hash and return new digest
      const content2 = Buffer.from('second-build-payload-with-different-length-9876543210');
      fs.writeFileSync(filePath, content2);
      const futureTime = new Date(Date.now() + 5000);
      fs.utimesSync(filePath, futureTime, futureTime);

      const third = await scanDesktopReleases(tmp);
      assert.equal(third.targets['darwin-arm64'].sha256, sha256Hex(content2));
      assert.equal(readStreamCalls, 2);
    } finally {
      fs.createReadStream = origCreateReadStream;
    }

    // Missing directory returns null gracefully
    assert.equal(await scanDesktopReleases(path.join(tmp, 'does-not-exist')), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('desktop download streams exact bytes with headers and enforces strict filename allowlist', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spore-desktop-dl-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const downloadsDir = path.join(tmp, 'downloads');
    fs.mkdirSync(dataDir);
    fs.mkdirSync(downloadsDir);

    const payload = crypto.randomBytes(64 * 1024 + 137);
    const filename = 'Persona-Desktop-0.5.4-arm64-mac.zip';
    fs.writeFileSync(path.join(downloadsDir, filename), payload);
    fs.writeFileSync(path.join(downloadsDir, 'index.html'), '<html>not a release</html>');
    fs.writeFileSync(path.join(downloadsDir, 'secret.txt'), 'top-secret');
    fs.writeFileSync(path.join(tmp, 'outside.txt'), 'escaped');

    const { api } = makeApi(dataDir, downloadsDir);
    const { deviceToken } = mintDeviceToken(api, 'devuser', 'invite');
    const authHeader = { authorization: `Bearer ${deviceToken}` };

    // Valid allowlisted release file
    const okUrl = `/api/spore-code/desktop/download?file=${encodeURIComponent(filename)}`;
    const okRes = makeStreamRes();
    await handleDesktopDownload(api, makeReq(okUrl, authHeader), okRes, makeParsed(okUrl));
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.headers['Content-Type'], 'application/octet-stream');
    assert.equal(okRes.headers['Content-Length'], payload.length);
    assert.equal(okRes.headers['Content-Disposition'], `attachment; filename="${filename}"`);
    assert.equal(okRes.headers['X-Persona-SHA256'], sha256Hex(payload));
    assert.equal(okRes.headers['Cache-Control'], 'no-store');
    assert.deepEqual(okRes.getBuffer(), payload);

    // Path traversal rejections -> 400
    for (const bad of ['../outside.txt', '..\\outside.txt', 'sub/file.zip', '..', '', 'Persona-Desktop-0.5.4-arm64-mac.zip/..']) {
      const badUrl = `/api/spore-code/desktop/download?file=${encodeURIComponent(bad)}`;
      const badRes = makeStreamRes();
      await handleDesktopDownload(api, makeReq(badUrl, authHeader), badRes, makeParsed(badUrl));
      assert.equal(badRes.statusCode, 400, `expected 400 for ${JSON.stringify(bad)}`);
    }

    // Non-allowlisted files in downloads dir -> 404
    for (const nonRelease of ['index.html', 'secret.txt', 'Persona-Desktop-9.9.9-arm64-mac.zip']) {
      const nrUrl = `/api/spore-code/desktop/download?file=${encodeURIComponent(nonRelease)}`;
      const nrRes = makeStreamRes();
      await handleDesktopDownload(api, makeReq(nrUrl, authHeader), nrRes, makeParsed(nrUrl));
      assert.equal(nrRes.statusCode, 404, `expected 404 for ${nonRelease}`);
    }

    // HEAD request returns headers with empty body
    const headReq = makeReq(okUrl, authHeader);
    headReq.method = 'HEAD';
    const headRes = makeStreamRes();
    await handleDesktopDownload(api, headReq, headRes, makeParsed(okUrl));
    assert.equal(headRes.statusCode, 200);
    assert.equal(headRes.headers['Content-Length'], payload.length);
    assert.equal(headRes.headers['X-Persona-SHA256'], sha256Hex(payload));
    assert.equal(headRes.getBuffer().length, 0);

    // Symlink pointing outside downloadsDir is rejected with 400
    const symName = 'Persona-Desktop-0.5.9-arm64-mac.zip';
    fs.symlinkSync(path.join(tmp, 'outside.txt'), path.join(downloadsDir, symName));
    const symUrl = `/api/spore-code/desktop/download?file=${encodeURIComponent(symName)}`;
    const symRes = makeStreamRes();
    await handleDesktopDownload(api, makeReq(symUrl, authHeader), symRes, makeParsed(symUrl));
    assert.equal(symRes.statusCode, 400);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
