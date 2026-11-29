import { toIsoWithOffset } from '../time.ts';
import type { CredentialSource, LoginState, RuntimeStatus } from './api-types.ts';

const MAX_ERRORS = 20;

export interface StatusTracker {
  recordError(source: string, message: string): void;
  /** 记一次登录结果；成功后清掉之前的失败状态。 */
  recordLogin(state: LoginState): void;
  /** 记一次凭据来源（env / settings / none）。 */
  setCredentialSource(source: CredentialSource): void;
  snapshot(options: { timeZone: string }): RuntimeStatus;
}

export function createStatusTracker(now: () => Date = () => new Date()): StatusTracker {
  const errors: Array<{ at: string; source: string; message: string }> = [];
  let login: LoginState = { kind: 'unknown' };
  let credentialSource: CredentialSource = 'none';

  return {
    recordError(source: string, message: string): void {
      errors.push({ at: now().toISOString(), source, message });
      // 只保留最近若干条：面板是排障入口，不是日志系统。
      if (errors.length > MAX_ERRORS) errors.splice(0, errors.length - MAX_ERRORS);
    },
    recordLogin(state: LoginState): void {
      login = state;
    },
    setCredentialSource(source: CredentialSource): void {
      credentialSource = source;
    },
    snapshot(options): RuntimeStatus {
      return {
        recentErrors: [...errors].reverse(),
        credentialSource,
        login,
        now: toIsoWithOffset(now(), options.timeZone),
      };
    },
  };
}

/** 把学习通登录错误映射成面板能读懂的状态。 */
export function loginStateFromError(
  kind: string,
  message: string,
  at: Date = new Date(),
): LoginState {
  const stamp = at.toISOString();
  if (kind === 'verification') return { kind: 'verification', at: stamp, message };
  if (kind === 'auth') return { kind: 'auth', at: stamp, message };
  if (kind === 'network' || kind === 'http') return { kind: 'network', at: stamp, message };
  return { kind: 'unknown' };
}

