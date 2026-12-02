const SECRET_ENV_KEYS = ['WORKBOOK_STORAGE_SECRET', 'SESSION_SECRET', 'APP_PASSWORD_HASH'] as const;

export function sanitizedProcessEnv(extra?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of SECRET_ENV_KEYS) delete env[key];
  return extra ? { ...env, ...extra } : env;
}
