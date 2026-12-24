require('dotenv').config();

const express = require('express');
const fs = require('fs');
const path = require('path');

const config = require('./config');

function applyLogLevel(levelName) {
  const raw = String(levelName || 'info').trim().toLowerCase();
  const ranks = {
    silent: 0,
    none: 0,
    off: 0,
    error: 1,
    warn: 2,
    warning: 2,
    info: 3,
    log: 3,
    debug: 4,
    trace: 4
  };
  const activeRank = Object.prototype.hasOwnProperty.call(ranks, raw)
    ? ranks[raw]
    : 3;

  const noop = () => {};
  if (activeRank < 4) console.debug = noop;
  if (activeRank < 3) {
    console.log = noop;
    console.info = noop;
  }
  if (activeRank < 2) console.warn = noop;
  if (activeRank < 1) console.error = noop;
}

applyLogLevel(config.LOG_LEVEL);

const debugRoutes = require('./routes/debug');
const { bootstrapStrategy } = require('./services/strategyEngine');
const { pool } = require('./db');

const app = express();

app.use(express.json());

const port = Number(config.PORT || process.env.PORT || 3000);

// Root endpoint for Render health checks
app.get('/', (req, res) => {
  res.status(200).send('OK');
});

// Health endpoint for Render
app.get('/health', (req, res) => {
  res.status(200).json({
    ok: true,
    useWs: Boolean(config.USE_WS),
    port,
    logLevel: String(config.LOG_LEVEL || 'info')
  });
});

app.use('/debug', debugRoutes);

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
    console.log(`Bot listening on port ${port}`);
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
