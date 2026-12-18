'use strict';

const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { execSync } = require('child_process');
const { createSecureContext } = require('tls');
const { IP2Location } = require('ip2location-nodejs');

/** Catch all otherwise uncaught errors */
process.on('uncaughtException', (err) => {
  console.error(`**** Caught exception: ${err}:`, err.stack);
});
process.on('unhandledRejection', (reason, promise) => {
  console.error('**** Caught unhandled rejection:', promise, 'reason:', reason);
});

/** country short codes that we need to block
 * https://orpa.princeton.edu/export-controls/sanctioned-countries
 * https://www.ip2location.com/reports/internet-ip-address-2025-report
*/
const BLOCKED_COUNTRIES = {
  IR: true, // Iran,
  RU: true, // Russia,
  KP: true, // North Korea
  CU: true, // Cuba
};

/** try parsing JSON, return null if unsuccessful */
const tryJSONParse = (string) => {
  try {
    return JSON.parse(string);
  } catch (e) {
    return null;
  }
};

const host = process.env.TR_HOST;
const production = JSON.parse(process.env.PRODUCTION || 'false');

if (!host) {
  console.error('Error: No TR_HOST env var set.');
  process.exit(1);
}

console.log({host, production});

/** download file at the given url */
const downloadFile = async (url, fileName) => {
  const resp = await fetch(url);

  if (resp.ok && resp.body) {
    console.log('Writing to file:', fileName);
    const writer = fs.createWriteStream(fileName);

    Readable.fromWeb(resp.body).pipe(writer);
    return true;
  } else {
    console.warn('Failed to download', url);
    return false;
  }
}

const IP2LOCATION_DB = {
  DIR: './persistent',
  FILE: 'IP2LOCATION-LITE-DB11.IPV6.BIN',
  CODE: 'DB11LITEBINIPV6',
  BASEURL: 'https://www.ip2location.com/download'
};
const ip2locFile = path.join(IP2LOCATION_DB.DIR, IP2LOCATION_DB.FILE);

/** fetch GeoIP database from ip2location if token provided */
const fetchGeoIPDatabase = (callback = undefined) => {
  if (!process.env.TR_IP2LOCATION_TOKEN) {
    console.warn('No IP2Location token provided, proceeding without geoIP resolution');
    return;
  }

  fs.stat(ip2locFile, async (err, stats) => {
    err && console.warn('Error getting stat of ip2loc DB file:', err);
    if (err || stats.ctimeMs < Date.now() - 33 * 24 * 60 * 60 * 1000) {
      console.log('(Re-)fetching IP2location database', ip2locFile, stats);
      const zipFile = 'ip2loc.zip';
      const { DIR, FILE, CODE, BASEURL } = IP2LOCATION_DB;
      const success = await downloadFile(
        `${BASEURL}/?token=${process.env.TR_IP2LOCATION_TOKEN}&file=${CODE}`,
        path.join(DIR, zipFile));
      if (!success) return;

      // unzip
      try {
        execSync(`unzip -o ${zipFile}`, {cwd: DIR, encoding: 'utf8'});
        callback?.();
      } catch (e) {
        console.warn('Failed to unzip ip2location DB', e);
      }
    } else {
      callback?.();
    }
  });
}

let ip2loc;
fetchGeoIPDatabase(() => {
  // we got the ip2loc db, now initialize the service (or reload DB)
  ip2loc ||= new IP2Location();
  ip2loc.open(ip2locFile);
  ip2loc.ready = (ip2loc.getCountryShort('8.8.8.8') != 'MISSING_FILE');
  console.log(ip2loc, ip2loc.getCountryShort('8.8.8.8'));
});

setInterval(fetchGeoIPDatabase, 24 * 60 * 60 * 1000); // check once a day

/** Resolve geo info for the given IP. */
const resolveGeoIP = (ip) => {
  const rtv = {};
  if (ip2loc?.ready) {
    const all = ip2loc.getAll(ip);
    [ 'ip', 'countryShort', 'countryLong', 'region', 'city', 'zipCode',
      'latitude', 'longitude', 'timeZone' ].forEach(key =>
        all[key] != '-' && (rtv[key] = all[key])
      );
  }
  return rtv;
};

// ------------------------------------------------------------------

const proxy = require('http-proxy-node16').createProxyServer({ xfwd: true });
// catches error events during proxying
proxy.on('error', function(err, req, res) {
  console.error(err);
  res.statusCode = 500;
  res.end();
  return;
});

// -----------------------------------------------------------------------
// Routing logic

const routingTable = {
  geoip: (req, res) => {
    const ip = req.headers.forceip || req.socket.remoteAddress;
    console.log('geoip request', ip);
    res.end(JSON.stringify(resolveGeoIP(ip)));
  },
  registry: 'registry:6000', // npm registry
  portal: 'cloud:9000',
  data: 'cloud:9000',
  auth: 'cloud:9000',
  install: 'cloud:9000/install',
  repo: 'cloud:9000/repo', // binaries we host for packages, may go away
  mqtt: 'mosquitto:9001', // for clients to connect to mqtt via websockets
  hyperdx: `hyperdx:8080`,
  clickhouse: 'clickhouse:8123',  // direct clickhouse access
  grafana: 'grafana:3000',
  deploy: 'https://raw.githubusercontent.com/transitiverobotics/transitive/refs/heads/main/cloud/deploy',
  // parse env var that may list additional hosts to add
  ...tryJSONParse(process.env.TR_PROXY_ADD_HOSTS)
};

console.log('using routes', routingTable);


/** Rate limits requests based on IP:
 * maxPerPeriod: maximum number of allowed request for the specified period
 * period: period in seconds over which to apply limit
 * name: a descriptor, only used for debug output
 */
class RateLimiter {

  ipRates = {}; // per IP: requests in the preceding period
  rate = null; // max per minute
  name = null; // for debug output

  constructor(maxPerPeriod = 30, period = 300, name = undefined) {
    this.rate = maxPerPeriod;
    this.period = period;
    this.name = name;

    // Once a second: clear requests older than this.period
    setInterval(() => {
      for (let ip in this.ipRates) {
        while (this.ipRates[ip][0] < Date.now() - this.period * 1000) {
          this.ipRates[ip].shift();
        }
      }
    }, 1000);
  }

  wait(delay) {
    return new Promise((resolve) => { setTimeout(resolve, delay); });
  }

  /** check request and delay it if necessary */
  async limit(req) {
    const ip = req.socket.remoteAddress;

    // never rate limit local requests; this includes those for which we don't
    // have a remote IP, presumably because they come in through IPv6.
    if (ip.startsWith('172.')) return false;

    this.ipRates[ip] ||= [];
    let requests = this.ipRates[ip].length; // number of recent requests

    // Once the request exceed twice the limit, we just drop the requests to
    // (a) ensure we don't store too many samples per IP, to avoid mem hogging, and
    // (b) limit the number of "awaits".
    if (requests > 2 * this.rate) {
      console.log(`block ${this.name}, ${ip}`);
      return true;
    }

    // count thie request
    this.ipRates[ip].push(Date.now());
    // console.log(`ip rate ${this.name}, ${ip}: ${requests}/${this.rate}`);
    requests++;

    if (requests > this.rate) {
      const delay = (this.period / this.rate) * (requests / this.rate);
      console.log(`enforcing ${this.name} rate on ${ip}, delaying: ${delay} s`);
      await this.wait(delay * 1000);
    }

    return false;
  };
}


/** Given the request, return the target `service:port` to route to */
const getTarget = (req) => {
  const subdomain = req.headers.host.split('.')[0];
  return routingTable[subdomain] || routingTable[''];
};

// const httpRateLimiter = new RateLimiter(50, 60, 'http');

/** Header the (validated) client certificate subject is passed to backends in */
const CLIENT_CERT_HEADER = 'x-client-cert-subject';

/** If the client presented a certificate that validates against our CA (see the
 * production setup below), add its subject to a header that is forwarded to the
 * backend. Client certificates are optional: requests without one, or with one
 * that fails validation, are served as usual, just without the header.
 */
const setClientCertHeader = (req) => {
  // strip any client-supplied copy of the header first, so clients can't spoof it
  delete req.headers[CLIENT_CERT_HEADER];

  const socket = req.socket;
  if (socket?.authorized && typeof socket.getPeerCertificate === 'function') {
    const cert = socket.getPeerCertificate();
    if (cert && Object.keys(cert).length > 0) {
      console.log(cert);
      req.headers[CLIENT_CERT_HEADER] = JSON.stringify(cert || {});
    }
  }
};


/** look for CA files to load */
const getCAFiles = () => {

  const tryLoading = (filepath) => {

    let clientCa;
    try {
      clientCa = fs.readFileSync(filepath);
      // sanity check that it actually parses as a CA bundle
      createSecureContext({ ca: clientCa });
      console.log(`Loaded client CA from ${filepath}, client certificates will be validated if presented`);
    } catch (e) {
      console.warn(`Could not load client CA from ${filepath}: ${e.message}`);
      clientCa = undefined;
    }

    return clientCa;
  };

  return ['ca', 'old/ca']
    .map(name => tryLoading(`certs/${name}.crt`))
    .filter(Boolean);
};

/** route the request */
const handleRequest = async (req, res) => {
  // await httpRateLimiter.limit(req);
  const target = getTarget(req);
  if (target instanceof Function) {
    target(req, res);
    return;
  } else if (!target) {
    res.statusCode = 404;
    res.end('Not found');
    return;
  }

  const geoIP = resolveGeoIP(req.socket.remoteAddress);
  if (geoIP?.countryShort && BLOCKED_COUNTRIES[geoIP?.countryShort]) {
    console.warn(`Blocking request from ${geoIP?.countryShort}`);
    res.statusCode = 403;
    res.end();
  }

  // delete any X-WEBAUTH-USER headers, used internally to authenticate requests
  // to Grafana
  delete req.headers['x-webauth-user'];

  // forward the validated client certificate subject (if any) to the backend
  setClientCertHeader(req);

  console.log(`${req.socket.remoteAddress}: ${req.headers.host}${req.url} -> ${target}`);

  if (target.startsWith('http')) {
    // It's a web URL, fetch it and pipe to response
    const response = await fetch(target);
    Readable.fromWeb( response.body ).pipe( res );
  } else {
    // It's local
    proxy.web(req, res, { target: `http://${target}` });
  }
};

// rate limit ws requests
const wsRateLimiter = new RateLimiter(300, 300, 'ws');

/** handler for web socket upgrade */
const handleUpgrade = async (req, socket, head) => {
  const block = await wsRateLimiter.limit(req);
  if (block) {
    // the rate limiter wants us to drop this request
    req.destroy();
    return;
  }

  console.log(`ws: ${req.socket.remoteAddress}: ${req.headers.host}${req.url}`);

  const target = getTarget(req);
  if (!target || target instanceof Function) {
    req.destroy();
    return;
  }

  // forward the validated client certificate subject (if any) to the backend
  setClientCertHeader(req);

  proxy.ws(req, socket, head, {ws: true, target: `ws://${target}`});
};


// -----------------------------------------------------------------------

/** update ./greenlock.d/config.json using HOST for the hostname suffixes */
const updateConfig = () => {
  fs.mkdirSync('greenlock.d', {recursive: true});
  let config = {};
  try {
    // If the file exists, read it and update it. This is important, because
    // greenlock-express updates that file with additional data regarding
    // renewals.
    const buffer = fs.readFileSync('greenlock.d/config.json');
    config = JSON.parse(buffer.toString());
  } catch (e) {}

  const altnames = Object.keys(routingTable).map(prefix =>
    prefix == '' ? host : `${prefix}.${host}`)

  config.sites = [{ subject: host, altnames }];

  fs.writeFileSync('greenlock.d/config.json', JSON.stringify(config, true, 2));

  // in dev: also add altnames to /etc/hosts, so greenlock works (with fake certs)
  if (!production) {
    fs.appendFileSync('/etc/hosts',
      altnames.map(altname => `172.17.0.1 ${altname}`).join('\n'));
  }
};

// -----------------------------------------------------------------------


const CAs = getCAFiles();

if (production) {
  // in production we use greenlock-express as the server to terminate SSL requests

  updateConfig();

  // Optional client certificates: clients may present a certificate signed by
  // the CA in certs/{ca,ca_old}.crt. When a client certificate validates, its subject is
  // forwarded to backends in the x-client-cert-subject header.
  if (CAs.length > 0) {
    // greenlock builds the per-SNI TLS context itself (see
    // @root/greenlock-express/sni.js) using only the server key/cert, and Node
    // ignores a top-level `ca` option when a custom SNICallback supplies the
    // context. So patch tls.createSecureContext to inject the client CA into
    // the server contexts greenlock creates (recognizable by having a `key`).
    const origCreateSecureContext = tls.createSecureContext;
    createSecureContext = function(options) {
      if (options?.key && !options.ca) {
        options = { ...options, ca: CAs };
      }
      return origCreateSecureContext.call(this, options);
    };
  }

  require('greenlock-express').init(() => {
    // Greenlock Config
    return {
      packageRoot: __dirname,
      configDir: `./greenlock.d`,
      maintainerEmail: process.env.TR_SSL_EMAIL,
      cluster: false,
      // staging: false, // `false` means production, i.e., get actual certs from Let's Encrypt
      staging: !production, // `false` means production, i.e., get actual certs from Let's Encrypt
    };
  }).ready((glx) => {

      // we need the raw https server; requestCert/rejectUnauthorized make
      // client certificates optional: they are requested and validated against
      // the CA (if loaded), but a missing or invalid certificate does not fail
      // the handshake
      const server = glx.httpsServer(
        { requestCert: true, rejectUnauthorized: false },
        handleRequest);
      // we'll proxy websockets too
      server.on('upgrade', handleUpgrade);
      server.listen(443, '0.0.0.0', function() {
        console.info('Listening on ', server.address());
      });

      // Note (from greenlock-express):
      // You must ALSO listen on port 80 for ACME HTTP-01 Challenges
      // (the ACME and http->https middleware are loaded by glx.httpServer)

      // Get the raw http server:
      const httpServer = glx.httpServer(function(req, res) {
        const subdomain = req.headers.host.split('.')[0];

        // for registry traffic only: forward to https
        if (subdomain == 'registry') {
          res.statusCode = 301;
          res.setHeader('Location', 'https://' + req.headers.host + req.url);
          res.end('Insecure connections are not allowed. Redirecting...');
        } else {
          res.end('Insecure connections are not allowed. Please use HTTPs.');
        }
      });
      httpServer.listen(80, '0.0.0.0', function() {
        console.info('Listening on ', httpServer.address());
      });
    });

} else {

  console.log({
    altnames: Object.keys(routingTable).map(prefix =>
      prefix == '' ? host : `${prefix}.${host}`)
  });

  // in dev we don't support SSL
  const http = require('http');
  const server = http.createServer(handleRequest);
  const port = 80;
  server.on('upgrade', handleUpgrade);
  server.listen(port);
  console.log(`listening on port ${port}`)

  // Also run an HTTPs server, mostly for testing client cert
  const https = require('https');
  const options = {
    key: fs.readFileSync('certs/server.key'),
    cert: fs.readFileSync('certs/server.crt'),
    ca: CAs,
    requestCert: true,        // Ask for a cert during the TLS handshake
    rejectUnauthorized: false // Don't drop connections that lack a cert
  };
  const sserver = https.createServer(options, handleRequest);
  sserver.on('upgrade', handleUpgrade);
  sserver.listen(443);
  console.log(`https server listening on port 443`)
}

