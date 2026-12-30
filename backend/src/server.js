require('dotenv').config();
const express = require('express');
const cors = require('cors');
const connectDB = require('./config/db');

const app = express();
const PORT = Number(process.env.PORT) || 8080;

// Middleware
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Request Logger
app.use((req, res, next) => {
  console.log(`[${new Date().toLocaleTimeString()}] ${req.method} ${req.url}`);
  next();
});

const mongoose = require('mongoose');
const initKeepAliveCron = require('./cron/keepAlive');

// Health check endpoint used by the Cloudflare container readiness probe.
app.get(['/', '/api/health'], (req, res) => {
  const isMongoConnected = mongoose.connection.readyState === 1;
  res.status(isMongoConnected ? 200 : 503).json({
    status: isMongoConnected ? 'ok' : 'degraded',
    app: 'XpenseFlow API',
    database: isMongoConnected ? 'connected' : 'disconnected',
    uptimeSeconds: Math.floor(process.uptime()),
    time: new Date().toISOString(),
  });
});

// API Routes
app.use('/api/auth', require('./routes/auth'));
app.use('/api/expenses', require('./routes/expenses'));
app.use('/api/income', require('./routes/income'));
app.use('/api/categories', require('./routes/categories'));
app.use('/api/budgets', require('./routes/budgets'));
app.use('/api/recurring', require('./routes/recurring'));
app.use('/api/split', require('./routes/split'));
app.use('/api/tiffin', require('./routes/tiffin'));
app.use('/api/chat', require('./routes/chat'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/profile', require('./routes/profile'));

// 404 Handler
app.use((req, res) => {
  res.status(404).json({ message: `Route not found: ${req.method} ${req.originalUrl}` });
});

const startServer = async () => {
  if (!process.env.JWT_SECRET) {
    throw new Error('JWT_SECRET is required before starting the backend');
  }

  await connectDB();

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`=======================================================`);
    console.log(`🚀 XpenseFlow Backend running on port ${PORT}`);
    console.log(`📱 Local URL: http://localhost:${PORT}`);
    console.log(`🤖 Android Emulator URL: http://10.0.2.2:${PORT}`);
    console.log(`=======================================================`);

    if (process.env.RENDER_EXTERNAL_URL) {
      initKeepAliveCron(PORT);
    }
  });

  return server;
};

if (require.main === module) {
  startServer().catch((err) => {
    console.error('[Startup] Unable to start backend:', err.message);
    process.exitCode = 1;
  });
}

module.exports = { app, startServer };
