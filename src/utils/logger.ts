import pino from 'pino';

const isProduction = process.env.NODE_ENV === 'production';
const logLevel = process.env.LOG_LEVEL || 'info';

export const logger = pino({
  level: logLevel,
  redact: {
    paths: [
      'req.headers.authorization',
      'secret',
      '*.secret',
      'apiKey',
      '*.apiKey',
      'token',
      '*.token',
      'GITHUB_TOKEN',
      'GEMINI_API_KEY'
    ],
    censor: '[REDACTED]'
  },
  transport: isProduction
    ? undefined
    : {
        target: 'pino-pretty',
        options: {
          colorize: true,
          translateTime: 'SYS:standard',
          ignore: 'pid,hostname'
        }
      }
});

export type Logger = typeof logger;

