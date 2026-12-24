require('dotenv').config();

const express = require('express');
const fs = require('fs');
const path = require('path');

const config = require('./config');

const LOG_LEVEL_PRIORITY = {
  debug: 10,
  info: 20,
  log: 20,
  warn: 30,
  error: 40,
  silent: 100
};

function applyLogLevel(rawLevel) {
  const normalized = String(rawLevel || 'info').trim().toLowerCase();
  const threshold =
    LOG_LEVEL_PRIORITY[normalized] !== undefined
      ? LOG_LEVEL_PRIORITY[normalized]
      : LOG_LEVEL_PRIORITY.info;

  const noop = () => {};
  const original = {
    debug: console.debug.bind(console),
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console)
  };

  console.debug = threshold <= LOG_LEVEL_PRIORITY.debug ? original.debug : noop;
  console.log = threshold <= LOG_LEVEL_PRIORITY.info ? original.log : noop;
  console.info = threshold <= LOG_LEVEL_PRIORITY.info ? original.info : noop;
  console.warn = threshold <= LOG_LEVEL_PRIORITY.warn ? original.warn : noop;
  console.error = threshold <= LOG_LEVEL_PRIORITY.error ? original.error : noop;

  return normalized in LOG_LEVEL_PRIORITY ? normalized : 'info';
}

const activeLogLevel = applyLogLevel(config.LOG_LEVEL);

const debugRoutes = require('./routes/debug');
const { bootstrapStrategy } = require('./services/strategyEngine');
const { pool } = require('./db');

const app = express();

app.use(express.json());

// Root endpoint for Render health checks
app.get('/', (req, res) => {
  res.status(200).send('OK');
});

// Health endpoint for Render
app.get('/health', (req, res) => {
  res.status(200).json({
    ok: true,
    useWs: Boolean(config.USE_WS),
    logLevel: activeLogLevel,
    port: Number(config.PORT || process.env.PORT || 3000)
  });
});

app.use('/debug', debugRoutes);

const port = Number(config.PORT || process.env.PORT || 3000);

async function runMigrations() {
  const possibleFolders = [
    path.join(__dirname, '../migrations'),
    path.join(__dirname, '../migration'),
    path.join(__dirname, './migrations'),
    path.join(__dirname, './migration'),
    path.join(process.cwd(), 'migrations'),
    path.join(process.cwd(), 'migration')
  ];

  let migrationFile = null;

  for (const folder of possibleFolders) {
    if (fs.existsSync(folder)) {
      const files = fs.readdirSync(folder);
      const found = files.find(
        (f) => f.endsWith('.sql') || f.endsWith('.db') || f.includes('init')
      );

      if (found) {
        migrationFile = path.join(folder, found);
        break;
      }
    }
  }

  if (migrationFile && fs.existsSync(migrationFile)) {
    console.log(`Running database migration from: ${migrationFile}`);
    const sql = fs.readFileSync(migrationFile, 'utf8');
    await pool.query(sql);
    console.log('Database migrations completed successfully.');
  } else {
    console.warn(
      'WARNING: No migration file found. Skipping automated schema creation.'
    );
  }
}

function scheduleBootstrapRetry(delayMs = 5000) {
  const timer = setTimeout(() => {
    bootstrapStrategy().catch((err) => {
      console.error('Strategy bootstrap failed:', err.message);
      scheduleBootstrapRetry(Math.min(30000, delayMs * 2));
    });
  }, delayMs);
  timer.unref?.();
}

async function start() {
  app.listen(port, '0.0.0.0', () => {
    console.log(`Bot listening on port ${port} (logLevel=${activeLogLevel})`);
  });

  try {
    await runMigrations();
  } catch (err) {
    console.error(
      'Migration skipped due to DB startup error:',
      err.message
    );
  }

  bootstrapStrategy().catch((err) => {
    console.error('Strategy bootstrap failed:', err.message);
    scheduleBootstrapRetry(5000);
  });
}

start().catch((err) => {
  console.error('Startup failed:', err.message);
  process.exit(1);
});
