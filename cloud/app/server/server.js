const fs = require('node:fs');
const express = require('express');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const cors = require('cors');
const path = require('path');
const http = require('http');
const zlib = require('zlib');

const jwt = require('jsonwebtoken');
const fetch = require('node-fetch'); // TODO: use native
const bcrypt = require('bcrypt');
const session = require('express-session');
const MongoStore = require('connect-mongo');
const HttpProxy = require('http-proxy-node16');
const { CronJob } = require('cron');
const _ = require('lodash');
const { auth, requiresAuth } = require('express-openid-connect');

const { parseMQTTTopic, decodeJWT, loglevel, getLogger, versionCompare, MqttSync,
  mergeVersions, forMatchIterator, Capability, tryJSONParse, clone, getRandomId,
  getPackageVersionNamespace, toFlatObject, registerCatchAll }
  = require('@transitive-sdk/utils');
const Mongo = require('@transitive-sdk/mongo');
const ClickHouse = require('@transitive-sdk/clickhouse');

const { waitForClickHouse, ensureClickouseDefaultPermissions, ensureHyperDXOrgSetup,
  ensureHyperDXAdminSetup, changeServicePassword, ensureClickHouseMQTTHistoryUser,
  safeEqual }
  = require('./utils');
const { COOKIE_NAME, TOKEN_COOKIE } = require('../common.js');
const docker = require('./docker');
const installRouter = require('./install');
const { TelemetryService } = require('./telemetry');
const {
  createAccount, sendVerificationEmail, verifyCode, sendResetPasswordEmail,
  changePassword
} = require('./accounts');
const PackageMonitor = require('./PackageMonitor');


const HEARTBEAT_TOPIC = '$SYS/broker/uptime';
const PORT = 9000;
const BILLING_SERVICE = process.env.TR_BILLING_SERVICE ||
  'https://billing.transitiverobotics.com';

/** Threshold in ms for API JWTs to be valid */
const JWT_THRESHOLD = 5 * 60 * 1000;
/* Validity period for password reset codes */
const RESET_VALIDITY = 1 * 60 * 60 * 1000;

const log = getLogger('server');
// log.setLevel('info');
log.setLevel('debug');

registerCatchAll();

const cwd = process.cwd();

// 'https://' in production, else 'http://'
const httpProtocol = `http${tryJSONParse(process.env.PRODUCTION) ? 's' : ''}://`;

const versionNS = getPackageVersionNamespace();

const addSessions = (router, collectionName, secret, options = {}) => {
  const obj = {
    secret,
    name: collectionName,
    resave: false,
    saveUninitialized: true,
    store: MongoStore.create({
      clientPromise: new Promise((resolve) => resolve(Mongo.client)),
      dbName: Mongo.db.databaseName,
      collectionName
    }),
    // cookie: {domain: `.${process.env.TR_HOST}`}
    // cookie: {sameSite: 'strict'}
    // note: when we login from localhost:9000 this gets dynamically removed
    cookie: {domain: `.${process.env.TR_HOST}`, sameSite: 'strict'}
  };
  options.genid && (obj.genid = options.genid);
  router.use(session(obj));
};

/* -- Some express middlewares for authentication */

/** Coerce a user-supplied value to a plain string, or undefined if it is not
 * one. Guards against MongoDB operator injection: JSON bodies and query
 * strings can carry objects/arrays (e.g., {"$ne":null}) which would otherwise
 * be passed through into queries as operators. */
const asString = (value) => (typeof value === 'string' ? value : undefined);

/** simple middleware to check whether the user is logged in */
const requireLogin = (req, res, next) => {
  // log.debug(req.session);
  if (!req.session || !req.session.user) {
    res.status(401).json({
      error: 'Not authorized. You need to be logged in. Please log out and back in.',
      action: 'logout',
    });
  } else {
    next();
  }
};

/** simple middleware to check whether the user is logged in as an admin */
const requireAdmin = (req, res, next) => {
  if (!req.session?.user?.admin) {
    res.status(401).json({error: 'Not authorized. You need to be admin.'});
  } else {
    next();
  }
};

/** simple middleware to check whether the client provided a JWT */
const requireJWT = async (req, res, next) => {
  if (!req.headers.authorization) {
    res.status(401).json({error: 'No JWT provided in Authorization header.'});
    return;
  }

  let payload;
  const token = req.headers.authorization.replace(/^Bearer /,'');
  try {
    payload = decodeJWT(token);
  } catch (e) {
    res.status(401).json({error: 'Invalid JWT.'});
    return;
  }
  if (!payload?.api) {
    res.status(401).json({error: 'Not an API JWT.'});
    return;
  }
  if (!payload?.userId) {
    res.status(401).json({error: 'No userId provided in JWT.'});
    return;
  }
  if (!payload.iat || (Date.now() - (payload.iat * 1000) > JWT_THRESHOLD)) {
    res.status(401).json({error: 'JWT is expired.'});
    return;
  }

  const accounts = Mongo.db.collection('accounts');
  const user = await accounts.findOne({_id: payload.userId});
  jwt.verify(token, user.jwtSecret, (err, decoded) => {
    if (err) {
      res.status(401).json({error: 'Invalid JWT.'});
      return;
    }
    log.debug('requireJWT: jwt verified', decoded);
    req.jwtSession = {...req.jwtSession, ...decoded};
    next();
  });
};

/* ------- */

/** lookup which version of the named capability is running on the named device
*/
const getVersion = (userId, deviceId, scope, capName) => {
  if (!robotAgent) {
    log.warn('robotAgent not yet running, cannot look up running version yet');
    return;
  }

  if (deviceId == "_fleet") {
    // Serve the latest version run by any device
    return robotAgent.getLatestRunningVersion(userId, scope, capName);
    // TODO: if no device is running this capability, serve the latest version.
    // This is required to allow capabilities that are cloud+UI only.
  } else {
    const runningPkgs = robotAgent.getDevicePackages(userId, deviceId);
    const running = runningPkgs?.[scope][capName];
    return running && _.findKey(running, (isTrue) => isTrue);
  }
};

/** Given a JWT, verify that it is valid, i.e., was signed by the secret
* belonging to the user id named in the token */
const verifyJWT = async (token) => {
  const payload = decodeJWT(token);

  const accounts = Mongo.db.collection('accounts');
  const account = await accounts.findOne({_id: payload.id});

  if (!account) {
    return {
      valid: false,
      error: 'no such account, please verify the id provided to the web component'
    };
  }
  if (!account.jwtSecret) {
    return {
      valid: false,
      error: 'account has no jwt secret! please recreate using the cli tool'
    };
  }

  try {
    await jwt.verify(token, account.jwtSecret);
    log.debug('verified token');
  } catch (e) {
    return {
      valid: false,
      error: `Unable to verify JWT: ${e.message}`
    };
  }

  if (!payload.validity || (payload.iat + payload.validity) * 1e3 < Date.now()) {
    // The token is expired
    log.info(`JWT is expired ${JSON.stringify(payload)}`);
    return {
      valid: false,
      error: `JWT is expired ${JSON.stringify(payload)}`
    };
  }

  return {
    valid: true,
    payload
  }
}

/** Verify the session cookie set by setSessionJWT */
const parseJWTCookie = async (cookie) => {
  if (!cookie) return {};

  const parsed = JSON.parse(cookie);
  if (!parsed.token) {
    return {};
  }

  const {valid, error, payload} = await verifyJWT(parsed.token);
  if (valid) {
    return payload;
  }
  log.debug('parseJWTCookie: invalid token, ', error);
  return {};
};

/** Check for the three authorization mechanisms we support: cookie,
* authorization header, or jwt query parameter. */
const getAuthPayload = async (req) => {
  const token = (req.headers.authorization?.startsWith('Bearer ') &&
    req.headers.authorization.slice('Bearer '.length))
    || req.query.jwt;

  if (token) {
    const {valid, error, payload} = await verifyJWT(token);
    if (valid) {
      return payload;
    } else {
      log.debug('getAuthPayload, error verifying JWT:', error);
    }
  }

  if (req.cookies?.[TOKEN_COOKIE]) {
    return parseJWTCookie(req.cookies[TOKEN_COOKIE]);
  }
};


/** Get package info for the named package (e.g., @transitive-robotics/terminal)
 * from registry.
 */
const getPackageInfo = async (package) => {
  const localRegistry = `http://${process.env.TR_REGISTRY || 'registry:6000'}`;
  const host = process.env.TR_REGISTRY_IS_LOCAL ? localRegistry
    : 'https://registry.transitiverobotics.com';
  const response = await fetch(`${host}/${encodeURIComponent(package)}`);
  const json = await response.json();
  return json;
};

/** Given an object of the form {capability: {org_deviceId: heartbeat}} write
* it to Mongo's packages collection, where the homepage can read them.
* Throttled to run at most once a day.
*/
const updatePkgUsage = _.throttle(async (allHeartbeats) => {
    const packages = await Mongo.db.collection('packages');
    for (let capability in allHeartbeats) {
      const devices = allHeartbeats[capability];
      log.debug('updating usage for', capability)
      await packages.updateOne({_id: capability}, {$set: {usage: devices}});
    }
  }, 24 * 60 * 60 * 1000);

// ----------------------------------------------------------------------

const app = express();

/* log all requests when debugging */
// app.use((req, res, next) => {
//   log.debug(req.method, req.originalUrl);
//   next();
// });

app.use(express.static(path.join(cwd, 'public')));
app.use(cors(), express.static(path.join(cwd, 'dist')));

const capsRouter = express.Router();
app.use('/caps', capsRouter);

app.use(compression());

// Needs to come *after* capsRouter, to allow per-capability servers to parse
// the body when it arrives there.
app.use(express.json());


const addCapsRoutes = () => {
  log.debug('adding caps router');
  capsRouter.use(cookieParser());

  addSessions(capsRouter, 'tokenSessions', process.env.TR_CAPSESSION_SECRET);

  const requireToken = (req, res, next) => {
    log.debug('tokenSession', req.session);
    if (!req.session || !req.session.token) {
      res.status(401).end('Not authorized. You need to be logged in by token.');
    } else {
      next();
    }
  };

  /** Trades our token for a JWT with the permissions that were granted to
  this token when it was created. */
  capsRouter.post('/getJWTFromToken', express.json(), async (req, res) => {
    log.debug('tokenSession', req.session);

    log.debug('get JWT from simple access token', req.body);
    const token = asString(req.body.token);
    const org = asString(req.body.org);
    const password = asString(req.body.password);
    if (!token || !org || !password) {
      res.status(400).end('missing parameters');
      return;
    }

    const accounts = Mongo.db.collection('accounts');
    const account = await accounts.findOne({_id: org});
    if (!account) {
      log.info('invalid token');
      res.status(401).end('not authorized or invalid token');
      return;
    }

    // check token
    if (!account.capTokens[token]) {
      log.info('invalid token');
      res.status(401).end('not authorized or invalid token');
      return;
    }

    const permissions = account.capTokens[token];
    if (!safeEqual(password, permissions.password)) {
      log.info('wrong password');
      res.status(401).end('not authorized or invalid token');
      return;
    }
    delete permissions.password;

    const config = account.capTokens[token].config;
    delete account.capTokens[token].config;

    const payload = Object.assign({}, permissions, {
      id: org,
      userId: token,
      validity: 3600 * 24,
    });

    const json = {
      token: jwt.sign(payload, account.jwtSecret),
      config,
      tokenName: token
    };
    log.debug('responding with', json, 'and setting cookie', TOKEN_COOKIE);
    req.session.token = json.token;
    res.cookie(TOKEN_COOKIE, JSON.stringify(json)).json(json);
  });

  /** If the client already has a JWT, it can set it for the session here.
  * This will authenticate him for capability routes who can just check the
  * cookie. */
  capsRouter.post('/setSessionJWT', express.json(), async (req, res) => {
    // log.debug('setting session JWT', req.body);
    const {token} = req.body;
    res.cookie(TOKEN_COOKIE, JSON.stringify({token}))
      .json({msg: 'JWT set for session'});
  });

  /** http proxy for reverse proxying to web servers run by caps */
  const capsProxy = HttpProxy.createProxyServer({ xfwd: true });
  capsRouter.use('/:scope/:capName/:version', async (req, res, next) => {
    // construct docker container name from named cap and version
    // e.g., transitive-robotics.configuration-management.0.1.5-0.cloud_caps
    // (cloud_caps is the name of the docker network)
    const {scope, capName, version} = req.params;
    const host = `${scope}.${capName}.${version}.cloud_caps`;
    // log.debug('cookies', req.cookies, req.cookies[TOKEN_COOKIE]);

    const payload = await getAuthPayload(req);
    const headers = payload ? {'jwt-payload': JSON.stringify(payload)} : {};

    log.debug('proxying to', host);
    capsProxy.web(req, res, { target: `http://${host}:8085`, headers },
      (err) => {
        const msg = `${scope}/${capName}/${version} does not run a web server, ${
          JSON.stringify(err)}`;
        log.debug(msg);
        res.status(404).end(msg);
      }
    );
  });
};

/** Import JWK for Grafana auth */
const grafanaJWKPath = '/jwks/private.jwk';
let grafanaPrivateJWK;
fs.readFile(grafanaJWKPath, {encoding: 'utf8'},
  async (err, data) => {
    if (err) {
      log.warn(`Failed to load Grafana JWK from ${grafanaJWKPath}`);
      return;
    }

    let json;
    try {
      json = JSON.parse(data);
    } catch (e) {
      log.warn('Failed to parse Grafana JWK', data);
      return;
    }

    // must match the one used in ensure_certs/generate_jwks.js
    const algorithm = {
      name: 'ECDSA',
      namedCurve: 'P-384',
    };

    grafanaPrivateJWK = await crypto.subtle.importKey(
      'jwk', json, algorithm, false, ['sign']);
  });

/** A route that accepts a JWT and responds with a new JWT for Grafana, signed
 * with the system-wide JWKS, but with a payload that limits its autorization
 * to just that user and device. */
// app.get('/getGrafanaJWT', async (req, res) => {
app.get('/grafanaMQTTHistory/*', async (req, res) => {

  if (!grafanaPrivateJWK) {
    res.status(500).end('No JWK for Grafana, cannot generate JWTs');
    return;
  }

  const payload = await getAuthPayload(req);
  if (!payload) {
    res.status(401).end('Unable to verify provided JWT');
    return;
  }

  const token = jwt.sign({
      // user to log in: limits visible data to just this namespace of history
      sub: `${payload.id}/${payload.device}/${payload.capability}`,
      // role: 'Viewer',
      // orgs: [payload.id],
      // use same expiration as the provided JWT:
      exp: payload.iat + payload.validity,
    }, grafanaPrivateJWK, {algorithm: 'ES384'});

  const host = `http://grafana.${process.env.TR_HOST}`;
  const dashboard = 'd/mqtthistory/history'; // see /cloud/grafana/provisioning/files
  const params = new URLSearchParams();
  params.append('kiosk', true);
  params.append('var-subtopic', req.path.slice('/grafanaMQTTHistory/'.length));
  params.append('auth_token', token);

  // redirect to our Grafana instance with JWT auth enabled, using this token
  res.redirect(`${host}/${dashboard}?${params}`);
});


/** http proxy for reverse proxying to Grafana, doing authentication */
const grafanaRouter = express.Router();
const grafanaAuthProxy = HttpProxy.createProxyServer({
  xfwd: true,
  ws: true,
  // selfHandleResponse: true
});
// app.use('/grafana', grafanaRouter);

// grafanaAuthProxy.on('proxyRes', function (proxyRes, req, res) {
//   // res.cookie(TOKEN_COOKIE, JSON.stringify({token: req.query.jwt})); // #DEBUG
//   const cookiedRes = res.cookie(TOKEN_COOKIE, JSON.stringify({token: req.query.jwt}),
//     {secure: true, sameSite: 'None'}); // #DEBUG
//   proxyRes.pipe(cookiedRes);
//   // res.end();
// });

// grafanaRouter.use('/', async (req, res, next) => {
// app.use('/grafana', async (req, res, next) => {
//   // if (!payload) {
//   //   res.status(401).end('Missing jwt');
//   //   return;
//   // }

//   const headers = {};

//   // handle /login body
//   if (req.url.startsWith('/login')) {
//     /* log our user `id` in on Grafana (auth_proxy):
//     See https://grafana.com/docs/grafana/latest/setup-grafana/configure-access/configure-authentication/auth-proxy/
//     */
//     const payload = await getAuthPayload(req);
//     if (payload) {
//       // login via JWT
//       headers['x-webauth-user'] = payload.id;

//     } else if (req.body) {
//       // Regular login from UI: Manually check credentials using API. Not sure
//       // why this is necessary, but without this the login just hangs if
//       // auth_proxy is enabled.
//       const { user, password } = req.body;
//       if (user && password) {
//         // headers['x-webauth-user'] = user;
//         const result = await fetch(`http://${user}:${password}@grafana:3000/api/org`);
//         log.debug('api response', result);
//         if (result.ok) {
//           headers['x-webauth-user'] = user;
//         }
//       }
//     }
//   }

//   // #DEBUG
//   headers['x-webauth-user'] = 'admin';


//   log.debug('/grafana:', req.method, req.url, headers);
//   grafanaAuthProxy.web(req, res, { target: `http://grafana:3000`, headers },
//     (err) => {
//       const msg = `Unable to proxy to Grafana, is it running?`;
//       log.debug(msg);
//       res.status(404).end(msg);
//     }
//   );
// });

// ---------------------------------------------------------------------------
// Main Routes

/** Serve the js bundles of capabilities. _robot-agent is cloud+UI only (no
 * registry package exists for it), so its bundles are served from here. Only
 * expose the specific files clients fetch (dist bundles and package.json),
 * not the whole working directory (which contains certs). */
app.use('/running/@transitive-robotics/_robot-agent/dist',
  express.static(path.join(cwd, 'dist'), {index: false, dotfiles: 'ignore'}));

app.get('/running/@transitive-robotics/_robot-agent/package.json',
  (req, res) => res.sendFile(path.join(cwd, 'package.json')));

app.get('/running/:scope/:capName/*', (req, res) => {
  // log.debug(`getting ${req.path}`, req.query, req.params);
  const {scope, capName} = req.params;
  const {userId, deviceId} = req.query;
  const capability = `${scope}/${capName}`;
  const filePath = req.params[0]; // the part that matched the *
  const version = getVersion(userId, deviceId, scope, capName);
  log.debug(`${userId}/${deviceId} running ${scope}/${capName}: ${version}`);

  // determine which registry to redirect to
  const host = (scope == '@transitive-robotics' && !process.env.TR_REGISTRY_IS_LOCAL
    ? 'https://registry.transitiverobotics.com'
    : `//registry.${process.env.TR_HOST}`);
  const registryUrl = `${host}/-/custom/files/${capability}`;

  if (version) {
    // redirect to registry URL to fetch package files directly
    res.redirect(`${registryUrl}/${version}/${filePath}`);
  } else {
    if (req.query.deviceId == '_fleet') {
      // just serve latest from registry
      res.redirect(`${registryUrl}/latest/${filePath}`);
    } else {
      res.status(404).end('package not running on this device');
    }
  }
});
// test with:
// curl "data.homedesk:8000/bundle/health-monitoring/dist/health-monitoring-device.js?userId=qEmYn5tibovKgGvSm&deviceId=GbGa2ygqqz"

app.get('/availablePackages', async (req, res) => {
  // TODO: add authentication headers (once #84), npm token as Bearer
  res.set({'Access-Control-Allow-Origin': '*'});
  res.json(PackageMonitor.packages);
});

/* -------------------------------------------------------------------------
  Cloud Agent
*/

// After 1h of a robot not reporting a heartbeat we'll pause reporting its use to
// billing
const RUNNING_THRESHOLD = 1 * 60 * 60 * 1000;
// Time to wait before turning off unused capability containers:
const PRESERVE_CAPS_DOCKER_CONTAINERS_THRESHOLD = 5 * 60 * 60 * 1000 * 24;

/** given an account (object from DB), create the cookie payload string */
const createCookie = (account, impersonating = false) => JSON.stringify({
  user: account._id,
  robot_token: account.robotToken,
  verified: account.verified,
  has_payment_method: (
    Boolean(account?.stripeCustomer?.invoice_settings?.default_payment_method)
      || account?.stripeCustomer?.metadata?.collection_method == 'send_invoice'
  ),
  delinquent: Boolean(account?.stripeCustomer?.delinquent),
  free: account.free,
  balance: account?.stripeCustomer?.balance,
  balanceExpires: account?.balanceExpires,
  admin: account.admin || false,
  impersonating
});

/** Log the user of this request into the given account. */
const login = (req, res, {account, impersonating = false, redirect = '/'}) => {
  if (req.hostname.startsWith('localhost')) {
    delete req.session.cookie.domain;
  }
  // Write the verified username to the session to indicate logged in status
  req.session.user = account;
  const cookiedRes = res.cookie(COOKIE_NAME, createCookie(account, impersonating));
  if (!redirect) {
    cookiedRes.json({status: 'ok'});
  } else {
    cookiedRes.redirect(redirect);
  }
};

/** dummy capability just to forward general info about devices */
class _robotAgent extends Capability {

  runningPackages = {};
  // store for each device which versions of which packages it is running (speaking)
  devicePackageVersions = {};
  router = express.Router();
  hyperDXIngestionAPIKey = null;

  constructor() {
    super(async () => {
      // Subscribe to all messages and make sure that the named capabilities are
      // running.
      this.prefix = '/+/+/@transitive-robotics/_robot-agent/+';

      this.mqttSync.subscribe(`${this.prefix}/status/runningPackages`);
      this.mqttSync.subscribe(`${this.prefix}/status/heartbeat`);
      this.mqttSync.subscribe(`${this.prefix}/desiredPackages`);
      this.mqttSync.subscribe(`${this.prefix}/disabledPackages`);
      this.mqttSync.subscribe(`${this.prefix}/info`);

      this.mqttSync.publish('/+/+/+/+/+/billing/token');
      this.mqttSync.publish(`${this.prefix}/desiredPackages`, {atomic: true});
      this.mqttSync.publish(`${this.prefix}/disabledPackages`, {atomic: true});
      // a topic where we can publish a status back to agents
      this.mqttSync.publish(`${this.prefix}/cloudStatus`);
      // publish error counts per package
      this.mqttSync.publish(`${this.prefix}/status/logs/errorCount/+`);

      log.debug('resubscribing');
      this.data.subscribePathFlat(
        '/+orgId/+deviceId/@transitive-robotics/_robot-agent/+/status/runningPackages/+scope/+capName/+version',
        async (value, topic, matched, tags) => {
          if (!value) return;

          // Make sure the docker container for this cap is running
          const {orgId, deviceId, scope, capName, version} = matched;
          if (!this.isRunning(orgId, deviceId)) {
            log.debug('Device is not live', orgId, deviceId);
            return;
          }

          if (!matched.capName.startsWith('_')) {
            const name = `${scope}/${capName}`;
            const key = `${name}:${version}`;
            if (process.env.NODOCKER) {
              log.info('NODOCKER: not starting docker container for', key);
            } else {
              log.info('ensureRunning docker container for', key);
              docker.ensureRunning({name, version});
            }
          }

          // Report usage and get JWT right away since the capability on the
          // device may be waiting on it.
          const {billingUser, billingSecret} = await this.getBillingCreds(orgId);

          if (!billingSecret) {
            log.warn('Unable to record usage for', orgId, '(no billing secret)');
          } else {
            this.recordUsage({orgId, deviceId, scope, capName, version},
              {billingUser, billingSecret});
          }
        });

      this.mqttSync.waitForHeartbeatOnce(() => {
        this.updateAllSubscriptions();
        // report usage to billing every hour
        new CronJob('0 0 * * * *', this.updateAllSubscriptions.bind(this),
          null, true);

        // this.stopUnusedContainers(); // don't want to trigger usage report
        // check every day at midnight PST
        new CronJob('0 0 7 * * *', this.stopUnusedContainers.bind(this),
          null, true);
      });

      // migrate fleet config
      this.mqttSync.migrate([{
          topic: '/+/_fleet/@transitive-robotics/_robot-agent/+/config/updateHours',
          // topic: '/+/_fleet/@transitive-robotics/_robot-agent/+',
          newVersion: versionNS
        }], () => {
          log.debug('migrated fleet config');
        });

      // Check for ClickHouse integration
      if (process.env.CLICKHOUSE_ENABLED === 'true') {
        log.debug('ClickHouse integration enabled');
        try {
          await ClickHouse.init();
        } catch (e) {
          log.warn('ClickHouse not available?', e);
          return;
        }
        await ClickHouse.ensureDefaultPermissions();
        await ensureHyperDXAdminSetup();
        await ensureClickHouseMQTTHistoryUser();

        this.telemetry = new TelemetryService();
        this.telemetry.init().then(() => {
          this.ingestLogs();
          this.forwardMetricsToClickhouse();
        }).catch((error) => {
            log.error('Failed to initialize TelemetryService:', error);
          });

        // request storing of all heartbeats for 30 days
        this.mqttSync.requestHistoryStorage(
          '/+/+/@transitive-robotics/_robot-agent/+/status/heartbeat', 30);

      } else {
        log.debug('ClickHouse integration disabled');
      }
    });
  }

  /** Subscribe to log messages sent by robot agents and:
   * - publish updated error counts, per package
   * - forward them to HyperDX */
  ingestLogs() {
    log.debug('Subscribing to logs');
    this.mqtt.subscribe(`${this.prefix}/status/logs/live`);
    this.mqtt.subscribe(`${this.prefix}/status/logs/reset`);

    this.mqtt.on('message', (topic, message) => {
      const { organization, device, capability, version, sub } = parseMQTTTopic(topic);

      if (!device || !organization || capability != '@transitive-robotics/_robot-agent'
        || sub[0] != 'status' || sub[1] != 'logs') {
        // not for us
        return;
      }

      const prefixPath = [organization, device,
        '@transitive-robotics', '_robot-agent', version];

      if (sub[2] == 'reset') {
        log.debug('Resetting error counts');
        // This signifies the robot having rotated the logs, meaning that we should
        // reset the error counts for all packages (capabilities).
        this.mqttSync.data.forPathMatch([...prefixPath, 'status', 'logs',
            'errorCount', '+pkgScope', '+pkgName'],
          (currentCount, topic, { pkgScope, pkgName }) => {
            const pkgPath = [...prefixPath, 'status', 'logs', 'errorCount',
              pkgScope, pkgName];
            log.debug('Resetting error count for', pkgName);
            this.mqttSync.data.update(pkgPath, 0);
          });

      } else if (sub[2] == 'live') {

        // const logLines = message && tryJSONParse(message.toString());
        const jsonPayload = zlib.gunzipSync(message).toString();
        const logLines = tryJSONParse(jsonPayload);

        if (!Array.isArray(logLines)) {
          log.warn(`Received logs message that is not an array: ${message}`);
          return;
        }

        if (logLines.length === 0) {
          log.warn(`Received empty logs message for ${organization}/${device}`);
          return;
        }

        log.debug(`received ${logLines.length} log lines for ${device}`);

        // let the device know that we got it
        this.mqttSync.data.update(
          [...prefixPath, 'cloudStatus', 'lastLogTimestamp'], logLines.at(-1).timestamp);

        const packageLogs = _.groupBy(logLines, line => line.package);

        _.forEach(packageLogs, (logs, pkgName) => {
          const [scope, name] = pkgName.split('/');

          // update the error count
          const pkgPath = [...prefixPath, 'status', 'logs', 'errorCount',
            scope, name];

          const newErrors = (_.filter(logs, line => line.level == 'error')).length;
          const currentErrorCount = this.mqttSync.data.get(pkgPath);
          if (!currentErrorCount || newErrors > 0) {
            this.mqttSync.data.update(pkgPath, (currentErrorCount || 0) + newErrors);
          }

          // forward to ClickHouse
          this.telemetry.sendLogs(logs, organization, device, pkgName).catch(error => {
            log.error('Failed to forward logs to HyperDX:', error);
          });
        });
      }
    });
  }

  /** Subscribe metrics sent by robot agents and forward them to HyperDX */
  forwardMetricsToClickhouse() {
    log.debug('Subscribing to metrics');
    this.mqttSync.subscribe(`${this.prefix}/status/metrics`);

    this.data.subscribePath(
      '/+orgId/+deviceId/@transitive-robotics/_robot-agent/+/status/metrics',
      (metricsData, topic, { orgId, deviceId }) => {
        if (!metricsData) return;
        this.telemetry.sendMetrics(metricsData, orgId, deviceId)
          .catch(error => {
            log.error('Failed to forward metrics to HyperDX:', error);
          });
      }
    );
  }

  /** check whether the given device is running, i.e., had a recent heartbeat */
  isRunning(orgId, deviceId) {
    const agent = this.data.get(
      [orgId, deviceId, '@transitive-robotics', '_robot-agent']);
    const mergedAgent = mergeVersions(agent, 'status');
    const heartbeat = new Date(mergedAgent.status?.heartbeat || 0).getTime();
    return (heartbeat > Date.now() - RUNNING_THRESHOLD);
  }

  /** Get the version (string) of the agent running on the given device. */
  getAgentVersion(orgId, deviceId) {
    const agentData = this.data.get(
      [orgId, deviceId, '@transitive-robotics', '_robot-agent']);
    const latestVersion = Object.keys(agentData).sort(versionCompare).at(-1);
    return latestVersion;
  };

  /** get latest version status for all devices in org */
  getLatest(orgId, field = 'status') {
    const org = this.data.get([orgId]);
    // for each device, mergeVersions of _robot-agent
    const devices = {};
    _.each(org, (device, deviceId) => {
      if (deviceId.startsWith('_')) return; // not a device
      const versions = device['@transitive-robotics']['_robot-agent'];
      const merged = mergeVersions(versions, field);
      if (!merged[field]) {
        log.warn(`No ${field} for device ${orgId}/${deviceId}:`, merged);
        return;
      }
      devices[deviceId] = merged[field];
    });
    return devices;
  }

  /** get latest version status for all devices in org */
  getStatus(orgId) {
    return this.getLatest(orgId, 'status');
  }


  /** Given an org id, get the billing user and secret */
  async getBillingCreds(orgId) {

    // for self-hosting: username and JWT secret from transitiverobotics.com
    // (not the local org's secret).
    const {TR_BILLING_USER, TR_BILLING_SECRET} = process.env;
    if (TR_BILLING_USER && TR_BILLING_SECRET) {
      return {billingUser: TR_BILLING_USER, billingSecret : TR_BILLING_SECRET};
    }

    // Get secret to use to sign usage record. We allow overriding this for
    // self-hosting, where this needs to be set to a secret from
    // transitiverobotics.com (not the local org's secret).
    const account =
      await Mongo.db.collection('accounts').findOne({_id: orgId});
    const billingSecret = account?.jwtSecret;

    return {billingUser: orgId, billingSecret};
  }


  /** Report usage to the billing portal, and retrieve back a JWT that the cap
  * on this device can use to start. Publish it in mqtt. */
  async recordUsage({orgId, deviceId, scope, capName, version},
    {billingUser, billingSecret}) {

    const capability = `${scope}/${capName}`;
    const ns = [orgId, deviceId, scope, capName, version];

    // log.debug(`updateSubscriptions: cap ${capability} is running`);
    const params = new URLSearchParams({
      jwt: jwt.sign({orgId, deviceId, capability}, billingSecret),
      host: process.env.TR_HOST  // for bookkeeping
    });

    try {
      const response = await fetch(
        `${BILLING_SERVICE}/v1/record/${billingUser}?${params}`
      );

      const json = await response.json();
      if (json.ok) {
        // got token, share with device
        log.debug(`got token for /${ns.join('/')}`);
        this.data.update([...ns, 'billing', 'token'], json.token);

      } else {
        log.warn(`failed to get token for`, ns, json.error);

        // Move cap from desiredPackages to disabledPackages if it cost money
        const pkg = await getPackageInfo(`${scope}/${capName}`);
        if (pkg.transitiverobotics.price) {
          // figure out which version the device is running, make the change there
          let agentVersion = '0.0.0';
          this.data.forPathMatch([orgId, deviceId, '@transitive-robotics',
              '_robot-agent', '+version', 'status', 'heartbeat'],
            (value, topic, {version}) => {
              value && (versionCompare(version, agentVersion) > 0) &&
                (agentVersion = version);
            });
          const agentNS = [orgId, deviceId, '@transitive-robotics',
            '_robot-agent', agentVersion];

          const desired = clone(
            this.data.get([...agentNS, 'desiredPackages']) || {});
          delete desired?.[scope]?.[capName];

          const disabled = clone(
            this.data.get([...agentNS, 'disabledPackages']) || {});
          disabled[scope] ||= {};
          disabled[scope][capName] = true;

          log.debug('updating', {desired, disabled, ns});
          this.data.update([...agentNS, 'desiredPackages'], desired);
          this.data.update([...agentNS, 'disabledPackages'], disabled);
        }
      }
    } catch (e) {
      log.warn(`failed to record usage for`, ns, e);
    }
  }

  async createBillingUser({orgId}) {
    const {billingUser, billingSecret} = await this.getBillingCreds(orgId);
    log.debug({billingUser, billingSecret});

    const params = new URLSearchParams({
      jwt: jwt.sign({orgId}, billingSecret),
      host: process.env.TR_HOST  // for bookkeeping
    });

    try {
      const response = await fetch(
        `${BILLING_SERVICE}/v1/create/${billingUser}?${params}`);

      const json = await response.json();
      if (!json.ok) {
        log.warn(`failed to create billing user for ${orgId}`, json.error);
      }
    } catch (e) {
      log.warn(`failed to create billing user for ${orgId}`, e);
    }
  }


  /** Ensure the usage of all active devices' capabilities is recorded with the
  * billing service. */
  async updateAllSubscriptions() {

    const running = this.data.filter(['+', '+', '@transitive-robotics',
      '_robot-agent', '+', 'status', 'runningPackages']);
    // log.debug('updateSubscriptions, running', JSON.stringify(running, true, 2));

    _.forEach(running, async (orgRunning, orgId) => {

      const {billingUser, billingSecret} = await this.getBillingCreds(orgId);
      if (!billingSecret) {
        log.warn('Unable to record usage for', orgId, '(no billing secret)');
        return;
      }

      _.forEach(orgRunning, (deviceRunning, deviceId) => {

        // Remove any by robots that have been offline for more than
        // a threshold
        if (!this.isRunning(orgId, deviceId)) return;

        const allVersions = deviceRunning['@transitive-robotics']['_robot-agent'];
        const merged = mergeVersions(allVersions, 'status/runningPackages');
        const pkgRunning = merged.status.runningPackages;

        log.debug(`running packages, ${orgId}/${deviceId}:`,
          JSON.stringify(pkgRunning, null, 2));

        _.forEach(pkgRunning, (scopeRunning, scope) => {
          _.forEach(scopeRunning, async (capRunning, capName) => {
            const version = _.findKey(capRunning, Boolean);
            if (version) {
              // version is running
              await this.recordUsage({orgId, deviceId, scope, capName, version},
                {billingUser, billingSecret});
            }
          });
        });
      });;
    });
  }

  /** Stop cloud docker containers for capabilities that haven't been used in a
    while. Test by manually starting unused containers from front-end:
    fetch('/@transitive-robotics/_robot-agent/admin/startCloudCap/@transitive-robotics%2Fremote-teleop/0.19.3')
    */
  async stopUnusedContainers() {
    if (process.env.NODOCKER) {
      log.info('NODOCKER: not stopping unused docker containers');
      return;
    }
    log.info('Checking for unused containers');

    // flattens to list of container names, removing leadning @ and replacing / with .
    const capabilitiesInUse = this.getCapabilitiesInUse();

    log.info('Capabilities in use', capabilitiesInUse);
    const capabilityContainers = await docker.listCapabilityContainers();
    // log.info('Running capability containers', capabilityContainers.map(c => c.Names));

    const capabilities = {}; // map capability names to list of running versions
    capabilityContainers.map(c => c.Names[0]).forEach(containerName => {
      // remove leading /, split name and version from containerName, e.g.
      // transitive-robotics.terminal.0.1.5,
      const [scope, name, ...versionParts] = containerName.slice(1).split('.');
      const capability = [scope, name].join('.')
      capabilities[capability] ||= [];
      capabilities[capability].push(versionParts.join('.'));
    });

    log.info('Running capability versions', capabilities);

    _.forEach(capabilities, (versions, containerName) => {
      // sort by version and remove latest (which we always want to keep running)
      versions.sort(versionCompare).pop();
      const [scope, name] = containerName.split('.');

      _.forEach(versions, version => {
        if (capabilitiesInUse[`@${scope}`]?.[name]?.[version]){
          log.debug(`stopUnusedContainers: still in use, not stopping ${containerName}.${version}`);
        } else {
          log.info(`Stopping ${containerName}.${version} not in use by any device`);
          docker.stop({ name: `${containerName}`, version});
        }
      });
    });
  }

  /** Get last capabilities used by devices which have sent a heartbeat recently */
  getCapabilitiesInUse() {
    const capabilities = {};
    const allHeartbeats = {}; // per capability: list of all devices w/ heartbeats

    _.forEach(this.data.get(), (orgData, orgId) => {
      const devicesStatus = this.getStatus(orgId);

      _.forEach(devicesStatus, (status, deviceId) => {
        const heartbeat = new Date(status.heartbeat || 0).getTime();

        forMatchIterator(status, ['runningPackages', '+scope', '+capName', '+version'],
          (value, topic, {scope, capName, version}) => {
            if (!value) return;

            const cap = `${scope}/${capName}`;
            allHeartbeats[cap] ||= {};
            allHeartbeats[cap][`${orgId}/${deviceId}`] = heartbeat;

            // If device's heartbeat is old, don't consider its capabilities in use
            if (heartbeat < (Date.now() - PRESERVE_CAPS_DOCKER_CONTAINERS_THRESHOLD))
              return;

            _.set(capabilities, [scope, capName, version], true);
          });
      });
    });

    updatePkgUsage(allHeartbeats);

    return capabilities;
  }

  /** get list of all packages running on a device, incl. their versions */
  getDevicePackages(organization, device) {
    // return this.devicePackageVersions[organization][device] || {};
    const agentObj = this.data.get([
      organization, device, '@transitive-robotics', '_robot-agent']);
    const status = mergeVersions(agentObj, 'status').status;
    return status?.runningPackages;
  }

  /** get the latest version of the named capability running on any device
  by the given organziation */
  getLatestRunningVersion(organization, scope, capName) {
    const latestRunning = this.getLatestRunningVersions(organization);
    return latestRunning[scope][capName];
  }

  /** get the latest running version of each package run by this org */
  getLatestRunningVersions(organization) {
    const runningPackages = {};
    const org = this.data.get([organization]);

    // for each device, mergeVersions of _robot-agent, then get running
    _.each(org, (device, deviceId) => {
      const versions = device['@transitive-robotics']['_robot-agent'];
      const merged = mergeVersions(versions, 'status');
      if (!merged.status) {
        log.warn(`no status for device ${organization}/${deviceId}:`, merged);
        return;
      }
      const running = merged.status.runningPackages;

      forMatchIterator(running, ['+scope', '+capName', '+version'],
        (value, topic, {scope, capName, version}) => {
          // if (!value) return;
          // only set version if greater than last one found
          const current = _.get(runningPackages, [scope, capName]);
          (!current || versionCompare(current, version) <= 0) &&
            _.set(runningPackages, [scope, capName], version);
        });
    });

    // this.data.forPathMatch([organization, '+device',
    //     '@transitive-robotics', '_robot-agent', '+', 'status',
    //     'runningPackages', '+scope', '+capName', '+version'],
    //   (value, topic, {agentVersion, scope, capName, version}) => {
    //     value && _.set(runningPackages, [scope, capName], version);
    //   });
    return runningPackages;
  }

  /** define routes for this app */
  addRoutes() {

    this.router.use(express.json());

    addSessions(this.router, 'sessions', process.env.TR_SESSION_SECRET);

    this.router.get('/test', requireLogin, async (req, res) => {
      req.session.count = (req.session.count || 0) + 1;
      console.log(req.session);
      res.json({msg: 'ok', session: req.session,
        mongo: Mongo.db.databaseName});
    });

    /** Login with password */
    this.router.post('/login', async (req, res) => {
      log.debug('/login:', req.body.name);

      const fail = (error) =>
        res.clearCookie(COOKIE_NAME).status(401).json({error, ok: false});

      const name = asString(req.body.name);
      const password = asString(req.body.password);
      if (!name || !password) {
        log.debug('missing credentials', req.body);
        return fail('no account name or password given');
        // on purpose not disclosing that the account doesn't exist
      }

      const accounts = Mongo.db.collection('accounts');
      const account = await accounts.findOne({_id: name});
      if (!account) {
        log.info('no such account', req.body.name);
        return fail('invalid credentials');
        // on purpose not disclosing that the account doesn't exist
      }

      const valid = await bcrypt.compare(req.body.password, account.bcryptPassword);
      if (!valid) {
        log.info('wrong password for account', req.body.name);
        return fail('invalid credentials');
      }

      login(req, res, {account, redirect: false});
    });

    /** Dynamically configure and run openid middleware for specified org */
    this.router.use('/openid/:orgId', async (req, res, next) => {

      const fail = (error) =>
        res.clearCookie(COOKIE_NAME).status(401).json({error, ok: false});

      if (!req.params.orgId) {
        return fail('OpenId: no org specified');
      }

      const accounts = Mongo.db.collection('accounts');
      const account = await accounts.findOne({_id: req.params.orgId});
      if (!account) {
        log.info('OpenId: no such account', req.params.orgId);
        return fail('No such account or OpenId not enabled');
        // on purpose not disclosing that the account doesn't exist
      }

      if (!account?.openId?.clientId || !account?.openId?.domain) {
        log.info('OpenId login not permitted by account', req.params.orgId);
        return fail('No such account or OpenId not enabled');
        // on purpose not disclosing that the account exists
      }

      const ensureHTTPs = (url) =>
        url.startsWith('https://') ? url : `https://${url}`;

      const config = {
        authRequired: false,
        auth0Logout: true,
        baseURL: `${httpProtocol}portal.${process.env.TR_HOST}/@transitive-robotics/_robot-agent/openid/${req.params.orgId}`,
        clientID: account.openId.clientId,
        issuerBaseURL: ensureHTTPs(account.openId.domain),
        secret: account.openId.secret,
        routes: {
          // callback: '/auth0/callback',
          // login: '/auth0/login',
          // logout: '/auth0/logout'
        },
      };

      const authMiddleware = auth(config);
      authMiddleware(req, res, () => {
        log.debug('logged in?', req.oidc.isAuthenticated());
        if (req.oidc.isAuthenticated()) {
          log.debug('openid profile', req.oidc.user);
          // log the openid user into the given account
          login(req, res, {account});
        } else {
          // res.redirect(`${config.baseURL}/login`);
          res.send(`Not logged in. Go to: ${config.baseURL}/login`);
        }
      });
    });

    if (process.env.TR_GOOGLE_SIGNIN_CLIENTID &&
        process.env.TR_GOOGLE_SIGNIN_SECRET
    ) {
      // Google doesn't allow .local domains as callback for OpenID, so in dev
      // we need to use localhost:9000, and also use that for testing.
      const host = tryJSONParse(process.env.PRODUCTION) ?
        `https://portal.${process.env.TR_HOST}` : 'http://localhost:9000';

      // See options here:
      // https://auth0.github.io/express-openid-connect/interfaces/ConfigParams.html
      const authConfig = {
        authRequired: false,
        auth0Logout: true,
        baseURL: `${host}/@transitive-robotics/_robot-agent/google-login`,
        clientID: process.env.TR_GOOGLE_SIGNIN_CLIENTID,
        issuerBaseURL: 'https://accounts.google.com/',
        secret: process.env.TR_GOOGLE_SIGNIN_SECRET,
        transactionCookie: {
          sameSite: 'Strict'
        },
      };

      this.router.use('/google-login', auth(authConfig));

      this.router.get('/google-login', async (req, res) => {
        if (req.oidc.isAuthenticated()) {
          log.debug('google openid profile', req.oidc.user);

          const accounts = Mongo.db.collection('accounts');

          // See https://developers.google.com/identity/openid-connect/openid-connect#hd-param
          if (req.oidc.user.hd) {
            // it's a workspace account (not gmail/googlemail)
            const account = await accounts.findOne({
              googleDomain: req.oidc.user.hd
            });
            if (account) {
              // log into that account
              login(req, res, {account});

            } else {

              const accountByEmail = await accounts.findOne({
                verified: req.oidc.user.email
              });

              if (accountByEmail) {
                login(req, res, {account: accountByEmail});
              } else {
                // create account, automatically named by domain
                const name = req.oidc.user.hd.replace(/\./g, '_');
                const newAccount = await createAccount({
                  name,
                  verified: req.oidc.user.email,
                });

                // already verified: create billing account
                await this.createBillingUser({orgId: name});
                login(req, res, {account: newAccount});
              }

            }
          } else {
            // it is a gmail account

            // find existing or create new account

            const accountByEmail = await accounts.findOne({
              verified: req.oidc.user.email
            });

            if (accountByEmail) {
              login(req, res, {account: accountByEmail});
            } else {
              // create account, automatically named by email username
              const name = req.oidc.user.email.split('@')[0]
                  .replace(/[^a-zA-Z0-9_]/g, '_');
              const newAccount = await createAccount({
                name,
                verified: req.oidc.user.email,
              });

              // already verified: create billing account
              await this.createBillingUser({orgId: name});
              login(req, res, {account: newAccount});
            }

          }
        } else {
          // not logged in
          res.redirect('/');
        }
      });
    }

    /** Called by client to refresh the session cookie */
    this.router.get('/refresh', requireLogin, async (req, res) => {
      // log.debug('refresh');

      const fail = (error) =>
        res.clearCookie(COOKIE_NAME).status(401).json({error, ok: false});

      const accounts = Mongo.db.collection('accounts');
      const account = await accounts.findOne({_id: req.session.user._id});
      if (!account) {
        log.info('no account for user', req.session.user._id);
        return fail('invalid session');
      }

      login(req, res, {
        account,
        impersonating: Boolean(req.session.originalUser),
        redirect: false
      });
    });


    this.router.post('/logout', async (req, res, next) => {
      log.debug('logout', req.session.user);
      req.session.user = null
      req.session.save((err) => {
        if (err) next(err);
        req.session.regenerate((err) => {
          if (err) next(err);
          res.clearCookie(COOKIE_NAME).json({status: 'ok'});
        });
      })
    });


    this.router.post('/register', async (req, res) => {
      log.debug('register', req.body);

      const fail = (error) =>
        res.clearCookie(COOKIE_NAME).status(401).json({error, ok: false});

      const name = asString(req.body.name);
      const password = asString(req.body.password);
      const email = asString(req.body.email);
      if (!name || !password || !email) {
        log.debug('missing credentials', req.body);
        return fail('missing username, password, or email');
      }

      const accounts = Mongo.db.collection('accounts');
      const account = await accounts.findOne({_id: name});
      if (account) {
        log.warn('account already exists', req.body.name);
        return fail('account already exists');
      }

      // sanitize request and create account
      createAccount({name, password, email},
        (err, account) => {
          if (err) {
            return fail('account already exists');
          } else {
            sendVerificationEmail(name);
            login(req, res, {account, redirect: false});
          }
        });
    });

    this.router.get('/verify', async (req, res) => {
      log.debug('verify', req.query);

      const id = asString(req.query.id);
      const code = asString(req.query.code);

      const fail = (error) => {
        log.debug(error);
        return res.status(400).send(error);
      }

      if (!id || !code) {
        return fail('missing id or code');
      }

      const {error, account} = await verifyCode(id, code);
      if (error) return fail(error);

      // already create billing account
      await this.createBillingUser({orgId: id});

      // req.session.user = account; // also log in, in case logged out
      // res.cookie(COOKIE_NAME, JSON.stringify({
      //     user: id,
      //     verified: account.email,
      //     robot_token: account.robotToken
      //   })).redirect(`/#msg=verificationSuccessful`);
      // also log in, in case logged out
      login(req, res, {account, redirect: '/#msg=verificationSuccessful'});
    });

    // -- Support for forgotten login/password
    this.router.post('/forgot', async (req, res) => {
      log.debug('forgot', req.body);

      const fail = (error) =>
        res.clearCookie(COOKIE_NAME).status(401).json({error, ok: false});

      const email = asString(req.body.email);
      if (!email) {
        log.debug('missing email', req.body);
        return fail('missing email');
      }

      const accounts = Mongo.db.collection('accounts');
      const account = await accounts.findOne({verified: email});
      if (!account) {
        log.warn('no account for', req.body.email);
        return fail('no such account');
      }

      sendResetPasswordEmail(account);
      res.json({status: 'ok'});
    });

    this.router.post('/reset', async (req, res) => {
      log.debug('reset', req.body);

      const name = asString(req.body.name);
      const code = asString(req.body.code);
      const password = asString(req.body.password);

      const fail = (error) => {
        log.debug(error);
        return res.status(400).json({error, ok: false});
      }

      if (!password) {
        return fail('no password given');
      }

      if (!name || !code) {
        return fail('missing username or code');
      }

      const accounts = Mongo.db.collection('accounts');
      const account = await accounts.findOne({_id: name});
      if (!account) {
        log.warn('no account for', name);
        return fail('no such account');
      }

      if (!account.reset?.code) {
        log.warn('This account has not requested a reset', name);
        return fail('Invalid reset request');
      }

      if (!safeEqual(String(account.reset.code), code)) {
        log.warn('Invalid reset code', name, code);
        return fail('Invalid reset code');
      }

      if (Date.now() > account.reset.sent + RESET_VALIDITY) {
        log.warn('Reset code ios expired', name, code);
        return fail('Reset code is expired');
      }

      changePassword(name, password, (err) => {
        if (err) return fail(err);
        res.json({status: 'ok'});
      });
    });
    // --

    this.router.post('/getJWT', requireLogin, async (req, res) => {
      // log.debug('get JWT token', req.body);

      const accounts = Mongo.db.collection('accounts');
      const account = await accounts.findOne({_id: req.session.user._id});

      if (!account.jwtSecret) {
        res.status(400).end(JSON.stringify({
          error: 'No JWT secret. Has the account not been activated yet?'}));
        return;
      }

      // verify that payload matches logged in user
      if (req.body.id !== req.session.user._id) {
        log.warn(`User ${req.session.user._id} tried to get a JWT for ${req.body.id}!`);
        res.status(400).end(JSON.stringify({error: 'Not authorized'}));
        return;
      }

      const token = jwt.sign(req.body, account.jwtSecret);
      // log.debug('responding with', {token});
      res.json({token});
    });

    /** Create a token for a standalone page to access a capability. These tokens
     * can be revoked from the Security page (see DELETE route below). */
    this.router.post('/createCapsToken', requireLogin, async (req, res) => {
      log.debug('createCapsToken', req.body);
      if (!req.body.jwt) {
        res.status(400).end('missing jwt');
        return;
      }

      if (!req.body.tokenName) {
        res.status(400).end('missing tokenName');
        return;
      }

      if (!req.body.password) {
        res.status(400).end('missing password');
        return;
      }

      const accounts = Mongo.db.collection('accounts');
      const account = await accounts.findOne({_id: req.session.user._id});
      let payload;
      try {
        payload = await jwt.verify(req.body.jwt, account.jwtSecret);
      } catch (e) {
        res.status(401).json({});
        return;
      }

      // add to account
      log.debug(payload);
      delete payload.id;
      delete payload.validity;
      delete payload.iat;
      payload.password = req.body.password;
      payload.config = req.body.config;
      const modifier = {[`capTokens.${req.body.tokenName}`]: payload};
      const updateResult = await accounts.updateOne(
        {_id: req.session.user._id}, {$set: modifier});
      log.debug({updateResult});

      res.json({});
    });

    /** revoke the caps token */
    this.router.delete('/capsToken/:tokenName', requireLogin, async (req, res) => {
      log.debug('delete capsToken');
      if (!req.params.tokenName) {
        res.status(400).end('missing tokenName');
        return;
      }

      const unset = {};
      unset[`capTokens.${req.params.tokenName}`] = 1;
      const accounts = Mongo.db.collection('accounts');
      const updateResult = await accounts.updateOne(
        {_id: req.session.user._id}, {$unset: unset});
      log.debug({updateResult});

      // TODO: also terminate all active token sessions with this token.
      // This is not easy, since users store the JWT in their cookie and use
      // that without first checking the session. Also, the session store only
      // contains the token name in the JSON.stringified `session` field (as
      // userId).

      res.json({});
    });

    // update a cap-token config
    this.router.post('/capsToken/:tokenName', requireLogin, async (req, res) => {
      if (!req.params.tokenName) {
        res.status(400).end('missing tokenName');
        return;
      }

      const config = req.body?.config
      if (!config) {
        res.status(400).end('missing config');
        return;
      }

      log.debug('update config for capsToken', req.params.tokenName, config);

      const set = {};
      set[`capTokens.${req.params.tokenName}.config`] = config;
      const accounts = Mongo.db.collection('accounts');
      const updateResult = await accounts.updateOne(
        {_id: req.session.user._id}, {$set: set});
      log.debug({updateResult});
      res.json({});
    });


    this.router.get('/runningPackages', requireLogin, async (req, res) => {
      res.json(this.getLatestRunningVersions(req.session.user._id));
    });

    this.router.get('/capabilitiesInUse', requireAdmin, async (req, res) => {
      res.json(this.getCapabilitiesInUse());
    });

    /** Route to provide the details needed for the Security page */
    this.router.get('/security', requireLogin, async (req, res) => {
      log.debug('get profile/security data for', req.session.user._id);

      if (process.env.CLICKHOUSE_ENABLED) {
        const accountsCollection = Mongo.db.collection('accounts');
        const { user, password } = await ClickHouse
            .ensureClickHouseOrgUser(req.session.user._id, accountsCollection);
        await ensureHyperDXOrgSetup(req.session.user._id, user, password);
      }

      const accounts = Mongo.db.collection('accounts');
      const account = await accounts.findOne({_id: req.session.user._id});

      for (let token in account.capTokens) {
        delete account.capTokens[token].password;
      }

      // Build ClickHouse play URL with embedded credentials
      let clickhousePlayUrl = `${httpProtocol}clickhouse.${process.env.TR_HOST}/play`;
      if (account.clickhouseCredentials) {
        const params = new URLSearchParams(account.clickhouseCredentials);
        clickhousePlayUrl += `?${params.toString()}`;
      }

      const response = {
        jwtSecret: account.jwtSecret,
        capTokens: account.capTokens || {},
        cap_usage: account.cap_usage || {},
        openId: account.openId || {},
        clickhouseCredentials: {
          ...account.clickhouseCredentials || {},
          url: clickhousePlayUrl
        },
        grafanaCredentials: {
          user: account._id,
          password: account.grafanaPassword,
          url: `${httpProtocol}grafana.${process.env.TR_HOST}/`
        },
        hyperDXCredentials: {
          ...account.hyperdxCredentials || {},
          url: `${httpProtocol}hyperdx.${process.env.TR_HOST}/login`
        }
      };

      if (account.googleDomain) {
        response.googleDomain = account.googleDomain instanceof Array
          ? account.googleDomain.join(',')
          : account.googleDomain;
      }

      res.json(response);
    });

    /** Route used to update some of the details on the Security page. */
    this.router.post('/security', requireLogin, async (req, res) => {

      if (!req.session.user._id) {
        res.status(401).end('not authorized');
        return;
      }

      const $set = {}
      const googleDomain = asString(req.body.googleDomain);
      if (googleDomain != undefined) {
        $set.googleDomain = googleDomain.split(',').map(domain => domain.trim());
      }

      const accounts = Mongo.db.collection('accounts');

      if (req.body.openId != undefined) {
        // only accept a plain object here; strings/arrays would end up stored
        // in the account document and could break later lookups
        if (typeof req.body.openId !== 'object' || req.body.openId === null
            || Array.isArray(req.body.openId)) {
          res.status(400).json({error: 'invalid openId'});
          return;
        }
        $set.openId = req.body.openId;
        const account = await accounts.findOne({_id: req.session.user._id});
        if (!account.openId?.secret) {
          // generate an openId secret for this account
          $set.openId.secret = getRandomId(32);
        }
      }

      // log.debug('POST /security', req.body, $set);
      const result = await accounts.updateOne({_id: req.session.user._id}, {
        $set
      });

      res.json({status: 'ok', result});
    });

    /** route to change password for other services like ClickHouse and HyperDX */
    this.router.post('/changeServicePassword/:service', requireLogin, async (req, res) => {
      const user = req.session.user._id;
      const service = req.params.service;
      const newPassword = req.body?.newPassword;

      log.debug(`change password for user ${user} in service ${service}`);
      if (!user) {
        res.status(401).json({error: 'not authorized'});
        return;
      }

      if (!newPassword) {
        res.status(400).json({error: 'newPassword is required'});
        return;
      }

      if (!process.env.CLICKHOUSE_ENABLED) {
        res.status(400).json({error: 'ClickHouse is not enabled'});
        return;
      }

      if (!changeServicePassword[service]) {
        res.status(400).json({error: `Unknown service ${service}`});
        return;
      }

      try {
        await changeServicePassword[service](user, newPassword);
        res.json({status: 'ok'});
      } catch (error) {
        log.error(`Failed to change %{service} password:`, error);
        res.status(500).json({error: error.message});
      }
    });

    // Admin tools

    this.router.post('/admin/impersonate', requireAdmin, async (req, res) => {
      log.debug('impersonate', req.body);

      const fail = (error) => {
        log.debug('/impersonate, fail:', error);
        return res.clearCookie(COOKIE_NAME).status(401).json({error, ok: false});
      }

      const name = asString(req.body.name);
      if (!name) {
        return fail('no account name given');
      }

      const accounts = Mongo.db.collection('accounts');
      const account = await accounts.findOne({_id: name});
      if (!account) {
        return fail('no such account', req.body.name);
      }

      // Write the verified username to the session to indicate logged in status
      req.session.originalUser = req.session.user;
      req.session.user = account;
      res.cookie(COOKIE_NAME, createCookie(account, true)).json({status: 'ok'});
    });

    this.router.get('/admin/deimpersonate', requireLogin, async (req, res) => {
      log.debug('deimpersonate');

      const fail = (error) => {
        log.debug('/deimpersonate, fail:', error);
        return res.clearCookie(COOKIE_NAME).status(401).json({error, ok: false});
      }

      if (!req.session.originalUser) {
        return fail('not impersonating');
      }

      req.session.user = req.session.originalUser;
      delete req.session.originalUser;
      res.cookie(COOKIE_NAME, createCookie(req.session.user)).json({status: 'ok'});
    });

    /** get list of users */
    this.router.get('/admin/getUsers', requireAdmin, async (req, res) => {
      const accounts = Mongo.db.collection('accounts');
      const users = await accounts.find({_id: {$ne: 'bot'}}, {
          projection: {
            _id: 1,
            verified: 1,
            created: 1,
            free: 1,
            // balanceExpires: 1,
            stripeCustomer: {
              id: 1,
              balance: 1,
              delinquent: 1,
              invoice_settings: {
                default_payment_method: 1
              }
            }
          }}).toArray();

      const heartbeats = {};
      // get latest heartbeats for all devices
      this.data.forPathMatch(['+orgId', '+deviceId', '@transitive-robotics',
          '_robot-agent', '+version', 'status', 'heartbeat'],
        (value, topic, {orgId, deviceId, version}) => {
          heartbeats[orgId] ||= {};
          heartbeats[orgId][deviceId] = value;
        });

      res.json({users, heartbeats});
    });

    this.router.get('/admin/startCloudCap/:name/:version', requireAdmin,
      (req, res) => {
        docker.ensureRunning(req.params);
        log.debug('manually starting cloud cap for', req.params);
        res.json({});
      });

    this.router.get('/admin/createBillingUser/:orgId', requireAdmin,
      async (req, res) => {
        await this.createBillingUser({orgId: req.params.orgId});
        res.json({});
      });

    this.router.get('/admin/setLogLevel', requireAdmin, (req, res) => {
      if (!req.query.level) {
        res.status(400).end('missing level');
      } else {
        log.setLevel(req.query.level);
        const msg = `Set log level to ${req.query.level}`;
        console.log(msg);
        res.end(msg);
      }
    });


    /* JWT-secured API, intended for back-end use by power users */

    /** A simple echo end point to allow health check on API itself */
    this.router.get('/api/v1/api-status', (req, res) => {
      res.json({timestamp: Date.now()});
    });

    /** list capabilities running on the given device */
    this.router.get('/api/v1/running/:deviceId', requireJWT, (req, res) => {
      const {deviceId} = req.params;
      res.json(this.getDevicePackages(req.jwtSession.userId, deviceId));
    });

    /** list devices and the capabilities they are running */
    this.router.get('/api/v1/running/', requireJWT, (req, res) => {
      const statuses = this.getStatus(req.jwtSession.userId);
      res.json(_.mapValues(statuses, s => s.runningPackages));
    });

    /** get heartbeats of all devices */
    this.router.get('/api/v1/heartbeats/', requireJWT, (req, res) => {
      const statuses = this.getStatus(req.jwtSession.userId);
      res.json(_.mapValues(statuses, s => s.heartbeat));
    });

    /** get status of all devices */
    this.router.get('/api/v1/status/', requireJWT, (req, res) => {
      res.json(this.getStatus(req.jwtSession.userId));
    });

    this.router.get('/api/v1/info/', requireJWT, (req, res) => {
      res.json(this.getLatest(req.jwtSession.userId, 'info'));
    });

    /** Call agent command on device, provide `{payload}` for arguments*/
    this.router.post('/api/v1/rpc/:deviceId/:command', requireJWT, async (req, res) => {
      const {deviceId, command} = req.params;
      const orgId = req.jwtSession.userId;
      const agentVersion = this.getAgentVersion(orgId, deviceId);
      log.debug(`API, calling rpc ${command} with payload`, req.body || {});
      const result = await this.mqttSync.call(
        `/${orgId}/${deviceId}/@transitive-robotics/_robot-agent/${agentVersion}/rpc/${command}`,
        req.body || {});
      res.json({result});
    });
  }
};

/** ---------------------------------------------------------------------------
  MAIN
*/
log.info('Starting cloud app');
let robotAgent
Mongo.init(() => {
  robotAgent = new _robotAgent();
  // let robot agent capability handle it's own sub-path; enable the same for all
  // other, regular, capabilities as well?
  app.use('/@transitive-robotics/_robot-agent', robotAgent.router);

  // routes used during the installation process of a new robot
  app.use('/install', installRouter);

  // to allow client-side routing:
  app.use('/*', (req, res) => {
    // not working yet; trying to force redirect to portal.TR_HOST
    // log.debug('*', req.hostname);
    // if (!req.hostname.endsWith(process.env.TR_HOST)) {
    //   res.redirect(`http://portal.${process.env.TR_HOST}`);
    //   return;
    // }
    res.sendFile(path.join(cwd, 'public', 'index.html'));
  });

  const server = http.createServer(app);

  // if username and password are provided as env vars, create account if it
  // doesn't yet exists. This is used for initial bringup.
  process.env.TR_USER && process.env.TR_PASS &&
    createAccount({
      name: process.env.TR_USER,
      password: process.env.TR_PASS,
      email: process.env.TR_EMAIL,
      admin: true
    });

  addCapsRoutes();
  robotAgent.addRoutes();

  PackageMonitor.init();

  server.listen(PORT, () => {
    log.info(`Server started on port ${server.address().port}`);
  });
});
