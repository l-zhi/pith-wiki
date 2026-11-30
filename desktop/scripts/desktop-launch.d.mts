export interface MacRuntimeOptions {
  electronExecutable: string;
  electronVersion: string;
  iconPath: string;
  cacheRoot?: string;
  execute?: (command: string, args: string[], options: { stdio: 'pipe' }) => unknown;
}

export function prepareMacRuntime(options: MacRuntimeOptions): string;

export function developmentEnvironment(
  env?: NodeJS.ProcessEnv,
  platform?: NodeJS.Platform,
  prepare?: (options: MacRuntimeOptions) => string,
): NodeJS.ProcessEnv;
